import type { gmail_v1 } from "@googleapis/gmail";
import { isRealAttachment } from "@/features/mail/attachments";
import type {
  MailAttachment,
  MailMessage,
  MailThread,
  ThreadSummary,
} from "@/features/mail/types";

type Message = gmail_v1.Schema$Message;
type Part = gmail_v1.Schema$MessagePart;

const NO_SUBJECT = "(제목 없음)";
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function header(message: Message, name: string) {
  const target = name.toLowerCase();
  const found = message.payload?.headers?.find(
    (candidate) => candidate.name?.toLowerCase() === target,
  );
  return found?.value ?? "";
}

function partHeader(part: Part, name: string) {
  const target = name.toLowerCase();
  return part.headers?.find((candidate) => candidate.name?.toLowerCase() === target)?.value ?? "";
}

/** True when the message carries a file worth flagging (see `isRealAttachment`). */
export function hasRealAttachment(message: Message): boolean {
  const visit = (part: Part, inRelated: boolean): boolean => {
    const mimeType = (part.mimeType ?? "").toLowerCase();
    if (part.parts?.length) {
      const related = inRelated || mimeType === "multipart/related";
      return part.parts.some((child) => visit(child, related));
    }
    return isRealAttachment({
      mimeType,
      filename: part.filename,
      disposition: partHeader(part, "Content-Disposition").split(";")[0].trim(),
      hasContentId: Boolean(partHeader(part, "Content-ID")),
      inRelated,
      size: part.body?.size,
    });
  };
  return message.payload ? visit(message.payload, false) : false;
}

function messageDate(message: Message) {
  const timestamp = Number(message.internalDate);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function isUnread(message: Message) {
  return message.labelIds?.includes("UNREAD") ?? false;
}

/** `"홍길동" <hong@example.com>` becomes `홍길동`; bare addresses are kept. */
export function displayName(address: string) {
  const match = address.match(/^\s*"?([^"<]*?)"?\s*<[^>]*>\s*$/);
  return match?.[1] || address.replace(/[<>]/g, "").trim();
}

/** `"홍길동" <hong@example.com>` becomes `hong@example.com`; bare addresses are kept. */
export function emailAddress(address: string) {
  const bracketed = address.match(/<([^>]+)>/);
  return (bracketed?.[1] ?? address).trim().toLowerCase();
}

/** Gmail snippets arrive HTML-escaped, but they are rendered as plain text. */
export function decodeEntities(value: string) {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (entity, body: string) => {
      if (body[0] !== "#") return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
      const isHex = body[1].toLowerCase() === "x";
      const code = parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    },
  );
}

function decodeBody(data: string) {
  return Buffer.from(data, "base64url").toString("utf8");
}

function collect(part: Part, result: Pick<MailMessage, "html" | "text" | "attachments">) {
  const attachmentId = part.body?.attachmentId;
  if (part.filename && attachmentId) {
    const attachment: MailAttachment = {
      attachmentId,
      filename: part.filename,
      mimeType: part.mimeType ?? "application/octet-stream",
      size: part.body?.size ?? 0,
    };
    result.attachments.push(attachment);
  } else if (part.body?.data && !part.filename) {
    if (part.mimeType === "text/html" && result.html === null) {
      result.html = decodeBody(part.body.data);
    } else if (part.mimeType === "text/plain" && result.text === null) {
      result.text = decodeBody(part.body.data);
    }
  }
  part.parts?.forEach((child) => collect(child, result));
}

export type GmailInlinePart = {
  cid: string;
  mimeType: string;
  attachmentId?: string;
  data?: string;
};

const INLINE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
]);

function normalizeContentId(raw: string) {
  return raw.trim().replace(/^<|>$/g, "").trim();
}

/** Collects image MIME parts carrying a Content-ID header (inline images). */
export function collectInlineParts(payload: Part | undefined): GmailInlinePart[] {
  const parts: GmailInlinePart[] = [];
  const visit = (part: Part) => {
    const rawCid = partHeader(part, "Content-ID");
    const mimeType = (part.mimeType ?? "").toLowerCase().split(";")[0].trim();
    const normalizedType = mimeType === "image/jpg" ? "image/jpeg" : mimeType;
    if (
      rawCid &&
      INLINE_IMAGE_TYPES.has(normalizedType) &&
      (part.body?.data || part.body?.attachmentId)
    ) {
      const cid = normalizeContentId(rawCid);
      if (cid) {
        parts.push({
          cid,
          mimeType: normalizedType,
          attachmentId: part.body?.attachmentId ?? undefined,
          data: part.body?.data ?? undefined,
        });
      }
    }
    part.parts?.forEach(visit);
  };
  if (payload) visit(payload);
  return parts;
}

const CID_SRC = /(\bsrc\s*=\s*)(["'])cid:([^"']+)\2/gi;

/**
 * Replaces `cid:` image sources in `html` with `data:` URIs using `parts` and
 * returns the attachmentIds of the parts that were embedded so callers can
 * omit them from the downloadable attachment list.
 */
export async function inlineCidImages(
  html: string,
  parts: readonly GmailInlinePart[],
  loadAttachment: (attachmentId: string) => Promise<Buffer>,
): Promise<{ html: string; resolvedAttachmentIds: Set<string> }> {
  const resolvedAttachmentIds = new Set<string>();
  if (!html || parts.length === 0 || !/\bcid:/i.test(html)) {
    return { html, resolvedAttachmentIds };
  }

  const byCid = new Map<string, GmailInlinePart>();
  for (const part of parts) {
    const key = part.cid.toLowerCase();
    if (!byCid.has(key)) byCid.set(key, part);
  }

  const dataUrls = new Map<string, string>();
  const referenced = new Set<string>();
  for (const match of html.matchAll(CID_SRC)) {
    const rawId = match[3];
    let decoded = rawId;
    try {
      decoded = decodeURIComponent(rawId);
    } catch {
      // Keep raw id when not valid percent-encoding.
    }
    const key = normalizeContentId(decoded).toLowerCase();
    if (byCid.has(key)) referenced.add(key);
  }

  for (const key of referenced) {
    const part = byCid.get(key);
    if (!part) continue;
    try {
      const bytes = part.data
        ? Buffer.from(part.data, "base64url")
        : part.attachmentId
          ? await loadAttachment(part.attachmentId)
          : null;
      if (!bytes) continue;
      dataUrls.set(key, `data:${part.mimeType};base64,${bytes.toString("base64")}`);
      if (part.attachmentId) resolvedAttachmentIds.add(part.attachmentId);
    } catch {
      // Leave unresolved cid intact if fetching an inline part fails.
    }
  }

  if (dataUrls.size === 0) return { html, resolvedAttachmentIds };

  const rewritten = html.replace(
    CID_SRC,
    (full, prefix: string, quote: string, rawId: string) => {
      let decoded = rawId;
      try {
        decoded = decodeURIComponent(rawId);
      } catch {
        // Keep raw id when not valid percent-encoding.
      }
      const url = dataUrls.get(normalizeContentId(decoded).toLowerCase());
      return url ? `${prefix}${quote}${url}${quote}` : full;
    },
  );
  return { html: rewritten, resolvedAttachmentIds };
}

export function toMailMessage(message: Message): MailMessage {
  const body: Pick<MailMessage, "html" | "text" | "attachments"> = {
    html: null,
    text: null,
    attachments: [],
  };
  if (message.payload) collect(message.payload, body);

  const autoSubmitted = header(message, "Auto-Submitted").toLowerCase();
  const autoForwarded =
    autoSubmitted.includes("auto-forwarded") ||
    Boolean(header(message, "X-Mail-Client-Auto-Forward").trim());

  return {
    id: message.id ?? "",
    messageIdHeader: header(message, "Message-ID") || null,
    from: header(message, "From"),
    to: header(message, "To"),
    cc: header(message, "Cc"),
    replyTo: header(message, "Reply-To"),
    references: header(message, "References"),
    subject: header(message, "Subject") || NO_SUBJECT,
    date: messageDate(message),
    unread: isUnread(message),
    isDraft: message.labelIds?.includes("DRAFT") ?? false,
    ...(autoForwarded ? { autoForwarded: true } : {}),
    ...body,
  };
}

/**
 * The parts of a draft needed to keep editing it, beyond `toMailMessage`:
 * Bcc (kept in drafts only), threading headers, and the raw subject.
 */
export function toDraftFields(message: Message) {
  return {
    bcc: header(message, "Bcc"),
    subject: header(message, "Subject"),
    inReplyTo: header(message, "In-Reply-To") || undefined,
    threadId: message.threadId ?? undefined,
  };
}

export function toMailThread(thread: gmail_v1.Schema$Thread): MailThread {
  const messages = (thread.messages ?? []).map(toMailMessage);
  return {
    id: thread.id ?? "",
    subject: messages[0]?.subject ?? NO_SUBJECT,
    messages,
  };
}

export function toThreadSummary(thread: gmail_v1.Schema$Thread): ThreadSummary {
  const messages = thread.messages ?? [];
  const first = messages[0];
  const last = messages[messages.length - 1];
  const from = last ? header(last, "From") : "";
  return {
    id: thread.id ?? "",
    subject: (first && header(first, "Subject")) || NO_SUBJECT,
    from: from && displayName(from),
    fromAddress: from && emailAddress(from),
    snippet: decodeEntities(last?.snippet ?? ""),
    date: last ? messageDate(last) : null,
    unread: messages.some(isUnread),
    messageCount: messages.length,
    hasAttachment: messages.some(hasRealAttachment),
  };
}
