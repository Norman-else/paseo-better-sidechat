import { useCallback, useSyncExternalStore } from "react";
import {
  ActiveWorkTracker,
  type ActiveWorkSummary,
  type AgentWorkSnapshotLike,
} from "../shared/active-work";

const clientActiveWorkTracker = new ActiveWorkTracker();

export function handleClientSessionWorkEvent(message: unknown): void {
  clientActiveWorkTracker.handleSessionEvent(message);
}

export function handleClientAgentSnapshot(
  agent: AgentWorkSnapshotLike | null | undefined,
  options?: { isInitialSnapshot?: boolean },
): void {
  clientActiveWorkTracker.handleAgentSnapshot(agent, options);
}

export function removeClientTrackedAgent(agentId: string): void {
  clientActiveWorkTracker.removeAgent(agentId);
}

export function handleClientTimelineEvent(agentId: string, event: unknown): void {
  clientActiveWorkTracker.handleTimelineEvent(agentId, event);
}

export function markClientOptimisticSend(agentId: string): void {
  clientActiveWorkTracker.markOptimisticSend(agentId);
}

export function clearClientOptimisticSend(agentId: string): void {
  clientActiveWorkTracker.clearOptimisticSend(agentId);
}

export function getClientActiveWorkGeneration(agentId: string): number {
  return clientActiveWorkTracker.getGeneration(agentId);
}

export function clearClientActiveWork(): void {
  clientActiveWorkTracker.clear();
}

export function useAgentActiveWork(agentId: string): ActiveWorkSummary {
  const subscribe = useCallback(
    (listener: () => void) => clientActiveWorkTracker.subscribe(agentId, listener),
    [agentId],
  );
  const getSnapshot = useCallback(
    () => clientActiveWorkTracker.getSummary(agentId),
    [agentId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
