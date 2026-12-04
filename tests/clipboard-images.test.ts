import assert from "node:assert/strict";
import test from "node:test";
import {
  attachPasteImageListener,
  buildPastedImageFallbackName,
  collectClipboardImageFiles,
  resolvePasteEventTarget,
  resolveRasterImageMimeType,
  type ClipboardBlobFileLike,
  type PasteEventLike,
} from "../shared/clipboard-images";

function createMockEventTarget() {
  const listeners = new Set<(event: PasteEventLike<ClipboardBlobFileLike>) => void>();
  return {
    addEventListener(type: "paste", listener: (event: PasteEventLike<ClipboardBlobFileLike>) => void) {
      assert.equal(type, "paste");
      listeners.add(listener);
    },
    removeEventListener(
      type: "paste",
      listener: (event: PasteEventLike<ClipboardBlobFileLike>) => void,
    ) {
      assert.equal(type, "paste");
      listeners.delete(listener);
    },
    dispatchPaste(event: PasteEventLike<ClipboardBlobFileLike>) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

test("resolveRasterImageMimeType normalizes raster image MIMEs and falls back to filename extension", () => {
  assert.equal(resolveRasterImageMimeType({ mimeType: "image/png" }), "image/png");
  assert.equal(resolveRasterImageMimeType({ mimeType: "IMAGE/JPG; charset=binary" }), "image/jpeg");
  assert.equal(resolveRasterImageMimeType({ mimeType: "image/webp" }), "image/webp");
  assert.equal(resolveRasterImageMimeType({ mimeType: "image/heic" }), "image/heic");
  // Empty or generic MIME falls back to file extension (e.g. Finder file copy).
  assert.equal(resolveRasterImageMimeType({ mimeType: "", fileName: "shot.PNG" }), "image/png");
  assert.equal(
    resolveRasterImageMimeType({ mimeType: "application/octet-stream", fileName: "photo.jpeg" }),
    "image/jpeg",
  );
  // Non-raster / non-image types are rejected.
  assert.equal(resolveRasterImageMimeType({ mimeType: "image/svg+xml", fileName: "icon.svg" }), null);
  assert.equal(resolveRasterImageMimeType({ mimeType: "application/pdf", fileName: "doc.pdf" }), null);
  assert.equal(resolveRasterImageMimeType({ mimeType: "text/plain", fileName: "note.png" }), null);
});

test("collectClipboardImageFiles extracts from items, avoids duplicating files, and falls back to files", () => {
  const screenshot = { name: "", type: "image/png", size: 1024 };
  const finderJpg = { name: "diagram.jpg", type: "", size: 2048 };
  const pdfFile = { name: "spec.pdf", type: "application/pdf", size: 4096 };

  // When both `items` and `files` expose the same clipboard image, `items` wins with no duplicates.
  const fromItems = collectClipboardImageFiles({
    items: [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      { kind: "file", type: "image/png", getAsFile: () => screenshot },
      { kind: "file", type: "", getAsFile: () => finderJpg },
      { kind: "file", type: "application/pdf", getAsFile: () => pdfFile },
    ],
    files: [screenshot, finderJpg],
  });

  assert.equal(fromItems.length, 2);
  assert.deepEqual(fromItems[0], {
    file: screenshot,
    mimeType: "image/png",
    fallbackName: buildPastedImageFallbackName("image/png", 1),
  });
  assert.deepEqual(fromItems[1], {
    file: finderJpg,
    mimeType: "image/jpeg",
    fallbackName: buildPastedImageFallbackName("image/jpeg", 2),
  });

  // Fallback to `clipboardData.files` when `items` is empty or missing.
  const webpFile = { name: "preview.webp", type: "image/webp", size: 512 };
  const fromFiles = collectClipboardImageFiles({
    items: [],
    files: [pdfFile, webpFile],
  });
  assert.equal(fromFiles.length, 1);
  assert.deepEqual(fromFiles[0], {
    file: webpFile,
    mimeType: "image/webp",
    fallbackName: "pasted-image-1.webp",
  });
});

test("resolvePasteEventTarget supports both direct DOM nodes and getNativeRef() wrappers", () => {
  const domNode = createMockEventTarget();
  assert.equal(resolvePasteEventTarget(domNode), domNode);

  const wrapper = {
    getNativeRef: () => domNode,
  };
  assert.equal(resolvePasteEventTarget(wrapper), domNode);

  assert.equal(resolvePasteEventTarget(null), null);
  assert.equal(resolvePasteEventTarget({}), null);
});

test("attachPasteImageListener intercepts pasted images, leaves text paste untouched, and cleans up", async () => {
  const domNode = createMockEventTarget();
  const pastedBatches: Array<Array<{ fileName: string; mimeType: string }>> = [];
  let disabled = false;

  const detach = attachPasteImageListener<
    ClipboardBlobFileLike,
    { fileName: string; mimeType: string }
  >({
    target: { getNativeRef: () => domNode },
    isDisabled: () => disabled,
    readFile: async ({ file, mimeType, fallbackName }) => ({
      fileName: file.name || fallbackName,
      mimeType,
    }),
    onPasteImages: (files) => {
      pastedBatches.push(files);
    },
  });

  assert.equal(domNode.listenerCount, 1);

  // Plain text paste must NOT call preventDefault or trigger onPasteImages.
  let textPrevented = false;
  let textStopped = false;
  domNode.dispatchPaste({
    clipboardData: {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
    },
    preventDefault: () => {
      textPrevented = true;
    },
    stopPropagation: () => {
      textStopped = true;
    },
  });
  assert.equal(textPrevented, false);
  assert.equal(textStopped, false);
  assert.equal(pastedBatches.length, 0);

  // Image paste MUST preventDefault + stopPropagation and deliver resolved image payload.
  let imagePrevented = false;
  let imageStopped = false;
  domNode.dispatchPaste({
    clipboardData: {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => ({ name: "", type: "image/png", size: 800 }),
        },
      ],
    },
    preventDefault: () => {
      imagePrevented = true;
    },
    stopPropagation: () => {
      imageStopped = true;
    },
  });
  assert.equal(imagePrevented, true);
  assert.equal(imageStopped, true);

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(pastedBatches, [[{ fileName: "pasted-image-1.png", mimeType: "image/png" }]]);

  // Disabled state ignores image paste.
  disabled = true;
  let disabledPrevented = false;
  domNode.dispatchPaste({
    clipboardData: {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => ({ name: "ignored.png", type: "image/png", size: 800 }),
        },
      ],
    },
    preventDefault: () => {
      disabledPrevented = true;
    },
  });
  assert.equal(disabledPrevented, false);

  // Detach removes native listener and suppresses late async reads.
  disabled = false;
  let resolveSlowRead: ((value: { fileName: string; mimeType: string }) => void) | null = null;
  detach();
  assert.equal(domNode.listenerCount, 0);

  const detachSlow = attachPasteImageListener<
    ClipboardBlobFileLike,
    { fileName: string; mimeType: string }
  >({
    target: domNode,
    readFile: () =>
      new Promise((resolve) => {
        resolveSlowRead = resolve;
      }),
    onPasteImages: (files) => {
      pastedBatches.push(files);
    },
  });

  domNode.dispatchPaste({
    clipboardData: {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => ({ name: "late.png", type: "image/png", size: 800 }),
        },
      ],
    },
  });
  detachSlow();
  resolveSlowRead?.({ fileName: "late.png", mimeType: "image/png" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pastedBatches.length, 1);
});
