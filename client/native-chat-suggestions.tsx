import type { PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import {
  useAgent,
  useAgents,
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
import {
  hasActiveMainAgentWork,
  isActiveForegroundChildSubagent,
  type AgentWorkSnapshotLike,
} from "../shared/active-work";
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
import {
  isLikelyPopulatedAgentSession,
  stripInlineMarkdownFormatting,
  type StarterPromptItem,
} from "../shared/starters";
import {
  clearClientOptimisticSend,
  getClientActiveWorkGeneration,
  handleClientTimelineEvent,
  markClientOptimisticSend,
  useAgentActiveWork,
} from "./active-work";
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
  useNativeComposerSubmitObserver,
} from "./web";

export interface NativeChatFooterItemProps extends PluginHostProps {
  agentId: string;
  openScreen?: (input: PluginOpenScreenInput) => void;
}

interface StickySuggestionEntry {
  starters: StarterPromptItem[];
  cacheKey: string | null;
}

/**
 * Module-scoped LRU cache keyed by `${hostId}:${agentId}:${starterModelMode}`.
 * Keeps the last valid suggestions visible across benign `agent.updatedAt` bumps (e.g.
 * subagent completion, attention clearing, metadata updates, or tab switching/remounts) and
 * transient VPS RPC blips; cleared immediately when the main agent starts a new `running` turn.
 */
const stickyNextPromptsCache = new Map<string, StickySuggestionEntry>();

function rememberStickySuggestions(key: string, entry: StickySuggestionEntry): void {
  if (stickyNextPromptsCache.has(key)) {
    stickyNextPromptsCache.delete(key);
  }
  stickyNextPromptsCache.set(key, entry);
  while (stickyNextPromptsCache.size > 40) {
    const oldest = stickyNextPromptsCache.keys().next().value;
    if (oldest === undefined) break;
    stickyNextPromptsCache.delete(oldest);
  }
}

function clearStickySuggestionsForAgent(hostId: string, agentId: string): void {
  const prefix = `${hostId}:${agentId}:`;
  for (const key of [...stickyNextPromptsCache.keys()]) {
    if (key.startsWith(prefix)) {
      stickyNextPromptsCache.delete(key);
    }
  }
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
 * - Preserves last valid suggestions across benign `updatedAt` updates / transient errors and
 *   keeps a single stable DOM anchor so the inline ghost overlay never detaches unexpectedly.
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
  const activeChildSubagentRefs = useAgents({
    hosts: [host.id],
    where: (a) => isActiveForegroundChildSubagent(a as AgentWorkSnapshotLike, agentId),
  });
  const trackedWork = useAgentActiveWork(agentId);
  const composers = useComposers({ agentId });
  const mainComposer = composers[0] ?? null;
  const callStarterSuggestions = useRpc(starterSuggestionsRpc);

  const isMainAgentBusy = Boolean(
    agent &&
      hasActiveMainAgentWork({
        agentId,
        agent: agent as AgentWorkSnapshotLike,
        activeChildSubagentCount: activeChildSubagentRefs.length,
        trackerSummary: trackedWork,
      }),
  );

  const isMainAgentBusyRef = useRef(isMainAgentBusy);
  isMainAgentBusyRef.current = isMainAgentBusy;

  // Observe live `agent_stream` events (`turn_started`, `user_message`, `turn_completed`)
  // so newly submitted messages immediately suppress in-flight suggestions even before the
  // stripped `PluginAgentSnapshot.status` catches up.
  useEffect(() => {
    if (!featureEnabled || !agentId) return;
    let active = true;
    let subscription: { release: () => Promise<void> } | null = null;
    try {
      subscription = paseo.agents.ref(agentId).timeline.subscribe((message) => {
        if (!active) return;
        handleClientTimelineEvent(agentId, message.event);
      });
    } catch {
      subscription = null;
    }
    return () => {
      active = false;
      void subscription?.release().catch(() => {});
    };
  }, [featureEnabled, agentId, paseo]);

  const handleNativeComposerSubmit = useCallback(() => {
    markClientOptimisticSend(agentId);
  }, [agentId]);

  useNativeComposerSubmitObserver({
    anchorNode,
    enabled: featureEnabled,
    sendShortcut: appearance.sendShortcut,
    onSubmit: handleNativeComposerSubmit,
  });

  const stickyKey = `${host.id}:${agentId}:${prefs.starterModelMode}`;
  const [stickyEntry, setStickyEntry] = useState<StickySuggestionEntry | null>(
    () => stickyNextPromptsCache.get(stickyKey) ?? null,
  );

  const prevBusyRef = useRef<boolean>(isMainAgentBusy);
  const [turnSettleEpoch, setTurnSettleEpoch] = useState(0);
  const [dismissedTurnKey, setDismissedTurnKey] = useState<string | null>(null);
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
    setStickyEntry(stickyNextPromptsCache.get(stickyKey) ?? null);
  }, [stickyKey]);

  useEffect(() => {
    setDismissedTurnKey(null);
    setFilledItemId(null);
    setSendingItemId(null);
    setActiveGhostIndex(0);
    setManualOverride(null);
    prevBusyRef.current = isMainAgentBusy;
  }, [agentId]);

  useEffect(() => {
    if (isMainAgentBusy) {
      clearStickySuggestionsForAgent(host.id, agentId);
      setStickyEntry(null);
      setSendingItemId(null);
      setManualOverride(null);
      setFilledItemId(null);
    } else if (prevBusyRef.current && agent?.status === "idle") {
      setTurnSettleEpoch((n) => n + 1);
      setDismissedTurnKey(null);
      setFilledItemId(null);
      setSendingItemId(null);
      setActiveGhostIndex(0);
      setManualOverride(null);
    }
    prevBusyRef.current = isMainAgentBusy;
  }, [isMainAgentBusy, agent?.status, host.id, agentId]);

  const isEligibleMainAgent = Boolean(
    featureEnabled &&
      agent &&
      !agent.background &&
      agent.labels?.["paseo-better-sidechat"] !== "1" &&
      agent.status === "idle" &&
      !isMainAgentBusy,
  );

  const turnDismissKey = `${agentId}:${turnSettleEpoch}`;
  const isDismissedForTurn = dismissedTurnKey === turnDismissKey;
  const settledStamp = isEligibleMainAgent
    ? `${turnSettleEpoch}:${trackedWork.generation}:${agent?.updatedAt ?? ""}:${prefs.starterModelMode}`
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
    enabled: isEligibleMainAgent && !isDismissedForTurn,
    retry: 2,
    retryDelay: (attemptIndex) => Math.min(4_000, 1_000 * 2 ** attemptIndex),
    refetchInterval: (query) => (query.state.data?.deferred ? 3_000 : false),
    staleTime: (query) =>
      query.state.data?.deferred
        ? 2_000
        : query.state.data?.source === "default"
          ? 10_000
          : 5 * 60_000,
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

  // Persist every valid non-default suggestion response in the sticky cache so benign
  // `agent.updatedAt` bumps or transient network errors never wipe visible suggestions.
  // Never write stale results that resolved after the agent became busy or started a new turn.
  useEffect(() => {
    if (!isEligibleMainAgent || isMainAgentBusy) return;
    const data = suggestionsQuery.data;
    if (!data) return;
    if (data.source !== "default" && data.starters.length > 0) {
      const next: StickySuggestionEntry = {
        starters: data.starters,
        cacheKey: data.cacheKey ?? null,
      };
      rememberStickySuggestions(stickyKey, next);
      setStickyEntry((prev) => {
        if (
          prev &&
          prev.cacheKey === next.cacheKey &&
          prev.starters.length === next.starters.length &&
          prev.starters.every((s, idx) => s.prompt === next.starters[idx]?.prompt)
        ) {
          return prev;
        }
        return next;
      });
    } else if (data.source === "default" && data.starters.length === 0) {
      // Server confirmed the session truly has no assistant messages yet (or deferred).
      clearStickySuggestionsForAgent(host.id, agentId);
      setStickyEntry(null);
    }
  }, [
    suggestionsQuery.data,
    isEligibleMainAgent,
    isMainAgentBusy,
    stickyKey,
    host.id,
    agentId,
  ]);

  const activeCacheKey = suggestionsQuery.data?.cacheKey ?? stickyEntry?.cacheKey ?? null;

  const handleRefresh = useCallback(async () => {
    if (!isEligibleMainAgent || refreshing || sendingItemId) return;
    const startGeneration = getClientActiveWorkGeneration(agentId);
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
      if (
        isMainAgentBusyRef.current ||
        getClientActiveWorkGeneration(agentId) !== startGeneration
      ) {
        return;
      }
      if (refreshed.starters.length > 0) {
        const nextEntry: StickySuggestionEntry = {
          starters: refreshed.starters,
          cacheKey: refreshed.cacheKey ?? activeCacheKey,
        };
        rememberStickySuggestions(stickyKey, nextEntry);
        setStickyEntry(nextEntry);
        setManualOverride({
          agentId,
          cacheKey: nextEntry.cacheKey,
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
    stickyKey,
  ]);

  const handleFillComposer = useCallback(
    (item: StarterPromptItem) => {
      if (sendingItemId) return;
      if (!mainComposer) {
        toast.error(t("mainNextPromptFillUnavailable"));
        return;
      }
      const cleanPrompt = stripInlineMarkdownFormatting(item.prompt);
      mainComposer.setPrompt(cleanPrompt);
      setFilledItemId(item.id);
      void mainComposer
        .focus({
          selection: { start: cleanPrompt.length, end: cleanPrompt.length },
        })
        .catch(() => {});
    },
    [mainComposer, sendingItemId, t, toast],
  );

  const handleSendPrompt = useCallback(
    async (item: StarterPromptItem) => {
      if (sendingItemId) return;
      setSendingItemId(item.id);
      markClientOptimisticSend(agentId);
      try {
        await paseo.agents.ref(agentId).send(item.prompt);
      } catch (error) {
        clearClientOptimisticSend(agentId);
        setSendingItemId(null);
        toast.error(
          error instanceof Error ? error.message : t("mainNextPromptSendFailed"),
        );
      }
    },
    [agentId, paseo, sendingItemId, t, toast],
  );

  const items = useMemo<StarterPromptItem[]>(() => {
    if (!isEligibleMainAgent || isMainAgentBusy) {
      return [];
    }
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
    // Keep last known valid suggestions during benign `updatedAt` refetches or transient errors.
    if (stickyEntry && stickyEntry.starters.length > 0) {
      return stickyEntry.starters;
    }
    return [];
  }, [
    isEligibleMainAgent,
    isMainAgentBusy,
    manualOverride,
    agentId,
    activeCacheKey,
    suggestionsQuery.data,
    stickyEntry,
  ]);

  const safeGhostIndex = items.length > 0 ? activeGhostIndex % items.length : 0;
  const activeGhostItem = items[safeGhostIndex] ?? null;

  const isDeferredByServer = Boolean(suggestionsQuery.data?.deferred);
  const isLoading =
    refreshing ||
    (isEligibleMainAgent &&
      !isDismissedForTurn &&
      !isDeferredByServer &&
      (suggestionsQuery.isLoading || suggestionsQuery.isFetching));

  const isPopulatedSession = isLikelyPopulatedAgentSession(agent);

  // Only show skeletons when refreshing manually OR when we have no visible items yet on a
  // populated/just-settled conversation. Never flash skeletons when sticky items are already
  // visible during a benign `updatedAt` background check, when the server deferred generation
  // due to active subagents/background work, or on a brand-new empty chat.
  const showLoadingSkeleton = Boolean(
    isEligibleMainAgent &&
      !isDismissedForTurn &&
      isLoading &&
      (refreshing || (items.length === 0 && (turnSettleEpoch > 0 || isPopulatedSession))),
  );

  const showRetryHeader = Boolean(
    isEligibleMainAgent &&
      !isDismissedForTurn &&
      !isLoading &&
      items.length === 0 &&
      suggestionsQuery.isError &&
      isPopulatedSession,
  );

  const ghostEnabled = Boolean(
    showInlineGhost &&
      isEligibleMainAgent &&
      !isDismissedForTurn &&
      !refreshing &&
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

  if (!featureEnabled) {
    return null;
  }

  const shouldRenderVisibleList = Boolean(
    isEligibleMainAgent &&
      !isDismissedForTurn &&
      showFooterList &&
      (showLoadingSkeleton || items.length > 0 || showRetryHeader),
  );

  const compact = layout.compact;
  const labelFontSize = Math.max(11, appearance.uiBaseFontSize - 1);
  const itemFontSize = Math.max(12, appearance.uiBaseFontSize);
  const defaultSends = clickAction === "send";

  // Always render ONE stable root `<View ref={setAnchorNode}>` across hidden/loading/visible
  // states so the scoped DOM anchor for inline ghost text never unmounts during state transitions.
  return (
    <View
      ref={setAnchorNode}
      pointerEvents={shouldRenderVisibleList ? "auto" : "none"}
      style={
        shouldRenderVisibleList
          ? {
              width: "100%",
              marginTop: 10,
              marginBottom: 4,
              gap: 6,
            }
          : {
              width: 0,
              height: 0,
              overflow: "hidden",
            }
      }
    >
      {shouldRenderVisibleList ? (
        <>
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
            onPress={() => setDismissedTurnKey(turnDismissKey)}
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
      {showLoadingSkeleton || items.length > 0 ? (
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
      ) : null}
        </>
      ) : null}
    </View>
  );
}
