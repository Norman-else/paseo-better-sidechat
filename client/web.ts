import { useEffect, useRef, useState } from "react";
import { Platform, type TextStyle, type ViewStyle } from "react-native";
import {
  DEFAULT_WEB_MONO_FONT,
  parseHostAppearanceSettings,
  sameHostAppearance,
  type HostAppearanceSettings,
  type SendShortcutMode,
} from "../shared/appearance";
import { attachPasteImageListener } from "../shared/clipboard-images";
import {
  formatGhostPromptPreview,
  resolveGhostTextKeyAction,
} from "../shared/ghost-text";

// Strictly isolated browser/Electron bridge so `tsconfig.json` stays pure `ES2023` (no DOM lib).
type DomElement = {
  nodeType: number;
  parentElement: DomElement | null;
  closest(selector: string): DomElement | null;
  dataset: Record<string, string | undefined>;
  querySelector?(selector: string): DomElement | null;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  addEventListener?(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  removeEventListener?(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  appendChild?(child: DomElement): void;
  removeChild?(child: DomElement): void;
  remove?(): void;
  style?: Record<string, string>;
  textContent?: string | null;
  value?: string;
  offsetTop?: number;
  offsetLeft?: number;
  clientWidth?: number;
  clientHeight?: number;
};

type DomEvent = {
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: DomElement | null;
  preventDefault?(): void;
  stopPropagation?(): void;
};

declare const window:
  | {
      localStorage: {
        getItem(key: string): string | null;
        setItem?(key: string, value: string): void;
      };
      addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
      removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
      getComputedStyle?(el: object): Record<string, string>;
      getSelection(): {
        isCollapsed: boolean;
        toString(): string;
        anchorNode: { nodeType: number; parentElement: DomElement | null } | null;
      } | null;
    }
  | undefined;

type WebMirrorTextareaElement = {
  rows: number;
  readOnly: boolean;
  value: string;
  scrollHeight: number;
  style: Record<string, string>;
  setAttribute(name: string, value: string): void;
  remove?(): void;
};

declare const document:
  | {
      documentElement: object;
      head?: DomElement;
      body?: {
        appendChild(el: WebFileInputElement | WebMirrorTextareaElement | DomElement): void;
        removeChild(el: WebFileInputElement | WebMirrorTextareaElement | DomElement): void;
      };
      getElementById?(id: string): DomElement | null;
      createElement(tag: "input"): WebFileInputElement;
      createElement(tag: "textarea"): WebMirrorTextareaElement;
      createElement(tag: "div" | "span" | "style"): DomElement;
      createElement(tag: string): WebFileInputElement;
    }
  | undefined;

declare const ResizeObserver:
  | (new (callback: () => void) => {
      observe(target: object): void;
      disconnect(): void;
    })
  | undefined;

type WebBlobFile = {
  name: string;
  type: string;
  size: number;
};

type WebFileList = {
  length: number;
  [index: number]: WebBlobFile | undefined;
};

type WebFileInputElement = {
  type: string;
  accept: string;
  multiple: boolean;
  style: Record<string, string>;
  files: WebFileList | null;
  onchange: (() => void) | null;
  oncancel?: (() => void) | null;
  click(): void;
  remove?(): void;
};

declare const FileReader:
  | (new () => {
      result: string | ArrayBuffer | null;
      onload: (() => void) | null;
      onerror: (() => void) | null;
      readAsDataURL(file: WebBlobFile): void;
    })
  | undefined;

export interface PickedWebFile {
  fileName: string;
  mimeType: string;
  size: number;
  dataBase64: string;
}

declare const MutationObserver:
  | (new (callback: () => void) => {
      observe(target: object, options: { attributes: boolean; attributeFilter: string[] }): void;
      disconnect(): void;
    })
  | undefined;

export const stableScrollbarStyle: ViewStyle | undefined =
  Platform.OS === "web" ? ({ scrollbarGutter: "stable" } as unknown as ViewStyle) : undefined;

export const noOutlineInputStyle =
  Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as Record<string, unknown>) : {};

export const pointerCursorStyle: ViewStyle | undefined =
  Platform.OS === "web" ? ({ cursor: "pointer" } as unknown as ViewStyle) : undefined;

/** Opts code blocks out of Paseo's global `:not([data-pmono])` UI font override. */
export const codeScopeProps: Record<string, unknown> =
  Platform.OS === "web" ? { dataSet: { pmono: "true" } } : {};

export function panelScopeProps(scopeId: string): Record<string, unknown> {
  return Platform.OS === "web" ? { dataSet: { sidechatPanelScope: scopeId } } : {};
}

export function popoverScopeProps(scopeId: string): Record<string, unknown> {
  return Platform.OS === "web" ? { dataSet: { sidechatPopoverScope: scopeId } } : {};
}

function defaultMonoForPlatform(): string {
  if (Platform.OS === "ios") return "ui-monospace";
  if (Platform.OS === "android") return "monospace";
  return DEFAULT_WEB_MONO_FONT;
}

export function readHostAppearance(): HostAppearanceSettings {
  const native = Platform.OS !== "web";
  const fallbackMonoFont = defaultMonoForPlatform();
  if (native || typeof window === "undefined") {
    return parseHostAppearanceSettings(null, { native, fallbackMonoFont });
  }
  try {
    const raw =
      window.localStorage.getItem("@paseo:app-settings") ??
      window.localStorage.getItem("@paseo:settings");
    return parseHostAppearanceSettings(raw ? JSON.parse(raw) : null, {
      native: false,
      fallbackMonoFont,
    });
  } catch {
    return parseHostAppearanceSettings(null, { native: false, fallbackMonoFont });
  }
}

export function watchHostAppearance(
  onChange: (next: HostAppearanceSettings) => void,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  let current = readHostAppearance();
  const check = () => {
    const next = readHostAppearance();
    if (sameHostAppearance(current, next)) return;
    current = next;
    onChange(next);
  };
  window.addEventListener("storage", check);
  window.addEventListener("focus", check);
  const observer =
    typeof MutationObserver !== "undefined" ? new MutationObserver(check) : null;
  if (typeof document !== "undefined" && observer) {
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });
  }
  const interval = setInterval(check, 750);
  return () => {
    clearInterval(interval);
    observer?.disconnect();
    window.removeEventListener("storage", check);
    window.removeEventListener("focus", check);
  };
}

export function useHostAppearance(): HostAppearanceSettings {
  const [appearance, setAppearance] = useState<HostAppearanceSettings>(() =>
    readHostAppearance(),
  );
  useEffect(() => {
    setAppearance(readHostAppearance());
    return watchHostAppearance(setAppearance);
  }, []);
  return appearance;
}

export function watchPopoverDismiss(scopeId: string, close: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  const onOutside = (event: DomEvent) => {
    const match = event.target?.closest?.("[data-sidechat-popover-scope]");
    if (match?.dataset.sidechatPopoverScope !== scopeId) {
      close();
    }
  };
  const onKey = (event: DomEvent) => {
    if (event.key === "Escape") {
      event.preventDefault?.();
      event.stopPropagation?.();
      close();
    }
  };
  const entries = [
    ["pointerdown", onOutside, true],
    ["focusin", onOutside, true],
    ["keydown", onKey, true],
    ["resize", close, false],
    ["blur", close, false],
  ] as const;
  for (const [type, fn, capture] of entries) {
    window.addEventListener(type, fn, capture);
  }
  return () => {
    for (const [type, fn, capture] of entries) {
      window.removeEventListener(type, fn, capture);
    }
  };
}

export function watchEscapeKey(onEscape: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  const onKey = (ev: DomEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      onEscape();
    }
  };
  window.addEventListener("keydown", onKey, true);
  return () => {
    window.removeEventListener("keydown", onKey, true);
  };
}

/**
 * Watches text selections made OUTSIDE this Sidechat panel (e.g., in the main Claude chat or diff)
 * so the user can attach a highlighted snippet into Sidechat in one click.
 */
export function watchExternalSelection(
  panelScopeId: string,
  onSelected: (text: string | null) => void,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  const check = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const raw = sel.toString().trim();
    if (!raw || raw.length < 2) return;
    const node = sel.anchorNode;
    const el = (node?.nodeType === 1 ? (node as unknown as DomElement) : node?.parentElement) ?? null;
    const insideOwnPanel =
      el?.closest?.("[data-sidechat-panel-scope]")?.dataset.sidechatPanelScope === panelScopeId;
    if (insideOwnPanel) return;
    onSelected(raw.length > 2400 ? `${raw.slice(0, 2400)}…` : raw);
  };
  window.addEventListener("mouseup", check);
  return () => {
    window.removeEventListener("mouseup", check);
  };
}

/**
 * IME-safe Enter / Cmd+Enter key handler for React Native Web's multiline TextInput,
 * honoring Paseo's `sendShortcut` ("enter" vs "mod-enter").
 */
export interface AutocompleteKeyboardHandlers {
  isOpen: boolean;
  hasOptions: boolean;
  onMove(delta: -1 | 1): void;
  onConfirm(): void;
  onDismiss(): void;
}

export function composerWebKeyProps(
  sendShortcut: SendShortcutMode,
  onSubmit: () => void,
  autocomplete?: AutocompleteKeyboardHandlers,
  onAlternateSubmit?: () => void,
): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onKeyPress: (syntheticEvent: { nativeEvent?: DomEvent; preventDefault?: () => void }) => {
      const ev = syntheticEvent.nativeEvent;
      if (!ev || !ev.key) return;
      // Never intercept Chinese/Japanese/Korean IME composition!
      if (ev.isComposing || ev.keyCode === 229) return;

      if (autocomplete?.isOpen) {
        if (ev.key === "Escape") {
          ev.preventDefault?.();
          syntheticEvent.preventDefault?.();
          autocomplete.onDismiss();
          return;
        }
        if (autocomplete.hasOptions) {
          if (ev.key === "ArrowDown") {
            ev.preventDefault?.();
            syntheticEvent.preventDefault?.();
            autocomplete.onMove(1);
            return;
          }
          if (ev.key === "ArrowUp") {
            ev.preventDefault?.();
            syntheticEvent.preventDefault?.();
            autocomplete.onMove(-1);
            return;
          }
          if (
            ev.key === "Tab" ||
            (ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.metaKey && !ev.ctrlKey)
          ) {
            ev.preventDefault?.();
            syntheticEvent.preventDefault?.();
            autocomplete.onConfirm();
            return;
          }
        }
      }

      if (ev.key !== "Enter") return;
      if (sendShortcut === "mod-enter") {
        if (ev.metaKey || ev.ctrlKey) {
          ev.preventDefault?.();
          syntheticEvent.preventDefault?.();
          onSubmit();
        }
        return;
      }
      // `sendShortcut === "enter"`: Shift+Enter inserts newline; Cmd/Ctrl+Enter triggers
      // Paseo's alternate action (force-send when in Queue mode, or queue when in Steer/Interrupt).
      if (ev.shiftKey || ev.altKey) return;
      ev.preventDefault?.();
      syntheticEvent.preventDefault?.();
      if ((ev.metaKey || ev.ctrlKey) && onAlternateSubmit) {
        onAlternateSubmit();
      } else {
        onSubmit();
      }
    },
  };
}

function estimateBase64Bytes(dataBase64: string): number {
  const clean = dataBase64.replace(/=+$/, "");
  return Math.floor((clean.length * 3) / 4);
}

function readBlobFileAsBase64(
  file: WebBlobFile,
  fallbackMime: string,
  fallbackName?: string,
  preferredMimeType?: string,
): Promise<PickedWebFile> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === "undefined") {
      reject(new Error("FileReader is unavailable"));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read ${file.name || "file"}`));
    reader.onload = () => {
      const raw = typeof reader.result === "string" ? reader.result : "";
      const comma = raw.indexOf(",");
      const dataBase64 = comma >= 0 ? raw.slice(comma + 1) : raw;
      if (!dataBase64) {
        reject(new Error(`Empty file content for ${file.name || fallbackName || "attachment"}`));
        return;
      }
      resolve({
        fileName: file.name?.trim() || fallbackName || "attachment",
        mimeType: preferredMimeType || file.type || fallbackMime,
        size: file.size && file.size > 0 ? file.size : estimateBase64Bytes(dataBase64),
        dataBase64,
      });
    };
    reader.readAsDataURL(file);
  });
}

export function pickWebFiles(options: {
  accept?: string;
  multiple?: boolean;
  fallbackMime?: string;
}): Promise<PickedWebFile[]> {
  if (Platform.OS !== "web" || typeof document === "undefined") {
    return Promise.resolve([]);
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = options.accept ?? "";
    input.multiple = options.multiple !== false;
    input.style.position = "fixed";
    input.style.left = "-9999px";
    input.style.opacity = "0";
    document.body?.appendChild(input);

    let settled = false;
    const cleanup = () => {
      if (input.remove) {
        input.remove();
      } else {
        try {
          document.body?.removeChild(input);
        } catch {
          // Ignore if already detached
        }
      }
    };

    input.oncancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve([]);
    };

    input.onchange = () => {
      if (settled) return;
      settled = true;
      const list = input.files;
      const selected: WebBlobFile[] = [];
      if (list) {
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (item) selected.push(item);
        }
      }
      cleanup();
      if (selected.length === 0) {
        resolve([]);
        return;
      }
      Promise.all(
        selected.map((f) =>
          readBlobFileAsBase64(f, options.fallbackMime ?? "application/octet-stream"),
        ),
      ).then(resolve, reject);
    };

    input.click();
  });
}

/**
 * Attaches a native DOM `paste` listener to the composer TextInput node on Web/Electron.
 * React Native Web's `TextInput` strips `onPaste` via `pickProps`, so binding directly to the
 * underlying `<textarea>` ref (matching Paseo's own `MessageInput`) is required.
 */
export function useComposerPasteImages(input: {
  target: unknown;
  disabled?: boolean;
  onPasteImages: (files: PickedWebFile[]) => void;
  onError?: (error: unknown) => void;
}): void {
  const onPasteRef = useRef(input.onPasteImages);
  const onErrorRef = useRef(input.onError);
  const disabledRef = useRef(Boolean(input.disabled));
  onPasteRef.current = input.onPasteImages;
  onErrorRef.current = input.onError;
  disabledRef.current = Boolean(input.disabled);

  useEffect(() => {
    if (Platform.OS !== "web" || !input.target) return;
    return attachPasteImageListener<WebBlobFile, PickedWebFile>({
      target: input.target,
      isDisabled: () => disabledRef.current,
      readFile: ({ file, mimeType, fallbackName }) =>
        readBlobFileAsBase64(file, mimeType, fallbackName, mimeType),
      onPasteImages: (files) => onPasteRef.current(files),
      onError: (error) => onErrorRef.current?.(error),
    });
  }, [input.target]);
}

export const PASEO_COMPOSER_WEB_MIN_HEIGHT = 46;
export const PASEO_COMPOSER_NATIVE_MIN_HEIGHT = 30;
export const PASEO_COMPOSER_MAX_HEIGHT = 200;

/**
 * Matches Paseo's `useComposerHeight` (`ie = Platform.OS === "web" ? 46 : 30`):
 * - Resting height on Web is an exact 46px (`minHeight: 46`), matching Paseo's native `MessageInput`.
 * - Smoothly auto-expands up to `maxHeight` (200px) when multiline text exceeds 46px, and resets
 *   immediately to 46px when the draft is cleared.
 */
export function useComposerInputSizing(input: {
  value: string;
  surfaceWidth: number;
  contentFontSize: number;
  lineHeight: number;
}): { style: TextStyle; scrollEnabled: boolean } {
  const [webHeight, setWebHeight] = useState(PASEO_COMPOSER_WEB_MIN_HEIGHT);
  const mirrorRef = useRef<WebMirrorTextareaElement | null>(null);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined" || !document.body) {
      return;
    }
    const mirror = document.createElement("textarea");
    mirror.setAttribute("aria-hidden", "true");
    mirror.setAttribute("tabindex", "-1");
    mirror.readOnly = true;
    mirror.rows = 1;
    Object.assign(mirror.style, {
      position: "absolute",
      top: "0",
      left: "0",
      visibility: "hidden",
      pointerEvents: "none",
      overflow: "hidden",
      border: "0",
      margin: "0",
      padding: "0",
      resize: "none",
      zIndex: "-1",
      boxSizing: "border-box",
      whiteSpace: "pre-wrap",
      overflowWrap: "break-word",
    });
    document.body.appendChild(mirror);
    mirrorRef.current = mirror;
    return () => {
      if (mirror.remove) {
        mirror.remove();
      } else {
        try {
          document.body?.removeChild(mirror);
        } catch {
          // Ignore if already detached
        }
      }
      mirrorRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (!input.value) {
      setWebHeight(PASEO_COMPOSER_WEB_MIN_HEIGHT);
      return;
    }
    const mirror = mirrorRef.current;
    if (!mirror || input.surfaceWidth <= 0) return;

    if (typeof window !== "undefined" && window.getComputedStyle && document?.body) {
      const bodyComputed = window.getComputedStyle(document.body);
      if (bodyComputed.fontFamily) {
        mirror.style.fontFamily = bodyComputed.fontFamily;
      }
    }
    mirror.style.width = `${Math.max(80, Math.floor(input.surfaceWidth))}px`;
    mirror.style.fontSize = `${input.contentFontSize}px`;
    mirror.style.lineHeight = `${input.lineHeight}px`;
    mirror.value = input.value.endsWith("\n") ? `${input.value} ` : input.value;

    const raw = mirror.scrollHeight || PASEO_COMPOSER_WEB_MIN_HEIGHT;
    const clamped = Math.max(
      PASEO_COMPOSER_WEB_MIN_HEIGHT,
      Math.min(PASEO_COMPOSER_MAX_HEIGHT, Math.ceil(raw)),
    );
    setWebHeight((prev) => (Math.abs(prev - clamped) < 1 ? prev : clamped));
  }, [input.value, input.surfaceWidth, input.contentFontSize, input.lineHeight]);

  if (Platform.OS !== "web") {
    return {
      style: {
        minHeight: PASEO_COMPOSER_NATIVE_MIN_HEIGHT,
        maxHeight: 160,
      },
      scrollEnabled: true,
    };
  }

  const resolvedHeight = input.value ? webHeight : PASEO_COMPOSER_WEB_MIN_HEIGHT;
  return {
    style: {
      height: resolvedHeight,
      minHeight: PASEO_COMPOSER_WEB_MIN_HEIGHT,
      maxHeight: PASEO_COMPOSER_MAX_HEIGHT,
    },
    scrollEnabled: resolvedHeight >= PASEO_COMPOSER_MAX_HEIGHT,
  };
}

export function readDeviceStorageItem(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeDeviceStorageItem(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem?.(key, value);
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

/**
 * Evaluates a Paseo compiled plugin `clientBundle` (`(function(require) { ... })`)
 * in the exact same manner as Paseo's `runPluginClientBundle` (`MOD 3978`).
 */
export function evaluateCommonJsFactoryBundle(
  pluginId: string,
  bundleCode: string,
): (requireFn: (specifier: string) => unknown) => unknown {
  const indirectEval = globalThis.eval;
  const factory: unknown = indirectEval(bundleCode);
  if (typeof factory !== "function") {
    throw new Error(`Plugin ${pluginId} client bundle is not executable`);
  }
  return factory as (requireFn: (specifier: string) => unknown) => unknown;
}

const GHOST_STYLE_ELEMENT_ID = "paseo-better-sidechat-ghost-style";
const GHOST_ACTIVE_ATTR = "data-better-sidechat-ghost";

function ensureGhostPlaceholderStyle(): void {
  if (typeof document === "undefined" || !document.head) return;
  if (document.getElementById?.(GHOST_STYLE_ELEMENT_ID)) return;
  const styleEl = document.createElement("style");
  styleEl.setAttribute?.("id", GHOST_STYLE_ELEMENT_ID);
  styleEl.textContent = `textarea[${GHOST_ACTIVE_ATTR}="1"]::placeholder { color: transparent !important; opacity: 0 !important; }`;
  document.head.appendChild?.(styleEl);
}

function unwrapWebDomElement(target: unknown): DomElement | null {
  if (!target || typeof target !== "object") return null;
  const maybeNode = target as DomElement & { getNativeRef?: () => unknown };
  if (typeof maybeNode.nodeType === "number" && maybeNode.nodeType === 1) {
    return maybeNode;
  }
  if (typeof maybeNode.getNativeRef === "function") {
    const inner = maybeNode.getNativeRef();
    if (inner && typeof inner === "object" && (inner as DomElement).nodeType === 1) {
      return inner as DomElement;
    }
  }
  return null;
}

function findScopedNativeComposerTextarea(anchor: DomElement): {
  root: DomElement;
  textarea: DomElement;
} | null {
  let cursor: DomElement | null = anchor;
  for (let depth = 0; depth < 18 && cursor; depth += 1) {
    if (cursor === (document?.body as unknown as DomElement)) break;
    const root = cursor.querySelector?.('[data-testid="message-input-root"]') ?? null;
    if (root) {
      const textarea = root.querySelector?.("textarea[data-composer-input]") ?? null;
      if (textarea) {
        return { root, textarea };
      }
    }
    cursor = cursor.parentElement;
  }
  return null;
}

export interface NativeComposerGhostTextOptions {
  anchorNode: unknown;
  enabled: boolean;
  prompt: string | null;
  composerPrompt: string;
  activeIndex: number;
  suggestionCount: number;
  ghostTextColor: string;
  badgeTextColor: string;
  badgeBorderColor: string;
  badgeBgColor: string;
  onAccept(): void;
  onCycle(delta: -1 | 1): void;
}

/**
 * Renders an inline ghost-text suggestion overlay inside Paseo's native composer `<textarea>`
 * on Web/Electron, hiding the native placeholder cleanly via a scoped CSS attribute without
 * mutating React's `placeholder` prop.
 *
 * - Bare `Tab` accepts the ghost suggestion when the composer is empty and no menu is open.
 * - `Alt+ArrowDown` / `Alt+ArrowUp` cycles across generated suggestions (`Shift+Tab` stays
 *   untouched for Paseo's native permission-mode cycling).
 * - Automatically detaches and cleans up all DOM nodes/listeners when disabled or unmounted.
 */
export function useNativeComposerGhostText(options: NativeComposerGhostTextOptions): void {
  const {
    anchorNode,
    enabled,
    prompt,
    composerPrompt,
    activeIndex,
    suggestionCount,
    ghostTextColor,
    badgeTextColor,
    badgeBorderColor,
    badgeBgColor,
    onAccept,
    onCycle,
  } = options;

  const onAcceptRef = useRef(onAccept);
  const onCycleRef = useRef(onCycle);
  const stateRef = useRef({
    enabled,
    prompt,
    composerPrompt,
    activeIndex,
    suggestionCount,
    ghostTextColor,
    badgeTextColor,
    badgeBorderColor,
    badgeBgColor,
  });

  onAcceptRef.current = onAccept;
  onCycleRef.current = onCycle;
  stateRef.current = {
    enabled,
    prompt,
    composerPrompt,
    activeIndex,
    suggestionCount,
    ghostTextColor,
    badgeTextColor,
    badgeBorderColor,
    badgeBgColor,
  };

  const syncFnRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    syncFnRef.current?.();
  }, [
    enabled,
    prompt,
    composerPrompt,
    activeIndex,
    suggestionCount,
    ghostTextColor,
    badgeTextColor,
    badgeBorderColor,
    badgeBgColor,
  ]);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined" || !enabled) {
      return;
    }
    const anchor = unwrapWebDomElement(anchorNode);
    if (!anchor) return;

    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let detachTarget: (() => void) | null = null;

    const attachTo = (root: DomElement, textarea: DomElement) => {
      const parent = textarea.parentElement;
      if (!parent || !parent.style || !parent.appendChild) return;

      ensureGhostPlaceholderStyle();

      const computedParentPos = window?.getComputedStyle?.(parent)?.position;
      let restoredParentPos: string | null = null;
      if (!computedParentPos || computedParentPos === "static") {
        restoredParentPos = parent.style.position ?? "";
        parent.style.position = "relative";
      }

      const overlay = document.createElement("div");
      overlay.setAttribute?.("data-better-sidechat-ghost-overlay", "1");
      overlay.setAttribute?.("aria-hidden", "true");
      if (overlay.style) {
        Object.assign(overlay.style, {
          position: "absolute",
          pointerEvents: "none",
          userSelect: "none",
          overflow: "hidden",
          boxSizing: "border-box",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          zIndex: "1",
          display: "none",
        });
      }

      const textSpan = document.createElement("span");
      const keycapBaseStyle: Record<string, string> = {
        display: "inline-block",
        padding: "0px 5px",
        borderRadius: "4px",
        borderWidth: "1px",
        borderStyle: "solid",
        fontSize: "11px",
        lineHeight: "16px",
        fontWeight: "500",
        verticalAlign: "baseline",
        opacity: "0.9",
      };

      const hintGroup = document.createElement("span");
      if (hintGroup.style) {
        Object.assign(hintGroup.style, {
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
          marginLeft: "6px",
          verticalAlign: "baseline",
          whiteSpace: "nowrap",
        });
      }

      const tabBadge = document.createElement("span");
      tabBadge.textContent = "Tab";
      if (tabBadge.style) {
        Object.assign(tabBadge.style, keycapBaseStyle);
      }

      const cycleBadge = document.createElement("span");
      cycleBadge.textContent = "⌥↓";
      if (cycleBadge.style) {
        Object.assign(cycleBadge.style, keycapBaseStyle, { display: "none" });
      }

      const counterSpan = document.createElement("span");
      if (counterSpan.style) {
        Object.assign(counterSpan.style, {
          display: "none",
          fontSize: "11px",
          lineHeight: "16px",
          opacity: "0.72",
        });
      }

      hintGroup.appendChild?.(tabBadge);
      hintGroup.appendChild?.(cycleBadge);
      hintGroup.appendChild?.(counterSpan);
      overlay.appendChild?.(textSpan);
      overlay.appendChild?.(hintGroup);
      parent.appendChild(overlay);

      let isComposing = false;

      const syncOverlay = () => {
        if (disposed) return;
        const st = stateRef.current;
        const rawValue = typeof textarea.value === "string" ? textarea.value : "";
        const hasText =
          rawValue.length > 0 || st.composerPrompt.length > 0 || isComposing;
        const activePrompt = st.prompt?.trim() ?? "";

        if (!st.enabled || !activePrompt || hasText) {
          if (overlay.style) overlay.style.display = "none";
          textarea.removeAttribute?.(GHOST_ACTIVE_ATTR);
          return;
        }

        const cs = window?.getComputedStyle?.(textarea);
        const top = textarea.offsetTop ?? 0;
        const left = textarea.offsetLeft ?? 0;
        const width = Math.max(40, (textarea.clientWidth ?? 0) - 24);
        const height = Math.max(24, textarea.clientHeight ?? 46);

        if (overlay.style) {
          overlay.style.top = `${top}px`;
          overlay.style.left = `${left}px`;
          overlay.style.width = `${width}px`;
          overlay.style.height = `${height}px`;
          if (cs) {
            if (cs.fontFamily) overlay.style.fontFamily = cs.fontFamily;
            if (cs.fontSize) overlay.style.fontSize = cs.fontSize;
            if (cs.fontWeight) overlay.style.fontWeight = cs.fontWeight;
            if (cs.lineHeight) overlay.style.lineHeight = cs.lineHeight;
            if (cs.letterSpacing) overlay.style.letterSpacing = cs.letterSpacing;
            if (cs.paddingTop) overlay.style.paddingTop = cs.paddingTop;
            if (cs.paddingRight) overlay.style.paddingRight = cs.paddingRight;
            if (cs.paddingBottom) overlay.style.paddingBottom = cs.paddingBottom;
            if (cs.paddingLeft) overlay.style.paddingLeft = cs.paddingLeft;
          }
          overlay.style.color = st.ghostTextColor;
          overlay.style.display = "block";
        }

        const charBudget = Math.max(28, Math.min(108, Math.floor((width / 10) * 1.45)));
        textSpan.textContent = formatGhostPromptPreview(activePrompt, charBudget);

        if (tabBadge.style) {
          tabBadge.style.color = st.badgeTextColor;
          tabBadge.style.borderColor = st.badgeBorderColor;
          tabBadge.style.backgroundColor = st.badgeBgColor;
        }

        const showCycleControls = st.suggestionCount > 1 && width >= 220;
        if (cycleBadge.style) {
          if (showCycleControls) {
            cycleBadge.style.color = st.badgeTextColor;
            cycleBadge.style.borderColor = st.badgeBorderColor;
            cycleBadge.style.backgroundColor = st.badgeBgColor;
            cycleBadge.style.display = "inline-block";
          } else {
            cycleBadge.style.display = "none";
          }
        }

        if (counterSpan.style) {
          if (showCycleControls) {
            counterSpan.textContent = `${st.activeIndex + 1}/${st.suggestionCount}`;
            counterSpan.style.color = st.badgeTextColor;
            counterSpan.style.display = "inline";
          } else {
            counterSpan.style.display = "none";
          }
        }

        textarea.setAttribute?.(GHOST_ACTIVE_ATTR, "1");
      };

      const onKeyDown = (event: DomEvent) => {
        const st = stateRef.current;
        if (!st.enabled) return;
        const rawValue = typeof textarea.value === "string" ? textarea.value : "";
        const hasText = rawValue.length > 0 || st.composerPrompt.length > 0 || isComposing;
        const isAutocompleteOpen = Boolean(
          root.querySelector?.('[role="listbox"], [role="menu"]'),
        );
        const action = resolveGhostTextKeyAction({
          event,
          hasText,
          hasSuggestion: Boolean(st.prompt?.trim()),
          suggestionCount: st.suggestionCount,
          isAutocompleteOpen,
        });

        if (action.kind === "accept") {
          event.preventDefault?.();
          event.stopPropagation?.();
          onAcceptRef.current();
          return;
        }
        if (action.kind === "cycle") {
          event.preventDefault?.();
          event.stopPropagation?.();
          onCycleRef.current(action.delta);
        }
      };

      const onInput = () => syncOverlay();
      const onCompositionStart = () => {
        isComposing = true;
        syncOverlay();
      };
      const onCompositionEnd = () => {
        isComposing = false;
        syncOverlay();
      };

      textarea.addEventListener?.("keydown", onKeyDown, true);
      textarea.addEventListener?.("input", onInput, false);
      textarea.addEventListener?.("compositionstart", onCompositionStart, false);
      textarea.addEventListener?.("compositionend", onCompositionEnd, false);
      textarea.addEventListener?.("focus", onInput, false);
      textarea.addEventListener?.("blur", onInput, false);

      const resizeObserver =
        typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncOverlay) : null;
      resizeObserver?.observe(textarea);

      syncFnRef.current = syncOverlay;
      syncOverlay();

      detachTarget = () => {
        syncFnRef.current = null;
        resizeObserver?.disconnect();
        textarea.removeEventListener?.("keydown", onKeyDown, true);
        textarea.removeEventListener?.("input", onInput, false);
        textarea.removeEventListener?.("compositionstart", onCompositionStart, false);
        textarea.removeEventListener?.("compositionend", onCompositionEnd, false);
        textarea.removeEventListener?.("focus", onInput, false);
        textarea.removeEventListener?.("blur", onInput, false);
        textarea.removeAttribute?.(GHOST_ACTIVE_ATTR);
        if (overlay.remove) {
          overlay.remove();
        } else {
          try {
            parent.removeChild?.(overlay);
          } catch {
            // Already detached
          }
        }
        if (restoredParentPos !== null && parent.style) {
          parent.style.position = restoredParentPos;
        }
      };
    };

    let attempts = 0;
    const tryFindAndAttach = () => {
      if (disposed) return;
      const found = findScopedNativeComposerTextarea(anchor);
      if (found) {
        attachTo(found.root, found.textarea);
        return;
      }
      attempts += 1;
      if (attempts < 12) {
        retryTimer = setTimeout(tryFindAndAttach, 150);
      }
    };

    tryFindAndAttach();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      detachTarget?.();
      detachTarget = null;
    };
  }, [anchorNode, enabled]);
}

function isLocalSidechatSlashPrompt(text: string): boolean {
  const trimmed = text.trim();
  return /^\/(btw|sidechat)(\s|$)/i.test(trimmed);
}

/**
 * Observes native composer submissions (keyboard send shortcut or Send button click) on
 * Web/Electron at `t = 0ms` — even while suggestions from the previous turn are still
 * generating and before the remote daemon updates `agent.status` to `"running"`.
 */
export function useNativeComposerSubmitObserver(options: {
  anchorNode: unknown;
  enabled: boolean;
  sendShortcut: SendShortcutMode;
  onSubmit(): void;
}): void {
  const { anchorNode, enabled, sendShortcut, onSubmit } = options;
  const onSubmitRef = useRef(onSubmit);
  const sendShortcutRef = useRef(sendShortcut);
  onSubmitRef.current = onSubmit;
  sendShortcutRef.current = sendShortcut;

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined" || !enabled) {
      return;
    }
    const anchor = unwrapWebDomElement(anchorNode);
    if (!anchor) return;

    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let clickCheckTimer: ReturnType<typeof setTimeout> | null = null;
    let detachTarget: (() => void) | null = null;

    const attachTo = (root: DomElement, textarea: DomElement) => {
      let isComposing = false;

      const onCompositionStart = () => {
        isComposing = true;
      };
      const onCompositionEnd = () => {
        isComposing = false;
      };

      const onKeyDown = (event: DomEvent) => {
        if (event.key !== "Enter") return;
        if (isComposing || event.isComposing || event.keyCode === 229) return;
        if (event.shiftKey || event.altKey) return;

        const hasCmdOrCtrl = Boolean(event.metaKey || event.ctrlKey);
        if (sendShortcutRef.current === "mod-enter" && !hasCmdOrCtrl) return;

        const isAutocompleteOpen = Boolean(
          root.querySelector?.('[role="listbox"], [role="menu"]'),
        );
        if (isAutocompleteOpen) return;

        const rawValue = typeof textarea.value === "string" ? textarea.value : "";
        if (!rawValue.trim() || isLocalSidechatSlashPrompt(rawValue)) return;

        onSubmitRef.current();
      };

      const onRootClick = (event: DomEvent) => {
        const target = event.target;
        if (!target || typeof target.closest !== "function") return;
        if (!target.closest('button, [role="button"]')) return;

        const rawValue = typeof textarea.value === "string" ? textarea.value : "";
        if (!rawValue.trim() || isLocalSidechatSlashPrompt(rawValue)) return;

        if (clickCheckTimer) clearTimeout(clickCheckTimer);
        clickCheckTimer = setTimeout(() => {
          clickCheckTimer = null;
          if (disposed) return;
          const afterValue = typeof textarea.value === "string" ? textarea.value : "";
          if (!afterValue.trim()) {
            onSubmitRef.current();
          }
        }, 60);
      };

      textarea.addEventListener?.("keydown", onKeyDown, true);
      textarea.addEventListener?.("compositionstart", onCompositionStart, false);
      textarea.addEventListener?.("compositionend", onCompositionEnd, false);
      root.addEventListener?.("click", onRootClick, true);

      detachTarget = () => {
        if (clickCheckTimer) {
          clearTimeout(clickCheckTimer);
          clickCheckTimer = null;
        }
        textarea.removeEventListener?.("keydown", onKeyDown, true);
        textarea.removeEventListener?.("compositionstart", onCompositionStart, false);
        textarea.removeEventListener?.("compositionend", onCompositionEnd, false);
        root.removeEventListener?.("click", onRootClick, true);
      };
    };

    let attempts = 0;
    const tryFindAndAttach = () => {
      if (disposed) return;
      const found = findScopedNativeComposerTextarea(anchor);
      if (found) {
        attachTo(found.root, found.textarea);
        return;
      }
      attempts += 1;
      if (attempts < 12) {
        retryTimer = setTimeout(tryFindAndAttach, 150);
      }
    };

    tryFindAndAttach();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      detachTarget?.();
      detachTarget = null;
    };
  }, [anchorNode, enabled]);
}
