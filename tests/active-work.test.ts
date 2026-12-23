import assert from "node:assert/strict";
import test from "node:test";
import {
  ActiveWorkTracker,
  countedAgentBackgroundWork,
  hasActiveMainAgentWork,
  hasRunningToolCallInLatestTurn,
  hasUnansweredLatestUserMessage,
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

test("hasUnansweredLatestUserMessage blocks stale suggestions after a new user message until assistant replies", () => {
  const answered: TimelineEntryLike[] = [
    { item: { type: "user_message", id: "u1", text: "现在开始" } },
    { item: { type: "assistant_message", id: "a1", text: "好的，先查额度。" } },
  ];
  assert.equal(hasUnansweredLatestUserMessage(answered), false);

  const unansweredTail: TimelineEntryLike[] = [
    ...answered,
    { item: { type: "user_message", id: "u2", text: "你直接跑评测即可" } },
  ];
  assert.equal(hasUnansweredLatestUserMessage(unansweredTail), true);

  const unansweredWithThinking: TimelineEntryLike[] = [
    ...unansweredTail,
    { item: { type: "reasoning", id: "r2", text: "User cut in..." } },
    {
      item: {
        type: "tool_call",
        id: "tc2",
        name: "Bash",
        status: "completed",
        detail: { type: "unknown" },
      },
    },
  ];
  assert.equal(hasUnansweredLatestUserMessage(unansweredWithThinking), true);

  const idleAgent = { id: "main-1", status: "idle", backgroundWork: { count: 0 } };
  assert.equal(
    hasActiveMainAgentWork({
      agentId: "main-1",
      agent: idleAgent,
      timelineEntries: unansweredTail,
    }),
    true,
  );

  const answeredAgain: TimelineEntryLike[] = [
    ...unansweredWithThinking,
    { item: { type: "assistant_message", id: "a2", text: "按你说的直接跑了。" } },
  ];
  assert.equal(hasUnansweredLatestUserMessage(answeredAgain), false);
});

test("ActiveWorkTracker handles optimistic send, live agent_update, and agent_stream turn lifecycle with generation bumps", () => {
  const tracker = new ActiveWorkTracker();
  const t0 = 2_000_000;

  // Initial snapshot baseline must NOT falsely trigger a new-send jump
  tracker.handleAgentSnapshot(
    {
      id: "main-1",
      status: "idle",
      lastUserMessageAt: "2026-12-23T07:37:26.000Z",
    },
    { isInitialSnapshot: true, nowMs: t0 },
  );
  assert.equal(tracker.hasActiveWork("main-1", t0), false);
  const gen0 = tracker.getGeneration("main-1");

  // User hits Enter while previous turn's suggestions are still generating -> immediate optimistic busy + gen bump
  tracker.markOptimisticSend("main-1", t0 + 100);
  assert.equal(tracker.hasActiveWork("main-1", t0 + 100), true);
  assert.equal(tracker.getSummary("main-1").optimisticSendPending, true);
  assert.ok(tracker.getGeneration("main-1") > gen0);

  // Unrelated pre-send idle snapshot 20ms later must NOT cancel optimisticSend before turn starts
  tracker.handleAgentSnapshot(
    {
      id: "main-1",
      status: "idle",
      lastUserMessageAt: "2026-12-23T07:37:26.000Z",
    },
    { nowMs: t0 + 120 },
  );
  assert.equal(tracker.hasActiveWork("main-1", t0 + 120), true);

  // Stream reports user_message + turn_started -> real turn takes over
  const genBeforeStream = tracker.getGeneration("main-1");
  tracker.handleTimelineEvent(
    "main-1",
    { type: "timeline", item: { type: "user_message", text: "你直接跑评测即可" } },
    t0 + 200,
  );
  tracker.handleTimelineEvent("main-1", { type: "turn_started" }, t0 + 220);
  assert.ok(tracker.getGeneration("main-1") > genBeforeStream);
  assert.equal(tracker.getSummary("main-1").activeStreamTurn, true);
  assert.equal(tracker.getSummary("main-1").pendingUserReply, true);

  // Even if turn finishes quickly (< 6s), turn_completed clears optimisticSend + stream flags right away
  tracker.handleTimelineEvent(
    "main-1",
    { type: "timeline", item: { type: "assistant_message", text: "已开始自检。" } },
    t0 + 1_000,
  );
  tracker.handleTimelineEvent("main-1", { type: "turn_completed" }, t0 + 1_100);
  assert.equal(tracker.hasActiveWork("main-1", t0 + 1_100), false);

  // Message sent from another client advances lastUserMessageAt even while status stays idle briefly
  const genBeforeRemote = tracker.getGeneration("main-1");
  tracker.handleAgentSnapshot(
    {
      id: "main-1",
      status: "idle",
      lastUserMessageAt: "2026-12-23T07:38:03.000Z",
    },
    { nowMs: t0 + 2_000 },
  );
  assert.ok(tracker.getGeneration("main-1") > genBeforeRemote);
  assert.equal(tracker.hasActiveWork("main-1", t0 + 2_000), true);

  // If that optimistic send never starts a turn, it expires cleanly after 6s
  assert.equal(tracker.hasActiveWork("main-1", t0 + 8_500), false);

  // Server-side noteTurnStarted / noteTurnEnded bumps generation and preserves running subagents
  tracker.handleSessionEvent(
    {
      type: "agent.provider_subagents.update",
      payload: {
        kind: "upsert",
        subagent: { id: "sub-1", parentAgentId: "main-1", status: "running" },
      },
    },
    t0 + 9_000,
  );
  const genBeforeTurn = tracker.getGeneration("main-1");
  tracker.noteTurnStarted("main-1");
  assert.ok(tracker.getGeneration("main-1") > genBeforeTurn);
  assert.equal(tracker.getSummary("main-1").activeStreamTurn, true);
  tracker.noteTurnEnded("main-1");
  assert.equal(tracker.getSummary("main-1").activeStreamTurn, false);
  assert.equal(tracker.hasActiveWork("main-1", t0 + 9_100), true);

  tracker.clear();
});
