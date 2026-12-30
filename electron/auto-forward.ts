import { app, Notification, safeStorage } from "electron";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  type AfterForwardAction,
  AUTO_FORWARD_ACTIONS,
  type AutoForwardLogEntry,
  type AutoForwardRule,
  type AutoForwardRuleInput,
  type AutoForwardState,
  autoForwardCriteriaSchema,
  autoForwardRuleInputSchema,
  buildAutoForwardMessage,
  couldSummaryMatchRule,
  DEFAULT_AUTO_FORWARD_INTERVAL_SECONDS,
  isAutoForwardedMessage,
  matchesRule,
  MAX_AUTO_FORWARD_INTERVAL_SECONDS,
  MIN_AUTO_FORWARD_INTERVAL_SECONDS,
  ruleCriteriaSummary,
} from "@/features/mail/auto-forward";
import { emailSchema } from "@/features/mail/email";
import { backendForAccountId, listAccounts } from "./backend";
import { InvalidRequestError, toErrorCode } from "./errors";
import { emailAddress } from "./gmail/parse";

/**
 * Automatic mail forwarding across every account kind (Gmail, IMAP, POP3, Zoho).
 *
 * Rules, check interval, processed message ids, and recent logs are stored in
 * `userData/auto-forward.bin`, encrypted with `safeStorage`. While the app is
 * running, a timer polls INBOX for accounts that have at least one enabled rule
 * (zero network work for accounts without enabled rules) and forwards matching
 * messages received after the rule was created.
 */

const FIRST_CHECK_DELAY_MS = 10 * 1000;
/** Tolerance for minor clock skew between the mail server and this computer. */
const CLOCK_SKEW_MS = 60 * 1000;
const MAX_PROCESSED_PER_RULE = 500;
const MAX_LOGS = 100;

const storedRuleSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  sourceAccountId: z.string(),
  sourceAccountEmail: z.string(),
  forwardTo: z.array(emailSchema),
  criteria: autoForwardCriteriaSchema,
  includeAttachments: z.boolean(),
  afterForward: z.enum(AUTO_FORWARD_ACTIONS),
  enabled: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const storedLogSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  ruleName: z.string(),
  sourceAccountEmail: z.string(),
  forwardTo: z.array(z.string()),
  messageId: z.string(),
  subject: z.string(),
  from: z.string(),
  at: z.number(),
  status: z.enum(["sent", "failed"]),
  error: z.string().optional(),
});

const storeSchema = z.object({
  intervalSeconds: z
    .number()
    .int()
    .min(MIN_AUTO_FORWARD_INTERVAL_SECONDS)
    .max(MAX_AUTO_FORWARD_INTERVAL_SECONDS)
    .default(DEFAULT_AUTO_FORWARD_INTERVAL_SECONDS),
  rules: z.array(storedRuleSchema).default([]),
  processed: z.record(z.string(), z.array(z.string())).default({}),
  logs: z.array(storedLogSchema).default([]),
});

type Store = z.infer<typeof storeSchema>;

const EMPTY_STORE = (): Store => ({
  intervalSeconds: DEFAULT_AUTO_FORWARD_INTERVAL_SECONDS,
  rules: [],
  processed: {},
  logs: [],
});

const storeFile = () => path.join(app.getPath("userData"), "auto-forward.bin");

let loaded: Promise<Store> | null = null;
let writing: Promise<unknown> = Promise.resolve();
let activeRun: Promise<AutoForwardState> | null = null;
let lastCheckedAt: number | null = null;
let started = false;
let timer: ReturnType<typeof setInterval> | null = null;

function encrypt(text: string) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("safeStorage encryption is unavailable");
  }
  return safeStorage.encryptString(text);
}

async function writeAtomic(file: string, data: Buffer) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, data, { mode: 0o600 });
  await rename(temporary, file);
}

async function readStore(): Promise<Store> {
  try {
    const raw = safeStorage.decryptString(await readFile(storeFile()));
    const parsed = storeSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : EMPTY_STORE();
  } catch {
    return EMPTY_STORE();
  }
}

const getStore = () => (loaded ??= readStore());

async function saveStore(store: Store) {
  const data = encrypt(JSON.stringify(store));
  writing = writing
    .catch(() => undefined)
    .then(() => writeAtomic(storeFile(), data));
  await writing;
}

function snapshot(store: Store): AutoForwardState {
  return {
    intervalSeconds: store.intervalSeconds,
    lastCheckedAt,
    checking: activeRun !== null,
    rules: store.rules.map((rule) => ({
      ...rule,
      forwardTo: [...rule.forwardTo],
      criteria: { ...rule.criteria },
    })),
    logs: store.logs.map((entry) => ({
      ...entry,
      forwardTo: [...entry.forwardTo],
    })),
  };
}

function rememberProcessed(store: Store, ruleId: string, messageId: string) {
  const list = store.processed[ruleId] ?? [];
  if (!list.includes(messageId)) {
    list.push(messageId);
    if (list.length > MAX_PROCESSED_PER_RULE) {
      list.splice(0, list.length - MAX_PROCESSED_PER_RULE);
    }
    store.processed[ruleId] = list;
  }
}

function pushLog(store: Store, entry: AutoForwardLogEntry) {
  store.logs.unshift(entry);
  if (store.logs.length > MAX_LOGS) {
    store.logs.length = MAX_LOGS;
  }
}

function notify(title: string, body: string) {
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

function rescheduleTimer(intervalSeconds: number) {
  if (!started) return;
  if (timer) clearInterval(timer);
  timer = setInterval(() => void runAutoForwardNow(), intervalSeconds * 1000);
}

export async function getAutoForwardState(): Promise<AutoForwardState> {
  return snapshot(await getStore());
}

export async function saveAutoForwardRule(
  raw: AutoForwardRuleInput,
): Promise<AutoForwardState> {
  const input = autoForwardRuleInputSchema.parse(raw);
  const accounts = await listAccounts();
  const source = accounts.find((account) => account.id === input.sourceAccountId);
  if (!source) throw new InvalidRequestError("Source account not found");

  const sourceEmail = source.email.toLowerCase();
  const targets = [...new Set(input.forwardTo.map((email) => email.toLowerCase()))];
  if (targets.some((email) => email === sourceEmail)) {
    throw new InvalidRequestError("Cannot forward an account to itself");
  }
  if (source.kind === "pop3" && input.afterForward === "trash") {
    throw new InvalidRequestError("POP3 accounts cannot move server mail to trash");
  }

  const store = await getStore();
  const now = Date.now();

  if (input.id) {
    const index = store.rules.findIndex((rule) => rule.id === input.id);
    if (index < 0) throw new InvalidRequestError("No such auto-forward rule");
    const previous = store.rules[index];
    const accountChanged = previous.sourceAccountId !== source.id;
    const updated: AutoForwardRule = {
      id: previous.id,
      name: input.name,
      sourceAccountId: source.id,
      sourceAccountEmail: source.email,
      forwardTo: targets,
      criteria: input.criteria,
      includeAttachments: input.includeAttachments,
      afterForward: input.afterForward,
      enabled: input.enabled,
      createdAt: accountChanged ? now : previous.createdAt,
      updatedAt: now,
    };
    store.rules[index] = updated;
    if (accountChanged) store.processed[updated.id] = [];
  } else {
    const created: AutoForwardRule = {
      id: randomUUID(),
      name: input.name,
      sourceAccountId: source.id,
      sourceAccountEmail: source.email,
      forwardTo: targets,
      criteria: input.criteria,
      includeAttachments: input.includeAttachments,
      afterForward: input.afterForward,
      enabled: input.enabled,
      createdAt: now,
      updatedAt: now,
    };
    store.rules.push(created);
    store.processed[created.id] = [];
  }

  await saveStore(store);
  return snapshot(store);
}

export async function deleteAutoForwardRule(id: string): Promise<AutoForwardState> {
  const store = await getStore();
  const index = store.rules.findIndex((rule) => rule.id === id);
  if (index < 0) throw new InvalidRequestError("No such auto-forward rule");
  store.rules.splice(index, 1);
  delete store.processed[id];
  await saveStore(store);
  return snapshot(store);
}

export async function setAutoForwardInterval(
  intervalSeconds: number,
): Promise<AutoForwardState> {
  const seconds = z
    .number()
    .int()
    .min(MIN_AUTO_FORWARD_INTERVAL_SECONDS)
    .max(MAX_AUTO_FORWARD_INTERVAL_SECONDS)
    .parse(intervalSeconds);
  const store = await getStore();
  store.intervalSeconds = seconds;
  await saveStore(store);
  rescheduleTimer(seconds);
  return snapshot(store);
}

export async function clearAutoForwardLogs(): Promise<AutoForwardState> {
  const store = await getStore();
  store.logs = [];
  await saveStore(store);
  return snapshot(store);
}

const ACTION_PRIORITY: Record<AfterForwardAction, number> = {
  keep: 0,
  markRead: 1,
  trash: 2,
};

function mergeAction(
  current: AfterForwardAction,
  next: AfterForwardAction,
): AfterForwardAction {
  return ACTION_PRIORITY[next] > ACTION_PRIORITY[current] ? next : current;
}

async function checkOnce(): Promise<AutoForwardState> {
  const store = await getStore();
  const enabledRules = store.rules.filter((rule) => rule.enabled);
  if (enabledRules.length === 0) {
    lastCheckedAt = Date.now();
    return snapshot(store);
  }

  let dirty = false;
  const byAccount = Map.groupBy(enabledRules, (rule) => rule.sourceAccountId);

  for (const [accountId, accountRules] of byAccount) {
    let target: Awaited<ReturnType<typeof backendForAccountId>>;
    try {
      target = await backendForAccountId(accountId);
    } catch (error) {
      console.warn("[auto-forward] backend unavailable", accountId, (error as Error).message);
      continue;
    }
    if (!target) continue;

    const { account, backend } = target;
    const accountEmail = account.email.toLowerCase();
    const earliestCreatedAt = Math.min(...accountRules.map((rule) => rule.createdAt));

    let threads;
    try {
      ({ threads } = await backend.listThreads({ labelId: "INBOX" }));
    } catch (error) {
      console.warn("[auto-forward] list INBOX failed", account.email, (error as Error).message);
      continue;
    }

    // Oldest first among recent arrivals so forwarded mail keeps arrival order.
    for (const summary of [...threads].reverse()) {
      if (summary.date !== null && summary.date < earliestCreatedAt - CLOCK_SKEW_MS) {
        continue;
      }

      const candidateRules = accountRules.filter((rule) => {
        if (summary.date !== null && summary.date < rule.createdAt - CLOCK_SKEW_MS) {
          return false;
        }
        // For single-message threads (IMAP/POP3/Zoho and single-message Gmail),
        // thread id equals message id, so already-processed mail avoids getThread.
        if (
          summary.messageCount === 1 &&
          (store.processed[rule.id]?.includes(summary.id) ?? false)
        ) {
          return false;
        }
        return couldSummaryMatchRule(summary, rule);
      });
      if (candidateRules.length === 0) continue;

      let thread;
      try {
        thread = await backend.getThread(summary.id);
      } catch (error) {
        console.warn("[auto-forward] getThread failed", summary.id, (error as Error).message);
        continue;
      }

      let postAction: AfterForwardAction = "keep";

      for (const message of thread.messages) {
        if (message.isDraft) continue;
        if (message.date === null || message.date < earliestCreatedAt - CLOCK_SKEW_MS) {
          continue;
        }
        if (emailAddress(message.from) === accountEmail) continue;
        if (isAutoForwardedMessage(message)) continue;

        for (const rule of candidateRules) {
          if (message.date < rule.createdAt - CLOCK_SKEW_MS) continue;
          if (store.processed[rule.id]?.includes(message.id)) continue;
          if (!matchesRule(message, rule)) continue;

          const ruleLabel = rule.name || ruleCriteriaSummary(rule.criteria);
          try {
            await backend.sendMessage(buildAutoForwardMessage(message, rule));
            rememberProcessed(store, rule.id, message.id);
            pushLog(store, {
              id: randomUUID(),
              ruleId: rule.id,
              ruleName: ruleLabel,
              sourceAccountEmail: account.email,
              forwardTo: [...rule.forwardTo],
              messageId: message.id,
              subject: message.subject,
              from: message.from,
              at: Date.now(),
              status: "sent",
            });
            dirty = true;
            postAction = mergeAction(postAction, rule.afterForward);
            notify(
              "메일을 자동 전달했습니다",
              `${message.subject || "(제목 없음)"} → ${rule.forwardTo.join(", ")}`,
            );
          } catch (error) {
            const code = toErrorCode(error, () => false);
            console.warn("[auto-forward] forward failed", code, (error as Error).message);
            // Record as processed so a bad recipient or oversized message does not spam retries.
            rememberProcessed(store, rule.id, message.id);
            pushLog(store, {
              id: randomUUID(),
              ruleId: rule.id,
              ruleName: ruleLabel,
              sourceAccountEmail: account.email,
              forwardTo: [...rule.forwardTo],
              messageId: message.id,
              subject: message.subject,
              from: message.from,
              at: Date.now(),
              status: "failed",
              error: code,
            });
            dirty = true;
            notify(
              "메일을 자동 전달하지 못했습니다",
              `${message.subject || "(제목 없음)"} → ${rule.forwardTo.join(", ")}`,
            );
          }
        }
      }

      if (postAction === "trash" && account.kind !== "pop3") {
        await backend.trashThreads([thread.id]).catch((error: Error) => {
          console.warn("[auto-forward] trash after forward failed", error.message);
        });
      } else if (postAction === "markRead") {
        await backend
          .modifyThreads([thread.id], { addLabelIds: [], removeLabelIds: ["UNREAD"] })
          .catch((error: Error) => {
            console.warn("[auto-forward] markRead after forward failed", error.message);
          });
      }
    }
  }

  lastCheckedAt = Date.now();
  if (dirty) await saveStore(store);
  return snapshot(store);
}

/** Runs one check across accounts with enabled rules; coalesces overlapping calls. */
export function runAutoForwardNow(): Promise<AutoForwardState> {
  if (!activeRun) {
    activeRun = checkOnce().finally(() => {
      activeRun = null;
    });
  }
  return activeRun;
}

/** Starts periodic checking for incoming mail matching auto-forward rules. */
export function startAutoForwarder() {
  if (started) return;
  started = true;
  void getStore().then((store) => {
    setTimeout(() => void runAutoForwardNow(), FIRST_CHECK_DELAY_MS);
    rescheduleTimer(store.intervalSeconds);
  });
}
