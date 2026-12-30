import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "@/features/mail/bridge";
import { buildOutgoing, extractInlineImages } from "./compose";
import { InvalidRequestError } from "./errors";

describe("extractInlineImages", () => {
  it("converts pasted data:image tags into cid references and inline image parts", () => {
    const pngBytes = Buffer.from([137, 80, 78, 71]);
    const jpgBytes = Buffer.from([255, 216, 255]);
    const pngUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;
    const jpgUrl = `data:image/jpg;base64,${jpgBytes.toString("base64")}`;
    const html =
      `<p>hi</p><img src="${pngUrl}" alt="" style="max-width:100%">` +
      `<img src='${jpgUrl}'><img src="${pngUrl}">`;

    const result = extractInlineImages(html);
    // Identical pasted images share a single Content-ID.
    expect(result.inlineImages).toHaveLength(2);
    expect(result.inlineImages[0]).toMatchObject({
      filename: "image-1.png",
      mimeType: "image/png",
    });
    expect(Buffer.from(result.inlineImages[0].data)).toEqual(pngBytes);
    expect(result.inlineImages[1]).toMatchObject({
      filename: "image-2.jpg",
      mimeType: "image/jpeg",
    });
    expect(Buffer.from(result.inlineImages[1].data)).toEqual(jpgBytes);

    expect(result.html).toContain(`src="cid:${result.inlineImages[0].cid}"`);
    expect(result.html).toContain(`src='cid:${result.inlineImages[1].cid}'`);
    expect(result.html).not.toContain("data:image/");
  });

  it("leaves non-image, svg, and external URLs untouched", () => {
    const html =
      '<img src="https://example.com/a.png"><img src="data:image/svg+xml;base64,PHN2Zz4=">';
    const result = extractInlineImages(html);
    expect(result.inlineImages).toEqual([]);
    expect(result.html).toBe(html);
  });
});

describe("buildOutgoing inline image limits", () => {
  const source = {
    listSendAs: async () => [
      { email: "me@example.com", name: "Me", isDefault: true, isPrimary: true, signature: "" },
    ],
    getAttachmentData: async () => Buffer.alloc(0),
  };

  it("rejects messages whose attachments plus inline images exceed MAX_ATTACHMENT_BYTES", async () => {
    const halfPlus = new Uint8Array(Math.floor(MAX_ATTACHMENT_BYTES / 2) + 1024);
    const inlineUrl = `data:image/png;base64,${Buffer.from(halfPlus).toString("base64")}`;

    await expect(
      buildOutgoing(source, "me@example.com", {
        to: ["you@example.com"],
        cc: [],
        bcc: [],
        subject: "big",
        text: "",
        html: `<img src="${inlineUrl}">`,
        attachments: [
          { kind: "file", filename: "a.bin", mimeType: "application/octet-stream", data: halfPlus },
        ],
      }),
    ).rejects.toThrow(InvalidRequestError);
  });
});
