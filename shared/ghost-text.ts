import type { MainChatNextPromptStyle } from "./settings";
import { stripInlineMarkdownFormatting } from "./starters";

export interface GhostTextKeyEventLike {
  key?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export type GhostTextKeyAction =
  | { kind: "none" }
  | { kind: "accept" }
  | { kind: "cycle"; delta: -1 | 1 };

/**
 * Pure keyboard decision logic for the native composer inline ghost text.
 *
 * - Bare `Tab` (no modifiers) accepts the active ghost prompt when the composer is empty
 *   and no autocomplete/IME session is active.
 * - `Shift+Tab` is deliberately NOT intercepted so Paseo's built-in mode cycling keeps working.
 * - `Alt+ArrowDown` / `Alt+ArrowUp` (and `Alt+]` / `Alt+[`) cycle across available suggestions.
 */
export function resolveGhostTextKeyAction(input: {
  event: GhostTextKeyEventLike;
  hasText: boolean;
  hasSuggestion: boolean;
  suggestionCount: number;
  isAutocompleteOpen?: boolean;
}): GhostTextKeyAction {
  const { event, hasText, hasSuggestion, suggestionCount, isAutocompleteOpen } = input;
  if (!hasSuggestion || hasText || isAutocompleteOpen) return { kind: "none" };
  if (event.isComposing || event.keyCode === 229) return { kind: "none" };
  if (!event.key) return { kind: "none" };

  if (
    event.key === "Tab" &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  ) {
    return { kind: "accept" };
  }

  if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    suggestionCount > 1
  ) {
    if (event.key === "ArrowDown" || event.key === "]") {
      return { kind: "cycle", delta: 1 };
    }
    if (event.key === "ArrowUp" || event.key === "[") {
      return { kind: "cycle", delta: -1 };
    }
  }

  return { kind: "none" };
}

export function cycleSuggestionIndex(
  current: number,
  delta: -1 | 1,
  count: number,
): number {
  if (count <= 0) return 0;
  return (((current + delta) % count) + count) % count;
}

/**
 * Resolves which native chat suggestion surfaces are active for the current platform.
 * On non-web hosts (iOS/Android), `"inline"` safely falls back to `"list"` since DOM ghost
 * overlays are only available on desktop/web.
 */
export function resolveEffectiveNextPromptDisplay(
  style: MainChatNextPromptStyle,
  isWeb: boolean,
): { showInlineGhost: boolean; showFooterList: boolean } {
  if (!isWeb) {
    return { showInlineGhost: false, showFooterList: true };
  }
  if (style === "inline") {
    return { showInlineGhost: true, showFooterList: false };
  }
  if (style === "list") {
    return { showInlineGhost: false, showFooterList: true };
  }
  return { showInlineGhost: true, showFooterList: true };
}

/**
 * Formats a prompt for crisp 1–2 line ghost-text display inside Paseo's 46px resting composer
 * so the trailing `Tab` keycap pill always stays visible without vertical clipping.
 */
export function formatGhostPromptPreview(prompt: string, maxChars = 110): string {
  const singleLine = stripInlineMarkdownFormatting(prompt).replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(12, maxChars - 1)).trimEnd()}…`;
}
