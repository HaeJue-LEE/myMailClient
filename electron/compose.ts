import type { gmail_v1 } from "@googleapis/gmail";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type DraftContent,
  type FileAttachment,
  MAX_ATTACHMENT_BYTES,
  type SendMessageInput,
} from "@/features/mail/bridge";
import { emailSchema } from "@/features/mail/email";
import { QUOTE_MARK } from "@/features/mail/reply";
import { InvalidRequestError } from "./errors";
import {
  formatMailbox,
  type OutgoingAttachment,
  type OutgoingInlineImage,
  type OutgoingMessage,
} from "./gmail/mime";
import { toDraftFields, toMailMessage } from "./gmail/parse";
import { findDraft, getAttachmentData, resolveGmailInlineImages } from "./gmail/service";
import type { SendAsAddress } from "@/features/mail/types";

const addresses = z.array(emailSchema);
const id = z.string().min(1).max(512);
/** Message-ID style header values; line breaks are stripped again when written. */
const headerValue = z.string().max(4000);

const attachment = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("file"),
    filename: z.string().min(1).max(255),
    mimeType: z.string().max(255),
    data: z.instanceof(Uint8Array),
  }),
  z.object({
    kind: z.literal("gmail"),
    messageId: id,
    attachmentId: z.string().min(1).max(4096),
    filename: z.string().min(1).max(255),
    mimeType: z.string().max(255),
    size: z.number().int().nonnegative(),
  }),
]);

/** What the renderer may send for a message; shared by sending and drafts. */
export const composeSchema = z.object({
  to: addresses,
  cc: addresses,
  bcc: addresses,
  subject: z.string().max(998),
  text: z.string(),
  html: z.string().optional(),
  from: emailSchema.optional(),
  attachments: z.array(attachment).max(100).optional(),
  threadId: id.optional(),
  inReplyTo: headerValue.optional(),
  references: headerValue.optional(),
  draftId: id.optional(),
  autoForwarded: z.boolean().optional(),
}) satisfies z.ZodType<SendMessageInput>;

/**
 * A draft ready to edit. Its attachments are downloaded: each save replaces
 * the draft's message, so references to the old one would stop working.
 */
export async function openDraft(
  gmail: gmail_v1.Gmail,
  messageId: string,
): Promise<DraftContent> {
  const found = await findDraft(gmail, messageId);
  if (!found) throw new InvalidRequestError("Draft not found");
  const message = toMailMessage(found.message);
  await resolveGmailInlineImages(gmail, message, found.message);
  const fields = toDraftFields(found.message);
  const attachments: FileAttachment[] = [];
  for (const attachment of message.attachments) {
    attachments.push({
      kind: "file",
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      data: await getAttachmentData(gmail, message.id, attachment.attachmentId),
    });
  }
  return {
    draftId: found.draftId,
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: fields.bcc,
    subject: fields.subject,
    html: message.html,
    text: message.text,
    attachments,
    threadId: fields.threadId,
    inReplyTo: fields.inReplyTo,
    references: message.references || undefined,
  };
}

/** Total attachment size, counting Gmail attachments by their reported size. */
export function attachmentBytes(attachments: SendMessageInput["attachments"]) {
  return (attachments ?? []).reduce(
    (total, item) => total + (item.kind === "file" ? item.data.byteLength : item.size),
    0,
  );
}

/** `html` without the app's quote marker (`QUOTE_MARK`), which must not leave the app. */
export function stripQuoteMark(html: string) {
  return html.replace(new RegExp(String.raw`\s${QUOTE_MARK}(?:=(?:""|''))?(?=[\s/>])`, "gi"), "");
}

const IMAGE_EXTENSION: Record<string, string> = {
  png: "png",
  jpeg: "jpg",
  jpg: "jpg",
  gif: "gif",
  webp: "webp",
  bmp: "bmp",
  avif: "avif",
};

const IMG_TAG = /<img\b[^>]*>/gi;
const DATA_IMG_SRC =
  /(\bsrc\s*=\s*)(["'])data:image\/(png|jpeg|jpg|gif|webp|bmp|avif);base64,([A-Za-z0-9+/=\s]+)\2/i;

/**
 * Turns `<img src="data:image/...;base64,...">` tags into `cid:` references and
 * inline MIME image parts, so mail programs (Gmail, Outlook, Naver, etc.) show
 * pasted images instead of stripping `data:` URIs.
 */
export function extractInlineImages(html: string): {
  html: string;
  inlineImages: OutgoingInlineImage[];
} {
  if (!html.includes("data:image/") && !html.toLowerCase().includes("data:image/")) {
    return { html, inlineImages: [] };
  }
  const inlineImages: OutgoingInlineImage[] = [];
  const seen = new Map<string, string>();

  const rewritten = html.replace(IMG_TAG, (tag) =>
    tag.replace(
      DATA_IMG_SRC,
      (_match, prefix: string, quote: string, rawSubtype: string, rawBase64: string) => {
        const lower = rawSubtype.toLowerCase();
        const mimeType = `image/${lower === "jpg" ? "jpeg" : lower}`;
        const cleanBase64 = rawBase64.replace(/\s+/g, "");
        const key = `${mimeType}:${cleanBase64}`;
        let cid = seen.get(key);
        if (!cid) {
          cid = `${randomUUID()}@mailclient`;
          seen.set(key, cid);
          inlineImages.push({
            cid,
            filename: `image-${inlineImages.length + 1}.${IMAGE_EXTENSION[lower] ?? "png"}`,
            mimeType,
            data: Buffer.from(cleanBase64, "base64"),
          });
        }
        return `${prefix}${quote}cid:${cid}${quote}`;
      },
    ),
  );

  return { html: rewritten, inlineImages };
}

/** What building a message needs from the account it is sent from. */
export type OutgoingSource = {
  listSendAs: () => Promise<SendAsAddress[]>;
  /** The bytes of an attachment of an existing message (e.g. when forwarding). */
  getAttachmentData: (messageId: string, attachmentId: string) => Promise<Buffer>;
};

/**
 * Turns the renderer's request into a message ready to send: the From header
 * of a verified send-as address, and every attachment as bytes.
 */
export async function buildOutgoing(
  source: OutgoingSource,
  accountEmail: string,
  input: SendMessageInput,
): Promise<OutgoingMessage & { threadId?: string }> {
  if (attachmentBytes(input.attachments) > MAX_ATTACHMENT_BYTES) {
    throw new InvalidRequestError("Attachments exceed the size limit");
  }

  // Checked against the account every time: only its verified addresses may be used.
  const senders = await source.listSendAs();
  const sender = input.from
    ? senders.find((alias) => alias.email === input.from?.toLowerCase())
    : (senders.find((alias) => alias.isDefault) ??
      senders.find((alias) => alias.isPrimary));
  if (input.from && !sender) {
    throw new InvalidRequestError("From address is not a verified send-as address");
  }

  const attachments: OutgoingAttachment[] = [];
  for (const item of input.attachments ?? []) {
    attachments.push({
      filename: item.filename,
      mimeType: item.mimeType,
      data:
        item.kind === "file"
          ? item.data
          : await source.getAttachmentData(item.messageId, item.attachmentId),
    });
  }
  const extracted =
    input.html === undefined
      ? undefined
      : extractInlineImages(stripQuoteMark(input.html));
  const inlineImages = extracted?.inlineImages ?? [];

  // The real size of downloaded attachments plus inline images.
  const total =
    attachments.reduce((sum, item) => sum + item.data.byteLength, 0) +
    inlineImages.reduce((sum, item) => sum + item.data.byteLength, 0);
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new InvalidRequestError("Attachments exceed the size limit");
  }

  return {
    from: sender ? formatMailbox(sender.name, sender.email) : accountEmail,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    text: input.text,
    html: extracted?.html,
    inReplyTo: input.inReplyTo,
    references: input.references,
    attachments,
    ...(inlineImages.length ? { inlineImages } : {}),
    ...(input.autoForwarded ? { autoForwarded: true } : {}),
    threadId: input.threadId,
  };
}
