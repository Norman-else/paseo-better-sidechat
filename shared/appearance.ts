import type { PluginTheme } from "@getpaseo/plugin";

export const DEFAULT_WEB_MONO_FONT =
  "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace";

export type ChatDisplayMode = "full" | "collapseToolCalls" | "collapseTurns";
export type SendShortcutMode = "enter" | "mod-enter";
export type SendBehaviorMode = "interrupt" | "steer" | "queue";
export type UsageDisplayAs = "used" | "remaining";

export const DEFAULT_CONTENT_MAX_WIDTH = 820;

export interface HostAppearanceSettings {
  monoFontFamily: string;
  uiBaseFontSize: number;
  contentFontSize: number;
  contentLineHeight: number;
  composerLineHeight: number;
  contentMaxWidth: number;
  codeFontSize: number;
  codeLineHeight: number;
  autoExpandReasoning: boolean;
  chatDisplay: ChatDisplayMode;
  chatOutlineEnabled: boolean;
  sendShortcut: SendShortcutMode;
  sendBehavior: SendBehaviorMode;
  usageDisplayAs: UsageDisplayAs;
  themePreference: string;
}

export interface DerivedPalette {
  dark: boolean;
  borderAccent: string;
  foregroundExtraMuted: string;
  userBubbleBg: string;
  userBubbleBorder: string;
  thoughtBg: string;
  thoughtBorder: string;
  toolBg: string;
  toolHoverBg: string;
  codeBg: string;
  accentSoftBg: string;
  accentSoftBorder: string;
  warningSoftBg: string;
  dangerSoftBg: string;
  successSoftBg: string;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function isSafeFontFamily(family: string): boolean {
  if (!family || family.length > 200) return false;
  if (/[\x00-\x1f\x7f]/.test(family)) return false;
  if (!/^[\p{L}\p{N}\s,_.'"-]+$/u.test(family)) return false;
  if ((family.match(/'/g)?.length ?? 0) % 2 !== 0) return false;
  if ((family.match(/"/g)?.length ?? 0) % 2 !== 0) return false;
  return true;
}

/**
 * Parses Paseo's `@paseo:app-settings` (or `@paseo:settings`) with exact parity
 * to Paseo's own defaults, bounds, and legacy `toolCallDetailLevel` / `compactToolCalls`
 * migrations.
 */
export function parseHostAppearanceSettings(
  raw: unknown,
  options: { native?: boolean; fallbackMonoFont?: string } = {},
): HostAppearanceSettings {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fallbackMono = options.fallbackMonoFont ?? (options.native ? "monospace" : DEFAULT_WEB_MONO_FONT);
  const rawMono = typeof record.monoFontFamily === "string" ? record.monoFontFamily.trim() : "";
  const monoFontFamily = isSafeFontFamily(rawMono) ? rawMono : fallbackMono;

  const defaultUiBase = options.native ? 15 : 13;
  const defaultContent = options.native ? 16 : 14;
  const legacyUiScale =
    record.uiBaseFontSize === undefined && typeof record.uiFontSize === "number"
      ? Math.round((defaultUiBase * record.uiFontSize) / 16)
      : undefined;

  const uiBaseFontSize = clampInt(record.uiBaseFontSize ?? legacyUiScale, 10, 21, defaultUiBase);
  const contentFontSize = clampInt(record.contentFontSize, 10, 21, record.uiBaseFontSize !== undefined ? uiBaseFontSize : defaultContent);
  const codeFontSize = clampInt(record.codeFontSize, 9, 22, 12);
  const contentMaxWidth =
    record.contentMaxWidth === null || record.contentMaxWidth === undefined
      ? DEFAULT_CONTENT_MAX_WIDTH
      : clampInt(record.contentMaxWidth, 500, 2400, DEFAULT_CONTENT_MAX_WIDTH);

  const autoExpandReasoning = typeof record.autoExpandReasoning === "boolean" ? record.autoExpandReasoning : false;

  // Match Paseo's exact chatDisplay resolution & legacy compactToolCalls/toolCallDetailLevel migration.
  let chatDisplay: ChatDisplayMode = "collapseTurns";
  if (
    record.chatDisplay === "full" ||
    record.chatDisplay === "collapseToolCalls" ||
    record.chatDisplay === "collapseTurns"
  ) {
    chatDisplay = record.chatDisplay;
  } else if (record.toolCallDetailLevel !== undefined || record.compactToolCalls !== undefined) {
    const legacyOverview =
      record.toolCallDetailLevel !== undefined
        ? record.toolCallDetailLevel === "overview" || record.toolCallDetailLevel === "concise"
        : record.compactToolCalls === true;
    chatDisplay = legacyOverview ? "collapseToolCalls" : "full";
  }

  const chatOutlineEnabled = typeof record.chatOutlineEnabled === "boolean" ? record.chatOutlineEnabled : true;
  const sendShortcut: SendShortcutMode = record.sendShortcut === "mod-enter" ? "mod-enter" : "enter";
  const sendBehavior: SendBehaviorMode =
    record.sendBehavior === "interrupt" || record.sendBehavior === "queue" ? record.sendBehavior : "steer";
  const usageRecord =
    record.usage && typeof record.usage === "object"
      ? (record.usage as Record<string, unknown>)
      : null;
  const usageDisplayAs: UsageDisplayAs =
    usageRecord?.displayAs === "used" ? "used" : "remaining";
  const themePreference =
    typeof record.pluginThemeId === "string" && record.pluginThemeId
      ? record.pluginThemeId
      : typeof record.theme === "string" && record.theme
        ? record.theme
        : "auto";

  return {
    monoFontFamily,
    uiBaseFontSize,
    contentFontSize,
    contentLineHeight: Math.round(contentFontSize * 1.45),
    composerLineHeight: Math.round(contentFontSize * 14) / 10,
    contentMaxWidth,
    codeFontSize,
    codeLineHeight: Math.round(codeFontSize * 1.48),
    autoExpandReasoning,
    chatDisplay,
    chatOutlineEnabled,
    sendShortcut,
    sendBehavior,
    usageDisplayAs,
    themePreference,
  };
}

export function sameHostAppearance(a: HostAppearanceSettings, b: HostAppearanceSettings): boolean {
  return (
    a.monoFontFamily === b.monoFontFamily &&
    a.uiBaseFontSize === b.uiBaseFontSize &&
    a.contentFontSize === b.contentFontSize &&
    a.contentMaxWidth === b.contentMaxWidth &&
    a.codeFontSize === b.codeFontSize &&
    a.autoExpandReasoning === b.autoExpandReasoning &&
    a.chatDisplay === b.chatDisplay &&
    a.chatOutlineEnabled === b.chatOutlineEnabled &&
    a.sendShortcut === b.sendShortcut &&
    a.sendBehavior === b.sendBehavior &&
    a.usageDisplayAs === b.usageDisplayAs &&
    a.themePreference === b.themePreference
  );
}

export function parseRgba(color: string): [number, number, number, number] | null {
  const trimmed = color.trim();
  if (trimmed.toLowerCase() === "transparent") {
    return [0, 0, 0, 0];
  }
  const hex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(trimmed);
  if (hex8) {
    return [
      parseInt(hex8[1].slice(0, 2), 16),
      parseInt(hex8[1].slice(2, 4), 16),
      parseInt(hex8[1].slice(4, 6), 16),
      parseInt(hex8[2], 16) / 255,
    ];
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hex6) {
    return [
      parseInt(hex6[1].slice(0, 2), 16),
      parseInt(hex6[1].slice(2, 4), 16),
      parseInt(hex6[1].slice(4, 6), 16),
      1,
    ];
  }
  const hex4 = /^#([0-9a-f]{3})([0-9a-f])$/i.exec(trimmed);
  if (hex4) {
    return [
      parseInt(hex4[1][0] + hex4[1][0], 16),
      parseInt(hex4[1][1] + hex4[1][1], 16),
      parseInt(hex4[1][2] + hex4[1][2], 16),
      parseInt(hex4[2] + hex4[2], 16) / 255,
    ];
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (hex3) {
    return [
      parseInt(hex3[1][0] + hex3[1][0], 16),
      parseInt(hex3[1][1] + hex3[1][1], 16),
      parseInt(hex3[1][2] + hex3[1][2], 16),
      1,
    ];
  }
  const rgbMatch =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*\.?\d+)(%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    let alpha = 1;
    if (rgbMatch[4] !== undefined) {
      const parsedAlpha = Number(rgbMatch[4]);
      if (Number.isFinite(parsedAlpha)) {
        alpha = rgbMatch[5] === "%" ? parsedAlpha / 100 : parsedAlpha;
      }
    }
    return [
      Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1])))),
      Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2])))),
      Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3])))),
      Math.max(0, Math.min(1, alpha)),
    ];
  }
  return null;
}

export function parseRgb(color: string): [number, number, number] | null {
  const rgba = parseRgba(color);
  return rgba ? [rgba[0], rgba[1], rgba[2]] : null;
}

function formatHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0");
}

function formatHexColor(r: number, g: number, b: number, alpha = 1): string {
  const rgb = `#${formatHexChannel(r)}${formatHexChannel(g)}${formatHexChannel(b)}`;
  if (alpha >= 1) return rgb;
  return `${rgb}${formatHexChannel(alpha * 255)}`;
}

/**
 * Composites a potentially translucent foreground color (such as Paseo's
 * 8-digit hex `#rrggbbaa` or `rgba(...)` border tokens) over an opaque backdrop,
 * matching Paseo's `paintHexOver`.
 */
export function compositeOver(foreground: string, backdrop: string): string {
  const fg = parseRgba(foreground);
  if (!fg) return foreground;
  if (fg[3] >= 1) return formatHexColor(fg[0], fg[1], fg[2]);
  const bg = parseRgba(backdrop);
  if (!bg) return foreground;
  const alpha = fg[3];
  return formatHexColor(
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  );
}

export function isDarkSurface(surfaceColor: string): boolean {
  const channels = parseRgb(surfaceColor);
  if (!channels) return true;
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  return luminance < 128;
}

export function mixColor(foreground: string, background: string, alpha: number): string {
  const fg = parseRgba(foreground);
  const bg = parseRgba(background);
  if (!fg || !bg) return background;
  const clamped = Math.max(0, Math.min(1, alpha));
  const fgWeight = clamped * fg[3];
  const bgAlpha = bg[3];

  if (bgAlpha >= 1) {
    return formatHexColor(
      fg[0] * fgWeight + bg[0] * (1 - fgWeight),
      fg[1] * fgWeight + bg[1] * (1 - fgWeight),
      fg[2] * fgWeight + bg[2] * (1 - fgWeight),
    );
  }

  const outAlpha = fgWeight + bgAlpha * (1 - fgWeight);
  if (outAlpha <= 0) return "#00000000";
  return formatHexColor(
    (fg[0] * fgWeight + bg[0] * bgAlpha * (1 - fgWeight)) / outAlpha,
    (fg[1] * fgWeight + bg[1] * bgAlpha * (1 - fgWeight)) / outAlpha,
    (fg[2] * fgWeight + bg[2] * bgAlpha * (1 - fgWeight)) / outAlpha,
    outAlpha,
  );
}

export function deriveSidechatPalette(colors: PluginTheme["colors"]): DerivedPalette {
  const surface0 = colors.surface0;
  const surface1 = compositeOver(colors.surface1, surface0);
  const surface2 = compositeOver(colors.surface2, surface1);
  const border = compositeOver(colors.border, surface0);
  const foreground = compositeOver(colors.foreground, surface0);
  const foregroundMuted = compositeOver(colors.foregroundMuted, surface0);
  const accent = compositeOver(colors.accent, surface0);
  const statusWarning = compositeOver(colors.statusWarning, surface0);
  const statusDanger = compositeOver(colors.statusDanger, surface0);
  const statusSuccess = compositeOver(colors.statusSuccess, surface0);
  const dark = isDarkSurface(surface0);

  return {
    dark,
    borderAccent: mixColor(foreground, border, dark ? 0.05 : 0.06),
    foregroundExtraMuted: mixColor(foregroundMuted, surface1, dark ? 0.36 : 0.42),
    userBubbleBg: mixColor(accent, surface1, dark ? 0.14 : 0.09),
    userBubbleBorder: mixColor(accent, border, dark ? 0.32 : 0.24),
    thoughtBg: mixColor(foregroundMuted, surface0, dark ? 0.08 : 0.05),
    thoughtBorder: mixColor(foregroundMuted, border, 0.35),
    toolBg: colors.surface1,
    toolHoverBg: colors.surface2,
    codeBg: mixColor(surface2, surface0, dark ? 0.55 : 0.65),
    accentSoftBg: mixColor(accent, surface0, dark ? 0.18 : 0.12),
    accentSoftBorder: mixColor(accent, border, dark ? 0.45 : 0.35),
    warningSoftBg: mixColor(statusWarning, surface0, dark ? 0.18 : 0.12),
    dangerSoftBg: mixColor(statusDanger, surface0, dark ? 0.18 : 0.12),
    successSoftBg: mixColor(statusSuccess, surface0, dark ? 0.18 : 0.12),
  };
}
