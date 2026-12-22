import assert from "node:assert/strict";
import test from "node:test";
import {
  cycleSuggestionIndex,
  formatGhostPromptPreview,
  resolveEffectiveNextPromptDisplay,
  resolveGhostTextKeyAction,
} from "../shared/ghost-text";

test("resolveGhostTextKeyAction accepts bare Tab on empty composer and never hijacks Shift+Tab", () => {
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "Tab" },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 4,
    }),
    { kind: "accept" },
  );

  // Shift+Tab belongs to Paseo's native permission mode cycling!
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "Tab", shiftKey: true },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 4,
    }),
    { kind: "none" },
  );

  // Never intercept when user already typed, during IME composition, or when autocomplete is open.
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "Tab" },
      hasText: true,
      hasSuggestion: true,
      suggestionCount: 4,
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "Tab", isComposing: true },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 4,
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "Tab" },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 4,
      isAutocompleteOpen: true,
    }),
    { kind: "none" },
  );
});

test("resolveGhostTextKeyAction cycles suggestions on Alt+ArrowDown/Up and Alt+]/[", () => {
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "ArrowDown", altKey: true },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 4,
    }),
    { kind: "cycle", delta: 1 },
  );
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "ArrowUp", altKey: true },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 4,
    }),
    { kind: "cycle", delta: -1 },
  );
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "]", altKey: true },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 2,
    }),
    { kind: "cycle", delta: 1 },
  );
  // No cycling when only 1 suggestion exists
  assert.deepEqual(
    resolveGhostTextKeyAction({
      event: { key: "ArrowDown", altKey: true },
      hasText: false,
      hasSuggestion: true,
      suggestionCount: 1,
    }),
    { kind: "none" },
  );

  assert.equal(cycleSuggestionIndex(0, -1, 4), 3);
  assert.equal(cycleSuggestionIndex(3, 1, 4), 0);
  assert.equal(cycleSuggestionIndex(1, 1, 4), 2);
});

test("resolveEffectiveNextPromptDisplay handles web modes and falls back to list on native", () => {
  assert.deepEqual(resolveEffectiveNextPromptDisplay("both", true), {
    showInlineGhost: true,
    showFooterList: true,
  });
  assert.deepEqual(resolveEffectiveNextPromptDisplay("inline", true), {
    showInlineGhost: true,
    showFooterList: false,
  });
  assert.deepEqual(resolveEffectiveNextPromptDisplay("list", true), {
    showInlineGhost: false,
    showFooterList: true,
  });

  // Non-web (iOS/Android) gracefully falls back to bottom list even when set to inline
  assert.deepEqual(resolveEffectiveNextPromptDisplay("inline", false), {
    showInlineGhost: false,
    showFooterList: true,
  });
  assert.deepEqual(resolveEffectiveNextPromptDisplay("both", false), {
    showInlineGhost: false,
    showFooterList: true,
  });
});

test("formatGhostPromptPreview strips inline Markdown, flattens whitespace, and clamps cleanly", () => {
  assert.equal(formatGhostPromptPreview("  继续\n  下一课：工具  ", 40), "继续 下一课：工具");
  assert.equal(
    formatGhostPromptPreview("先查一下 `mac-postgresql` 的 **只读开关** 和 `__init__`", 80),
    "先查一下 mac-postgresql 的 只读开关 和 __init__",
  );
  const clamped = formatGhostPromptPreview("a".repeat(80), 20);
  assert.equal(clamped.length, 20);
  assert.ok(clamped.endsWith("…"));
});
