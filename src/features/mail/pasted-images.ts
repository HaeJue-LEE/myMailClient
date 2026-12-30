/**
 * Helpers for pasting clipboard images into the compose editor and sizing
 * inline `data:image/...` payloads.
 */

/** Raster image types accepted from the clipboard (SVG is excluded). */
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
]);

const DATA_IMAGE_HEADER =
  /^data:image\/(png|jpeg|jpg|gif|webp|bmp|avif);base64$/i;

const DATA_IMAGE_URL =
  /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

/** Normalizes `image/jpg` to `image/jpeg` and strips MIME parameters. */
export function normalizeImageType(mimeType: string) {
  const base = mimeType.toLowerCase().split(";")[0].trim();
  return base === "image/jpg" ? "image/jpeg" : base;
}

export function isAllowedImageType(mimeType: string) {
  return ALLOWED_IMAGE_TYPES.has(normalizeImageType(mimeType));
}

/**
 * Extracts allowed raster image files from a clipboard DataTransfer.
 * Checks `items` first (the standard clipboard API) and falls back to `files`.
 */
export function clipboardImages(
  data: Pick<DataTransfer, "items" | "files"> | null | undefined,
): File[] {
  if (!data) return [];
  const images: File[] = [];
  if (data.items?.length) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file" || !isAllowedImageType(item.type)) continue;
      const file = item.getAsFile();
      if (file) images.push(file);
    }
    if (images.length > 0) return images;
  }
  if (data.files?.length) {
    for (const file of Array.from(data.files)) {
      if (isAllowedImageType(file.type)) images.push(file);
    }
  }
  return images;
}

/** True when `html` contains visible non-whitespace text (not just tags/styles/images). */
function htmlHasVisibleText(html: string): boolean {
  if (!html.trim()) return false;
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const node of doc.body.querySelectorAll("style, script, title")) {
      node.remove();
    }
    return (doc.body.textContent ?? "").trim().length > 0;
  }
  const stripped = html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]*>/g, " ");
  return stripped.trim().length > 0;
}

/**
 * True when a paste event should insert the clipboard image files instead of
 * its HTML/plain-text representation.
 *
 * - Screenshots, image editors, and copied image files have no HTML -> paste images.
 * - Browser "Copy Image" or Office image copies include an `<img>`-only HTML
 *   snippet with no visible text -> paste the clipboard image bytes so local,
 *   blob, or auth-gated URLs still work in email.
 * - Spreadsheet/document selections (e.g. Excel cells) include both a bitmap
 *   snapshot and real HTML text/tables -> keep the HTML paste.
 */
export function shouldPasteImages(images: readonly File[], html: string): boolean {
  if (images.length === 0) return false;
  return !htmlHasVisibleText(html);
}

/** Reads an image File into a normalized `data:image/...;base64,...` URI. */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read clipboard image"));
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Clipboard image did not produce a data URL"));
        return;
      }
      const normalized = reader.result.replace(/^data:image\/jpg;/i, "data:image/jpeg;");
      if (!DATA_IMAGE_URL.test(normalized)) {
        reject(new Error("Unsupported clipboard image format"));
        return;
      }
      resolve(normalized);
    };
    reader.readAsDataURL(file);
  });
}

/** Builds editor HTML for one or more validated image data URLs. */
export function pastedImageHtml(dataUrls: readonly string[]) {
  return dataUrls
    .filter((url) => DATA_IMAGE_URL.test(url))
    .map(
      (url) =>
        `<img src="${url}" alt="" style="max-width:100%;height:auto">`,
    )
    .join("<br>");
}

/** Decoded byte size of a single `data:image/...;base64,...` URI; 0 for anything else. */
export function dataUrlImageBytes(src: string): number {
  const comma = src.indexOf(",");
  if (comma < 0 || comma > 64) return 0;
  const header = src.slice(0, comma);
  if (!DATA_IMAGE_HEADER.test(header)) return 0;
  const payloadLength = src.length - comma - 1;
  if (payloadLength <= 0) return 0;
  let padding = 0;
  if (src.endsWith("==")) padding = 2;
  else if (src.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((payloadLength * 3) / 4) - padding);
}

/** Total decoded byte size of inline `data:image/...` images in an editor element. */
export function editorInlineImageBytes(root: HTMLElement | null): number {
  if (!root) return 0;
  let total = 0;
  for (const img of root.querySelectorAll("img")) {
    total += dataUrlImageBytes(img.getAttribute("src") ?? "");
  }
  return total;
}

const IMG_DATA_SRC =
  /\bsrc\s*=\s*(["'])(data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,[^"']+)\1/gi;

/** Total decoded byte size of inline `data:image/...` images in an HTML string. */
export function inlineImageBytes(html: string | undefined): number {
  if (!html) return 0;
  let total = 0;
  for (const match of html.matchAll(IMG_DATA_SRC)) {
    total += dataUrlImageBytes(match[2]);
  }
  return total;
}

/** True when `html` contains at least one `<img>` element. */
export function hasInlineImages(html: string | undefined): boolean {
  return /<img\b/i.test(html ?? "");
}
