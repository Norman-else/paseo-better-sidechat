import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";

type ServerPaseoApi = Parameters<Parameters<PluginServerContext["addHook"]>[1]>[1]["paseo"];
import {
  ActiveWorkTracker,
  hasActiveMainAgentWork,
  type AgentWorkSnapshotLike,
} from "./shared/active-work";
import { resolveEffectiveProviderMode, resolveProviderIconSvg } from "./shared/composer-controls";
import {
  createThreadRpc,
  forgeInfoRpc,
  forgeSearchRpc,
  invokeExternalPluginRpc,
  listAttachmentSourcesRpc,
  listThreadsRpc,
  listTimelinePluginsRpc,
  mainContextRpc,
  preferencesRpc,
  readUploadedImageRpc,
  searchAttachmentSourceRpc,
  slashCommandsRpc,
  starterSuggestionsRpc,
  updateThreadRpc,
  uploadFileRpc,
  usageReportsRpc,
  workspaceFilesRpc,
  type SidechatThread,
  type UsageReportCardData,
} from "./shared/contracts";
import {
  buildMainContextDigest,
  composeSidechatPrompt,
  deriveThreadTitle,
  SIDECHAT_EDITABLE_SYSTEM_PROMPT,
  SIDECHAT_READONLY_SYSTEM_PROMPT,
} from "./shared/context";
import {
  DEFAULT_SIDECHAT_SETTINGS,
  sidechatSettings,
  type SidechatSettingsValues,
  type StarterModelMode,
} from "./shared/settings";
import {
  buildAiMainNextPromptsPrompt,
  buildAiStarterGenerationPrompt,
  buildContextualMainNextPrompts,
  buildContextualStarterPrompts,
  buildDefaultStarterPrompts,
  buildRecencyWeightedStarterDigest,
  computeMainStarterFingerprint,
  detectConversationLanguage,
  MAIN_NEXT_PROMPT_SYSTEM_PROMPT,
  parseAiStarterResponse,
  resolveEffectiveFingerprintStatus,
  resolveStarterHelperSafetyConfig,
  shouldAutoGenerateMainNextPrompts,
  shouldUseAiStarters,
  STARTER_GENERATOR_SYSTEM_PROMPT,
  type StarterPromptItem,
  type StarterSuggestionTarget,
} from "./shared/starters";
import { SidechatAttachmentService } from "./server/attachments";
import {
  runInIsolatedStarterWorkspace,
  STARTER_WORKSPACE_TITLE,
} from "./server/starter-workspace";
import { SidechatThreadStore } from "./server/thread-store";

async function loadProviderEntries(
  paseo: ServerPaseoApi,
  cwd: string,
): Promise<ProviderSnapshotEntry[]> {
  try {
    const snap = await paseo.providers.waitForReady({ cwd, timeoutMs: 5_000 });
    return snap.entries ?? [];
  } catch {
    try {
      const snap = await paseo.providers.snapshot({ cwd });
      return snap.entries ?? [];
    } catch {
      return [];
    }
  }
}

async function resolveProviderAndModel(input: {
  paseo: ServerPaseoApi;
  cwd: string;
  entries: ProviderSnapshotEntry[];
  requestedProviderModel?: string;
  parentProvider?: string | null;
  parentModel?: string | null;
  inheritMainModel: boolean;
}): Promise<{
  providerModel: string;
  provider: string;
  model: string;
  providerEntry: ProviderSnapshotEntry | null;
}> {
  const findEntry = (providerId: string) =>
    input.entries.find((e) => e.provider === providerId) ?? null;

  const pickDefaultModelForProvider = async (
    providerId: string,
  ): Promise<string | null> => {
    const entry = findEntry(providerId);
    const snapSelectable = (entry?.models ?? []).filter((m) => m.isSelectable !== false);
    const snapChosen = snapSelectable.find((m) => m.isDefault) ?? snapSelectable[0];
    if (snapChosen) return snapChosen.id;

    try {
      const listed = await input.paseo.providers.listModels(providerId, { cwd: input.cwd });
      const selectable = (listed.models ?? []).filter((m) => m.isSelectable !== false);
      const chosen = selectable.find((m) => m.isDefault) ?? selectable[0];
      return chosen?.id ?? null;
    } catch {
      return null;
    }
  };

  // 1. Explicit `provider/model` selected by the user in Sidechat's model picker
  if (input.requestedProviderModel && input.requestedProviderModel.includes("/")) {
    const slash = input.requestedProviderModel.indexOf("/");
    const provider = input.requestedProviderModel.slice(0, slash);
    const model = input.requestedProviderModel.slice(slash + 1);
    return {
      providerModel: input.requestedProviderModel,
      provider,
      model,
      providerEntry: findEntry(provider),
    };
  }

  // 2. Inherit active main session's provider & model (works for Claude, Codex, Copilot, OpenCode, Kimi, etc.)
  if (input.inheritMainModel && input.parentProvider) {
    const model =
      input.parentModel || (await pickDefaultModelForProvider(input.parentProvider));
    if (model) {
      return {
        providerModel: `${input.parentProvider}/${model}`,
        provider: input.parentProvider,
        model,
        providerEntry: findEntry(input.parentProvider),
      };
    }
  }

  // 3. First enabled & ready provider from Paseo's host snapshot
  for (const entry of input.entries) {
    if (entry.enabled === false) continue;
    const selectable = (entry.models ?? []).filter((m) => m.isSelectable !== false);
    const chosen = selectable.find((m) => m.isDefault) ?? selectable[0];
    if (chosen) {
      return {
        providerModel: `${entry.provider}/${chosen.id}`,
        provider: entry.provider,
        model: chosen.id,
        providerEntry: entry,
      };
    }
  }

  // 4. Fallback via `providers.listAvailable()`
  const available = await input.paseo.providers.listAvailable();
  for (const item of available.providers) {
    if (!item.available) continue;
    const chosenId = await pickDefaultModelForProvider(item.provider);
    if (chosenId) {
      return {
        providerModel: `${item.provider}/${chosenId}`,
        provider: item.provider,
        model: chosenId,
        providerEntry: findEntry(item.provider),
      };
    }
  }

  throw new Error("No available AI model provider found on this Paseo host.");
}

function pickStarterModel(input: {
  entries: ProviderSnapshotEntry[];
  preferredProvider?: string | null;
  preferredModel?: string | null;
  starterModelMode: Exclude<StarterModelMode, "off">;
}): {
  provider: string;
  model: string;
  providerModel: string;
  thinkingOptionId?: string;
  providerEntry: ProviderSnapshotEntry | null;
} | null {
  const fastModelPattern = /\b(haiku|mini|nano|flash|fast|instant|small|lite)\b/i;
  const sonnetPattern = /\bsonnet\b/i;
  const opusPattern = /\bopus\b/i;
  const lowThinkingPattern = /^(off|none|disabled|minimal|low)$/i;

  const chooseFromEntry = (
    entry: ProviderSnapshotEntry,
    fallbackModelId?: string | null,
  ) => {
    const selectable = (entry.models ?? []).filter((m) => m.isSelectable !== false);
    if (selectable.length === 0 && !fallbackModelId) return null;

    const preferredMatch = fallbackModelId
      ? selectable.find((m) => m.id === fallbackModelId)
      : undefined;
    const sonnetMatch = selectable.find(
      (m) => sonnetPattern.test(m.id) || sonnetPattern.test(m.label || ""),
    );
    const fastMatch = selectable.find(
      (m) => fastModelPattern.test(m.id) || fastModelPattern.test(m.label || ""),
    );
    const nonTinyMatch = selectable.find(
      (m) => !fastModelPattern.test(m.id) && !fastModelPattern.test(m.label || ""),
    );
    const defaultMatch = selectable.find((m) => m.isDefault) ?? selectable[0];

    let chosen = preferredMatch ?? defaultMatch;
    if (input.starterModelMode === "fast") {
      chosen = fastMatch ?? preferredMatch ?? defaultMatch;
    } else if (input.starterModelMode === "smart") {
      const preferredIsOpus =
        Boolean(fallbackModelId && opusPattern.test(fallbackModelId)) ||
        Boolean(preferredMatch && opusPattern.test(preferredMatch.label || ""));
      if (entry.provider === "claude" && preferredIsOpus && sonnetMatch) {
        // Sonnet dramatically outperforms Haiku on nuanced user-intent inference while remaining fast & lightweight.
        chosen = sonnetMatch;
      } else {
        chosen = preferredMatch ?? sonnetMatch ?? nonTinyMatch ?? defaultMatch;
      }
    } else {
      // `"inherit"`: strictly keep the main session's active model when available.
      chosen = preferredMatch ?? defaultMatch;
    }

    const modelId = chosen?.id ?? fallbackModelId;
    if (!modelId) return null;

    const lowThinking = (chosen?.thinkingOptions ?? []).find(
      (opt) => lowThinkingPattern.test(opt.id) || lowThinkingPattern.test(opt.label || ""),
    );

    return {
      provider: entry.provider,
      model: modelId,
      providerModel: `${entry.provider}/${modelId}`,
      thinkingOptionId: lowThinking?.id,
      providerEntry: entry,
    };
  };

  if (input.preferredProvider) {
    const preferredEntry = input.entries.find(
      (e) => e.provider === input.preferredProvider && e.enabled !== false,
    );
    if (preferredEntry) {
      const picked = chooseFromEntry(preferredEntry, input.preferredModel);
      if (picked) return picked;
    }
  }

  for (const entry of input.entries) {
    if (entry.enabled === false) continue;
    const picked = chooseFromEntry(entry, null);
    if (picked) return picked;
  }

  if (input.preferredProvider && input.preferredModel) {
    return {
      provider: input.preferredProvider,
      model: input.preferredModel,
      providerModel: `${input.preferredProvider}/${input.preferredModel}`,
      providerEntry: null,
    };
  }

  return null;
}

function resolvePaseoCliBin(): string {
  const candidates = [
    join(homedir(), ".local", "bin", "paseo"),
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
    "/usr/local/bin/paseo",
  ];
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return "paseo";
}

function normalizeRawUsageEntries(rawList: unknown[]): UsageReportCardData[] {
  const cards: UsageReportCardData[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const sourceId = typeof item.sourceId === "string" ? item.sourceId : "";
    if (!sourceId) continue;
    const sourceLabel =
      typeof item.sourceLabel === "string" && item.sourceLabel
        ? item.sourceLabel
        : sourceId;
    const rawIcon = typeof item.icon === "string" ? item.icon.trim() : null;
    const iconSvg = resolveProviderIconSvg(sourceId, rawIcon);
    const accountObj =
      item.account && typeof item.account === "object"
        ? (item.account as Record<string, unknown>)
        : null;
    const accountLabel =
      accountObj && typeof accountObj.label === "string" && accountObj.label.trim()
        ? accountObj.label.trim()
        : null;
    const reportObj =
      item.report && typeof item.report === "object"
        ? (item.report as Record<string, unknown>)
        : {};
    const status =
      reportObj.status === "available" || reportObj.status === "error"
        ? reportObj.status
        : "unavailable";
    const planLabel =
      typeof reportObj.planLabel === "string" && reportObj.planLabel.trim()
        ? reportObj.planLabel.trim()
        : null;

    const windows = Array.isArray(reportObj.windows)
      ? reportObj.windows
          .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === "object"))
          .map((w) => ({
            id: String(w.id ?? ""),
            label: String(w.label ?? w.id ?? ""),
            shortLabel: typeof w.shortLabel === "string" ? w.shortLabel : undefined,
            usedPct: typeof w.usedPct === "number" ? w.usedPct : null,
            remainingPct: typeof w.remainingPct === "number" ? w.remainingPct : null,
            resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
            runsOutAt: typeof w.runsOutAt === "string" ? w.runsOutAt : null,
            tone:
              w.tone === "ok" ||
              w.tone === "warning" ||
              w.tone === "danger" ||
              w.tone === "default"
                ? (w.tone as "ok" | "warning" | "danger" | "default")
                : undefined,
          }))
      : [];

    const balances = Array.isArray(reportObj.balances)
      ? reportObj.balances
          .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
          .map((b) => ({
            id: String(b.id ?? ""),
            label: String(b.label ?? b.id ?? ""),
            used: typeof b.used === "number" ? b.used : null,
            remaining: typeof b.remaining === "number" ? b.remaining : null,
            limit: typeof b.limit === "number" ? b.limit : null,
            unit: (
              b.unit === "usd" ||
              b.unit === "credits" ||
              b.unit === "requests" ||
              b.unit === "tokens"
                ? b.unit
                : "credits"
            ) as "tokens" | "usd" | "credits" | "requests",
            resetsAt: typeof b.resetsAt === "string" ? b.resetsAt : null,
            tone:
              b.tone === "ok" ||
              b.tone === "warning" ||
              b.tone === "danger" ||
              b.tone === "default"
                ? (b.tone as "ok" | "warning" | "danger" | "default")
                : undefined,
          }))
      : [];

    const details = Array.isArray(reportObj.details)
      ? reportObj.details
          .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
          .map((d) => ({
            id: String(d.id ?? d.label ?? ""),
            label: String(d.label ?? ""),
            value: String(d.value ?? ""),
            tone:
              d.tone === "ok" ||
              d.tone === "warning" ||
              d.tone === "danger" ||
              d.tone === "default"
                ? (d.tone as "ok" | "warning" | "danger" | "default")
                : undefined,
          }))
      : [];

    let errorMessage: string | null = null;
    if (status === "error" && typeof reportObj.error === "string") {
      errorMessage = reportObj.error;
    } else if (
      status === "unavailable" &&
      reportObj.problem &&
      typeof reportObj.problem === "object"
    ) {
      const prob = reportObj.problem as Record<string, unknown>;
      if (prob.kind === "expired") {
        errorMessage = "Session login expired";
      } else if (prob.kind === "no_quota" && typeof prob.detail === "string") {
        errorMessage = prob.detail;
      }
    }

    cards.push({
      id: typeof item.id === "string" ? item.id : sourceId,
      sourceId,
      sourceLabel,
      iconSvg,
      accountLabel,
      status,
      planLabel,
      windows,
      balances,
      details,
      errorMessage,
      fetchedAt:
        typeof item.successfulAt === "string"
          ? item.successfulAt
          : typeof item.fetchedAt === "string"
            ? item.fetchedAt
            : null,
    });
  }
  return cards;
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(sidechatSettings);
  const store = new SidechatThreadStore();
  const attachmentService = new SidechatAttachmentService(resolvePaseoCliBin);
  let cachedUsageAtMs = 0;
  let cachedUsageCards: UsageReportCardData[] | null = null;
  type CachedStarterResult = { starters: StarterPromptItem[]; modelId: string | null };
  const aiStarterCache = new Map<string, CachedStarterResult>();
  const inFlightAiStarters = new Map<string, Promise<CachedStarterResult | null>>();
  const activeWorkTracker = new ActiveWorkTracker();
  let activeWorkObserverRelease: (() => Promise<void>) | null = null;
  let activeWorkObserverAttached = false;

  const ensureActiveWorkObserver = (paseo: ServerPaseoApi) => {
    if (activeWorkObserverAttached) return;
    if (typeof paseo.observeEvents !== "function") return;
    activeWorkObserverAttached = true;
    try {
      const sub = paseo.observeEvents([
        "agent.provider_subagents.update",
        "agent.background_work.update",
      ]);
      sub.subscribe({
        snapshot: () => {},
        update: (message) => {
          activeWorkTracker.handleSessionEvent(message);
        },
      });
      activeWorkObserverRelease = () => sub.release().catch(() => {});
    } catch {
      activeWorkObserverAttached = false;
    }
  };

  const checkMainAgentHasActiveWork = async (input: {
    agentId: string;
    timelineAgent: AgentWorkSnapshotLike;
    timelineEntries: Parameters<typeof hasActiveMainAgentWork>[0]["timelineEntries"];
    paseo: ServerPaseoApi;
    ignoreOwnRunningStatus: boolean;
  }): Promise<boolean> => {
    const { agentId, timelineAgent, timelineEntries, paseo, ignoreOwnRunningStatus } = input;
    const trackerSummary = activeWorkTracker.getSummary(agentId);

    // Fast path: check live tracker, snapshot fields (`backgroundWork`, `waitingOn`,
    // `nextTurnPending`, `activeTurn`), and unfinished latest-turn tool calls first.
    if (
      hasActiveMainAgentWork({
        agentId,
        agent: timelineAgent,
        trackerSummary,
        timelineEntries,
        ignoreOwnRunningStatus,
      })
    ) {
      return true;
    }

    // Thorough check: query live background work items and active Paseo child subagents.
    const [bgItems, listedAgents] = await Promise.all([
      paseo.agents
        .ref(agentId)
        .backgroundWork.list()
        .catch(() => []),
      paseo.agents.list().catch(() => null),
    ]);

    const childAgents: AgentWorkSnapshotLike[] = (listedAgents?.entries ?? [])
      .map((entry) => entry.agent as AgentWorkSnapshotLike)
      .filter((a) => a.parentAgentId === agentId);

    return hasActiveMainAgentWork({
      agentId,
      agent: timelineAgent,
      childAgents,
      liveBackgroundWorkCount: bgItems.length,
      trackerSummary: activeWorkTracker.getSummary(agentId),
      timelineEntries,
      ignoreOwnRunningStatus,
    });
  };

  const rememberAiStarters = (key: string, result: CachedStarterResult) => {
    if (aiStarterCache.has(key)) {
      aiStarterCache.delete(key);
    }
    aiStarterCache.set(key, result);
    while (aiStarterCache.size > 60) {
      const oldest = aiStarterCache.keys().next().value;
      if (oldest === undefined) break;
      aiStarterCache.delete(oldest);
    }
  };

  const readSettings = async (): Promise<SidechatSettingsValues> => {
    try {
      const state = await settingsHandle.read();
      return state.status === "ready" ? state.values : DEFAULT_SIDECHAT_SETTINGS;
    } catch {
      return DEFAULT_SIDECHAT_SETTINGS;
    }
  };

  server.handle(preferencesRpc, async (_input, { paseo }) => {
    ensureActiveWorkObserver(paseo);
    return readSettings();
  });

  server.handle(listThreadsRpc, async ({ workspaceId, parentAgentId }, { paseo }) => {
    const stored = await store.list({ workspaceId, parentAgentId });
    const refreshed = await Promise.all(
      stored.map(async (record): Promise<SidechatThread | null> => {
        try {
          const live = await paseo.agents.ref(record.agentId).refresh();
          if (!live?.agent || live.agent.archivedAt) {
            await store.patch(record.agentId, { archived: true });
            return null;
          }
          const agent = live.agent;
          const synced: SidechatThread = {
            agentId: record.agentId,
            workspaceId: record.workspaceId,
            parentAgentId: record.parentAgentId,
            title: record.title || agent.title || "Sidechat",
            cwd: agent.cwd || record.cwd,
            provider: agent.provider || record.provider,
            model: agent.model ?? record.model,
            modeId: agent.currentModeId ?? record.modeId,
            thinkingOptionId:
              agent.effectiveThinkingOptionId ?? agent.thinkingOptionId ?? record.thinkingOptionId,
            status: agent.status,
            createdAt: record.createdAt,
            updatedAt: agent.updatedAt > record.updatedAt ? agent.updatedAt : record.updatedAt,
          };
          return synced;
        } catch {
          return {
            agentId: record.agentId,
            workspaceId: record.workspaceId,
            parentAgentId: record.parentAgentId,
            title: record.title,
            cwd: record.cwd,
            provider: record.provider,
            model: record.model,
            modeId: record.modeId,
            thinkingOptionId: record.thinkingOptionId,
            status: record.status,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          };
        }
      }),
    );

    return {
      threads: refreshed.filter((item): item is SidechatThread => item !== null),
    };
  });

  server.handle(mainContextRpc, async ({ agentId, maxTurns }, { paseo }) => {
    try {
      const prefs = await readSettings();
      const timeline = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 140,
      });
      if (timeline.error || !timeline.agent) {
        return {
          available: false,
          error: timeline.error ?? "Main session is unavailable.",
        };
      }
      const digest = buildMainContextDigest({
        agentId,
        title: timeline.agent.title,
        provider: timeline.agent.provider,
        model: timeline.agent.model,
        cwd: timeline.agent.cwd,
        status: timeline.agent.status,
        entries: timeline.entries,
        maxTurns: maxTurns ?? prefs.contextTurns,
      });
      return { available: true, digest };
    } catch (error) {
      return {
        available: false,
        error: error instanceof Error ? error.message : "Failed to inspect main session.",
      };
    }
  });

  server.handle(createThreadRpc, async (input, { paseo }) => {
    const prefs = await readSettings();
    let parentSnapshot: Awaited<ReturnType<ReturnType<ServerPaseoApi["agents"]["ref"]>["refresh"]>> = null;
    if (input.parentAgentId) {
      try {
        parentSnapshot = await paseo.agents.ref(input.parentAgentId).refresh();
      } catch {
        parentSnapshot = null;
      }
    }

    const parentAgent = parentSnapshot?.agent ?? null;
    const effectiveCwd = parentAgent?.cwd || input.cwd;
    const providerEntries = await loadProviderEntries(paseo, effectiveCwd);

    const { providerModel, provider, model, providerEntry } = await resolveProviderAndModel({
      paseo,
      cwd: effectiveCwd,
      entries: providerEntries,
      requestedProviderModel: input.providerModel,
      parentProvider: parentAgent?.provider,
      parentModel: parentAgent?.model,
      inheritMainModel: prefs.inheritMainModel,
    });

    let availableModes = providerEntry?.modes;
    if (!availableModes) {
      try {
        const modeRes = await paseo.providers.listModes(provider, { cwd: effectiveCwd });
        availableModes = modeRes.modes;
      } catch {
        availableModes = undefined;
      }
    }

    const resolvedModeId = resolveEffectiveProviderMode({
      provider,
      requestedModeId: input.modeId,
      parentProvider: parentAgent?.provider,
      parentModeId: parentAgent?.currentModeId,
      defaultPermissionMode: prefs.defaultPermissionMode,
      availableModes,
      providerDefaultModeId: providerEntry?.defaultModeId,
    });

    const resolvedThinkingId =
      input.thinkingOptionId !== undefined
        ? input.thinkingOptionId || undefined
        : parentAgent?.provider === provider
          ? (parentAgent.effectiveThinkingOptionId ?? parentAgent.thinkingOptionId ?? undefined)
          : undefined;

    let mainContextText: string | null = null;
    if (input.attachMainContext && input.parentAgentId) {
      try {
        const timeline = await paseo.agents.ref(input.parentAgentId).timeline.refetch({
          direction: "tail",
          limit: 140,
        });
        if (!timeline.error && timeline.agent) {
          mainContextText = buildMainContextDigest({
            agentId: input.parentAgentId,
            title: timeline.agent.title,
            provider: timeline.agent.provider,
            model: timeline.agent.model,
            cwd: timeline.agent.cwd,
            status: timeline.agent.status,
            entries: timeline.entries,
            maxTurns: prefs.contextTurns,
          }).digest;
        }
      } catch {
        mainContextText = null;
      }
    }

    const sentPrompt = composeSidechatPrompt({
      text: input.prompt,
      mainContext: mainContextText,
      quotedSelection: input.quotedSelection,
    });

    const title = deriveThreadTitle(input.prompt || input.titleSeed || "", "Sidechat");
    const now = new Date().toISOString();

    const createAgentWithOptions = async (includeUserOptions: boolean) => {
      const mergedOptions: Record<string, unknown> = {};
      if (parentAgent?.provider === provider && parentAgent.options) {
        for (const [k, v] of Object.entries(parentAgent.options)) {
          if (k === "extraArgs") continue;
          if (v !== undefined) mergedOptions[k] = v;
        }
      }
      if (prefs.skipExternalMcp && provider === "claude") {
        mergedOptions.extraArgs = { "strict-mcp-config": null };
      }
      if (includeUserOptions) {
        if (input.providerOptions) {
          for (const [k, v] of Object.entries(input.providerOptions)) {
            if (v !== undefined) mergedOptions[k] = v;
          }
        }
        if (input.fastMode !== undefined && provider === "claude") {
          mergedOptions.fast_mode = input.fastMode;
        }
      }

      const sharedCreatePayload = {
        background: true,
        ...(input.parentAgentId ? { parent: input.parentAgentId } : {}),
        title,
        labels: {
          "paseo-better-sidechat": "1",
          "paseo-better-sidechat.workspaceId": input.workspaceId,
          ...(input.parentAgentId
            ? { "paseo-better-sidechat.parentAgentId": input.parentAgentId }
            : {}),
        },
        metadata: {
          "paseo-better-sidechat": {
            workspaceId: input.workspaceId,
            parentAgentId: input.parentAgentId ?? null,
          },
        },
        config: {
          provider: providerModel,
          ...(resolvedModeId ? { modeId: resolvedModeId } : {}),
          ...(resolvedThinkingId ? { thinkingOptionId: resolvedThinkingId } : {}),
          ...(prefs.skipExternalMcp && provider === "claude" ? { mcpServers: {} } : {}),
          ...(Object.keys(mergedOptions).length > 0 ? { options: mergedOptions } : {}),
          systemPrompt: prefs.readOnlyGuard
            ? SIDECHAT_READONLY_SYSTEM_PROMPT
            : SIDECHAT_EDITABLE_SYSTEM_PROMPT,
        },
        ...(!input.deferInitialSend ? { prompt: sentPrompt } : {}),
        ...(!input.deferInitialSend && input.clientMessageId
          ? { clientMessageId: input.clientMessageId }
          : {}),
      };

      // Create inside the same Paseo workspace so workspace-level MCP servers, skills, and env
      // match the main conversation 1:1; fall back to `paseo.agents.create({ cwd })` if needed.
      if (input.workspaceId && !parentAgent?.cwd) {
        try {
          return await paseo.workspaces.ref(input.workspaceId).agents.create(sharedCreatePayload);
        } catch {
          // Fall back to explicit `cwd` creation below.
        }
      }

      return paseo.agents.create({
        cwd: effectiveCwd,
        ...sharedCreatePayload,
      });
    };

    const hasCustomOptions =
      Boolean(input.fastMode) ||
      Boolean(input.providerOptions && Object.keys(input.providerOptions).length > 0);

    let handle: Awaited<ReturnType<typeof createAgentWithOptions>>;
    try {
      handle = await createAgentWithOptions(true);
    } catch (error) {
      if (hasCustomOptions) {
        handle = await createAgentWithOptions(false);
      } else {
        throw error;
      }
    }

    const snapshot = handle.current();
    const thread: SidechatThread = {
      agentId: handle.id,
      workspaceId: input.workspaceId,
      parentAgentId: input.parentAgentId ?? null,
      title,
      cwd: snapshot?.cwd || effectiveCwd,
      provider: snapshot?.provider || provider,
      model: snapshot?.model ?? model,
      modeId: snapshot?.currentModeId ?? resolvedModeId ?? null,
      thinkingOptionId:
        snapshot?.effectiveThinkingOptionId ??
        snapshot?.thinkingOptionId ??
        resolvedThinkingId ??
        null,
      status: snapshot?.status ?? "running",
      createdAt: snapshot?.createdAt ?? now,
      updatedAt: snapshot?.updatedAt ?? now,
    };

    await store.upsert(thread);
    return { thread, sentPrompt };
  });

  server.handle(updateThreadRpc, async (input, { paseo }) => {
    const now = new Date().toISOString();
    if (input.action === "rename" && input.title) {
      await store.patch(input.agentId, {
        title: input.title.trim(),
        updatedAt: now,
      });
      return { ok: true };
    }
    if (input.action === "touch") {
      await store.patch(input.agentId, { updatedAt: now });
      return { ok: true };
    }
    if (input.action === "archive") {
      await store.patch(input.agentId, { archived: true, updatedAt: now });
      await paseo.agents
        .ref(input.agentId)
        .archive()
        .catch(() => {});
      return { ok: true };
    }
    return { ok: false };
  });

  server.handle(usageReportsRpc, async ({ provider, agentId, forceRefresh }, { paseo }) => {
    const matchesProvider = (card: UsageReportCardData) => {
      const src = card.sourceId.toLowerCase();
      const target = provider.toLowerCase();
      return src === target || target.startsWith(`${src}-`) || src.startsWith(`${target}-`);
    };

    const bin = resolvePaseoCliBin();

    // 1. If tied to a live agent, try agent-scoped usage first when refreshing or available.
    if (agentId) {
      try {
        const args = ["usage", "--agent", agentId, "--json", ...(forceRefresh ? ["--refresh"] : [])];
        const res = await execCommand(bin, args, { timeout: 12_000 });
        const parsed = JSON.parse(res.stdout);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return { reports: normalizeRawUsageEntries(parsed) };
        }
      } catch {
        // Fall back to host-level usage reports filtered by provider.
      }
    }

    // 2. Host-level usage reports (with 45s cache unless `forceRefresh: true`).
    if (!forceRefresh && cachedUsageCards && Date.now() - cachedUsageAtMs < 45_000) {
      return { reports: cachedUsageCards.filter(matchesProvider) };
    }

    try {
      const args = ["usage", "--json", ...(forceRefresh ? ["--refresh"] : [])];
      const res = await execCommand(bin, args, { timeout: 15_000 });
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed)) {
        const normalized = normalizeRawUsageEntries(parsed);
        cachedUsageCards = normalized;
        cachedUsageAtMs = Date.now();
        return { reports: normalized.filter(matchesProvider) };
      }
    } catch {
      // Fall back to `paseo.providers.listUsage()` below.
    }

    try {
      const legacy = await paseo.providers.listUsage();
      const converted: UsageReportCardData[] = (legacy.providers ?? []).map((p) => ({
        id: p.providerId,
        sourceId: p.providerId,
        sourceLabel: p.displayName,
        iconSvg: resolveProviderIconSvg(p.providerId),
        accountLabel: null,
        status: p.status,
        planLabel: p.planLabel ?? null,
        windows: (p.windows ?? []).map((w) => ({
          id: w.id,
          label: w.label,
          shortLabel: w.shortLabel,
          usedPct: w.usedPct ?? null,
          remainingPct: w.remainingPct ?? null,
          resetsAt: w.resetsAt ?? null,
          runsOutAt: w.runsOutAt ?? null,
          tone: w.tone,
        })),
        balances: (p.balances ?? []).map((b) => ({
          id: b.id,
          label: b.label,
          used: b.used ?? null,
          remaining: b.remaining ?? null,
          limit: b.limit ?? null,
          unit: b.unit,
          resetsAt: b.resetsAt ?? null,
          tone: b.tone,
        })),
        details: (p.details ?? []).map((d) => ({
          id: d.id,
          label: d.label,
          value: d.value,
          tone: d.tone,
        })),
        errorMessage: p.error ?? null,
        fetchedAt: p.fetchedAt ?? legacy.fetchedAt ?? null,
      }));
      cachedUsageCards = converted;
      cachedUsageAtMs = Date.now();
      return { reports: converted.filter(matchesProvider) };
    } catch {
      return { reports: [] };
    }
  });

  server.handle(forgeInfoRpc, async ({ cwd }) => attachmentService.getForgeInfo(cwd));

  server.handle(forgeSearchRpc, async ({ cwd, query }) =>
    attachmentService.searchForge({ cwd, query }),
  );

  server.handle(listAttachmentSourcesRpc, async ({ locale }) => ({
    sources: await attachmentService.listPluginAttachmentSources(locale),
  }));

  server.handle(searchAttachmentSourceRpc, async ({ pluginId, searchMethod, query }) =>
    attachmentService.searchPluginAttachmentSource({ pluginId, searchMethod, query }),
  );

  server.handle(uploadFileRpc, async ({ fileName, mimeType, dataBase64, role }) =>
    attachmentService.uploadFile({ fileName, mimeType, dataBase64, role }),
  );

  server.handle(readUploadedImageRpc, async ({ path, mimeType }) =>
    attachmentService.readUploadedImage({ path, mimeType }),
  );

  server.handle(workspaceFilesRpc, async ({ cwd, query, limit }) =>
    attachmentService.searchWorkspaceFiles({ cwd, query, limit }),
  );

  server.handle(slashCommandsRpc, async (input, { paseo }) => ({
    commands: await attachmentService.listCommandsAndSkills({
      paseo,
      cwd: input.cwd,
      provider: input.provider,
      model: input.model,
      modeId: input.modeId,
      thinkingOptionId: input.thinkingOptionId,
      sideAgentId: input.sideAgentId,
      mainAgentId: input.mainAgentId,
    }),
  }));

  server.handle(listTimelinePluginsRpc, async () => ({
    plugins: await attachmentService.listTimelinePluginBundles(),
  }));

  server.handle(invokeExternalPluginRpc, async ({ pluginId, method, params }) => ({
    output: await attachmentService.invokeExternalPlugin({ pluginId, method, params }),
  }));

  const resolveStarterSuggestionsForAgent = async (input: {
    agentId: string;
    workspaceId?: string;
    projectId?: string;
    locale: string;
    target: StarterSuggestionTarget;
    mode: "instant" | "ai";
    forceRefresh: boolean;
    forceSettled?: boolean;
    paseo: ServerPaseoApi;
  }): Promise<{
    starters: StarterPromptItem[];
    source: "default" | "contextual" | "ai";
    canRefineWithAi: boolean;
    cacheKey: string | null;
    modelId?: string | null;
    deferred?: boolean;
  }> => {
    const {
      agentId,
      workspaceId,
      projectId,
      locale,
      target,
      mode,
      forceRefresh,
      forceSettled,
      paseo,
    } = input;
    ensureActiveWorkObserver(paseo);
    const emptyFallback = (deferred = false) => ({
      starters: target === "main_chat" ? [] : buildDefaultStarterPrompts(locale),
      source: "default" as const,
      canRefineWithAi: false,
      cacheKey: null,
      modelId: null,
      ...(deferred ? { deferred: true } : {}),
    });

    try {
      const prefs = await readSettings();
      const starterModelMode = prefs.starterModelMode ?? "smart";
      let timeline = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 120,
      });

      if (timeline.error || !timeline.agent) {
        const message = timeline.error || "Main session timeline unavailable";
        console.warn(`[BetterSidechat] Starter timeline fetch failed (${target}/${agentId}): ${message}`);
        if (target === "main_chat") {
          throw new Error(message);
        }
        return emptyFallback();
      }

      const hasAssistantIn = (entries: typeof timeline.entries) =>
        entries.some((e) => e.item.type === "assistant_message" && e.item.text.trim().length > 0);

      let hasAssistantMessage = hasAssistantIn(timeline.entries);
      // Long turns with many trailing tool/subagent rows can push the last assistant bubble past
      // the 120-item tail window; widen once with `wholeTurns: true` before treating as empty.
      if (!hasAssistantMessage && timeline.entries.length >= 120) {
        const wider = await paseo.agents
          .ref(agentId)
          .timeline.refetch({ direction: "tail", limit: 240, wholeTurns: true })
          .catch(() => null);
        if (wider && !wider.error && wider.agent) {
          timeline = wider;
          hasAssistantMessage = hasAssistantIn(timeline.entries);
        }
      }

      const timelineAgent = timeline.agent;
      if (!timelineAgent) {
        return emptyFallback();
      }

      const hasAnyMessage =
        hasAssistantMessage ||
        timeline.entries.some(
          (e) => e.item.type === "user_message" && e.item.text.trim().length > 0,
        );

      if (target === "main_chat" ? !hasAssistantMessage : !hasAnyMessage) {
        return emptyFallback();
      }

      // Capture generation & lastUserMessageAt before running any potentially slow AI helper so
      // we can detect if the user sent a new message or started a new turn while generating.
      const startGeneration = activeWorkTracker.getGeneration(agentId);
      const startLastUserMessageAt =
        (timelineAgent as AgentWorkSnapshotLike).lastUserMessageAt ?? null;

      // Never generate or serve next-prompt suggestions while subagents, background work,
      // or an unanswered user message are active on the main session (unless manual Refresh).
      if (target === "main_chat" && !forceRefresh) {
        const stillWorking = await checkMainAgentHasActiveWork({
          agentId,
          timelineAgent: timelineAgent as AgentWorkSnapshotLike,
          timelineEntries: timeline.entries,
          paseo,
          ignoreOwnRunningStatus: Boolean(forceSettled),
        });
        if (stillWorking) {
          return emptyFallback(true);
        }
      }

      const effectiveStatus = resolveEffectiveFingerprintStatus(
        timelineAgent.status,
        forceSettled || target === "main_chat",
      );
      const fingerprint = computeMainStarterFingerprint(
        agentId,
        effectiveStatus,
        timeline.entries,
      );
      const cacheKey =
        target === "sidechat"
          ? `${fingerprint}:${starterModelMode}`
          : `${fingerprint}:${target}:${starterModelMode}`;

      if (!forceRefresh && starterModelMode !== "off") {
        const cached = aiStarterCache.get(cacheKey);
        if (cached && cached.starters.length > 0) {
          rememberAiStarters(cacheKey, cached);
          return {
            starters: cached.starters,
            source: "ai",
            canRefineWithAi: false,
            cacheKey,
            modelId: cached.modelId,
          };
        }
      }

      const contextual =
        target === "main_chat"
          ? buildContextualMainNextPrompts({
              title: timelineAgent.title,
              status: timelineAgent.status,
              entries: timeline.entries,
              fallbackLocale: locale,
            })
          : buildContextualStarterPrompts({
              title: timelineAgent.title,
              status: timelineAgent.status,
              entries: timeline.entries,
              fallbackLocale: locale,
            });

      if (starterModelMode === "off") {
        return {
          starters: contextual,
          source: "contextual",
          canRefineWithAi: false,
          cacheKey,
          modelId: null,
        };
      }

      if (!shouldUseAiStarters({ starterModelMode, requestedMode: mode })) {
        return {
          starters: contextual,
          source: "contextual",
          canRefineWithAi: true,
          cacheKey,
          modelId: null,
        };
      }

      const effectiveStarterModelMode: Exclude<StarterModelMode, "off"> = starterModelMode;

      const generateWithModel = async (): Promise<CachedStarterResult | null> => {
        const effectiveCwd = timeline.agent!.cwd || homedir();
        const mainWorkspaceId = timeline.agent!.workspaceId ?? null;
        const providerEntries = await loadProviderEntries(paseo, effectiveCwd);
        const picked = pickStarterModel({
          entries: providerEntries,
          preferredProvider: timeline.agent!.provider,
          preferredModel: timeline.agent!.model,
          starterModelMode: effectiveStarterModelMode,
        });
        if (!picked) return null;

        const safety = resolveStarterHelperSafetyConfig({
          provider: picked.provider,
          availableModes: picked.providerEntry?.modes,
        });
        if (!safety.allowed) return null;

        const starterDigest = buildRecencyWeightedStarterDigest({
          title: timeline.agent!.title,
          cwd: effectiveCwd,
          status: timeline.agent!.status,
          entries: timeline.entries,
        });
        const { languageTag } = detectConversationLanguage(timeline.entries, locale);
        const prompt =
          target === "main_chat"
            ? buildAiMainNextPromptsPrompt({
                latestTurnBlock: starterDigest.latestTurnBlock,
                earlierBackgroundBlock: starterDigest.earlierBackgroundBlock,
                languageTag,
              })
            : buildAiStarterGenerationPrompt({
                latestTurnBlock: starterDigest.latestTurnBlock,
                earlierBackgroundBlock: starterDigest.earlierBackgroundBlock,
                languageTag,
              });
        const systemPrompt =
          target === "main_chat" ? MAIN_NEXT_PROMPT_SYSTEM_PROMPT : STARTER_GENERATOR_SYSTEM_PROMPT;

        try {
          return await runInIsolatedStarterWorkspace({
            paseo,
            preferredProjectId: projectId,
            mainWorkspaceId,
            workspaceId,
            effectiveCwd,
            run: async ({ tempWorkspace }) => {
              let tempHandle: Awaited<ReturnType<typeof tempWorkspace.agents.create>> | null = null;
              let completedCleanly = false;

              try {
                tempHandle = await tempWorkspace.agents.create({
                  background: true,
                  autoArchive: true,
                  title: STARTER_WORKSPACE_TITLE,
                  labels: {
                    "paseo-better-sidechat.ephemeral": target === "main_chat" ? "next-prompts" : "starters",
                  },
                  metadata: {
                    "paseo-better-sidechat.ephemeral": target === "main_chat" ? "next-prompts" : "starters",
                  },
                  config: {
                    provider: picked.providerModel,
                    ...(safety.modeId ? { modeId: safety.modeId } : {}),
                    ...(picked.thinkingOptionId
                      ? { thinkingOptionId: picked.thinkingOptionId }
                      : {}),
                    mcpServers: {},
                    ...(safety.options ? { options: safety.options } : {}),
                    systemPrompt,
                  },
                  prompt,
                });

                const finished = await tempHandle.waitForFinish(30_000);
                completedCleanly =
                  finished.status === "idle" || Boolean(finished.final?.archivedAt);
                let rawText = finished.lastMessage?.trim() ?? "";

                if (!rawText) {
                  const tail = await tempHandle.timeline
                    .refetch({ direction: "tail", limit: 10 })
                    .catch(() => null);
                  if (tail && !tail.error) {
                    for (let i = tail.entries.length - 1; i >= 0; i--) {
                      const item = tail.entries[i]?.item;
                      if (item?.type === "assistant_message" && item.text.trim()) {
                        rawText = item.text.trim();
                        break;
                      }
                    }
                  }
                }

                const parsed = rawText ? parseAiStarterResponse(rawText) : null;
                if (!parsed || parsed.length === 0) return null;

                // For main chat keep 3–4 crisp AI suggestions without padding generic filler;
                // for sidechat pad up to 4 items using non-duplicate contextual items if 2–3 returned.
                const merged = [...parsed];
                if (target === "sidechat") {
                  for (const item of contextual) {
                    if (merged.length >= 4) break;
                    if (!merged.some((m) => m.title === item.title)) {
                      merged.push(item);
                    }
                  }
                }
                return {
                  starters: merged.slice(0, 4),
                  modelId: picked.providerModel,
                };
              } finally {
                // When `autoArchive: true` finishes normally (`status === "idle"`), Paseo already
                // archived the ephemeral agent; only call `archive()` explicitly on timeout/error.
                if (tempHandle && !completedCleanly && !tempHandle.current()?.archivedAt) {
                  await tempHandle.archive().catch(() => {});
                }
              }
            },
          });
        } catch {
          return null;
        }
      };

      let aiPromise = !forceRefresh ? inFlightAiStarters.get(cacheKey) : undefined;
      if (!aiPromise) {
        const promiseKey = forceRefresh ? `${cacheKey}:refresh:${Date.now()}` : cacheKey;
        aiPromise = generateWithModel().finally(() => {
          inFlightAiStarters.delete(promiseKey);
        });
        inFlightAiStarters.set(promiseKey, aiPromise);
      }

      const aiResult = await aiPromise;

      // Post-generation freshness guard: if the user sent a new message, a new turn started,
      // or any subagent / background work became active while the suggestion model was running,
      // discard the now-stale suggestions so they are never returned or painted over the new turn.
      if (target === "main_chat" && !forceRefresh) {
        if (
          activeWorkTracker.getGeneration(agentId) !== startGeneration ||
          activeWorkTracker.hasActiveWork(agentId)
        ) {
          return emptyFallback(true);
        }
        const fresh = await paseo.agents
          .ref(agentId)
          .refresh()
          .catch(() => null);
        const freshAgent = (fresh?.agent ?? null) as AgentWorkSnapshotLike | null;
        if (freshAgent) {
          const freshLastUserAt = freshAgent.lastUserMessageAt ?? null;
          if (
            freshLastUserAt &&
            startLastUserMessageAt &&
            freshLastUserAt !== startLastUserMessageAt
          ) {
            return emptyFallback(true);
          }
          if (!startLastUserMessageAt && freshLastUserAt) {
            return emptyFallback(true);
          }
          const becameBusy = await checkMainAgentHasActiveWork({
            agentId,
            timelineAgent: freshAgent,
            timelineEntries: undefined,
            paseo,
            ignoreOwnRunningStatus: false,
          });
          if (becameBusy) {
            return emptyFallback(true);
          }
        }
      }

      if (aiResult && aiResult.starters.length > 0) {
        rememberAiStarters(cacheKey, aiResult);
        return {
          starters: aiResult.starters,
          source: "ai",
          canRefineWithAi: false,
          cacheKey,
          modelId: aiResult.modelId,
        };
      }

      return {
        starters: contextual,
        source: "contextual",
        canRefineWithAi: false,
        cacheKey,
        modelId: null,
      };
    } catch (error) {
      if (target === "main_chat") {
        throw error;
      }
      return emptyFallback();
    }
  };

  server.handle(
    starterSuggestionsRpc,
    async ({ agentId, workspaceId, projectId, locale, target, mode, forceRefresh }, { paseo }) =>
      resolveStarterSuggestionsForAgent({
        agentId,
        workspaceId,
        projectId,
        locale,
        target,
        mode,
        forceRefresh,
        paseo,
      }),
  );

  // Ensure the live provider-subagent & background-work event observer is attached before any
  // main turn finishes so we never miss a subagent spawned during the turn.
  server.addHook("agent.create.after", async (_payload, { paseo }) => {
    ensureActiveWorkObserver(paseo);
  });

  server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    ensureActiveWorkObserver(paseo);
    activeWorkTracker.noteTurnStarted(agent.id);
  });

  // Automatically pre-generate next prompt suggestions in the background right when a main chat turn finishes.
  // Shares `inFlightAiStarters` and `aiStarterCache` with `starterSuggestionsRpc`, so the native Chat footer
  // awaits the exact same in-flight run (zero duplicate LLM calls) or gets an instant cache hit.
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    ensureActiveWorkObserver(paseo);
    activeWorkTracker.noteTurnEnded(agent.id);
    const prefs = await readSettings();
    const starterModelMode = prefs.starterModelMode ?? "smart";
    if (
      !shouldAutoGenerateMainNextPrompts({
        enabled: prefs.showMainChatNextPrompts,
        starterModelMode,
        outcomeKind: outcome.kind,
        agent,
        ephemeralTitle: STARTER_WORKSPACE_TITLE,
      })
    ) {
      return;
    }

    const settledGeneration = activeWorkTracker.getGeneration(agent.id);
    void (async () => {
      try {
        // Wait a short beat so any subagent / background-work event emitted right at turn end
        // arrives before we decide whether to spend an LLM call generating next prompts.
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (
          activeWorkTracker.getGeneration(agent.id) !== settledGeneration ||
          activeWorkTracker.hasActiveWork(agent.id)
        ) {
          return;
        }

        const first = await resolveStarterSuggestionsForAgent({
          agentId: agent.id,
          workspaceId: agent.workspaceId ?? undefined,
          locale: "en",
          target: "main_chat",
          mode: "ai",
          forceRefresh: false,
          forceSettled: true,
          paseo,
        });
        if (first.deferred) {
          return;
        }
        // If `agent.turn.after` fired a beat before the final assistant item flushed to the timeline,
        // retry once briefly so the pre-warm cache catches the settled turn.
        if (first.source === "default" && first.starters.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (
            activeWorkTracker.getGeneration(agent.id) !== settledGeneration ||
            activeWorkTracker.hasActiveWork(agent.id)
          ) {
            return;
          }
          await resolveStarterSuggestionsForAgent({
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? undefined,
            locale: "en",
            target: "main_chat",
            mode: "ai",
            forceRefresh: false,
            forceSettled: true,
            paseo,
          });
        }
      } catch (error) {
        console.warn(
          `[BetterSidechat] Pre-warm next prompts failed for ${agent.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  });

  server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
    const archivedIds = await store.archiveWorkspace(workspace.id);
    await Promise.allSettled(
      archivedIds.map((agentId) => paseo.agents.ref(agentId).archive()),
    );
  });

  return async () => {
    const release = activeWorkObserverRelease;
    activeWorkObserverRelease = null;
    activeWorkObserverAttached = false;
    activeWorkTracker.clear();
    if (release) await release();
    attachmentService.close();
  };
}
