import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { AgentOptionControl, JsonValue } from "@getpaseo/protocol/agent-types";
import { useEffect, useId, useMemo, useState } from "react";
import { Platform, Pressable, Text, useWindowDimensions, View } from "react-native";
import type { DerivedPalette } from "../shared/appearance";
import { resolveModelTriggerLabels } from "../shared/composer-controls";
import type { useMessages } from "./messages";
import type { MenuOption } from "./popover-menu";
import {
  noOutlineInputStyle,
  pointerCursorStyle,
  popoverScopeProps,
  watchPopoverDismiss,
} from "./web";

type TranslateFn = ReturnType<typeof useMessages>["t"];

type SheetDrillView = "root" | "model" | "thinking" | "mode" | `option:${string}`;

function normalizeControlIcon(raw: string | undefined | null, fallback: string): string {
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (/^[A-Z]/.test(trimmed) && !trimmed.includes("-") && !trimmed.includes("_")) {
    return trimmed;
  }
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

function renderOptionListRows({
  options,
  emptyLabel,
  useSheet,
  uiFontSize,
  colors,
  onSelectOption,
}: {
  options: readonly MenuOption[];
  emptyLabel: string;
  useSheet: boolean;
  uiFontSize: number;
  colors: PluginTheme["colors"];
  onSelectOption(opt: MenuOption): void;
}) {
  const rowHeight = useSheet ? 44 : 32;
  const iconSize = useSheet ? 16 : 15;

  if (options.length === 0) {
    return (
      <View style={{ paddingHorizontal: 14, paddingVertical: 14 }}>
        <Text style={{ fontSize: uiFontSize - 1, color: colors.foregroundMuted }}>
          {emptyLabel}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ paddingVertical: 4 }}>
      {options.map((opt, idx) => {
        const prevSection = idx > 0 ? options[idx - 1].section : null;
        const showSectionHeader = Boolean(opt.section && opt.section !== prevSection);
        const iconColor = opt.danger
          ? colors.statusDanger
          : opt.selected
            ? colors.accent
            : colors.foregroundMuted;

        return (
          <View key={opt.id}>
            {showSectionHeader ? (
              <View
                style={{
                  paddingHorizontal: 12,
                  paddingTop: idx > 0 ? 8 : 4,
                  paddingBottom: 3,
                  ...(idx > 0
                    ? {
                        marginTop: 4,
                        borderTopWidth: 1,
                        borderTopColor: colors.border,
                      }
                    : {}),
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: Math.max(10, uiFontSize - 2),
                    fontWeight: "600",
                    color: colors.foregroundMuted,
                  }}
                >
                  {opt.section}
                </Text>
              </View>
            ) : null}

            <Pressable
              accessibilityRole="menuitem"
              accessibilityLabel={opt.label}
              accessibilityState={{ selected: Boolean(opt.selected) }}
              onPress={() => onSelectOption(opt)}
              style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                {
                  marginHorizontal: 4,
                  minHeight: rowHeight,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: useSheet ? 10 : 6,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  backgroundColor:
                    pressed || hovered
                      ? colors.surface2
                      : opt.selected
                        ? colors.surface1
                        : "transparent",
                },
                pointerCursorStyle,
              ]}
            >
              {opt.iconSvg ? (
                <Icon icon={{ svg: opt.iconSvg }} size={iconSize} color={iconColor} />
              ) : opt.icon ? (
                <Icon name={opt.icon} size={iconSize} color={iconColor} />
              ) : null}
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: uiFontSize,
                    fontWeight: opt.selected ? "600" : "400",
                    color: opt.danger ? colors.statusDanger : colors.foreground,
                  }}
                >
                  {opt.label}
                </Text>
                {opt.subtitle ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: Math.max(10, uiFontSize - 2),
                      color: colors.foregroundMuted,
                      marginTop: 1,
                    }}
                  >
                    {opt.subtitle}
                  </Text>
                ) : null}
              </View>
              {opt.selected ? <Icon name="Check" size={14} color={colors.accent} /> : null}
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

function SheetControlRow({
  iconName,
  iconSvg,
  iconColor,
  label,
  value,
  valueActive = false,
  hasChevron = false,
  useSheet,
  uiFontSize,
  colors,
  onPress,
}: {
  iconName?: string;
  iconSvg?: string | null;
  iconColor: string;
  label: string;
  value: string;
  valueActive?: boolean;
  hasChevron?: boolean;
  useSheet: boolean;
  uiFontSize: number;
  colors: PluginTheme["colors"];
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        {
          minHeight: useSheet ? 44 : 36,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: useSheet ? 14 : 10,
          borderRadius: useSheet ? 14 : 8,
          backgroundColor:
            pressed || hovered
              ? colors.surface2
              : useSheet
                ? colors.surface1
                : "transparent",
        },
        pointerCursorStyle,
      ]}
    >
      <View
        style={{
          width: 20,
          height: 20,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {iconSvg ? (
          <Icon icon={{ svg: iconSvg }} size={16} color={iconColor} />
        ) : (
          <Icon name={iconName ?? "SlidersHorizontal"} size={16} color={iconColor} />
        )}
      </View>

      <Text
        numberOfLines={1}
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: uiFontSize,
          color: colors.foreground,
        }}
      >
        {label}
      </Text>

      <Text
        numberOfLines={1}
        style={{
          maxWidth: "45%",
          minWidth: 0,
          flexShrink: 1,
          fontSize: uiFontSize,
          color: valueActive ? colors.foreground : colors.foregroundMuted,
        }}
      >
        {value}
      </Text>

      {hasChevron ? (
        <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
      ) : null}
    </Pressable>
  );
}

export interface CompactAgentControlsSheetProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  palette: DerivedPalette;
  compact: boolean;
  isTouch: boolean;
  panelWidth: number;
  discSize: number;
  glyphSize: number;
  labelFontSize: number;
  uiFontSize: number;
  showModelLabel: boolean;
  t: TranslateFn;

  resolvedProviderSvg: string | null;
  shortModel: string;
  modelMenuOptions: readonly MenuOption[];

  hasThinking: boolean;
  shortThinking: string;
  thinkingMenuOptions: readonly MenuOption[];

  hasMode: boolean;
  shortMode: string;
  modeIcon: string;
  modeMenuOptions: readonly MenuOption[];

  optionControls: readonly AgentOptionControl[];
  effectiveOptions: Readonly<Record<string, JsonValue>>;
  onSetOption(key: string, value: JsonValue): void;

  hasMainAgent: boolean;
  shouldAttachMainContext: boolean;
  onToggleMainContext(): void;
}

/**
 * Matches Paseo's `CompactModelSheet` (`MOD 5143` + `MOD 5099` `foldControls: true`):
 * - Toolbar renders a single unified trigger `[ProviderIcon ShortModel ShortThinking]` with NO caret
 *   (or icon-only `[ProviderIcon]` when ultra-narrow), automatically dropping `ShortThinking` if
 *   `availableWidth` is narrower than the combined label width.
 * - Tapping opens a unified sheet/popover containing Model search/picker + Thinking + Mode +
 *   Provider Option Controls + Sidechat Main Context toggle.
 */
export function CompactAgentControlsSheet({
  open,
  onOpenChange,
  theme,
  palette,
  compact,
  isTouch,
  panelWidth,
  discSize,
  glyphSize,
  labelFontSize,
  uiFontSize,
  showModelLabel,
  t,
  resolvedProviderSvg,
  shortModel,
  modelMenuOptions,
  hasThinking,
  shortThinking,
  thinkingMenuOptions,
  hasMode,
  shortMode,
  modeIcon,
  modeMenuOptions,
  optionControls,
  effectiveOptions,
  onSetOption,
  hasMainAgent,
  shouldAttachMainContext,
  onToggleMainContext,
}: CompactAgentControlsSheetProps) {
  const scopeId = useId();
  const { width: windowWidth } = useWindowDimensions();
  const useSheet = Platform.OS !== "web" || compact || isTouch || windowWidth < 520;
  const { colors } = theme;

  const [activeView, setActiveView] = useState<SheetDrillView>("root");
  const [searchQuery, setSearchQuery] = useState("");
  const [frameWidth, setFrameWidth] = useState<number | undefined>(undefined);
  const [measuredFull, setMeasuredFull] = useState<{ key: string; width: number } | null>(null);

  useEffect(() => {
    if (!open) {
      setActiveView("root");
      setSearchQuery("");
    }
  }, [open]);

  useEffect(() => {
    if (!open || useSheet) return;
    return watchPopoverDismiss(scopeId, () => onOpenChange(false));
  }, [open, useSheet, scopeId, onOpenChange]);

  const measureKey = `${glyphSize}|${labelFontSize}|${shortModel}|${hasThinking ? shortThinking : ""}`;
  const estimatedFullWidth = useMemo(() => {
    const charWidth = labelFontSize * 0.62;
    const modelPx = Array.from(shortModel).length * charWidth;
    const thinkingPx = hasThinking ? Array.from(shortThinking).length * charWidth + 5 : 0;
    return 16 + glyphSize + 5 + modelPx + thinkingPx;
  }, [glyphSize, labelFontSize, shortModel, hasThinking, shortThinking]);

  const estimatedInitialFrameWidth = Math.max(
    80,
    panelWidth - 64 - discSize * 3 - (isTouch ? 8 : 16),
  );

  const triggerLabels = resolveModelTriggerLabels({
    hasThinking: hasThinking && showModelLabel,
    availableWidth: frameWidth ?? estimatedInitialFrameWidth,
    fullWidth: measuredFull?.key === measureKey ? measuredFull.width : undefined,
    estimatedFullWidth,
  });

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    if (!normalizedSearch) return modelMenuOptions;
    return modelMenuOptions.filter(
      (m) =>
        m.label.toLowerCase().includes(normalizedSearch) ||
        (m.subtitle && m.subtitle.toLowerCase().includes(normalizedSearch)) ||
        (m.section && m.section.toLowerCase().includes(normalizedSearch)),
    );
  }, [modelMenuOptions, normalizedSearch]);

  const activeSelectControl = useMemo(() => {
    if (!activeView.startsWith("option:")) return null;
    const key = activeView.slice("option:".length);
    const found = optionControls.find((c) => c.key === key && c.type === "select");
    return found && found.type === "select" ? found : null;
  }, [activeView, optionControls]);

  const sheetTitle = useMemo(() => {
    if (activeView === "model") return t("modelLabel");
    if (activeView === "thinking") return t("thinkingLabel");
    if (activeView === "mode") return t("modeLabel");
    if (activeSelectControl) return activeSelectControl.label;
    return t("selectModelTitle");
  }, [activeView, activeSelectControl, t]);

  const renderBackBar = () => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("backAction")}
      onPress={() => {
        setActiveView("root");
        setSearchQuery("");
      }}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
        },
        pointerCursorStyle,
      ]}
    >
      <Icon name="ChevronLeft" size={15} color={colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={{
          fontSize: Math.max(12, uiFontSize - 1),
          fontWeight: "500",
          color: colors.foregroundMuted,
        }}
      >
        {t("backAction")}
      </Text>
    </Pressable>
  );

  const renderSearchBar = (autoFocusInput: boolean) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: useSheet ? 9 : 7,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      }}
    >
      <Icon name="Search" size={14} color={colors.foregroundMuted} />
      <TextInput
        autoFocus={autoFocusInput}
        value={searchQuery}
        onChangeText={setSearchQuery}
        placeholder={t("searchModelsPlaceholder")}
        placeholderTextColor={colors.foregroundMuted}
        accessibilityLabel={t("searchModelsPlaceholder")}
        style={[
          {
            flex: 1,
            minWidth: 0,
            padding: 0,
            fontSize: uiFontSize,
            color: colors.foreground,
          },
          noOutlineInputStyle,
        ]}
      />
      {searchQuery.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Clear"
          onPress={() => setSearchQuery("")}
          style={[
            {
              width: 18,
              height: 18,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
            },
            pointerCursorStyle,
          ]}
        >
          <Icon name="X" size={12} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );

  const renderBody = () => {
    if (activeView === "model") {
      return (
        <View>
          {renderBackBar()}
          {modelMenuOptions.length > 5 ? renderSearchBar(!useSheet) : null}
          {renderOptionListRows({
            options: filteredModels,
            emptyLabel: t("pickerNoResults"),
            useSheet,
            uiFontSize,
            colors,
            onSelectOption: (opt) => {
              onOpenChange(false);
              opt.onSelect();
            },
          })}
        </View>
      );
    }

    if (activeView === "thinking") {
      return (
        <View>
          {renderBackBar()}
          {renderOptionListRows({
            options: thinkingMenuOptions,
            emptyLabel: t("pickerNoResults"),
            useSheet,
            uiFontSize,
            colors,
            onSelectOption: (opt) => {
              opt.onSelect();
              setActiveView("root");
            },
          })}
        </View>
      );
    }

    if (activeView === "mode") {
      return (
        <View>
          {renderBackBar()}
          {renderOptionListRows({
            options: modeMenuOptions,
            emptyLabel: t("pickerNoResults"),
            useSheet,
            uiFontSize,
            colors,
            onSelectOption: (opt) => {
              opt.onSelect();
              setActiveView("root");
            },
          })}
        </View>
      );
    }

    if (activeSelectControl) {
      const rawVal = effectiveOptions[activeSelectControl.key];
      const activeVal =
        typeof rawVal === "string"
          ? rawVal
          : (activeSelectControl.defaultValue ?? activeSelectControl.choices[0]?.value ?? "");
      const selectOpts: MenuOption[] = activeSelectControl.choices.map((ch) => ({
        id: ch.value,
        label: ch.label,
        subtitle: ch.description,
        selected: ch.value === activeVal,
        onSelect: () => onSetOption(activeSelectControl.key, ch.value),
      }));
      return (
        <View>
          {renderBackBar()}
          {renderOptionListRows({
            options: selectOpts,
            emptyLabel: t("pickerNoResults"),
            useSheet,
            uiFontSize,
            colors,
            onSelectOption: (opt) => {
              opt.onSelect();
              setActiveView("root");
            },
          })}
        </View>
      );
    }

    // Root View (`CompactModelSheet` root: optional search + Paseo `sheetRow` settings list)
    return (
      <View>
        {modelMenuOptions.length > 1 ? renderSearchBar(!useSheet) : null}

        {normalizedSearch.length > 0 ? (
          renderOptionListRows({
            options: filteredModels,
            emptyLabel: t("pickerNoResults"),
            useSheet,
            uiFontSize,
            colors,
            onSelectOption: (opt) => {
              onOpenChange(false);
              opt.onSelect();
            },
          })
        ) : (
          <View
            style={{
              paddingHorizontal: useSheet ? 10 : 6,
              paddingVertical: useSheet ? 10 : 6,
              gap: useSheet ? 6 : 3,
            }}
          >
            {modelMenuOptions.length > 0 ? (
              <SheetControlRow
                iconSvg={resolvedProviderSvg}
                iconName="Cpu"
                iconColor={colors.foregroundMuted}
                label={t("modelLabel")}
                value={shortModel}
                hasChevron={modelMenuOptions.length > 1}
                useSheet={useSheet}
                uiFontSize={uiFontSize}
                colors={colors}
                onPress={() => {
                  if (modelMenuOptions.length > 1) {
                    setActiveView("model");
                  }
                }}
              />
            ) : null}

            {hasThinking ? (
              <SheetControlRow
                iconName="Brain"
                iconColor={colors.foregroundMuted}
                label={t("thinkingLabel")}
                value={shortThinking}
                hasChevron
                useSheet={useSheet}
                uiFontSize={uiFontSize}
                colors={colors}
                onPress={() => setActiveView("thinking")}
              />
            ) : null}

            {hasMode ? (
              <SheetControlRow
                iconName={modeIcon}
                iconColor={colors.foregroundMuted}
                label={t("modeLabel")}
                value={shortMode}
                hasChevron
                useSheet={useSheet}
                uiFontSize={uiFontSize}
                colors={colors}
                onPress={() => setActiveView("mode")}
              />
            ) : null}

            {optionControls.map((ctrl) => {
              if (ctrl.type === "toggle") {
                const rawVal = effectiveOptions[ctrl.key];
                const checked =
                  typeof rawVal === "boolean" ? rawVal : Boolean(ctrl.defaultValue);
                const iconName = normalizeControlIcon(
                  ctrl.icon,
                  ctrl.key === "fast_mode" ? "Zap" : "SlidersHorizontal",
                );
                return (
                  <SheetControlRow
                    key={ctrl.key}
                    iconName={iconName}
                    iconColor={checked ? colors.statusWarning : colors.foregroundMuted}
                    label={ctrl.label}
                    value={checked ? t("featureOn") : t("featureOff")}
                    valueActive={checked}
                    useSheet={useSheet}
                    uiFontSize={uiFontSize}
                    colors={colors}
                    onPress={() => onSetOption(ctrl.key, !checked)}
                  />
                );
              }

              const rawVal = effectiveOptions[ctrl.key];
              const activeVal =
                typeof rawVal === "string"
                  ? rawVal
                  : (ctrl.defaultValue ?? ctrl.choices[0]?.value ?? "");
              const activeChoice = ctrl.choices.find((c) => c.value === activeVal);
              return (
                <SheetControlRow
                  key={ctrl.key}
                  iconName={normalizeControlIcon(ctrl.icon, "SlidersHorizontal")}
                  iconColor={colors.foregroundMuted}
                  label={ctrl.label}
                  value={activeChoice?.label ?? activeVal}
                  hasChevron
                  useSheet={useSheet}
                  uiFontSize={uiFontSize}
                  colors={colors}
                  onPress={() => setActiveView(`option:${ctrl.key}`)}
                />
              );
            })}

            {hasMainAgent ? (
              <SheetControlRow
                iconName="Link2"
                iconColor={shouldAttachMainContext ? colors.accent : colors.foregroundMuted}
                label={t("mainContextToggleLabel")}
                value={shouldAttachMainContext ? t("featureOn") : t("featureOff")}
                valueActive={shouldAttachMainContext}
                useSheet={useSheet}
                uiFontSize={uiFontSize}
                colors={colors}
                onPress={onToggleMainContext}
              />
            ) : null}
          </View>
        )}
      </View>
    );
  };

  const popoverWidth = Math.max(230, Math.min(310, panelWidth - 28));

  return (
    <View
      {...popoverScopeProps(scopeId)}
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        if (w > 0 && (frameWidth === undefined || Math.abs(w - frameWidth) >= 1)) {
          setFrameWidth(w);
        }
      }}
      style={{
        position: "relative",
        minWidth: 0,
        flexGrow: 1,
        flexShrink: 1,
        flexDirection: "row",
        alignItems: "center",
        zIndex: open ? 45 : 1,
      }}
    >
      {/* Hidden natural-width measurer for `resolveModelTriggerLabels` (`Fable 5.2 High` vs `Fable 5.2`) */}
      {showModelLabel && hasThinking ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            if (w > 0 && (measuredFull?.key !== measureKey || Math.abs(measuredFull.width - w) >= 1)) {
              setMeasuredFull({ key: measureKey, width: w });
            }
          }}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            opacity: 0,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 8,
            gap: 4,
          }}
        >
          <View style={{ width: glyphSize - 1, height: 1 }} />
          <Text numberOfLines={1} style={{ fontSize: labelFontSize }}>
            {shortModel}
          </Text>
          <Text numberOfLines={1} style={{ fontSize: labelFontSize }}>
            {shortThinking}
          </Text>
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          hasThinking && showModelLabel
            ? `${t("modelLabel")}: ${shortModel} (${shortThinking})`
            : `${t("modelLabel")}: ${shortModel}`
        }
        accessibilityState={{ expanded: open }}
        onPress={() => onOpenChange(!open)}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
          showModelLabel
            ? {
                height: discSize,
                minWidth: 0,
                flexShrink: 1,
                paddingHorizontal: 8,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                backgroundColor: open || pressed || hovered ? colors.surface2 : "transparent",
              }
            : {
                width: discSize,
                height: discSize,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: open || pressed || hovered ? colors.surface2 : "transparent",
              },
          pointerCursorStyle,
        ]}
      >
        {resolvedProviderSvg ? (
          <Icon
            icon={{ svg: resolvedProviderSvg }}
            size={glyphSize - 1}
            color={open ? colors.foreground : colors.foregroundMuted}
          />
        ) : (
          <Icon
            name="Cpu"
            size={glyphSize - 1}
            color={open ? colors.foreground : colors.foregroundMuted}
          />
        )}

        {showModelLabel ? (
          <View
            style={{
              minWidth: 0,
              flexShrink: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
            }}
          >
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{
                minWidth: 0,
                flexShrink: 1,
                fontSize: labelFontSize,
                color: open ? colors.foreground : colors.foregroundMuted,
              }}
            >
              {shortModel}
            </Text>
            {hasThinking && triggerLabels === "modelAndThinking" ? (
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 0,
                  fontSize: labelFontSize,
                  color: palette.foregroundExtraMuted,
                }}
              >
                {shortThinking}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>

      {open && !useSheet ? (
        <View
          style={{
            position: "absolute",
            bottom: "100%",
            left: 0,
            marginBottom: 6,
            width: popoverWidth,
            maxHeight: 380,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 12,
            shadowColor: "#000",
            shadowOpacity: 0.24,
            shadowRadius: 14,
            shadowOffset: { width: 0, height: 6 },
            overflow: "hidden",
            zIndex: 55,
          }}
        >
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: Math.max(11, uiFontSize - 1),
                fontWeight: "600",
                color: colors.foregroundMuted,
              }}
            >
              {sheetTitle}
            </Text>
          </View>
          <ScrollView style={{ maxHeight: 330 }}>{renderBody()}</ScrollView>
        </View>
      ) : null}

      {useSheet ? (
        <Modal title={sheetTitle} open={open} onOpenChange={onOpenChange}>
          <Modal.Content scrollable contentContainerStyle={{ padding: 0, gap: 0 }}>
            {renderBody()}
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

export interface AggregatedFeaturesControlProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  compact: boolean;
  isTouch: boolean;
  panelWidth: number;
  discSize: number;
  glyphSize: number;
  uiFontSize: number;
  t: TranslateFn;
  optionControls: readonly AgentOptionControl[];
  effectiveOptions: Readonly<Record<string, JsonValue>>;
  onSetOption(key: string, value: JsonValue): void;
  hasMainAgent: boolean;
  shouldAttachMainContext: boolean;
  onToggleMainContext(): void;
}

/**
 * Matches Paseo's `agent-controls-features` (`MOD 5099` `aggregateFeatures: true`):
 * Used in `"condensed"` and `"tight"` densities so secondary option controls + main context toggle
 * collapse into a single `Settings2` (`SlidersHorizontal`) icon button instead of overflowing.
 */
export function AggregatedFeaturesControl({
  open,
  onOpenChange,
  theme,
  compact,
  isTouch,
  panelWidth,
  discSize,
  glyphSize,
  uiFontSize,
  t,
  optionControls,
  effectiveOptions,
  onSetOption,
  hasMainAgent,
  shouldAttachMainContext,
  onToggleMainContext,
}: AggregatedFeaturesControlProps) {
  const scopeId = useId();
  const { width: windowWidth } = useWindowDimensions();
  const useSheet = Platform.OS !== "web" || compact || isTouch || windowWidth < 520;
  const { colors } = theme;

  const [activeOptionKey, setActiveOptionKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setActiveOptionKey(null);
  }, [open]);

  useEffect(() => {
    if (!open || useSheet) return;
    return watchPopoverDismiss(scopeId, () => onOpenChange(false));
  }, [open, useSheet, scopeId, onOpenChange]);

  const hasActiveToggle = useMemo(
    () =>
      optionControls.some((ctrl) => {
        if (ctrl.type !== "toggle") return false;
        const raw = effectiveOptions[ctrl.key];
        return typeof raw === "boolean" ? raw : Boolean(ctrl.defaultValue);
      }),
    [optionControls, effectiveOptions],
  );

  const activeSelectControl = useMemo(() => {
    if (!activeOptionKey) return null;
    const found = optionControls.find((c) => c.key === activeOptionKey && c.type === "select");
    return found && found.type === "select" ? found : null;
  }, [activeOptionKey, optionControls]);

  const renderFeaturesBody = () => {
    if (activeSelectControl) {
      const rawVal = effectiveOptions[activeSelectControl.key];
      const activeVal =
        typeof rawVal === "string"
          ? rawVal
          : (activeSelectControl.defaultValue ?? activeSelectControl.choices[0]?.value ?? "");
      const selectOpts: MenuOption[] = activeSelectControl.choices.map((ch) => ({
        id: ch.value,
        label: ch.label,
        subtitle: ch.description,
        selected: ch.value === activeVal,
        onSelect: () => onSetOption(activeSelectControl.key, ch.value),
      }));
      return (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("backAction")}
            onPress={() => setActiveOptionKey(null)}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
              {
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
              },
              pointerCursorStyle,
            ]}
          >
            <Icon name="ChevronLeft" size={15} color={colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={{
                fontSize: Math.max(12, uiFontSize - 1),
                fontWeight: "500",
                color: colors.foregroundMuted,
              }}
            >
              {t("backAction")}
            </Text>
          </Pressable>
          {renderOptionListRows({
            options: selectOpts,
            emptyLabel: t("pickerNoResults"),
            useSheet,
            uiFontSize,
            colors,
            onSelectOption: (opt) => {
              opt.onSelect();
              setActiveOptionKey(null);
            },
          })}
        </View>
      );
    }

    return (
      <View
        style={{
          paddingHorizontal: useSheet ? 10 : 6,
          paddingVertical: useSheet ? 10 : 6,
          gap: useSheet ? 6 : 3,
        }}
      >
        {optionControls.map((ctrl) => {
          if (ctrl.type === "toggle") {
            const rawVal = effectiveOptions[ctrl.key];
            const checked =
              typeof rawVal === "boolean" ? rawVal : Boolean(ctrl.defaultValue);
            const iconName = normalizeControlIcon(
              ctrl.icon,
              ctrl.key === "fast_mode" ? "Zap" : "SlidersHorizontal",
            );
            return (
              <SheetControlRow
                key={ctrl.key}
                iconName={iconName}
                iconColor={checked ? colors.statusWarning : colors.foregroundMuted}
                label={ctrl.label}
                value={checked ? t("featureOn") : t("featureOff")}
                valueActive={checked}
                useSheet={useSheet}
                uiFontSize={uiFontSize}
                colors={colors}
                onPress={() => onSetOption(ctrl.key, !checked)}
              />
            );
          }

          const rawVal = effectiveOptions[ctrl.key];
          const activeVal =
            typeof rawVal === "string"
              ? rawVal
              : (ctrl.defaultValue ?? ctrl.choices[0]?.value ?? "");
          const activeChoice = ctrl.choices.find((c) => c.value === activeVal);
          return (
            <SheetControlRow
              key={ctrl.key}
              iconName={normalizeControlIcon(ctrl.icon, "SlidersHorizontal")}
              iconColor={colors.foregroundMuted}
              label={ctrl.label}
              value={activeChoice?.label ?? activeVal}
              hasChevron
              useSheet={useSheet}
              uiFontSize={uiFontSize}
              colors={colors}
              onPress={() => setActiveOptionKey(ctrl.key)}
            />
          );
        })}

        {hasMainAgent ? (
          <SheetControlRow
            iconName="Link2"
            iconColor={shouldAttachMainContext ? colors.accent : colors.foregroundMuted}
            label={t("mainContextToggleLabel")}
            value={shouldAttachMainContext ? t("featureOn") : t("featureOff")}
            valueActive={shouldAttachMainContext}
            useSheet={useSheet}
            uiFontSize={uiFontSize}
            colors={colors}
            onPress={onToggleMainContext}
          />
        ) : null}
      </View>
    );
  };

  const popoverWidth = Math.max(220, Math.min(280, panelWidth - 28));
  const title = activeSelectControl ? activeSelectControl.label : t("featuresLabel");

  return (
    <View
      {...popoverScopeProps(scopeId)}
      style={{ position: "relative", flexShrink: 0, zIndex: open ? 45 : 1 }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("featuresLabel")}
        accessibilityState={{ expanded: open }}
        onPress={() => onOpenChange(!open)}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
          {
            width: discSize,
            height: discSize,
            borderRadius: 999,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: open || pressed || hovered ? colors.surface2 : "transparent",
          },
          pointerCursorStyle,
        ]}
      >
        <Icon
          name="SlidersHorizontal"
          size={glyphSize}
          color={
            hasActiveToggle
              ? colors.statusWarning
              : open
                ? colors.foreground
                : colors.foregroundMuted
          }
        />
      </Pressable>

      {open && !useSheet ? (
        <View
          style={{
            position: "absolute",
            bottom: "100%",
            right: 0,
            marginBottom: 6,
            width: popoverWidth,
            maxHeight: 340,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 12,
            shadowColor: "#000",
            shadowOpacity: 0.24,
            shadowRadius: 14,
            shadowOffset: { width: 0, height: 6 },
            overflow: "hidden",
            zIndex: 55,
          }}
        >
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: Math.max(11, uiFontSize - 1),
                fontWeight: "600",
                color: colors.foregroundMuted,
              }}
            >
              {title}
            </Text>
          </View>
          <ScrollView style={{ maxHeight: 290 }}>{renderFeaturesBody()}</ScrollView>
        </View>
      ) : null}

      {useSheet ? (
        <Modal title={title} open={open} onOpenChange={onOpenChange}>
          <Modal.Content scrollable contentContainerStyle={{ padding: 0, gap: 0 }}>
            {renderFeaturesBody()}
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
