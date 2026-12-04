const RASTER_IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

const RASTER_IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
  "image/tiff": "tiff",
};

const VALID_RASTER_IMAGE_MIMES = new Set(Object.values(RASTER_IMAGE_MIME_BY_EXT));

export interface ClipboardBlobFileLike {
  readonly name?: string;
  readonly type?: string;
  readonly size?: number;
}

export interface ClipboardDataItemLike<TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike> {
  readonly kind?: string;
  readonly type?: string;
  getAsFile?: () => TFile | null;
}

export interface ClipboardDataLike<TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike> {
  readonly items?: ArrayLike<ClipboardDataItemLike<TFile> | undefined> | null;
  readonly files?: ArrayLike<TFile | undefined> | null;
}

export interface PasteEventLike<TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike> {
  readonly clipboardData?: ClipboardDataLike<TFile> | null;
  readonly defaultPrevented?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface PasteEventTargetLike<TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike> {
  addEventListener(type: "paste", listener: (event: PasteEventLike<TFile>) => void): void;
  removeEventListener(type: "paste", listener: (event: PasteEventLike<TFile>) => void): void;
}

export interface ExtractedClipboardImage<
  TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike,
> {
  file: TFile;
  mimeType: string;
  fallbackName: string;
}

function getLowerExtension(fileName: string | null | undefined): string {
  if (!fileName) return "";
  const stripped = fileName.split("#", 1)[0]?.split("?", 1)[0] ?? fileName;
  const dot = stripped.lastIndexOf(".");
  if (dot < 0) return "";
  return stripped.slice(dot).toLowerCase();
}

/**
 * Resolves a canonical raster image MIME type (matching Paseo's `resolveRasterImageMimeType`).
 * Falls back to filename extension when the OS/clipboard reports an empty or generic MIME type.
 */
export function resolveRasterImageMimeType(input: {
  mimeType?: string | null;
  fileName?: string | null;
}): string | null {
  const rawMime = input.mimeType?.trim();
  if (rawMime) {
    const baseMime = rawMime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (baseMime === "image/jpg") return "image/jpeg";
    if (VALID_RASTER_IMAGE_MIMES.has(baseMime)) return baseMime;
    // Generic binary MIME from OS file clipboard items can still identify an image by extension.
    if (baseMime && baseMime !== "application/octet-stream") {
      return null;
    }
  }
  const ext = getLowerExtension(input.fileName);
  return ext ? (RASTER_IMAGE_MIME_BY_EXT[ext] ?? null) : null;
}

export function buildPastedImageFallbackName(mimeType: string, index: number): string {
  const ext = RASTER_IMAGE_EXT_BY_MIME[mimeType] ?? "png";
  return `pasted-image-${index}.${ext}`;
}

/**
 * Extracts raster image files from a browser/Electron `ClipboardEvent.clipboardData` payload.
 * Prefers `clipboardData.items` and falls back to `clipboardData.files` when `items` yields none
 * (avoiding duplicates when the browser exposes the same pasted image in both collections).
 */
export function collectClipboardImageFiles<
  TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike,
>(clipboardData: ClipboardDataLike<TFile> | null | undefined): ExtractedClipboardImage<TFile>[] {
  if (!clipboardData) return [];

  const fromItems: ExtractedClipboardImage<TFile>[] = [];
  const items = clipboardData.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile?.();
      if (!file) continue;
      const mimeType =
        resolveRasterImageMimeType({ mimeType: item.type, fileName: file.name }) ??
        resolveRasterImageMimeType({ mimeType: file.type, fileName: file.name });
      if (!mimeType) continue;
      fromItems.push({
        file,
        mimeType,
        fallbackName: buildPastedImageFallbackName(mimeType, fromItems.length + 1),
      });
    }
  }

  if (fromItems.length > 0) {
    return fromItems;
  }

  const fromFiles: ExtractedClipboardImage<TFile>[] = [];
  const files = clipboardData.files;
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file) continue;
      const mimeType = resolveRasterImageMimeType({
        mimeType: file.type,
        fileName: file.name,
      });
      if (!mimeType) continue;
      fromFiles.push({
        file,
        mimeType,
        fallbackName: buildPastedImageFallbackName(mimeType, fromFiles.length + 1),
      });
    }
  }

  return fromFiles;
}

/**
 * Unwraps a React Native Web / Paseo input ref (either a DOM element directly or a wrapper
 * exposing `getNativeRef()`) into a `paste` EventTarget if supported.
 */
export function resolvePasteEventTarget<
  TFile extends ClipboardBlobFileLike = ClipboardBlobFileLike,
>(node: unknown): PasteEventTargetLike<TFile> | null {
  if (!node || typeof node !== "object") return null;
  const candidate =
    typeof (node as { getNativeRef?: unknown }).getNativeRef === "function"
      ? (node as { getNativeRef: () => unknown }).getNativeRef()
      : node;
  if (!candidate || typeof candidate !== "object") return null;
  const maybeTarget = candidate as Partial<PasteEventTargetLike<TFile>>;
  if (
    typeof maybeTarget.addEventListener === "function" &&
    typeof maybeTarget.removeEventListener === "function"
  ) {
    return maybeTarget as PasteEventTargetLike<TFile>;
  }
  return null;
}

/**
 * Attaches a native DOM `paste` listener directly to the composer input element.
 * React Native Web's `TextInput` strips `onPaste` via `pickProps`, so a native DOM listener
 * (matching Paseo's own `MessageInput`) is required for clipboard image pasting.
 */
export function attachPasteImageListener<
  TFile extends ClipboardBlobFileLike,
  TResolved,
>(input: {
  target: unknown;
  isDisabled?: () => boolean;
  readFile: (entry: ExtractedClipboardImage<TFile>) => Promise<TResolved | null>;
  onPasteImages: (files: TResolved[]) => void;
  onError?: (error: unknown) => void;
}): () => void {
  const domTarget = resolvePasteEventTarget<TFile>(input.target);
  if (!domTarget) return () => {};

  let disposed = false;

  const handlePaste = (event: PasteEventLike<TFile>) => {
    if (disposed || event.defaultPrevented || input.isDisabled?.()) return;
    const extracted = collectClipboardImageFiles(event.clipboardData);
    if (extracted.length === 0) return;

    event.preventDefault?.();
    event.stopPropagation?.();

    const slots: Array<TResolved | null> = new Array(extracted.length).fill(null);
    let firstError: unknown = null;
    void Promise.all(
      extracted.map((entry, idx) =>
        input
          .readFile(entry)
          .then((resolved) => {
            slots[idx] = resolved;
          })
          .catch((error) => {
            if (firstError === null) firstError = error;
          }),
      ),
    ).then(() => {
      if (disposed) return;
      const valid = slots.filter((item): item is TResolved => item !== null);
      if (valid.length > 0) {
        input.onPasteImages(valid);
      } else if (firstError !== null) {
        input.onError?.(firstError);
      }
    });
  };

  domTarget.addEventListener("paste", handlePaste);
  return () => {
    disposed = true;
    domTarget.removeEventListener("paste", handlePaste);
  };
}
