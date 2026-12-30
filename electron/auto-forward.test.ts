import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SendMessageInput } from "@/features/mail/bridge";
import type { Account } from "@/features/mail/mail-accounts";
import type { MailMessage, MailThread, ThreadSummary } from "@/features/mail/types";
import type { MailBackend } from "./backend";

let userData = "";
const shown: { title: string; body: string }[] = [];
vi.mock("electron", () => ({
  app: { getPath: () => userData },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`enc:${Buffer.from(text).toString("base64")}`),
    decryptString: (data: Buffer) => {
      const text = data.toString();
      if (!text.startsWith("enc:")) throw new Error("not encrypted");
      return Buffer.from(text.slice(4), "base64").toString();
    },
  },
  Notification: class {
    static isSupported = () => true;
    constructor(private readonly options: { title: string; body: string }) {}
    show() {
      shown.push(this.options);
    }
  },
}));

const accounts: Account[] = [
  { id: "acc-1", kind: "imap", email: "work@company.com", name: "업무" },
  { id: "acc-2", kind: "pop3", email: "pop@company.com", name: "POP" },
];
let inboxSummaries: ThreadSummary[] = [];
let threadsById = new Map<string, MailThread>();
const sent: SendMessageInput[] = [];
const modified: { ids: string[]; remove: string[] }[] = [];
const trashed: string[][] = [];
let sendFails = false;

const makeBackend = (): MailBackend =>
  ({
    listThreads: async () => ({ threads: inboxSummaries, nextPageToken: null }),
    getThread: async (id: string) => {
      const thread = threadsById.get(id);
      if (!thread) throw new Error("missing thread");
      return thread;
    },
    sendMessage: async (input: SendMessageInput) => {
      if (sendFails) throw Object.assign(new Error("smtp down"), { status: 500 });
      sent.push(input);
      return { id: `sent-${sent.length}`, threadId: "" };
    },
    modifyThreads: async (
      threadIds: string[],
      change: { addLabelIds: string[]; removeLabelIds: string[] },
    ) => {
      modified.push({ ids: threadIds, remove: change.removeLabelIds });
    },
    trashThreads: async (threadIds: string[]) => {
      trashed.push(threadIds);
    },
  }) as unknown as MailBackend;

vi.mock("./backend", () => ({
  listAccounts: async () => accounts,
  backendForAccountId: async (id: string) => {
    const account = accounts.find((item) => item.id === id);
    return account ? { account, backend: makeBackend() } : null;
  },
}));

const fresh = async () => {
  vi.resetModules();
  return import("./auto-forward");
};

const makeMessage = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  id: "msg-1",
  messageIdHeader: "<msg-1@partner.com>",
  from: "partner@vendor.com",
  to: "work@company.com",
  cc: "",
  replyTo: "",
  references: "",
  subject: "세금계산서 발행",
  date: Date.now() + 5 * 60 * 1000,
  html: "<p>내용</p>",
  text: "내용",
  attachments: [],
  unread: true,
  isDraft: false,
  ...overrides,
});

const putInbox = (msg: MailMessage, threadId = msg.id) => {
  inboxSummaries.push({
    id: threadId,
    subject: msg.subject,
    from: msg.from,
    fromAddress: msg.from.toLowerCase(),
    snippet: msg.text ?? "",
    date: msg.date,
    unread: msg.unread,
    messageCount: 1,
    hasAttachment: msg.attachments.length > 0,
  });
  threadsById.set(threadId, { id: threadId, subject: msg.subject, messages: [msg] });
};

beforeEach(async () => {
  userData = await mkdtemp(path.join(tmpdir(), "mc-autoforward-"));
  inboxSummaries = [];
  threadsById = new Map();
  sent.length = 0;
  modified.length = 0;
  trashed.length = 0;
  shown.length = 0;
  sendFails = false;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 30, 11, 0, 0));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(userData, { recursive: true, force: true });
});

describe("auto-forward engine", () => {
  it("encrypts rules and custom interval on disk and rejects invalid rules", async () => {
    const af = await fresh();
    await expect(
      af.saveAutoForwardRule({
        name: "self",
        sourceAccountId: "acc-1",
        forwardTo: ["work@company.com"],
        criteria: {},
        includeAttachments: true,
        afterForward: "keep",
        enabled: true,
      }),
    ).rejects.toThrow("Cannot forward an account to itself");

    await expect(
      af.saveAutoForwardRule({
        name: "pop3 trash",
        sourceAccountId: "acc-2",
        forwardTo: ["other@example.com"],
        criteria: {},
        includeAttachments: true,
        afterForward: "trash",
        enabled: true,
      }),
    ).rejects.toThrow("POP3 accounts cannot move server mail to trash");

    await af.saveAutoForwardRule({
      name: "세금계산서",
      sourceAccountId: "acc-1",
      forwardTo: ["finance@company.com"],
      criteria: { subject: "세금계산서" },
      includeAttachments: true,
      afterForward: "markRead",
      enabled: true,
    });
    await af.setAutoForwardInterval(180);

    const disk = await readFile(path.join(userData, "auto-forward.bin"), "utf8");
    expect(disk.startsWith("enc:")).toBe(true);
    expect(disk).not.toContain("finance@company.com");

    // Survives an app restart.
    const restarted = await fresh();
    const state = await restarted.getAutoForwardState();
    expect(state.intervalSeconds).toBe(180);
    expect(state.rules).toHaveLength(1);
    expect(state.rules[0]).toMatchObject({
      name: "세금계산서",
      sourceAccountEmail: "work@company.com",
      forwardTo: ["finance@company.com"],
    });
  });

  it("forwards matching new mail once, skips old/self/auto-forwarded mail, and marks read", async () => {
    const af = await fresh();
    await af.saveAutoForwardRule({
      name: "세금계산서 전달",
      sourceAccountId: "acc-1",
      forwardTo: ["finance@company.com"],
      criteria: { subject: "세금계산서" },
      includeAttachments: true,
      afterForward: "markRead",
      enabled: true,
    });

    const now = Date.now();
    // Old mail received before the rule was created -> skipped.
    putInbox(makeMessage({ id: "old-1", date: now - 10 * 60 * 1000 }));
    // Already auto-forwarded -> skipped (loop guard).
    putInbox(makeMessage({ id: "loop-1", date: now + 1000, autoForwarded: true }));
    // Sent by the source account itself -> skipped.
    putInbox(makeMessage({ id: "self-1", date: now + 2000, from: "work@company.com" }));
    // Subject doesn't match -> skipped.
    putInbox(makeMessage({ id: "nomatch-1", date: now + 3000, subject: "점심 메뉴" }));
    // Matching new mail -> forwarded!
    putInbox(makeMessage({ id: "match-1", date: now + 4000, subject: "12월 세금계산서" }));

    const first = await af.runAutoForwardNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: ["finance@company.com"],
      subject: "Fwd: 12월 세금계산서",
      autoForwarded: true,
    });
    expect(modified).toEqual([{ ids: ["match-1"], remove: ["UNREAD"] }]);
    expect(first.logs).toHaveLength(1);
    expect(first.logs[0]).toMatchObject({ status: "sent", messageId: "match-1" });
    expect(shown).toHaveLength(1);

    // Running again (even after restart) never forwards the same message twice.
    const restarted = await fresh();
    await restarted.runAutoForwardNow();
    expect(sent).toHaveLength(1);
  });

  it("logs a failed forward once without retrying in a loop", async () => {
    const af = await fresh();
    await af.saveAutoForwardRule({
      name: "전체 전달",
      sourceAccountId: "acc-1",
      forwardTo: ["other@example.com"],
      criteria: {},
      includeAttachments: true,
      afterForward: "trash",
      enabled: true,
    });
    putInbox(makeMessage({ id: "fail-1", date: Date.now() + 5000 }));
    sendFails = true;

    const state = await af.runAutoForwardNow();
    expect(state.logs).toHaveLength(1);
    expect(state.logs[0].status).toBe("failed");
    expect(trashed).toEqual([]);

    // Next check does not spam retries.
    await af.runAutoForwardNow();
    expect((await af.getAutoForwardState()).logs).toHaveLength(1);
  });
});
