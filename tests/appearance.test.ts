import assert from "node:assert/strict";
import test from "node:test";
import {
  compositeOver,
  deriveSidechatPalette,
  isDarkSurface,
  isSafeFontFamily,
  mixColor,
  parseHostAppearanceSettings,
  parseRgb,
  parseRgba,
} from "../shared/appearance";

test("parseHostAppearanceSettings matches Paseo defaults when storage is empty", () => {
  const settings = parseHostAppearanceSettings(null);
  assert.equal(settings.autoExpandReasoning, false);
  assert.equal(settings.chatDisplay, "collapseTurns");
  assert.equal(settings.chatOutlineEnabled, true);
  assert.equal(settings.uiBaseFontSize, 13);
  assert.equal(settings.contentFontSize, 14);
  assert.equal(settings.composerLineHeight, 19.6);
  assert.equal(settings.contentMaxWidth, 820);
  assert.equal(settings.codeFontSize, 12);
  assert.equal(settings.sendShortcut, "enter");
  assert.equal(settings.sendBehavior, "steer");
});

test("parseHostAppearanceSettings honors explicit thinking, collapse, and font settings", () => {
  const settings = parseHostAppearanceSettings({
    autoExpandReasoning: true,
    chatDisplay: "collapseToolCalls",
    chatOutlineEnabled: false,
    monoFontFamily: "'JetBrains Mono', Menlo, monospace",
    uiBaseFontSize: 15,
    contentFontSize: 16,
    contentMaxWidth: 960,
    codeFontSize: 14,
    sendShortcut: "mod-enter",
    sendBehavior: "interrupt",
    theme: "claude",
  });
  assert.equal(settings.autoExpandReasoning, true);
  assert.equal(settings.chatDisplay, "collapseToolCalls");
  assert.equal(settings.chatOutlineEnabled, false);
  assert.equal(settings.monoFontFamily, "'JetBrains Mono', Menlo, monospace");
  assert.equal(settings.uiBaseFontSize, 15);
  assert.equal(settings.contentFontSize, 16);
  assert.equal(settings.composerLineHeight, 22.4);
  assert.equal(settings.contentMaxWidth, 960);
  assert.equal(settings.codeFontSize, 14);
  assert.equal(settings.sendShortcut, "mod-enter");
  assert.equal(settings.sendBehavior, "interrupt");
  assert.equal(settings.themePreference, "claude");
});

test("parseHostAppearanceSettings migrates legacy toolCallDetailLevel and compactToolCalls", () => {
  const fromConcise = parseHostAppearanceSettings({ toolCallDetailLevel: "concise" });
  assert.equal(fromConcise.chatDisplay, "collapseToolCalls");

  const fromDetailed = parseHostAppearanceSettings({ toolCallDetailLevel: "detailed" });
  assert.equal(fromDetailed.chatDisplay, "full");

  const fromCompact = parseHostAppearanceSettings({ compactToolCalls: true });
  assert.equal(fromCompact.chatDisplay, "collapseToolCalls");
});

test("isSafeFontFamily rejects unsafe CSS injection strings", () => {
  assert.equal(isSafeFontFamily("SF Mono, Menlo, monospace"), true);
  assert.equal(isSafeFontFamily("bad; color: red}"), false);
  assert.equal(isSafeFontFamily("'unbalanced quote"), false);
});

test("isDarkSurface and deriveSidechatPalette adapt across dark and light Paseo themes", () => {
  assert.equal(isDarkSurface("#09090b"), true);
  assert.equal(isDarkSurface("#ffffff"), false);
  assert.equal(isDarkSurface("rgb(248, 250, 252)"), false);

  const lightPalette = deriveSidechatPalette({
    surface0: "#ffffff",
    surface1: "#f4f4f5",
    surface2: "#e4e4e7",
    border: "#d4d4d8",
    foreground: "#18181b",
    foregroundMuted: "#71717a",
    accent: "#d97757",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });
  assert.equal(lightPalette.dark, false);
  assert.match(lightPalette.userBubbleBg, /^#[0-9a-f]{6}$/);
  assert.match(lightPalette.borderAccent, /^#[0-9a-f]{6}$/);
  assert.match(lightPalette.foregroundExtraMuted, /^#[0-9a-f]{6}$/);

  const darkPalette = deriveSidechatPalette({
    surface0: "#18181b",
    surface1: "#1f1f22",
    surface2: "#27272a",
    border: "#27272a",
    foreground: "#e4e4e7",
    foregroundMuted: "#a1a1aa",
    accent: "#e4e4e7",
    accentForeground: "#18181b",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });
  assert.equal(darkPalette.dark, true);
  assert.equal(darkPalette.borderAccent, "#303033");
  assert.match(darkPalette.foregroundExtraMuted, /^#[0-9a-f]{6}$/);
});

test("parseRgba and compositeOver preserve alpha channels for 8-digit hex and rgba() tokens", () => {
  assert.deepEqual(parseRgba("#fafafa14"), [250, 250, 250, 0x14 / 255]);
  assert.deepEqual(parseRgba("#fff0"), [255, 255, 255, 0]);
  assert.deepEqual(parseRgba("rgba(255, 255, 255, 0.08)"), [255, 255, 255, 0.08]);
  assert.deepEqual(parseRgba("rgb(255 255 255 / 10%)"), [255, 255, 255, 0.1]);
  assert.deepEqual(parseRgba("transparent"), [0, 0, 0, 0]);

  assert.equal(compositeOver("#ffffff14", "#000000"), "#141414");
  assert.equal(compositeOver("rgba(255, 255, 255, 0.08)", "#000000"), "#141414");
  assert.equal(compositeOver("#18181b1a", "#ffffff"), "#e7e7e8");
  assert.equal(compositeOver("#27272a", "#18181b"), "#27272a");

  // Direct mixColor over a translucent background preserves alpha instead of turning solid white.
  const mixedTranslucent = mixColor("#ffffff", "#ffffff14", 0.05);
  assert.match(mixedTranslucent, /^#[0-9a-f]{8}$/);
  const parsedMixed = parseRgba(mixedTranslucent);
  assert.ok(parsedMixed && parsedMixed[3] < 0.2);
});

test("deriveSidechatPalette keeps borders subtle when Paseo provides translucent border colors", () => {
  const oledDarkPalette = deriveSidechatPalette({
    surface0: "#000000",
    surface1: "#0a0a0a",
    surface2: "#181818",
    border: "#fafafa14",
    foreground: "#fafafa",
    foregroundMuted: "#a1a1aa",
    accent: "#20744a",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });

  assert.equal(oledDarkPalette.dark, true);
  assert.match(oledDarkPalette.borderAccent, /^#[0-9a-f]{6}$/);
  const borderAccentRgb = parseRgb(oledDarkPalette.borderAccent);
  assert.ok(borderAccentRgb);
  assert.ok(borderAccentRgb[0] < 48 && borderAccentRgb[1] < 48 && borderAccentRgb[2] < 48);

  const focusedBorderRgb = parseRgb(mixColor("#fafafa", oledDarkPalette.borderAccent, 0.14));
  assert.ok(focusedBorderRgb);
  assert.ok(focusedBorderRgb[0] < 80 && focusedBorderRgb[1] < 80 && focusedBorderRgb[2] < 80);

  const rgbaDarkPalette = deriveSidechatPalette({
    surface0: "#000000",
    surface1: "#0a0a0a",
    surface2: "#181818",
    border: "rgba(255, 255, 255, 0.08)",
    foreground: "#ffffff",
    foregroundMuted: "#a1a1aa",
    accent: "#20744a",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });
  const rgbaBorderAccentRgb = parseRgb(rgbaDarkPalette.borderAccent);
  assert.ok(rgbaBorderAccentRgb);
  assert.ok(rgbaBorderAccentRgb[0] < 48 && rgbaBorderAccentRgb[1] < 48 && rgbaBorderAccentRgb[2] < 48);

  const translucentLightPalette = deriveSidechatPalette({
    surface0: "#ffffff",
    surface1: "#f4f4f5",
    surface2: "#e4e4e7",
    border: "#18181b1a",
    foreground: "#18181b",
    foregroundMuted: "#71717a",
    accent: "#20744a",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });
  assert.equal(translucentLightPalette.dark, false);
  const lightBorderRgb = parseRgb(translucentLightPalette.borderAccent);
  assert.ok(lightBorderRgb);
  // Subtle light gray border, neither pitch black nor invisible pure white.
  assert.ok(lightBorderRgb[0] >= 180 && lightBorderRgb[0] <= 230);
});
