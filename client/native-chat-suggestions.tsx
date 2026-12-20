import type { PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import {
  useAgent,
  useComposers,
  usePaseo,
  useRpc,
  useSettings,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { deriveSidechatPalette } from "../shared/appearance";
import { starterSuggestionsRpc } from "../shared/contracts";
import {
  cycleSuggestionIndex,
  resolveEffectiveNextPromptDisplay,
} from "../shared/ghost-text";
import {
  DEFAULT_SIDECHAT_SETTINGS,
  sidechatSettings,
  type MainChatNextPromptAction,
  type MainChatNextPromptStyle,
} from "../shared/settings";
import type { StarterPromptItem } from "../shared/starters";
import {
  subscribeMainChatNextPromptActionPreference,
  subscribeMainChatNextPromptsPreference,
  subscribeMainChatNextPromptStylePreference,
} from "./handoff";
import { useMessages } from "./messages";
import { Spinner } from "./spinner";
import {
  pointerCursorStyle,
  useHostAppearance,
  useNativeComposerGhostText,
} from "./web";

export interface NativeChatFooterItemProps extends PluginHostProps {
  agentId: string;
  openScreen?: (input: PluginOpenScreenInput) => void;
}

/**
 * Renders contextual "Next Suggest Prompts" for Paseo's native Chat via `client.addChatFooterItem`:
 *
 * - Supports three display styles (`both`, `inline`, `list`):
 *   - `inline`: Renders ghost-text directly inside the native composer (`Tab` to accept,
 *     `Alt+Down`/`Alt+Up` to cycle) with zero vertical footprint in the chat timeline.
 *   - `list`: Renders clickable rows below the latest reply (primary click sends or fills per
 *     settings; trailing icon performs the alternate action).
 *   - `both`: Shows both surfaces in sync (with a `Tab` badge marking the active ghost item).
 * - Hidden while the agent is running, waiting on permissions, on empty chats, or when disabled.
 */
export function NativeChatSuggestionsFooter({
  theme,
  host,
  layout,
  agentId,
}: NativeChatFooterItemProps) {
  const { colors } = theme;
  const palette = useMemo(() => deriveSidechatPalette(colors), [colors]);
  const appearance = useHostAppearance();
  const { t, locale } = useMessages();
  const toast = useToast();
  const paseo = usePaseo();

  const [anchorNode, setAnchorNode] = useState<unknown>(null);

  const settingsState = useSettings(sidechatSettings);
  const [liveEnabledOverride, setLiveEnabledOverride] = useState<boolean | null>(null);
  const [liveActionOverride, setLiveActionOverride] = useState<MainChatNextPromptAction | null>(
    null,
  );
  const [liveStyleOverride, setLiveStyleOverride] = useState<MainChatNextPromptStyle | null>(null);

  useEffect(() => {
    const unsubEnabled = subscribeMainChatNextPromptsPreference((enabled) => {
      setLiveEnabledOverride(enabled);
    });
    const unsubAction = subscribeMainChatNextPromptActionPreference((action) => {
      setLiveActionOverride(action);
    });
    const unsubStyle = subscribeMainChatNextPromptStylePreference((style) => {
      setLiveStyleOverride(style);
    });
    return () => {
      unsubEnabled();
      unsubAction();
      unsubStyle();
    };
  }, []);

  const readyEnabled =
    settingsState.status === "ready" ? settingsState.values.showMainChatNextPrompts : null;
  const readyAction =
    settingsState.status === "ready" ? settingsState.values.mainChatNextPromptAction : null;
  const readyStyle =
    settingsState.status === "ready" ? settingsState.values.mainChatNextPromptStyle : null;

  useEffect(() => {
    if (readyEnabled !== null) {
      setLiveEnabledOverride(null);
    }
  }, [readyEnabled]);

  useEffect(() => {
    if (readyAction !== null) {
      setLiveActionOverride(null);
    }
  }, [readyAction]);

  useEffect(() => {
    if (readyStyle !== null) {
      setLiveStyleOverride(null);
    }
  }, [readyStyle]);

  const prefs =
    settingsState.status === "ready" ? settingsState.values : DEFAULT_SIDECHAT_SETTINGS;
  const featureEnabled =
    liveEnabledOverride !== null ? liveEnabledOverride : prefs.showMainChatNextPrompts;
  const clickAction: MainChatNextPromptAction =
    liveActionOverride !== null ? liveActionOverride : prefs.mainChatNextPromptAction;
  const displayStyle: MainChatNextPromptStyle =
    liveStyleOverride !== null ? liveStyleOverride : prefs.mainChatNextPromptStyle;

  const { showInlineGhost, showFooterList } = resolveEffectiveNextPromptDisplay(
    displayStyle,
    Platform.OS === "web",
  );

  const agent = useAgent(agentId);
  const workspace = useWorkspace(agent?.workspaceId ?? "");
  const composers = useComposers({ agentId });
  const mainComposer = composers[0] ?? null;
  const callStarterSuggestions = useRpc(starterSuggestionsRpc);

  const prevStatusRef = useRef<string | undefined>(agent?.status);
  const [turnSettleEpoch, setTurnSettleEpoch] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [filledItemId, setFilledItemId] = useState<string | null>(null);
  const [sendingItemId, setSendingItemId] = useState<string | null>(null);
  const [activeGhostIndex, setActiveGhostIndex] = useState(0);
  const [manualOverride, setManualOverride] = useState<{
    agentId: string;
    cacheKey: string | null;
    starters: StarterPromptItem[];
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    setDismissedKey(null);
    setFilledItemId(null);
    setSendingItemId(null);
    setActiveGhostIndex(0);
    setManualOverride(null);
    prevStatusRef.current = agent?.status;
  }, [agentId]);

  useEffect(() => {
    const nextStatus = agent?.status;
    if (prevStatusRef.current === "running" && nextStatus === "idle") {
      setTurnSettleEpoch((n) => n + 1);
      setDismissedKey(null);
      setFilledItemId(null);
      setSendingItemId(null);
      setActiveGhostIndex(0);
      setManualOverride(null);
    } else if (nextStatus === "running") {
      setSendingItemId(null);
    }
    prevStatusRef.current = nextStatus;
  }, [agent?.status]);

  const isEligibleMainAgent = Boolean(
    featureEnabled &&
      agent &&
      !agent.background &&
      agent.labels?.["paseo-better-sidechat"] !== "1" &&
      agent.status === "idle" &&
      agent.attentionReason !== "permission",
  );

  const settledStamp = isEligibleMainAgent
    ? `${turnSettleEpoch}:${agent?.updatedAt ?? ""}:${prefs.starterModelMode}`
    : "";
  const requestedMode = prefs.starterModelMode === "off" ? "instant" : "ai";

  const suggestionsQuery = useQuery({
    queryKey: [
      "native-chat-next-prompts",
      host.id,
      agentId,
      settledStamp,
      locale,
      requestedMode,
    ] as const,
    enabled: isEligibleMainAgent && dismissedKey !== settledStamp,
    staleTime: 5 * 60_000,
    queryFn: () =>
      callStarterSuggestions({
        agentId,
        workspaceId: agent?.workspaceId,
        projectId: workspace?.projectId,
        locale,
        target: "main_chat",
        mode: requestedMode,
        forceRefresh: false,
      }),
  });

  const activeCacheKey = suggestionsQuery.data?.cacheKey ?? null;

  const handleRefresh = useCallback(async () => {
    if (!isEligibleMainAgent || refreshing || sendingItemId) return;
    setRefreshing(true);
    setFilledItemId(null);
    setActiveGhostIndex(0);
    try {
      const refreshed = await callStarterSuggestions({
        agentId,
        workspaceId: agent?.workspaceId,
        projectId: workspace?.projectId,
        locale,
        target: "main_chat",
        mode: requestedMode,
        forceRefresh: true,
      });
      if (refreshed.starters.length > 0) {
        setManualOverride({
          agentId,
          cacheKey: refreshed.cacheKey ?? activeCacheKey,
          starters: refreshed.starters,
        });
      }
    } catch {
      // Keep existing suggestions on transient failure.
    } finally {
      setRefreshing(false);
    }
  }, [
    isEligibleMainAgent,
    refreshing,
    sendingItemId,
    callStarterSuggestions,
    agentId,
    agent?.workspaceId,
    workspace?.projectId,
    locale,
    requestedMode,
    activeCacheKey,
  ]);

  const handleFillComposer = useCallback(
    (item: StarterPromptItem) => {
      if (sendingItemId) return;
      if (!mainComposer) {
        toast.error(t("mainNextPromptFillUnavailable"));
        return;
      }
      mainComposer.setPrompt(item.prompt);
      setFilledItemId(item.id);
      void mainComposer
        .focus({
          selection: { start: item.prompt.length, end: item.prompt.length },
        })
        .catch(() => {});
    },
    [mainComposer, sendingItemId, t, toast],
  );

  const handleSendPrompt = useCallback(
    async (item: StarterPromptItem) => {
      if (sendingItemId) return;
      setSendingItemId(item.id);
      try {
        await paseo.agents.ref(agentId).send(item.prompt);
      } catch (error) {
        setSendingItemId(null);
        toast.error(
          error instanceof Error ? error.message : t("mainNextPromptSendFailed"),
        );
      }
    },
    [agentId, paseo, sendingItemId, t, toast],
  );

  const items = useMemo<StarterPromptItem[]>(() => {
    if (
      manualOverride &&
      manualOverride.agentId === agentId &&
      manualOverride.cacheKey === activeCacheKey &&
      manualOverride.starters.length > 0
    ) {
      return manualOverride.starters;
    }
    if (
      suggestionsQuery.data &&
      suggestionsQuery.data.source !== "default" &&
      suggestionsQuery.data.starters.length > 0
    ) {
      return suggestionsQuery.data.starters;
    }
    return [];
  }, [manualOverride, agentId, activeCacheKey, suggestionsQuery.data]);

  const safeGhostIndex = items.length > 0 ? activeGhostIndex % items.length : 0;
  const activeGhostItem = items[safeGhostIndex] ?? null;

  const isLoading =
    refreshing ||
    (isEligibleMainAgent &&
      dismissedKey !== settledStamp &&
      (suggestionsQuery.isLoading || suggestionsQuery.isFetching));

  const ghostEnabled = Boolean(
    showInlineGhost &&
      isEligibleMainAgent &&
      dismissedKey !== settledStamp &&
      !isLoading &&
      !sendingItemId &&
      activeGhostItem,
  );

  const handleAcceptGhost = useCallback(() => {
    if (!activeGhostItem) return;
    handleFillComposer(activeGhostItem);
  }, [activeGhostItem, handleFillComposer]);

  const handleCycleGhost = useCallback(
    (delta: -1 | 1) => {
      setActiveGhostIndex((prev) => cycleSuggestionIndex(prev, delta, items.length));
    },
    [items.length],
  );

  useNativeComposerGhostText({
    anchorNode,
    enabled: ghostEnabled,
    prompt: activeGhostItem?.prompt ?? null,
    composerPrompt: mainComposer?.prompt ?? "",
    activeIndex: safeGhostIndex,
    suggestionCount: items.length,
    ghostTextColor: palette.foregroundExtraMuted,
    badgeTextColor: colors.foregroundMuted,
    badgeBorderColor: colors.border,
    badgeBgColor: colors.surface2,
    onAccept: handleAcceptGhost,
    onCycle: handleCycleGhost,
  });

  // Only show loading skeletons after a live turn just finished (`turnSettleEpoch > 0`) or
  // when the user explicitly clicked Refresh — avoids flashing skeletons on brand-new empty chats.
  const showLoadingSkeleton = Boolean(
    isLoading && (refreshing || turnSettleEpoch > 0 || items.length > 0),
  );

  if (!isEligibleMainAgent || dismissedKey === settledStamp) {
    return null;
  }

  // Inline-only mode: render an invisible zero-height DOM anchor so the ghost-text hook can
  // scope strictly to this chat pane's native `<textarea>` without taking timeline space.
  if (!showFooterList) {
    return (
      <View
        ref={setAnchorNode}
        pointerEvents="none"
        style={{ width: 0, height: 0, overflow: "hidden" }}
      />
    );
  }

  // Empty chat (no assistant reply yet) or failed with no suggestions: keep native chat clean.
  if (!showLoadingSkeleton && items.length === 0) {
    return (
      <View
        ref={setAnchorNode}
        pointerEvents="none"
        style={{ width: 0, height: 0, overflow: "hidden" }}
      />
    );
  }

  const compact = layout.compact;
  const labelFontSize = Math.max(11, appearance.uiBaseFontSize - 1);
  const itemFontSize = Math.max(12, appearance.uiBaseFontSize);
  const defaultSends = clickAction === "send";

  return (
    <View
      ref={setAnchorNode}
      style={{
        width: "100%",
        marginTop: 10,
        marginBottom: 4,
        gap: 6,
      }}
    >
      {/* Compact Header Row */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 2,
        }}
      >
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          {showLoadingSkeleton ? (
            <Spinner size={11} color={colors.accent} label={t("mainNextPromptsGenerating")} />
          ) : (
            <Icon name="Sparkles" size={11} color={colors.accent} />
          )}
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 1,
              fontSize: labelFontSize,
              color: colors.foregroundMuted,
            }}
          >
            {showLoadingSkeleton ? t("mainNextPromptsGenerating") : t("mainNextPromptsTitle")}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("mainNextPromptsRefresh")}
            disabled={showLoadingSkeleton || Boolean(sendingItemId)}
            onPress={() => {
              void handleRefresh();
            }}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
              {
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                opacity: showLoadingSkeleton || Boolean(sendingItemId) ? 0.45 : 1,
                backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
              },
              pointerCursorStyle,
            ]}
          >
            <Icon name="RotateCw" size={12} color={colors.foregroundMuted} />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("mainNextPromptsDismiss")}
            disabled={Boolean(sendingItemId)}
            onPress={() => setDismissedKey(settledStamp)}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
              {
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                opacity: sendingItemId ? 0.45 : 1,
                backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
              },
              pointerCursorStyle,
            ]}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      {/* Suggestion Items (steady-height skeleton while generating, split primary + secondary buttons once ready) */}
      <View style={{ gap: 6 }}>
        {showLoadingSkeleton
          ? [0, 1, 2].map((idx) => (
              <View
                key={`next-prompt-skeleton-${idx}`}
                style={{
                  minHeight: compact ? 40 : 34,
                  paddingHorizontal: 11,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  opacity: 0.72,
                }}
              >
                <View
                  style={{
                    width: 13,
                    height: 13,
                    borderRadius: 4,
                    backgroundColor: colors.surface2,
                  }}
                />
                <View
                  style={{
                    height: 10,
                    width: `${68 - idx * 10}%`,
                    borderRadius: 5,
                    backgroundColor: colors.surface2,
                  }}
                />
              </View>
            ))
          : items.map((item, idx) => {
              const isFilled = filledItemId === item.id;
              const isSendingThis = sendingItemId === item.id;
              const isGhostTarget = showInlineGhost && idx === safeGhostIndex;
              const rowDisabled = Boolean(sendingItemId);

              return (
                <View
                  key={item.id}
                  style={{
                    minHeight: compact ? 40 : 34,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor:
                      isFilled || isSendingThis ? palette.accentSoftBorder : colors.border,
                    backgroundColor: colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    overflow: "hidden",
                    opacity: rowDisabled && !isSendingThis ? 0.55 : 1,
                  }}
                >
                  {/* Primary action area (click row to Send or Fill per setting) */}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    accessibilityHint={
                      defaultSends ? t("mainNextPromptSendHint") : t("mainNextPromptFillHint")
                    }
                    disabled={rowDisabled}
                    onPress={() => {
                      if (defaultSends) {
                        void handleSendPrompt(item);
                      } else {
                        handleFillComposer(item);
                      }
                    }}
                    style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                      {
                        flex: 1,
                        minWidth: 0,
                        minHeight: compact ? 38 : 32,
                        paddingLeft: 11,
                        paddingRight: 8,
                        paddingVertical: 7,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                      },
                      !rowDisabled ? pointerCursorStyle : undefined,
                    ]}
                  >
                    {isSendingThis ? (
                      <Spinner size={13} color={colors.accent} label={item.title} />
                    ) : (
                      <Icon name={item.icon} size={13} color={colors.accent} />
                    )}
                    <Text
                      numberOfLines={2}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: itemFontSize,
                        lineHeight: Math.round(itemFontSize * 1.38),
                        color: colors.foreground,
                      }}
                    >
                      {item.title}
                    </Text>
                    {isGhostTarget && !compact ? (
                      <View
                        style={{
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 4,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface2,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 10,
                            fontWeight: "500",
                            color: colors.foregroundMuted,
                          }}
                        >
                          Tab
                        </Text>
                      </View>
                    ) : null}
                    <Icon
                      name={
                        defaultSends
                          ? "ArrowUpRight"
                          : isFilled
                            ? "Check"
                            : "CornerDownLeft"
                      }
                      size={12}
                      color={
                        !defaultSends && isFilled ? colors.accent : colors.foregroundMuted
                      }
                    />
                  </Pressable>

                  {/* Trailing secondary icon button (performs opposite action: Fill when default is Send, or Send when default is Fill) */}
                  <View
                    style={{
                      width: 1,
                      alignSelf: "stretch",
                      marginVertical: 6,
                      backgroundColor: colors.border,
                    }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      defaultSends
                        ? t("mainNextPromptFillAction")
                        : t("mainNextPromptSendAction")
                    }
                    accessibilityHint={
                      defaultSends ? t("mainNextPromptFillHint") : t("mainNextPromptSendHint")
                    }
                    disabled={rowDisabled}
                    onPress={() => {
                      if (defaultSends) {
                        handleFillComposer(item);
                      } else {
                        void handleSendPrompt(item);
                      }
                    }}
                    style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                      {
                        width: compact ? 38 : 32,
                        alignSelf: "stretch",
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                      },
                      !rowDisabled ? pointerCursorStyle : undefined,
                    ]}
                  >
                    <Icon
                      name={
                        defaultSends
                          ? isFilled
                            ? "Check"
                            : "Pencil"
                          : "ArrowUp"
                      }
                      size={12}
                      color={
                        defaultSends && isFilled ? colors.accent : colors.foregroundMuted
                      }
                    />
                  </Pressable>
                </View>
              );
            })}
      </View>
    </View>
  );
}
