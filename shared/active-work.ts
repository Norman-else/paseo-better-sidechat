import type { TimelineEntryLike } from "./starters";

export interface AgentWorkSnapshotLike {
  id?: string;
  status?: string | null;
  attentionReason?: string | null;
  background?: boolean | null;
  archivedAt?: string | null;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  backgroundWork?: {
    count?: number | null;
    runningCount?: number | null;
  } | null;
  waitingOn?: number | null;
  localWaitingOn?: number | null;
  nextTurnPending?: boolean | null;
  activeTurn?: unknown;
  lastUserMessageAt?: string | null;
}

export interface ActiveWorkSummary {
  runningProviderSubagents: number;
  backgroundWorkItems: number;
  activeStreamTurn: boolean;
  pendingUserReply: boolean;
  snapshotBusy: boolean;
  optimisticSendPending: boolean;
  generation: number;
}

const EMPTY_SUMMARY: ActiveWorkSummary = Object.freeze({
  runningProviderSubagents: 0,
  backgroundWorkItems: 0,
  activeStreamTurn: false,
  pendingUserReply: false,
  snapshotBusy: false,
  optimisticSendPending: false,
  generation: 0,
});

const TIMELINE_INFERRED_TTL_MS = 90_000;
const OPTIMISTIC_SEND_TTL_MS = 6_000;

interface OptimisticSendState {
  expiresAt: number;
  sawActive: boolean;
}

/**
 * Tracks real-time provider-native subagents (e.g. Claude Code's `Agent` / `SendMessage`
 * background subagents), live background work items, full `agent_update` snapshots,
 * `agent_stream` turn lifecycle events, and optimistic user sends.
 *
 * Also maintains a monotonic per-agent `generation` counter incremented whenever a new
 * user message or turn begins so in-flight suggestion requests from an earlier turn can
 * never overwrite or render over a newer turn.
 */
export class ActiveWorkTracker {
  private readonly runningSubagentsByParent = new Map<string, Set<string>>();
  private readonly timelineInferredByParent = new Map<string, Map<string, number>>();
  private readonly terminalSubagentsByParent = new Map<string, Set<string>>();
  private readonly backgroundWorkCountByAgent = new Map<string, number>();
  private readonly activeStreamTurnAgents = new Set<string>();
  private readonly pendingUserReplyAgents = new Set<string>();
  private readonly snapshotBusyAgents = new Set<string>();
  private readonly lastUserMessageAtByAgent = new Map<string, string>();
  private readonly optimisticSendByAgent = new Map<string, OptimisticSendState>();
  private readonly generationByAgent = new Map<string, number>();
  private readonly summaryCache = new Map<string, ActiveWorkSummary>();
  private readonly listenersByAgent = new Map<string, Set<() => void>>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  handleSessionEvent(message: unknown, nowMs = Date.now()): void {
    if (!message || typeof message !== "object") return;
    const record = message as { type?: unknown; payload?: unknown };

    if (record.type === "agent.provider_subagents.update") {
      this.handleProviderSubagentUpdate(record.payload, nowMs);
      return;
    }

    if (record.type === "agent.background_work.update") {
      this.handleBackgroundWorkUpdate(record.payload);
    }
  }

  /**
   * Records a server-side turn start (e.g. `agent.turn.before`) so any in-flight suggestion
   * generation started before this turn knows its output is stale.
   */
  noteTurnStarted(agentId: string): void {
    if (!agentId) return;
    this.bumpGeneration(agentId);
    this.activeStreamTurnAgents.add(agentId);
    const optimistic = this.optimisticSendByAgent.get(agentId);
    if (optimistic) optimistic.sawActive = true;
    this.updateSummaryAndNotify(agentId);
  }

  /**
   * Records a server-side turn end (e.g. `agent.turn.after`) without clearing any still-running
   * provider subagents or background work items.
   */
  noteTurnEnded(agentId: string): void {
    if (!agentId) return;
    const hadStream = this.activeStreamTurnAgents.delete(agentId);
    const hadPendingReply = this.pendingUserReplyAgents.delete(agentId);
    const hadOptimistic = this.optimisticSendByAgent.delete(agentId);
    if (hadStream || hadPendingReply || hadOptimistic) {
      this.rescheduleAgentTimer(agentId);
      this.updateSummaryAndNotify(agentId);
    }
  }

  /**
   * Marks an optimistic user message submission at `t = 0ms` (before the daemon confirms
   * `status: "running"`), immediately hiding any previous suggestions and invalidating
   * in-flight suggestion requests. Auto-expires if the send fails or is a local no-op.
   */
  markOptimisticSend(agentId: string, nowMs = Date.now()): void {
    if (!agentId) return;
    this.bumpGeneration(agentId);
    this.optimisticSendByAgent.set(agentId, {
      expiresAt: nowMs + OPTIMISTIC_SEND_TTL_MS,
      sawActive: false,
    });
    this.rescheduleAgentTimer(agentId, nowMs);
    this.updateSummaryAndNotify(agentId);
  }

  clearOptimisticSend(agentId: string): void {
    if (!agentId) return;
    if (this.optimisticSendByAgent.delete(agentId)) {
      this.rescheduleAgentTimer(agentId);
      this.updateSummaryAndNotify(agentId);
    }
  }

  /**
   * Processes a full raw `agent_update` snapshot (`PaseoAgent`) carrying fields that
   * `PluginAgentSnapshot` omits (`activeTurn`, `nextTurnPending`, `waitingOn`, `lastUserMessageAt`).
   */
  handleAgentSnapshot(
    agent: AgentWorkSnapshotLike | null | undefined,
    options?: { isInitialSnapshot?: boolean; nowMs?: number },
  ): void {
    const agentId = typeof agent?.id === "string" ? agent.id : "";
    if (!agentId || !agent) return;
    const nowMs = options?.nowMs ?? Date.now();
    const isInitial = Boolean(options?.isInitialSnapshot);

    const prevLastUserAt = this.lastUserMessageAtByAgent.get(agentId) ?? null;
    const nextLastUserAt =
      typeof agent.lastUserMessageAt === "string" && agent.lastUserMessageAt.length > 0
        ? agent.lastUserMessageAt
        : null;

    let changed = false;
    let bumpedNewSend = false;

    if (nextLastUserAt) {
      if (!isInitial && prevLastUserAt && nextLastUserAt > prevLastUserAt) {
        this.bumpGeneration(agentId);
        this.optimisticSendByAgent.set(agentId, {
          expiresAt: nowMs + OPTIMISTIC_SEND_TTL_MS,
          sawActive: false,
        });
        bumpedNewSend = true;
        changed = true;
      }
      this.lastUserMessageAtByAgent.set(agentId, nextLastUserAt);
    }

    const busyNow =
      agent.status === "running" ||
      agent.status === "initializing" ||
      (agent.activeTurn !== null && agent.activeTurn !== undefined) ||
      Boolean(agent.nextTurnPending) ||
      agent.attentionReason === "permission" ||
      countedAgentBackgroundWork(agent.backgroundWork) > 0 ||
      (typeof agent.waitingOn === "number" && agent.waitingOn > 0) ||
      (typeof agent.localWaitingOn === "number" && agent.localWaitingOn > 0);

    const wasBusy = this.snapshotBusyAgents.has(agentId);
    if (busyNow) {
      if (!wasBusy) {
        this.snapshotBusyAgents.add(agentId);
        if (!isInitial && !bumpedNewSend) {
          this.bumpGeneration(agentId);
        }
        changed = true;
      }
      const optimistic = this.optimisticSendByAgent.get(agentId);
      if (optimistic) {
        optimistic.sawActive = true;
      }
    } else if (wasBusy) {
      this.snapshotBusyAgents.delete(agentId);
      // Clear stale stream/optimistic flags once an active turn transitions back to idle.
      this.activeStreamTurnAgents.delete(agentId);
      if (!bumpedNewSend) {
        this.pendingUserReplyAgents.delete(agentId);
      }
      const optimistic = this.optimisticSendByAgent.get(agentId);
      if (optimistic && (optimistic.sawActive || !bumpedNewSend)) {
        this.optimisticSendByAgent.delete(agentId);
      }
      changed = true;
    }

    if (bumpedNewSend || changed) {
      this.rescheduleAgentTimer(agentId, nowMs);
      this.updateSummaryAndNotify(agentId);
    }
  }

  /**
   * Processes a live `agent_stream` event from `paseo.agents.ref(agentId).timeline.subscribe(...)`.
   */
  handleTimelineEvent(agentId: string, event: unknown, nowMs = Date.now()): void {
    if (!agentId || !event || typeof event !== "object") return;
    const rec = event as {
      type?: unknown;
      item?: { type?: unknown; text?: unknown };
    };

    if (rec.type === "turn_started") {
      this.bumpGeneration(agentId);
      this.activeStreamTurnAgents.add(agentId);
      const optimistic = this.optimisticSendByAgent.get(agentId);
      if (optimistic) optimistic.sawActive = true;
      this.updateSummaryAndNotify(agentId);
      return;
    }

    if (rec.type === "turn_completed" || rec.type === "turn_failed" || rec.type === "turn_canceled") {
      const hadStream = this.activeStreamTurnAgents.delete(agentId);
      const hadPendingReply = this.pendingUserReplyAgents.delete(agentId);
      const hadOptimistic = this.optimisticSendByAgent.delete(agentId);
      if (hadStream || hadPendingReply || hadOptimistic) {
        this.rescheduleAgentTimer(agentId, nowMs);
        this.updateSummaryAndNotify(agentId);
      }
      return;
    }

    if (rec.type === "timeline" && rec.item && typeof rec.item === "object") {
      if (rec.item.type === "user_message") {
        this.bumpGeneration(agentId);
        this.pendingUserReplyAgents.add(agentId);
        const optimistic = this.optimisticSendByAgent.get(agentId);
        if (optimistic) optimistic.sawActive = true;
        this.updateSummaryAndNotify(agentId);
        return;
      }
      if (
        rec.item.type === "assistant_message" &&
        typeof rec.item.text === "string" &&
        rec.item.text.trim().length > 0
      ) {
        if (this.pendingUserReplyAgents.delete(agentId)) {
          this.updateSummaryAndNotify(agentId);
        }
      }
    }
  }

  removeAgent(agentId: string): void {
    if (!agentId) return;
    const timer = this.expiryTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(agentId);
    }
    this.runningSubagentsByParent.delete(agentId);
    this.timelineInferredByParent.delete(agentId);
    this.terminalSubagentsByParent.delete(agentId);
    this.backgroundWorkCountByAgent.delete(agentId);
    this.activeStreamTurnAgents.delete(agentId);
    this.pendingUserReplyAgents.delete(agentId);
    this.snapshotBusyAgents.delete(agentId);
    this.lastUserMessageAtByAgent.delete(agentId);
    this.optimisticSendByAgent.delete(agentId);
    this.generationByAgent.delete(agentId);
    this.summaryCache.delete(agentId);
    const listeners = this.listenersByAgent.get(agentId);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  }

  getGeneration(agentId: string): number {
    return this.generationByAgent.get(agentId) ?? 0;
  }

  private bumpGeneration(agentId: string): void {
    this.generationByAgent.set(agentId, (this.generationByAgent.get(agentId) ?? 0) + 1);
  }

  private handleProviderSubagentUpdate(payload: unknown, nowMs: number): void {
    if (!payload || typeof payload !== "object") return;
    const rec = payload as {
      kind?: unknown;
      parentAgentId?: unknown;
      subagentId?: unknown;
      subagent?: {
        id?: unknown;
        parentAgentId?: unknown;
        status?: unknown;
        archivedAt?: unknown;
      };
    };

    if (rec.kind === "upsert" && rec.subagent && typeof rec.subagent === "object") {
      const parentId =
        typeof rec.subagent.parentAgentId === "string" ? rec.subagent.parentAgentId : "";
      const subId = typeof rec.subagent.id === "string" ? rec.subagent.id : "";
      if (!parentId || !subId) return;

      const isRunning =
        rec.subagent.status === "running" &&
        (rec.subagent.archivedAt === null || rec.subagent.archivedAt === undefined);
      this.setProviderSubagentExplicitState(parentId, subId, isRunning);
      return;
    }

    if (rec.kind === "timeline") {
      // If the plugin loaded mid-run and missed the initial `upsert(status: "running")`,
      // live timeline activity from an unknown provider subagent marks it running with a
      // bounded rolling TTL. Ignore trailing timeline packets for subagents that already
      // reached a terminal `upsert` so late flushes can never wedge suggestions permanently.
      const parentId = typeof rec.parentAgentId === "string" ? rec.parentAgentId : "";
      const subId = typeof rec.subagentId === "string" ? rec.subagentId : "";
      if (!parentId || !subId) return;
      if (this.runningSubagentsByParent.get(parentId)?.has(subId)) return;
      if (this.terminalSubagentsByParent.get(parentId)?.has(subId)) return;

      this.markTimelineInferredSubagent(parentId, subId, nowMs);
      return;
    }

    if (rec.kind === "remove") {
      const parentId = typeof rec.parentAgentId === "string" ? rec.parentAgentId : "";
      const subId = typeof rec.subagentId === "string" ? rec.subagentId : "";
      if (!parentId || !subId) return;
      this.setProviderSubagentExplicitState(parentId, subId, false);
    }
  }

  private handleBackgroundWorkUpdate(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const rec = payload as { agentId?: unknown; items?: unknown };
    const agentId = typeof rec.agentId === "string" ? rec.agentId : "";
    if (!agentId || !Array.isArray(rec.items)) return;

    const nextCount = rec.items.length;
    const prevCount = this.backgroundWorkCountByAgent.get(agentId) ?? 0;
    if (nextCount === prevCount) return;

    if (nextCount > 0) {
      this.backgroundWorkCountByAgent.set(agentId, nextCount);
    } else {
      this.backgroundWorkCountByAgent.delete(agentId);
    }
    this.updateSummaryAndNotify(agentId);
  }

  private setProviderSubagentExplicitState(
    parentId: string,
    subId: string,
    running: boolean,
  ): void {
    let changed = false;

    const inferredMap = this.timelineInferredByParent.get(parentId);
    if (inferredMap?.delete(subId)) {
      if (inferredMap.size === 0) {
        this.timelineInferredByParent.delete(parentId);
      }
      changed = true;
    }

    if (running) {
      this.terminalSubagentsByParent.get(parentId)?.delete(subId);
      const existing = this.runningSubagentsByParent.get(parentId);
      if (!existing?.has(subId)) {
        const set = existing ?? new Set<string>();
        set.add(subId);
        if (!existing) this.runningSubagentsByParent.set(parentId, set);
        changed = true;
      }
    } else {
      let terminal = this.terminalSubagentsByParent.get(parentId);
      if (!terminal) {
        terminal = new Set<string>();
        this.terminalSubagentsByParent.set(parentId, terminal);
      }
      terminal.add(subId);
      // Bound per-parent terminal history to avoid unbounded growth in long-lived daemons.
      if (terminal.size > 200) {
        const oldest = terminal.values().next().value;
        if (oldest !== undefined) terminal.delete(oldest);
      }

      const existing = this.runningSubagentsByParent.get(parentId);
      if (existing?.delete(subId)) {
        if (existing.size === 0) {
          this.runningSubagentsByParent.delete(parentId);
        }
        changed = true;
      }
    }

    this.rescheduleAgentTimer(parentId);
    if (changed) {
      this.updateSummaryAndNotify(parentId);
    }
  }

  private markTimelineInferredSubagent(parentId: string, subId: string, nowMs: number): void {
    let inferredMap = this.timelineInferredByParent.get(parentId);
    const wasPresent = Boolean(inferredMap?.has(subId));
    if (!inferredMap) {
      inferredMap = new Map<string, number>();
      this.timelineInferredByParent.set(parentId, inferredMap);
    }
    inferredMap.set(subId, nowMs + TIMELINE_INFERRED_TTL_MS);
    this.rescheduleAgentTimer(parentId, nowMs);
    if (!wasPresent) {
      this.updateSummaryAndNotify(parentId);
    }
  }

  private pruneExpired(agentId: string, nowMs = Date.now()): boolean {
    let removed = false;
    const inferredMap = this.timelineInferredByParent.get(agentId);
    if (inferredMap && inferredMap.size > 0) {
      for (const [subId, expiresAt] of inferredMap.entries()) {
        if (nowMs >= expiresAt) {
          inferredMap.delete(subId);
          removed = true;
        }
      }
      if (inferredMap.size === 0) {
        this.timelineInferredByParent.delete(agentId);
      }
    }

    const optimistic = this.optimisticSendByAgent.get(agentId);
    if (optimistic && nowMs >= optimistic.expiresAt) {
      this.optimisticSendByAgent.delete(agentId);
      removed = true;
    }

    if (removed) {
      this.rescheduleAgentTimer(agentId, nowMs);
      this.updateSummaryAndNotify(agentId);
    }
    return removed;
  }

  private rescheduleAgentTimer(agentId: string, nowMs = Date.now()): void {
    const existingTimer = this.expiryTimers.get(agentId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.expiryTimers.delete(agentId);
    }

    let soonest = Infinity;
    const inferredMap = this.timelineInferredByParent.get(agentId);
    if (inferredMap) {
      for (const expiresAt of inferredMap.values()) {
        if (expiresAt < soonest) soonest = expiresAt;
      }
    }
    const optimistic = this.optimisticSendByAgent.get(agentId);
    if (optimistic && optimistic.expiresAt < soonest) {
      soonest = optimistic.expiresAt;
    }
    if (!Number.isFinite(soonest)) return;

    const delayMs = Math.max(10, soonest - nowMs);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(agentId);
      this.pruneExpired(agentId, Date.now());
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    this.expiryTimers.set(agentId, timer);
  }

  private updateSummaryAndNotify(agentId: string): void {
    const explicitCount = this.runningSubagentsByParent.get(agentId)?.size ?? 0;
    const inferredCount = this.timelineInferredByParent.get(agentId)?.size ?? 0;
    const runningProviderSubagents = explicitCount + inferredCount;
    const backgroundWorkItems = this.backgroundWorkCountByAgent.get(agentId) ?? 0;
    const activeStreamTurn = this.activeStreamTurnAgents.has(agentId);
    const pendingUserReply = this.pendingUserReplyAgents.has(agentId);
    const snapshotBusy = this.snapshotBusyAgents.has(agentId);
    const optimisticSendPending = this.optimisticSendByAgent.has(agentId);
    const generation = this.generationByAgent.get(agentId) ?? 0;

    if (
      runningProviderSubagents === 0 &&
      backgroundWorkItems === 0 &&
      !activeStreamTurn &&
      !pendingUserReply &&
      !snapshotBusy &&
      !optimisticSendPending &&
      generation === 0
    ) {
      this.summaryCache.delete(agentId);
    } else {
      this.summaryCache.set(
        agentId,
        Object.freeze({
          runningProviderSubagents,
          backgroundWorkItems,
          activeStreamTurn,
          pendingUserReply,
          snapshotBusy,
          optimisticSendPending,
          generation,
        }),
      );
    }
    const listeners = this.listenersByAgent.get(agentId);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  }

  getSummary(agentId: string, nowMs?: number): ActiveWorkSummary {
    if (nowMs !== undefined) {
      this.pruneExpired(agentId, nowMs);
    }
    return this.summaryCache.get(agentId) ?? EMPTY_SUMMARY;
  }

  hasActiveWork(agentId: string, nowMs = Date.now()): boolean {
    this.pruneExpired(agentId, nowMs);
    const summary = this.summaryCache.get(agentId);
    if (!summary) return false;
    return (
      summary.runningProviderSubagents > 0 ||
      summary.backgroundWorkItems > 0 ||
      summary.activeStreamTurn ||
      summary.pendingUserReply ||
      summary.snapshotBusy ||
      summary.optimisticSendPending
    );
  }

  /**
   * Checks specifically whether subagents or background work items (independent of the main
   * agent's own turn lifecycle) are still running.
   */
  hasActiveSubagentOrBackgroundWork(agentId: string, nowMs = Date.now()): boolean {
    this.pruneExpired(agentId, nowMs);
    const summary = this.summaryCache.get(agentId);
    if (!summary) return false;
    return summary.runningProviderSubagents > 0 || summary.backgroundWorkItems > 0;
  }

  subscribe(agentId: string, listener: () => void): () => void {
    let set = this.listenersByAgent.get(agentId);
    if (!set) {
      set = new Set();
      this.listenersByAgent.set(agentId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersByAgent.get(agentId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listenersByAgent.delete(agentId);
      }
    };
  }

  clear(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
    const affected = new Set<string>([
      ...this.runningSubagentsByParent.keys(),
      ...this.timelineInferredByParent.keys(),
      ...this.backgroundWorkCountByAgent.keys(),
      ...this.activeStreamTurnAgents.keys(),
      ...this.pendingUserReplyAgents.keys(),
      ...this.snapshotBusyAgents.keys(),
      ...this.optimisticSendByAgent.keys(),
      ...this.generationByAgent.keys(),
      ...this.listenersByAgent.keys(),
    ]);
    this.runningSubagentsByParent.clear();
    this.timelineInferredByParent.clear();
    this.terminalSubagentsByParent.clear();
    this.backgroundWorkCountByAgent.clear();
    this.activeStreamTurnAgents.clear();
    this.pendingUserReplyAgents.clear();
    this.snapshotBusyAgents.clear();
    this.lastUserMessageAtByAgent.clear();
    this.optimisticSendByAgent.clear();
    this.generationByAgent.clear();
    this.summaryCache.clear();
    for (const agentId of affected) {
      const listeners = this.listenersByAgent.get(agentId);
      if (!listeners) continue;
      for (const listener of listeners) {
        listener();
      }
    }
  }
}

export function countedAgentBackgroundWork(
  backgroundWork: AgentWorkSnapshotLike["backgroundWork"],
): number {
  if (!backgroundWork) return 0;
  const running =
    typeof backgroundWork.runningCount === "number" && Number.isFinite(backgroundWork.runningCount)
      ? backgroundWork.runningCount
      : null;
  const count =
    typeof backgroundWork.count === "number" && Number.isFinite(backgroundWork.count)
      ? backgroundWork.count
      : 0;
  return Math.max(0, running ?? count);
}

/**
 * Checks whether the latest turn in a timeline still has an unfinished `tool_call`.
 */
export function hasRunningToolCallInLatestTurn(
  entries: ReadonlyArray<TimelineEntryLike> | undefined,
): boolean {
  if (!entries || entries.length === 0) return false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (!item) continue;
    if (item.type === "user_message") break;
    if (item.type === "tool_call" && item.status === "running") {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether the latest `user_message` in the timeline has NOT yet been answered by a
 * non-empty `assistant_message` — e.g. right after the user sent a new message while the
 * agent is still starting or mid-turn.
 */
export function hasUnansweredLatestUserMessage(
  entries: ReadonlyArray<TimelineEntryLike> | undefined,
): boolean {
  if (!entries || entries.length === 0) return false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (!item) continue;
    if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim().length > 0
    ) {
      return false;
    }
    if (item.type === "user_message") {
      return true;
    }
  }
  return false;
}

export function isActiveForegroundChildSubagent(
  child: AgentWorkSnapshotLike,
  parentAgentId: string,
): boolean {
  if (!child || child.parentAgentId !== parentAgentId) return false;
  if (child.background) return false;
  if (child.archivedAt) return false;
  if (child.labels?.["paseo-better-sidechat"] === "1") return false;
  if (child.labels?.["paseo-better-sidechat.ephemeral"]) return false;

  if (child.status === "running" || child.status === "initializing") return true;
  if (countedAgentBackgroundWork(child.backgroundWork) > 0) return true;
  if (typeof child.waitingOn === "number" && child.waitingOn > 0) return true;
  if (typeof child.localWaitingOn === "number" && child.localWaitingOn > 0) return true;
  if (child.nextTurnPending) return true;
  return false;
}

/**
 * Unified 4-layer gate determining whether a main session still has active work in flight
 * (its own turn, live background shells/monitors, running Paseo child subagents, running
 * Claude/provider-native subagents, or unfinished tool calls in the latest turn).
 */
export function hasActiveMainAgentWork(input: {
  agentId: string;
  agent: AgentWorkSnapshotLike | null | undefined;
  childAgents?: ReadonlyArray<AgentWorkSnapshotLike>;
  activeChildSubagentCount?: number;
  liveBackgroundWorkCount?: number;
  trackerSummary?: Partial<ActiveWorkSummary>;
  timelineEntries?: ReadonlyArray<TimelineEntryLike>;
  ignoreOwnRunningStatus?: boolean;
}): boolean {
  const {
    agentId,
    agent,
    childAgents,
    activeChildSubagentCount = 0,
    liveBackgroundWorkCount = 0,
    trackerSummary,
    timelineEntries,
    ignoreOwnRunningStatus = false,
  } = input;

  if (agent) {
    if (!ignoreOwnRunningStatus) {
      if (agent.status === "running" || agent.status === "initializing") return true;
      if (agent.activeTurn !== null && agent.activeTurn !== undefined) return true;
    }
    if (agent.attentionReason === "permission") return true;
    if (countedAgentBackgroundWork(agent.backgroundWork) > 0) return true;
    if (typeof agent.waitingOn === "number" && agent.waitingOn > 0) return true;
    if (typeof agent.localWaitingOn === "number" && agent.localWaitingOn > 0) return true;
    if (agent.nextTurnPending) return true;
  }

  if (activeChildSubagentCount > 0 || liveBackgroundWorkCount > 0) return true;

  if (
    trackerSummary &&
    ((trackerSummary.runningProviderSubagents ?? 0) > 0 ||
      (trackerSummary.backgroundWorkItems ?? 0) > 0 ||
      (!ignoreOwnRunningStatus &&
        Boolean(
          trackerSummary.activeStreamTurn ||
            trackerSummary.pendingUserReply ||
            trackerSummary.snapshotBusy ||
            trackerSummary.optimisticSendPending,
        )))
  ) {
    return true;
  }

  if (childAgents && childAgents.some((child) => isActiveForegroundChildSubagent(child, agentId))) {
    return true;
  }

  if (hasRunningToolCallInLatestTurn(timelineEntries)) {
    return true;
  }

  if (hasUnansweredLatestUserMessage(timelineEntries)) {
    return true;
  }

  return false;
}
