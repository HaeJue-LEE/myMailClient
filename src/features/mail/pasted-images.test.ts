// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "@/features/mail/bridge";
import { RichEditor, type RichEditorHandle } from "@/features/mail/components/rich-editor";
import { hasContent } from "@/features/mail/components/use-draft-autosave";
import {
  clipboardImages,
  dataUrlImageBytes,
  editorInlineImageBytes,
  fileToDataUrl,
  hasInlineImages,
  inlineImageBytes,
  isAllowedImageType,
  pastedImageHtml,
  shouldPasteImages,
} from "@/features/mail/pasted-images";
import { sanitizeForEditor } from "@/features/mail/sanitize";

function fakeItem(kind: string, type: string, file: File | null) {
  return {
    kind,
    type,
    getAsFile: () => file,
  } as unknown as DataTransferItem;
}

describe("clipboardImages", () => {
  it("extracts allowed raster image files from clipboard items and skips svg or non-images", () => {
    const png = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const svg = new File(["<svg></svg>"], "icon.svg", { type: "image/svg+xml" });
    const pdf = new File([new Uint8Array([4])], "doc.pdf", { type: "application/pdf" });

    const data = {
      items: [
        fakeItem("string", "text/plain", null),
        fakeItem("file", "image/svg+xml", svg),
        fakeItem("file", "image/png", png),
        fakeItem("file", "application/pdf", pdf),
      ] as unknown as DataTransferItemList,
      files: [] as unknown as FileList,
    };

    expect(clipboardImages(data)).toEqual([png]);
    expect(isAllowedImageType("image/jpg")).toBe(true);
    expect(isAllowedImageType("image/svg+xml")).toBe(false);
  });

  it("falls back to clipboard files when items is empty", () => {
    const jpeg = new File([new Uint8Array([9, 8])], "photo.jpg", { type: "image/jpeg" });
    const data = {
      items: [] as unknown as DataTransferItemList,
      files: [jpeg] as unknown as FileList,
    };
    expect(clipboardImages(data)).toEqual([jpeg]);
  });
});

describe("shouldPasteImages", () => {
  const png = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });

  it("returns true for screenshots and image-only HTML (such as browser Copy Image)", () => {
    expect(shouldPasteImages([png], "")).toBe(true);
    expect(
      shouldPasteImages(
        [png],
        '<meta charset="utf-8"><img src="https://example.com/a.png" alt="photo">',
      ),
    ).toBe(true);
    expect(
      shouldPasteImages([png], '<style>p{color:red}</style><img src="file:///C:/a.png">'),
    ).toBe(true);
  });

  it("returns false when HTML has visible text (such as Excel cells) or when no images exist", () => {
    expect(shouldPasteImages([png], "<table><tr><td>100</td></tr></table>")).toBe(false);
    expect(shouldPasteImages([png], "<p>안녕하세요</p><img src='a.png'>")).toBe(false);
    expect(shouldPasteImages([], "")).toBe(false);
  });
});

describe("fileToDataUrl and pastedImageHtml", () => {
  it("reads an image file as a data URL and builds editor markup that survives sanitizing", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const file = new File([bytes], "shot.png", { type: "image/png" });
    const url = await fileToDataUrl(file);
    expect(url).toBe(`data:image/png;base64,${Buffer.from(bytes).toString("base64")}`);

    const markup = pastedImageHtml([url]);
    expect(markup).toContain(`src="${url}"`);
    const sanitized = sanitizeForEditor(markup);
    const box = document.createElement("div");
    box.innerHTML = sanitized;
    const img = box.querySelector("img");
    expect(img?.getAttribute("src")).toBe(url);
    expect(img?.getAttribute("style")).toContain("max-width");
    expect(editorInlineImageBytes(box)).toBe(bytes.byteLength);
  });

  it("rejects disallowed formats and ignores invalid URLs in pastedImageHtml", async () => {
    const svg = new File(["<svg/>"], "x.svg", { type: "image/svg+xml" });
    await expect(fileToDataUrl(svg)).rejects.toThrow();
    expect(pastedImageHtml(["javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4="])).toBe("");
  });
});

describe("inline image sizing and draft content detection", () => {
  it("measures decoded bytes accurately across padding cases", () => {
    const three = `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`;
    const four = `data:image/jpeg;base64,${Buffer.from([1, 2, 3, 4]).toString("base64")}`;
    const five = `data:image/webp;base64,${Buffer.from([1, 2, 3, 4, 5]).toString("base64")}`;

    expect(dataUrlImageBytes(three)).toBe(3);
    expect(dataUrlImageBytes(four)).toBe(4);
    expect(dataUrlImageBytes(five)).toBe(5);
    expect(dataUrlImageBytes("https://example.com/a.png")).toBe(0);
    expect(dataUrlImageBytes("data:image/svg+xml;base64,PHN2Zz4=")).toBe(0);

    const html = `<p>hi</p><img src="${three}"><img src='${four}'>`;
    expect(inlineImageBytes(html)).toBe(7);
    expect(hasInlineImages(html)).toBe(true);
    expect(hasInlineImages("<p>text only</p>")).toBe(false);
  });

  it("treats an image-only body as draft content worth saving", () => {
    expect(
      hasContent({
        to: [],
        cc: [],
        bcc: [],
        subject: "",
        text: "",
        html: '<div dir="ltr"><img src="data:image/png;base64,AQID"></div>',
        attachments: [],
      }),
    ).toBe(true);
  });
});

describe("RichEditor clipboard image paste", () => {
  async function mountEditor(props: {
    onChange?: () => void;
    onImageError?: (message: string | null) => void;
  }) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const ref = createRef<RichEditorHandle>();
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(RichEditor, {
          ref,
          label: "내용",
          initialHtml: "<p>hello</p>",
          onChange: props.onChange,
          onImageError: props.onImageError,
        }),
      );
    });
    return {
      ref,
      textbox: host.querySelector('[role="textbox"]') as HTMLDivElement,
      unmount: async () => {
        await act(async () => root.unmount());
        host.remove();
      },
    };
  }

  function dispatchPaste(
    target: HTMLElement,
    payload: { html?: string; text?: string; files?: File[] },
  ) {
    const files = payload.files ?? [];
    const items = files.map((file) => fakeItem("file", file.type, file));
    const event = new Event("paste", { bubbles: true, cancelable: true }) as unknown as Event & {
      clipboardData: Partial<DataTransfer>;
    };
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) =>
          type === "text/html" ? (payload.html ?? "") : type === "text/plain" ? (payload.text ?? "") : "",
        items,
        files,
      },
    });
    target.dispatchEvent(event);
  }

  it("inserts a pasted clipboard image into the editor and notifies onChange", async () => {
    const onChange = vi.fn();
    const onImageError = vi.fn();
    const mounted = await mountEditor({ onChange, onImageError });
    try {
      const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const png = new File([bytes], "screenshot.png", { type: "image/png" });

      await act(async () => {
        dispatchPaste(mounted.textbox, { files: [png] });
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const img = mounted.textbox.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(
        `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
      );
      expect(onChange).toHaveBeenCalled();
      expect(onImageError).toHaveBeenLastCalledWith(null);
    } finally {
      await mounted.unmount();
    }
  });

  it("reports an error and skips inserting when pasted images exceed the size limit", async () => {
    const onChange = vi.fn();
    const onImageError = vi.fn();
    const mounted = await mountEditor({ onChange, onImageError });
    try {
      const huge = new File([new Uint8Array([1])], "huge.png", { type: "image/png" });
      Object.defineProperty(huge, "size", { value: MAX_ATTACHMENT_BYTES + 1 });

      await act(async () => {
        dispatchPaste(mounted.textbox, { files: [huge] });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      expect(mounted.textbox.querySelector("img")).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
      expect(onImageError).toHaveBeenLastCalledWith(expect.stringContaining("이미지가 너무 큽니다"));
    } finally {
      await mounted.unmount();
    }
  });
});
