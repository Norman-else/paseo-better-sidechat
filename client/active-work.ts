import { useCallback, useSyncExternalStore } from "react";
import { ActiveWorkTracker, type ActiveWorkSummary } from "../shared/active-work";

const clientActiveWorkTracker = new ActiveWorkTracker();

export function handleClientSessionWorkEvent(message: unknown): void {
  clientActiveWorkTracker.handleSessionEvent(message);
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
