import assert from "node:assert/strict";
import test from "node:test";
import {
  ActiveWorkTracker,
  countedAgentBackgroundWork,
  hasActiveMainAgentWork,
  hasRunningToolCallInLatestTurn,
  isActiveForegroundChildSubagent,
} from "../shared/active-work";
import type { TimelineEntryLike } from "../shared/starters";

test("ActiveWorkTracker tracks provider subagents across upsert, timeline, completion, and removal", () => {
  const tracker = new ActiveWorkTracker();
  let notifications = 0;
  const unsub = tracker.subscribe("main-1", () => {
    notifications += 1;
  });

  assert.equal(tracker.hasActiveWork("main-1"), false);

  // Provider subagent starts running
  tracker.handleSessionEvent({
    type: "agent.provider_subagents.update",
    payload: {
      kind: "upsert",
      subagent: {
        id: "sub-1",
        parentAgentId: "main-1",
        status: "running",
      },
    },
  });
  assert.equal(tracker.hasActiveWork("main-1"), true);
  assert.equal(tracker.getSummary("main-1").runningProviderSubagents, 1);
  assert.equal(notifications, 1);

  // Mid-run timeline event from a second subagent whose initial upsert was missed
  tracker.handleSessionEvent({
    type: "agent.provider_subagents.update",
    payload: {
      kind: "timeline",
      parentAgentId: "main-1",
      subagentId: "sub-2",
    },
  });
  assert.equal(tracker.getSummary("main-1").runningProviderSubagents, 2);

  // First subagent completes
  tracker.handleSessionEvent({
    type: "agent.provider_subagents.update",
    payload: {
      kind: "upsert",
      subagent: {
        id: "sub-1",
        parentAgentId: "main-1",
        status: "completed",
      },
    },
  });
  assert.equal(tracker.hasActiveWork("main-1"), true);
  assert.equal(tracker.getSummary("main-1").runningProviderSubagents, 1);

  // Second subagent removed
  tracker.handleSessionEvent({
    type: "agent.provider_subagents.update",
    payload: {
      kind: "remove",
      parentAgentId: "main-1",
      subagentId: "sub-2",
    },
  });
  assert.equal(tracker.hasActiveWork("main-1"), false);
  assert.equal(tracker.getSummary("main-1").runningProviderSubagents, 0);

  unsub();
  tracker.clear();
});

test("ActiveWorkTracker ignores late timeline packets after completion, supports resume, and expires timeline-only inference", () => {
  const tracker = new ActiveWorkTracker();
  const t0 = 1_000_000;

  // Subagent runs then completes
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: {
        kind: "upsert",
        subagent: { id: "sub-1", parentAgentId: "main-1", status: "running" },
      },
    },
    t0,
  );
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: {
        kind: "upsert",
        subagent: { id: "sub-1", parentAgentId: "main-1", status: "completed" },
      },
    },
    t0 + 100,
  );
  assert.equal(tracker.hasActiveWork("main-1", t0 + 100), false);

  // Late trailing timeline packet after completion must NOT resurrect sub-1
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: { kind: "timeline", parentAgentId: "main-1", subagentId: "sub-1" },
    },
    t0 + 200,
  );
  assert.equal(tracker.hasActiveWork("main-1", t0 + 200), false);

  // Explicit resume via SendMessage (`upsert(status: "running")`) marks sub-1 running again
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: {
        kind: "upsert",
        subagent: { id: "sub-1", parentAgentId: "main-1", status: "running" },
      },
    },
    t0 + 300,
  );
  assert.equal(tracker.hasActiveWork("main-1", t0 + 300), true);
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: {
        kind: "upsert",
        subagent: { id: "sub-1", parentAgentId: "main-1", status: "completed" },
      },
    },
    t0 + 400,
  );
  assert.equal(tracker.hasActiveWork("main-1", t0 + 400), false);

  // Unknown subagent inferred only from timeline expires after 90s TTL if terminal upsert was missed
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: { kind: "timeline", parentAgentId: "main-1", subagentId: "sub-orphan" },
    },
    t0 + 500,
  );
  assert.equal(tracker.hasActiveWork("main-1", t0 + 50_000), true);
  assert.equal(tracker.hasActiveWork("main-1", t0 + 95_000), false);

  tracker.clear();
});

test("ActiveWorkTracker tracks background_work updates and clears cleanly", () => {
  const tracker = new ActiveWorkTracker();
  tracker.handleSessionEvent({
    type: "agent.background_work.update",
    payload: {
      agentId: "main-1",
      items: [{ id: "bg-1", kind: "shell", description: "pytest" }],
    },
  });
  assert.equal(tracker.hasActiveWork("main-1"), true);
  assert.equal(tracker.getSummary("main-1").backgroundWorkItems, 1);

  tracker.handleSessionEvent({
    type: "agent.background_work.update",
    payload: {
      agentId: "main-1",
      items: [],
    },
  });
  assert.equal(tracker.hasActiveWork("main-1"), false);
});

test("hasActiveMainAgentWork gates on backgroundWork, waitingOn, child subagents, provider subagents, and running tools", () => {
  const idleAgent = {
    id: "main-1",
    status: "idle",
    attentionReason: null,
    backgroundWork: { count: 0 },
    waitingOn: 0,
  };

  assert.equal(hasActiveMainAgentWork({ agentId: "main-1", agent: idleAgent }), false);

  // 1. Agent snapshot backgroundWork / waitingOn / nextTurnPending
  assert.equal(countedAgentBackgroundWork({ count: 2 }), 2);
  assert.equal(countedAgentBackgroundWork({ count: 0, runningCount: 1 }), 1);
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: { ...idleAgent, backgroundWork: { count: 1 } },
    }),
    true,
  );
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: { ...idleAgent, waitingOn: 1 },
    }),
    true,
  );
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: { ...idleAgent, nextTurnPending: true },
    }),
    true,
  );

  // 2. Live background work list
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: idleAgent,
      liveBackgroundWorkCount: 1,
    }),
    true,
  );

  // 3. Running provider subagent (even while main agent status is idle & waitingOn is 0!)
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: idleAgent,
      trackerSummary: { runningProviderSubagents: 1, backgroundWorkItems: 0 },
    }),
    true,
  );

  // 4. Paseo child subagent vs Sidechat exclusion
  assert.equal(
    isActiveForegroundChildSubagent(
      {
        id: "child-1",
        parentAgentId: "main-1",
        status: "running",
        background: false,
      },
      "main-1",
    ),
    true,
  );
  // Running Sidechat background thread must NOT block main chat next-prompt suggestions!
  assert.equal(
    isActiveForegroundChildSubagent(
      {
        id: "side-1",
        parentAgentId: "main-1",
        status: "running",
        background: true,
        labels: { "paseo-better-sidechat": "1" },
      },
      "main-1",
    ),
    false,
  );
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: idleAgent,
      childAgents: [
        {
          id: "child-1",
          parentAgentId: "main-1",
          status: "running",
          background: false,
        },
      ],
    }),
    true,
  );

  // 5. Running tool call in latest turn vs completed earlier turn
  const runningToolTimeline: TimelineEntryLike[] = [
    { item: { type: "user_message", id: "u1", text: "Run tests" } },
    {
      item: {
        type: "tool_call",
        id: "tc1",
        name: "Agent",
        status: "running",
        detail: { type: "unknown" },
      },
    },
  ];
  assert.equal(hasRunningToolCallInLatestTurn(runningToolTimeline), true);
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: idleAgent,
      timelineEntries: runningToolTimeline,
    }),
    true,
  );

  // Stale running tool from an older turn before a newer user_message does not block
  const olderTurnTimeline: TimelineEntryLike[] = [
    {
      item: {
        type: "tool_call",
        id: "tc-old",
        name: "Bash",
        status: "running",
        detail: { type: "unknown" },
      },
    },
    { item: { type: "user_message", id: "u2", text: "Next question" } },
    { item: { type: "assistant_message", id: "a2", text: "Done." } },
  ];
  assert.equal(hasRunningToolCallInLatestTurn(olderTurnTimeline), false);

  // ignoreOwnRunningStatus allows turn.after to check subagents without tripping on stale status="running"
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: { ...idleAgent, status: "running" },
      ignoreOwnRunningStatus: true,
    }),
    false,
  );
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: { ...idleAgent, status: "running" },
      trackerSummary: { runningProviderSubagents: 1, backgroundWorkItems: 0 },
      ignoreOwnRunningStatus: true,
    }),
    true,
  );
});
