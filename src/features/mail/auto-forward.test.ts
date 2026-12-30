import { describe, expect, it } from "vitest";
import {
  AUTO_FORWARD_MARKER,
  type AutoForwardRule,
  buildAutoForwardMessage,
  couldSummaryMatchRule,
  htmlToPlainText,
  isAutoForwardedMessage,
  matchesRule,
  ruleCriteriaSummary,
  validateForwardTargets,
} from "@/features/mail/auto-forward";
import { MAX_ATTACHMENT_BYTES } from "@/features/mail/bridge";
import type { MailMessage, ThreadSummary } from "@/features/mail/types";

const baseMessage = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  id: "m-1",
  messageIdHeader: "<m-1@sender.com>",
  from: '"김담당" <kim@partner.co.kr>',
  to: "me@company.com",
  cc: "team@company.com",
  replyTo: "",
  references: "",
  subject: "[견적서] 12월 발주 안내",
  date: Date.UTC(2026, 11, 30, 2, 0, 0),
  html: "<p>첨부한 <b>세금계산서</b> 확인 부탁드립니다.</p>",
  text: "첨부한 세금계산서 확인 부탁드립니다.",
  attachments: [
    { attachmentId: "att-1", filename: "invoice.pdf", mimeType: "application/pdf", size: 4096 },
  ],
  unread: true,
  isDraft: false,
  ...overrides,
});

const baseRule = (overrides: Partial<AutoForwardRule> = {}): AutoForwardRule => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "회계 전달",
  sourceAccountId: "acc-1",
  sourceAccountEmail: "me@company.com",
  forwardTo: ["accounting@company.com"],
  criteria: {},
  includeAttachments: true,
  afterForward: "keep",
  enabled: true,
  createdAt: Date.UTC(2026, 11, 30, 1, 0, 0),
  updatedAt: Date.UTC(2026, 11, 30, 1, 0, 0),
  ...overrides,
});

describe("matchesRule", () => {
  it("matches AND across fields and OR within comma-separated terms", () => {
    const rule = baseRule({
      criteria: {
        from: "other.com, @partner.co.kr",
        to: "team@company.com",
        subject: "청구서, 견적서",
        body: "세금계산서",
        hasAttachment: true,
      },
    });
    expect(matchesRule(baseMessage(), rule)).toBe(true);
    expect(matchesRule(baseMessage({ attachments: [] }), rule)).toBe(false);
    expect(matchesRule(baseMessage({ from: "stranger@other.org" }), rule)).toBe(false);
  });

  it("matches HTML-only bodies and rejects messages containing excluded words", () => {
    const rule = baseRule({
      criteria: { body: "세금계산서", exclude: "광고, 뉴스레터" },
    });
    expect(
      matchesRule(
        baseMessage({ text: null, html: "<div><style>.x{color:red}</style><p>세금계산서</p></div>" }),
        rule,
      ),
    ).toBe(true);
    expect(
      matchesRule(baseMessage({ subject: "[광고] 세금계산서 안내" }), rule),
    ).toBe(false);
  });

  it("matches every incoming message when all filter criteria are blank", () => {
    expect(matchesRule(baseMessage(), baseRule({ criteria: {} }))).toBe(true);
    expect(ruleCriteriaSummary({})).toBe("모든 수신 메일");
  });
});

describe("couldSummaryMatchRule", () => {
  const summary = (overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
    id: "t-1",
    subject: "[견적서] 안내",
    from: "김담당",
    fromAddress: "kim@partner.co.kr",
    snippet: "첨부 확인",
    date: Date.UTC(2026, 11, 30, 2, 0, 0),
    unread: true,
    messageCount: 1,
    hasAttachment: true,
    ...overrides,
  });

  it("short-circuits impossible single-message threads without skipping multi-message threads", () => {
    const rule = baseRule({ criteria: { from: "boss@company.com", hasAttachment: true } });
    expect(couldSummaryMatchRule(summary(), rule)).toBe(false);
    expect(couldSummaryMatchRule(summary({ messageCount: 2 }), rule)).toBe(true);
    expect(couldSummaryMatchRule(summary({ messageCount: 2, hasAttachment: false }), rule)).toBe(
      false,
    );
  });
});

describe("buildAutoForwardMessage and loop guards", () => {
  it("builds a forwarded message with loop-prevention flag and attachments", () => {
    const outgoing = buildAutoForwardMessage(baseMessage(), baseRule());
    expect(outgoing.to).toEqual(["accounting@company.com"]);
    expect(outgoing.subject).toBe("Fwd: [견적서] 12월 발주 안내");
    expect(outgoing.autoForwarded).toBe(true);
    expect(outgoing.text).toContain(AUTO_FORWARD_MARKER);
    expect(outgoing.html).toContain(AUTO_FORWARD_MARKER);
    expect(outgoing.attachments).toHaveLength(1);
    expect(outgoing.attachments?.[0]).toMatchObject({
      kind: "gmail",
      messageId: "m-1",
      attachmentId: "att-1",
    });
  });

  it("omits attachments when includeAttachments is false or when attachments exceed the limit", () => {
    const noAttach = buildAutoForwardMessage(
      baseMessage(),
      baseRule({ includeAttachments: false }),
    );
    expect(noAttach.attachments).toEqual([]);

    const huge = buildAutoForwardMessage(
      baseMessage({
        attachments: [
          {
            attachmentId: "big",
            filename: "video.zip",
            mimeType: "application/zip",
            size: MAX_ATTACHMENT_BYTES + 1,
          },
        ],
      }),
      baseRule({ includeAttachments: true }),
    );
    expect(huge.attachments).toEqual([]);
    expect(huge.text).toContain("20 MB");
  });

  it("detects auto-forwarded messages via header or body marker", () => {
    expect(isAutoForwardedMessage(baseMessage({ autoForwarded: true }))).toBe(true);
    expect(isAutoForwardedMessage(baseMessage({ text: `${AUTO_FORWARD_MARKER}\nhello` }))).toBe(
      true,
    );
    expect(isAutoForwardedMessage(baseMessage())).toBe(false);
  });
});

describe("validateForwardTargets and htmlToPlainText", () => {
  it("separates valid, invalid, and self-targeted addresses", () => {
    expect(
      validateForwardTargets("me@company.com, other@example.com, bad-email", "ME@company.com"),
    ).toEqual({
      valid: ["other@example.com"],
      invalid: ["bad-email"],
      selfTargeted: ["me@company.com"],
    });
  });

  it("strips styles, scripts, and tags from HTML", () => {
    expect(
      htmlToPlainText("<style>p{color:red}</style><script>x()</script><p>A &amp; B</p>"),
    ).toBe("A & B");
  });
});
