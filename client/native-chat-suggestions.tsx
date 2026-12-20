import type { PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import {
  useAgent,
  useComposers,
  useRpc,
  useSettings,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { deriveSidechatPalette } from "../shared/appearance";
import { starterSuggestionsRpc } from "../shared/contracts";
import { DEFAULT_SIDECHAT_SETTINGS, sidechatSettings } from "../shared/settings";
import type { StarterPromptItem } from "../shared/starters";
import { subscribeMainChatNextPromptsPreference } from "./handoff";
import { useMessages } from "./messages";
import { Spinner } from "./spinner";
import { pointerCursorStyle, useHostAppearance } from "./web";

export interface NativeChatFooterItemProps extends PluginHostProps {
  agentId: string;
  openScreen?: (input: PluginOpenScreenInput) => void;
}

/**
 * Renders contextual "Next Suggest Prompts" directly at the bottom of Paseo's native Chat
 * timeline via `client.addChatFooterItem`.
 *
 * - Automatically pre-generated when each main turn completes (backed by `agent.turn.after`
 *   on the server, sharing the same in-flight promise & cache so switching tabs never re-runs).
 * - Clicking a suggestion fills the native composer and focuses the cursor at the end so the
 *   user can send immediately or tweak first.
 * - Hidden while the agent is running, waiting on permissions, on empty chats, or when disabled
 *   in Better Sidechat Settings.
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

  const settingsState = useSettings(sidechatSettings);
  const [liveEnabledOverride, setLiveEnabledOverride] = useState<boolean | null>(null);

  useEffect(() => {
    return subscribeMainChatNextPromptsPreference((enabled) => {
      setLiveEnabledOverride(enabled);
    });
  }, []);

  useEffect(() => {
    if (settingsState.status === "ready") {
      setLiveEnabledOverride(null);
    }
  }, [settingsState.status, settingsState.status === "ready" ? settingsState.values.showMainChatNextPrompts : null]);

  const prefs =
    settingsState.status === "ready" ? settingsState.values : DEFAULT_SIDECHAT_SETTINGS;
  const featureEnabled =
    liveEnabledOverride !== null ? liveEnabledOverride : prefs.showMainChatNextPrompts;

  const agent = useAgent(agentId);
  const workspace = useWorkspace(agent?.workspaceId ?? "");
  const composers = useComposers({ agentId });
  const mainComposer = composers[0] ?? null;
  const callStarterSuggestions = useRpc(starterSuggestionsRpc);

  const prevStatusRef = useRef<string | undefined>(agent?.status);
  const [turnSettleEpoch, setTurnSettleEpoch] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [filledItemId, setFilledItemId] = useState<string | null>(null);
  const [manualOverride, setManualOverride] = useState<{
    agentId: string;
    cacheKey: string | null;
    starters: StarterPromptItem[];
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    setDismissedKey(null);
    setFilledItemId(null);
    setManualOverride(null);
    prevStatusRef.current = agent?.status;
  }, [agentId]);

  useEffect(() => {
    const nextStatus = agent?.status;
    if (prevStatusRef.current === "running" && nextStatus === "idle") {
      setTurnSettleEpoch((n) => n + 1);
      setDismissedKey(null);
      setFilledItemId(null);
      setManualOverride(null);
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
    if (!isEligibleMainAgent || refreshing) return;
    setRefreshing(true);
    setFilledItemId(null);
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
    [mainComposer, t, toast],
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

  const isLoading =
    refreshing ||
    (isEligibleMainAgent &&
      dismissedKey !== settledStamp &&
      (suggestionsQuery.isLoading || suggestionsQuery.isFetching));

  // Only show loading skeletons after a live turn just finished (`turnSettleEpoch > 0`) or
  // when the user explicitly clicked Refresh — avoids flashing skeletons on brand-new empty chats.
  const showLoadingSkeleton = Boolean(
    isLoading && (refreshing || turnSettleEpoch > 0 || items.length > 0),
  );

  if (!isEligibleMainAgent || dismissedKey === settledStamp) {
    return null;
  }

  // Empty chat (no assistant reply yet) or failed with no suggestions: keep native chat clean.
  if (!showLoadingSkeleton && items.length === 0) {
    return null;
  }

  const compact = layout.compact;
  const labelFontSize = Math.max(11, appearance.uiBaseFontSize - 1);
  const itemFontSize = Math.max(12, appearance.uiBaseFontSize);

  return (
    <View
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
            disabled={showLoadingSkeleton}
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
                opacity: showLoadingSkeleton ? 0.45 : 1,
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
            onPress={() => setDismissedKey(settledStamp)}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
              {
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
              },
              pointerCursorStyle,
            ]}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      {/* Suggestion Items (steady-height skeleton while generating, clickable rows once ready) */}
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
          : items.map((item) => {
              const isFilled = filledItemId === item.id;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  accessibilityLabel={item.title}
                  accessibilityHint={t("mainNextPromptFillHint")}
                  onPress={() => handleFillComposer(item)}
                  style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                    {
                      minHeight: compact ? 40 : 34,
                      paddingHorizontal: 11,
                      paddingVertical: 7,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: isFilled
                        ? palette.accentSoftBorder
                        : hovered
                          ? palette.borderAccent
                          : colors.border,
                      backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                    },
                    pointerCursorStyle,
                  ]}
                >
                  <Icon name={item.icon} size={13} color={colors.accent} />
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
                  <Icon
                    name={isFilled ? "Check" : "CornerDownLeft"}
                    size={12}
                    color={isFilled ? colors.accent : colors.foregroundMuted}
                  />
                </Pressable>
              );
            })}
      </View>
    </View>
  );
}
