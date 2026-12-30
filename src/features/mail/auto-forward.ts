import { z } from "zod";
import { parseAddresses } from "@/features/mail/addresses";
import {
  type GmailAttachment,
  MAX_ATTACHMENT_BYTES,
  type SendMessageInput,
} from "@/features/mail/bridge";
import { emailSchema } from "@/features/mail/email";
import { escapeHtml, subjectFor, textToHtml } from "@/features/mail/reply";
import type { MailMessage, ThreadSummary } from "@/features/mail/types";

/**
 * Matches the app's existing background check interval (`scheduled.ts` and
 * React Query `staleTime` both use 30 seconds). Users can change it in settings.
 */
export const DEFAULT_AUTO_FORWARD_INTERVAL_SECONDS = 30;
export const MIN_AUTO_FORWARD_INTERVAL_SECONDS = 30;
export const MAX_AUTO_FORWARD_INTERVAL_SECONDS = 3600;

export const AUTO_FORWARD_INTERVAL_OPTIONS = [
  { seconds: 30, label: "30초 (기본)" },
  { seconds: 60, label: "1분" },
  { seconds: 180, label: "3분" },
  { seconds: 300, label: "5분" },
  { seconds: 600, label: "10분" },
  { seconds: 1800, label: "30분" },
] as const;

export const AUTO_FORWARD_ACTIONS = ["keep", "markRead", "trash"] as const;
export type AfterForwardAction = (typeof AUTO_FORWARD_ACTIONS)[number];

export const AFTER_FORWARD_LABELS: Record<AfterForwardAction, string> = {
  keep: "그대로 두기",
  markRead: "읽음으로 표시",
  trash: "휴지통으로 이동",
};

/**
 * Marker placed in the forwarded header block. Alongside the RFC 3834
 * `Auto-Submitted: auto-forwarded` MIME header, this also stops forwarding
 * loops on backends (such as Zoho's REST API) that do not send custom headers.
 */
export const AUTO_FORWARD_MARKER = "---------- 자동 전달된 메일 ----------";

export const AUTO_FORWARD_NOTE =
  "앱이 실행 중일 때 설정한 주기로 새 수신 메일을 확인해 조건에 맞는 메일을 자동 전달합니다. " +
  "규칙을 만든 이후 새로 도착한 메일부터 적용됩니다.";

const filterText = z.string().trim().max(500).optional();

export const autoForwardCriteriaSchema = z.object({
  from: filterText,
  to: filterText,
  subject: filterText,
  body: filterText,
  exclude: filterText,
  hasAttachment: z.boolean().optional(),
});
export type AutoForwardCriteria = z.infer<typeof autoForwardCriteriaSchema>;

export const autoForwardRuleInputSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().max(120).default(""),
  sourceAccountId: z.string().min(1).max(64),
  forwardTo: z.array(emailSchema).min(1).max(20),
  criteria: autoForwardCriteriaSchema,
  includeAttachments: z.boolean().default(true),
  afterForward: z.enum(AUTO_FORWARD_ACTIONS).default("keep"),
  enabled: z.boolean().default(true),
});
export type AutoForwardRuleInput = z.input<typeof autoForwardRuleInputSchema>;

export type AutoForwardRule = {
  id: string;
  name: string;
  sourceAccountId: string;
  sourceAccountEmail: string;
  forwardTo: string[];
  criteria: AutoForwardCriteria;
  includeAttachments: boolean;
  afterForward: AfterForwardAction;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
};

export type AutoForwardLogEntry = {
  id: string;
  ruleId: string;
  ruleName: string;
  sourceAccountEmail: string;
  forwardTo: string[];
  messageId: string;
  subject: string;
  from: string;
  at: number;
  status: "sent" | "failed";
  error?: string;
};

export type AutoForwardState = {
  intervalSeconds: number;
  lastCheckedAt: number | null;
  checking: boolean;
  rules: AutoForwardRule[];
  logs: AutoForwardLogEntry[];
};

/** Splits a comma-separated filter field into normalized lowercase keywords. */
export function splitTerms(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function matchesAnyTerm(haystack: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const lower = haystack.toLowerCase();
  return terms.some((term) => lower.includes(term));
}

const BASIC_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Reduces an HTML email body to searchable plain text without a DOM. */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
      if (body[0] !== "#") return BASIC_ENTITIES[body.toLowerCase()] ?? entity;
      const hex = body[1].toLowerCase() === "x";
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Fast pre-check against a `ThreadSummary` before downloading the full thread.
 * Only rejects when a match is provably impossible, so multi-message threads
 * (where `from`/`subject` reflect only one message) are never skipped in error.
 */
export function couldSummaryMatchRule(
  summary: ThreadSummary,
  rule: AutoForwardRule,
): boolean {
  const { criteria } = rule;
  if (criteria.hasAttachment && !summary.hasAttachment) return false;
  if (summary.messageCount === 1) {
    const fromTerms = splitTerms(criteria.from);
    if (
      fromTerms.length > 0 &&
      !matchesAnyTerm(`${summary.from} ${summary.fromAddress}`, fromTerms)
    ) {
      return false;
    }
    const subjectTerms = splitTerms(criteria.subject);
    if (subjectTerms.length > 0 && !matchesAnyTerm(summary.subject, subjectTerms)) {
      return false;
    }
  }
  return true;
}

/** True when `message` was already auto-forwarded (loop guard). */
export function isAutoForwardedMessage(message: MailMessage): boolean {
  if (message.autoForwarded) return true;
  if (message.text?.includes(AUTO_FORWARD_MARKER)) return true;
  if (message.html?.includes(AUTO_FORWARD_MARKER)) return true;
  return false;
}

/** True when a full incoming `message` satisfies every condition of `rule`. */
export function matchesRule(message: MailMessage, rule: AutoForwardRule): boolean {
  const { criteria } = rule;
  if (criteria.hasAttachment && message.attachments.length === 0) return false;

  const fromTerms = splitTerms(criteria.from);
  if (fromTerms.length > 0 && !matchesAnyTerm(message.from, fromTerms)) {
    return false;
  }

  const toTerms = splitTerms(criteria.to);
  if (toTerms.length > 0 && !matchesAnyTerm(`${message.to} ${message.cc}`, toTerms)) {
    return false;
  }

  const subjectTerms = splitTerms(criteria.subject);
  if (subjectTerms.length > 0 && !matchesAnyTerm(message.subject, subjectTerms)) {
    return false;
  }

  const bodyTerms = splitTerms(criteria.body);
  const excludeTerms = splitTerms(criteria.exclude);
  if (bodyTerms.length > 0 || excludeTerms.length > 0) {
    const bodyText = [
      message.text ?? "",
      message.html ? htmlToPlainText(message.html) : "",
    ]
      .filter(Boolean)
      .join("\n");

    if (bodyTerms.length > 0 && !matchesAnyTerm(bodyText, bodyTerms)) {
      return false;
    }
    if (
      excludeTerms.length > 0 &&
      matchesAnyTerm(`${message.subject}\n${bodyText}`, excludeTerms)
    ) {
      return false;
    }
  }

  return true;
}

const forwardDate = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "full",
  timeStyle: "short",
});

/** Builds the outgoing `SendMessageInput` to auto-forward `original` per `rule`. */
export function buildAutoForwardMessage(
  original: MailMessage,
  rule: AutoForwardRule,
): SendMessageInput {
  const when = original.date ? forwardDate.format(original.date) : "";
  const candidateAttachments: GmailAttachment[] = rule.includeAttachments
    ? original.attachments.map((attachment) => ({
        kind: "gmail",
        messageId: original.id,
        attachmentId: attachment.attachmentId,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
      }))
    : [];

  const attachmentTotal = candidateAttachments.reduce((sum, item) => sum + item.size, 0);
  const omittedOversized = attachmentTotal > MAX_ATTACHMENT_BYTES;
  const attachments = omittedOversized ? [] : candidateAttachments;

  const headerLines = [
    AUTO_FORWARD_MARKER,
    `보낸사람: ${original.from}`,
    when && `날짜: ${when}`,
    `제목: ${original.subject}`,
    `받는사람: ${original.to}`,
    original.cc && `참조: ${original.cc}`,
    omittedOversized &&
      "※ 첨부파일 용량이 20 MB를 초과하여 본문만 자동 전달되었습니다.",
  ].filter(Boolean) as string[];

  const plainBody =
    original.text ?? (original.html ? htmlToPlainText(original.html) : "");
  const text = `${headerLines.join("\n")}\n\n${plainBody}`;
  const htmlBody =
    original.html !== null ? original.html : textToHtml(original.text ?? "");
  const html =
    `<div dir="ltr">` +
    `<div style="color:#555;font-size:12px;border-left:2px solid #ccc;padding-left:10px;margin-bottom:12px">` +
    `${headerLines.map(escapeHtml).join("<br>")}` +
    `</div>` +
    `<div>${htmlBody}</div>` +
    `</div>`;

  return {
    to: rule.forwardTo,
    cc: [],
    bcc: [],
    subject: subjectFor("forward", original.subject),
    text,
    html,
    attachments,
    autoForwarded: true,
  };
}

/** Validates target email addresses and rejects forwarding back to the source account. */
export function validateForwardTargets(raw: string, sourceEmail: string) {
  const parsed = parseAddresses(raw);
  const self = sourceEmail.trim().toLowerCase();
  const selfTargeted = parsed.valid.filter((email) => email === self);
  const valid = parsed.valid.filter((email) => email !== self);
  return { valid, invalid: parsed.invalid, selfTargeted };
}

/** Human-readable Korean summary of a rule's filter criteria. */
export function ruleCriteriaSummary(criteria: AutoForwardCriteria): string {
  const parts: string[] = [];
  if (criteria.from?.trim()) parts.push(`보낸사람: ${criteria.from.trim()}`);
  if (criteria.to?.trim()) parts.push(`받는사람: ${criteria.to.trim()}`);
  if (criteria.subject?.trim()) parts.push(`제목: ${criteria.subject.trim()}`);
  if (criteria.body?.trim()) parts.push(`본문: ${criteria.body.trim()}`);
  if (criteria.exclude?.trim()) parts.push(`제외: ${criteria.exclude.trim()}`);
  if (criteria.hasAttachment) parts.push("첨부파일 있음");
  return parts.length > 0 ? parts.join(" · ") : "모든 수신 메일";
}
