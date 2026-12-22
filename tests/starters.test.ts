import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAiMainNextPromptsPrompt,
  buildAiStarterGenerationPrompt,
  buildContextualMainNextPrompts,
  buildContextualStarterPrompts,
  buildRecencyWeightedStarterDigest,
  computeMainStarterFingerprint,
  detectConversationLanguage,
  isLikelyPopulatedAgentSession,
  parseAiStarterResponse,
  resolveEffectiveFingerprintStatus,
  resolveStarterHelperSafetyConfig,
  shouldAutoGenerateMainNextPrompts,
  shouldUseAiStarters,
  stripInlineMarkdownFormatting,
  type TimelineEntryLike,
} from "../shared/starters";
import { sidechatSettings } from "../shared/settings";

test("detectConversationLanguage detects Chinese conversation even with heavy English code and English Paseo UI locale", () => {
  const entries: TimelineEntryLike[] = [
    {
      item: {
        type: "user_message",
        id: "u1",
        text: "帮我看看 PSOS-6432 合并后的情况",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: [
          "PSOS-6432 已经合并到 `origin/master`，环境变量 `CHAT_DELETED_CONVERSATION_RETENTION_DAYS` 默认是 30 天。",
          "```ts",
          "export const CHAT_DELETED_CONVERSATION_RETENTION_DAYS = Number(process.env.CHAT_DELETED_CONVERSATION_RETENTION_DAYS ?? 30);",
          "export function cleanupDeletedConversations(repo: ConversationRepository) { return repo.purgeExpired(); }",
          "```",
        ].join("\n"),
      },
    },
  ];

  const detected = detectConversationLanguage(entries, "en");
  assert.equal(detected.lang, "zh");
  assert.equal(detected.languageTag, "zh-CN");
});

test("detectConversationLanguage respects fallbackLocale when main session has no messages", () => {
  assert.deepEqual(detectConversationLanguage([], "en"), {
    lang: "en",
    languageTag: "en",
  });
  assert.deepEqual(detectConversationLanguage([], "zh-CN"), {
    lang: "zh",
    languageTag: "zh-CN",
  });
  assert.deepEqual(detectConversationLanguage([], "ja"), {
    lang: "ja",
    languageTag: "ja",
  });
});

test("buildContextualStarterPrompts generates 4 concrete Chinese follow-up questions from a realistic main session", () => {
  const entries: TimelineEntryLike[] = [
    {
      item: {
        type: "user_message",
        id: "u1",
        text: "同步一下进度",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: [
          "PSOS-6432 (P2 后续 4 项) 合并了，PR #87 的 commit `23ee658` 在 `origin/master` 上，Jira 改成了 Done。",
          "清理已删除的会话：customer worker 每小时跑一次清理，保留期由 `CHAT_DELETED_CONVERSATION_RETENTION_DAYS` 控制，默认 30 天。契约 `chat/contracts/` 没改。",
          "我转给 PSOS-6431 的提示：",
          "- worker 因会话已删除而取消 run 时，没有改审批记录，这部分归它判断。",
          "- 三处可能冲突的文件位置。",
          "当前进度：epic 里 28 张 ticket，20 张 Done，在跑的只有 PSOS-6431。它刚才是 idle，很可能在等你回答“整条消息都做安全分类，还是把消息上限降到 2000 字”，请去它的 session 看一下。",
        ].join("\n"),
      },
    },
  ];

  // Even when Paseo's UI locale is English ("en"), follow-up starters match the Chinese main chat!
  const starters = buildContextualStarterPrompts({
    title: "Customer AI Chat Tickets Arrangement",
    status: "idle",
    entries,
    fallbackLocale: "en",
  });

  assert.equal(starters.length, 4);
  // 1. Captures the open design dilemma
  assert.ok(
    starters.some((s) => s.prompt.includes("整条消息都做安全分类，还是把消息上限降到 2000 字")),
    `Expected open dilemma starter, got: ${JSON.stringify(starters)}`,
  );
  // 2. Captures the numeric gap (28 - 20 = 8 remaining tickets!)
  assert.ok(
    starters.some((s) => s.title.includes("8") && s.title.includes("ticket")),
    `Expected remaining 8 tickets follow-up, got: ${JSON.stringify(starters)}`,
  );
  // 3. Captures unverified/conflict hint or PSOS ticket relationship
  assert.ok(
    starters.some(
      (s) =>
        s.title.includes("可能冲突") ||
        s.title.includes("PSOS-6431") ||
        s.title.includes("PSOS-6432"),
    ),
  );
});

test("buildContextualStarterPrompts generates concrete English follow-ups from errors and touched files", () => {
  const entries: TimelineEntryLike[] = [
    {
      item: {
        type: "user_message",
        id: "u1",
        text: "Run the payment webhook integration tests and fix any auth failure.",
      },
    },
    {
      item: {
        type: "tool_call",
        id: "tc1",
        name: "Edit",
        status: "completed",
        detail: {
          type: "edit",
          filePath: "src/webhooks/stripe-signature.ts",
        },
      },
    },
    {
      item: {
        type: "error",
        id: "err1",
        message: "WebhookSignatureMismatchError: timestamp tolerance exceeded 300s",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: 'Updated `STRIPE_WEBHOOK_TOLERANCE_SEC` handling in `src/webhooks/stripe-signature.ts`. Let me know whether to reject replayed timestamps strictly or allow a clock-skew grace window.',
      },
    },
  ];

  const starters = buildContextualStarterPrompts({
    title: "Stripe Webhook Fix",
    status: "idle",
    entries,
    fallbackLocale: "en",
  });

  assert.equal(starters.length, 4);
  assert.ok(starters.some((s) => s.prompt.includes("reject replayed timestamps strictly or allow")));
  assert.ok(starters.some((s) => s.prompt.includes("WebhookSignatureMismatchError")));
});

test("parseAiStarterResponse parses raw JSON and fenced JSON blocks and normalizes icons", () => {
  const fenced = [
    "```json",
    JSON.stringify({
      starters: [
        {
          icon: "GitCompareArrows",
          title: "全量安全分类 vs 限 2000 字怎么选？",
          prompt: "对比全量安全分类与限制 2000 字在延迟、成本与用户体验上的优劣。",
        },
        {
          icon: "ListChecks",
          title: "另外还没做的 8 张 ticket 是什么？",
          prompt: "查一下 epic 里除了已完成 20 张之外，剩下 8 张未完成 ticket 的内容。",
        },
        {
          icon: "UnknownCustomIcon",
          title: "取消 run 不改审批记录会有副作用吗？",
          prompt: "核实 worker 因会话已删除而取消 run 时不改审批记录是否会导致状态不一致。",
        },
        {
          icon: "Workflow",
          title: "那三处可能冲突的文件具体在哪？",
          prompt: "列出 PSOS-6432 与 PSOS-6431 之间可能冲突的三处文件位置及原因。",
        },
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseAiStarterResponse(fenced);
  assert.ok(parsed);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].icon, "GitCompareArrows");
  assert.equal(parsed[1].title, "另外还没做的 8 张 ticket 是什么？");
  // Unknown icon safely falls back to a valid Lucide starter icon
  assert.equal(parsed[2].icon, "ShieldAlert");
  assert.equal(parseAiStarterResponse("not json at all"), null);
});

test("computeMainStarterFingerprint stays stable across streaming tokens while running and updates once settled", () => {
  const baseUser = {
    item: { type: "user_message" as const, id: "u1", text: "分析当前架构" },
  };
  const streamStep1: TimelineEntryLike[] = [
    baseUser,
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: "这是一段超过六十个字符的开头内容，用来测试流式输出过程中指纹不会因为尾部新增字符而频繁抖动变化……第一部分内容已经稳定输出完毕，后面还在继续追加流式文本 AAAA",
      },
    },
  ];
  const streamStep2: TimelineEntryLike[] = [
    baseUser,
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: "这是一段超过六十个字符的开头内容，用来测试流式输出过程中指纹不会因为尾部新增字符而频繁抖动变化……第一部分内容已经稳定输出完毕，后面还在继续追加流式文本 BBBBBBBBBBBB",
      },
    },
  ];

  const runningFp1 = computeMainStarterFingerprint("agent-1", "running", streamStep1);
  const runningFp2 = computeMainStarterFingerprint("agent-1", "running", streamStep2);
  assert.equal(runningFp1, runningFp2);

  const idleFp1 = computeMainStarterFingerprint("agent-1", "idle", streamStep1);
  const idleFp2 = computeMainStarterFingerprint("agent-1", "idle", streamStep2);
  assert.notEqual(idleFp1, idleFp2);

  const prompt = buildAiStarterGenerationPrompt({
    latestTurnBlock: "Main session: Test",
    languageTag: "zh-CN",
  });
  assert.ok(prompt.includes("Simplified Chinese"));
  assert.ok(prompt.includes('priority="HIGHEST"'));
});

test("multi-turn extraction and digest strictly prioritize the latest main agent message over older resolved turns", () => {
  const longMiddle = "已完成常规模块检查。\n".repeat(120);
  const entries: TimelineEntryLike[] = [
    {
      item: {
        type: "user_message",
        id: "u-old",
        text: "先修一下 OLD-101 的缓存报错",
      },
    },
    {
      item: {
        type: "tool_call",
        id: "tc-old",
        name: "Edit",
        status: "completed",
        detail: { type: "edit", filePath: "src/legacy/old-cache.ts" },
      },
    },
    {
      item: {
        type: "error",
        id: "err-old",
        message: "OldRedisTimeoutError: connection refused",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a-old",
        text: "OLD-101 里需要决定“用 Redis 还是 Memcached”，共有 10 个子任务，4 个已完成，另外 `OLD_CACHE_TTL` 还没核实。",
      },
    },
    {
      item: {
        type: "user_message",
        id: "u-latest",
        text: "好，缓存先不管了，现在看 NEW-888 的工具权限路由",
      },
    },
    {
      item: {
        type: "tool_call",
        id: "tc-latest",
        name: "Edit",
        status: "completed",
        detail: { type: "edit", filePath: "src/chat/permission-router.ts" },
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a-latest",
        text: [
          "NEW-888 的两层权限判定已经梳理完，核心在 `allowed_mcp_tools`。",
          longMiddle,
          "还没落地或没核实的：",
          "- 给 mercaso-shopper 填 `allowed_mcp_tools` 会不会进入内部 Slack 路由，还没核实。",
          "当前共有 12 张单子，9 张 Done；下一步等你确认“新写工具默认自动放行，还是强制弹确认卡片”。",
        ].join("\n"),
      },
    },
  ];

  const starters = buildContextualStarterPrompts({
    title: "OLD-101 Cache Investigation",
    status: "idle",
    entries,
    fallbackLocale: "zh-CN",
  });

  assert.equal(starters.length, 4);
  // Every top starter comes from Turn 2 (latest message), NEVER from Turn 1!
  assert.ok(starters[0].prompt.includes("新写工具默认自动放行，还是强制弹确认卡片"));
  assert.ok(starters[1].title.includes("3 个 单子"));
  assert.ok(
    starters.every(
      (s) =>
        !s.prompt.includes("OldRedisTimeoutError") &&
        !s.prompt.includes("用 Redis 还是 Memcached") &&
        !s.prompt.includes("OLD-101"),
    ),
    `Expected zero stale Turn 1 references, got: ${JSON.stringify(starters)}`,
  );

  // Recency-weighted AI digest preserves the tail of the long latest message inside HIGHEST priority
  const digest = buildRecencyWeightedStarterDigest({
    title: "OLD-101 Cache Investigation",
    cwd: "/repo",
    status: "idle",
    entries,
  });
  assert.ok(digest.latestTurnBlock.includes("新写工具默认自动放行，还是强制弹确认卡片"));
  assert.ok(digest.latestTurnBlock.includes("permission-router.ts"));
  assert.ok(digest.latestTurnBlock.includes("edit: permission-router.ts"));
  assert.ok(!digest.latestTurnBlock.includes("OldRedisTimeoutError"));
  assert.ok(digest.earlierBackgroundBlock.includes("OLD-101"));
});

test("digest expands immediately preceding turn when the latest assistant reply is a short confirmation", () => {
  const entries: TimelineEntryLike[] = [
    {
      item: {
        type: "user_message",
        id: "u1",
        text: "执行并回复",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: "Order 314887 已改好，Shopify 同步状态是 PENDING，旧数据备份在 `/app/backups/prod-accounting/update_receivable_20261121_003706.csv`，上一单 M-311271 退货抵了 $24.49。",
      },
    },
    {
      item: {
        type: "user_message",
        id: "u2",
        text: "再看下还有没有新消息",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a2",
        text: "侧边聊天的结论是对的，目前没有新消息。Order 314887 已改好，Itzel 要的下拉筛选还在排期（PSOS-6384 / 6385）。",
      },
    },
  ];

  const digest = buildRecencyWeightedStarterDigest({
    title: "Project Finance",
    cwd: "/repo",
    status: "idle",
    entries,
  });
  assert.ok(digest.latestTurnBlock.includes("PSOS-6384 / 6385"));
  assert.ok(digest.earlierBackgroundBlock.includes("M-311271"));
  assert.ok(digest.earlierBackgroundBlock.includes("update_receivable_20261121_003706.csv"));
});

test("shouldUseAiStarters never contacts an AI provider when starterModelMode is off", () => {
  assert.equal(shouldUseAiStarters({ starterModelMode: "off", requestedMode: "instant" }), false);
  assert.equal(shouldUseAiStarters({ starterModelMode: "off", requestedMode: "ai" }), false);
  assert.equal(shouldUseAiStarters({ starterModelMode: "smart", requestedMode: "instant" }), false);
  assert.equal(shouldUseAiStarters({ starterModelMode: "smart", requestedMode: "ai" }), true);
  assert.equal(shouldUseAiStarters({ starterModelMode: "fast", requestedMode: "ai" }), true);
  assert.equal(shouldUseAiStarters({ starterModelMode: "inherit", requestedMode: "ai" }), true);
});

test("resolveStarterHelperSafetyConfig disables built-in Claude tools and prefers restrictive modes across providers", () => {
  // Claude: explicitly disables all built-in tools and MCP servers, and uses plan when available.
  const claudeWithPlan = resolveStarterHelperSafetyConfig({
    provider: "claude",
    availableModes: [{ id: "auto" }, { id: "plan" }],
  });
  assert.deepEqual(claudeWithPlan, {
    allowed: true,
    modeId: "plan",
    options: {
      extraArgs: {
        tools: "",
        "strict-mcp-config": null,
      },
    },
  });

  // Claude without plan still explicitly disables all built-in tools and MCP servers.
  const claudeNoModes = resolveStarterHelperSafetyConfig({
    provider: "claude",
    availableModes: [],
  });
  assert.deepEqual(claudeNoModes, {
    allowed: true,
    options: {
      extraArgs: {
        tools: "",
        "strict-mcp-config": null,
      },
    },
  });

  // Non-Claude providers prefer read-only / plan modes when available and remain enabled.
  assert.deepEqual(
    resolveStarterHelperSafetyConfig({
      provider: "codex",
      availableModes: [{ id: "default" }, { id: "read-only" }, { id: "full-access" }],
    }),
    { allowed: true, modeId: "read-only" },
  );
  assert.deepEqual(
    resolveStarterHelperSafetyConfig({
      provider: "opencode",
      availableModes: [
        { id: "https://agentclientprotocol.com/protocol/session-modes#agent" },
        { id: "https://agentclientprotocol.com/protocol/session-modes#plan" },
      ],
    }),
    {
      allowed: true,
      modeId: "https://agentclientprotocol.com/protocol/session-modes#plan",
    },
  );
  assert.deepEqual(
    resolveStarterHelperSafetyConfig({
      provider: "codex",
      availableModes: [{ id: "default" }, { id: "auto" }, { id: "full-access" }],
    }),
    { allowed: true },
  );
  assert.deepEqual(
    resolveStarterHelperSafetyConfig({
      provider: "custom-acp",
      availableModes: [],
    }),
    { allowed: true },
  );
});

test("shouldAutoGenerateMainNextPrompts only triggers on completed foreground main turns", () => {
  const baseAgent = {
    background: false,
    title: "Learn OpenAI Agents SDK basics",
    labels: {},
    metadata: {},
  };

  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "completed",
      agent: baseAgent,
      ephemeralTitle: "Sidechat follow-up generator",
    }),
    true,
  );

  // Disabled in settings or AI off
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: false,
      starterModelMode: "smart",
      outcomeKind: "completed",
      agent: baseAgent,
    }),
    false,
  );
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "off",
      outcomeKind: "completed",
      agent: baseAgent,
    }),
    false,
  );

  // Non-completed turns
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "canceled",
      agent: baseAgent,
    }),
    false,
  );
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "failed",
      agent: baseAgent,
    }),
    false,
  );

  // Background, sidechat, and ephemeral helper agents must never recursively trigger
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "completed",
      agent: { ...baseAgent, background: true },
    }),
    false,
  );
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "completed",
      agent: { ...baseAgent, labels: { "paseo-better-sidechat": "1" } },
    }),
    false,
  );
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "completed",
      agent: { ...baseAgent, metadata: { "paseo-better-sidechat.ephemeral": "next-prompts" } },
    }),
    false,
  );
  assert.equal(
    shouldAutoGenerateMainNextPrompts({
      enabled: true,
      starterModelMode: "smart",
      outcomeKind: "completed",
      agent: { ...baseAgent, title: "Sidechat follow-up generator" },
      ephemeralTitle: "Sidechat follow-up generator",
    }),
    false,
  );
});

test("buildContextualMainNextPrompts and buildAiMainNextPromptsPrompt speak directly to the main agent", () => {
  const entries: TimelineEntryLike[] = [
    {
      item: {
        type: "user_message",
        id: "u1",
        text: "带我学习下 OpenAI Agents SDK 基础",
      },
    },
    {
      item: {
        type: "assistant_message",
        id: "a1",
        text: [
          "今天先讲了循环、Agent、Runner 和结果字段。",
          "后续课程：",
          "- 工具：手写 `FunctionTool`、`@function_tool` 装饰器、MCP 接入",
          "下一课讲工具。可以先带着一个问题去看：Navi 的 `ask_customer` 为什么不用装饰器？",
        ].join("\n"),
      },
    },
  ];

  const nextPrompts = buildContextualMainNextPrompts({
    title: "Learn OpenAI Agents SDK basics",
    status: "idle",
    entries,
    fallbackLocale: "zh-CN",
  });
  assert.ok(nextPrompts.length >= 3 && nextPrompts.length <= 4);
  assert.ok(
    nextPrompts.every((p) => !p.prompt.includes("主会话")),
    `Main next prompts should speak directly to the main agent, got: ${JSON.stringify(nextPrompts)}`,
  );

  // Empty timeline yields empty list (never clutters brand-new empty native chats)
  assert.deepEqual(
    buildContextualMainNextPrompts({ entries: [], fallbackLocale: "zh-CN" }),
    [],
  );

  const aiPrompt = buildAiMainNextPromptsPrompt({
    latestTurnBlock: "下一课讲工具：FunctionTool 与 @function_tool",
    languageTag: "zh-CN",
  });
  assert.ok(aiPrompt.includes("DIRECT MAIN-THREAD CONTINUATION"));
  assert.ok(aiPrompt.includes("Simplified Chinese"));
  assert.ok(aiPrompt.includes('priority="HIGHEST"'));
});

test("sidechatSettings v7 migration defaults showMainChatNextPrompts=true, style=both, action=send", () => {
  const migratedDefault = sidechatSettings.migrate?.({ showComposerPill: true }, 4) as {
    showMainChatNextPrompts?: boolean;
    mainChatNextPromptStyle?: string;
    mainChatNextPromptAction?: string;
  };
  assert.equal(migratedDefault?.showMainChatNextPrompts, true);
  assert.equal(migratedDefault?.mainChatNextPromptStyle, "both");
  assert.equal(migratedDefault?.mainChatNextPromptAction, "send");

  const migratedExplicit = sidechatSettings.migrate?.(
    {
      showMainChatNextPrompts: false,
      mainChatNextPromptStyle: "inline",
      mainChatNextPromptAction: "fill",
    },
    6,
  ) as {
    showMainChatNextPrompts?: boolean;
    mainChatNextPromptStyle?: string;
    mainChatNextPromptAction?: string;
  };
  assert.equal(migratedExplicit?.showMainChatNextPrompts, false);
  assert.equal(migratedExplicit?.mainChatNextPromptStyle, "inline");
  assert.equal(migratedExplicit?.mainChatNextPromptAction, "fill");
});

test("resolveEffectiveFingerprintStatus normalizes running->idle when forceSettled so turn-after cache hits", () => {
  const entries: TimelineEntryLike[] = [
    { item: { type: "user_message", id: "u1", text: "第一课" } },
    { item: { type: "assistant_message", id: "a1", text: "第一课内容" } },
    { item: { type: "user_message", id: "u2", text: "第二课" } },
    { item: { type: "assistant_message", id: "a2", text: "第二课内容：历史压缩" } },
  ];

  // Without forceSettled, a stale "running" status would hash prevAssistant instead of lastAssistant.
  const staleRunningFp = computeMainStarterFingerprint(
    "agent-1",
    resolveEffectiveFingerprintStatus("running", false),
    entries,
  );
  const prewarmSettledFp = computeMainStarterFingerprint(
    "agent-1",
    resolveEffectiveFingerprintStatus("running", true),
    entries,
  );
  const clientIdleFp = computeMainStarterFingerprint(
    "agent-1",
    resolveEffectiveFingerprintStatus("idle", true),
    entries,
  );

  assert.notEqual(staleRunningFp, clientIdleFp);
  assert.equal(prewarmSettledFp, clientIdleFp);
});

test("isLikelyPopulatedAgentSession distinguishes past conversations from brand-new empty chats", () => {
  assert.equal(isLikelyPopulatedAgentSession(null), false);
  assert.equal(
    isLikelyPopulatedAgentSession({
      title: null,
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T01:00:00Z",
      lastActivityAt: "2026-12-22T01:00:00Z",
    }),
    false,
  );
  assert.equal(
    isLikelyPopulatedAgentSession({
      title: "Learn OpenAI Agents SDK basics",
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T01:00:00Z",
      lastActivityAt: "2026-12-22T01:00:00Z",
    }),
    true,
  );
  assert.equal(
    isLikelyPopulatedAgentSession({
      title: null,
      createdAt: "2026-12-22T01:00:00Z",
      updatedAt: "2026-12-22T01:05:00Z",
      lastActivityAt: "2026-12-22T01:05:00Z",
    }),
    true,
  );
});

test("stripInlineMarkdownFormatting and parseAiStarterResponse remove backticks/bold while keeping identifiers intact", () => {
  assert.equal(
    stripInlineMarkdownFormatting(
      "先只读查一下 Mac 上 `mac-postgresql` 的 **只读开关** 和 `__init__` / `get_current_environment`",
    ),
    "先只读查一下 Mac 上 mac-postgresql 的 只读开关 和 __init__ / get_current_environment",
  );

  const parsed = parseAiStarterResponse(
    JSON.stringify({
      starters: [
        {
          icon: "Search",
          title: "查清 `mac-postgresql` 默认只读",
          prompt: "查一下 `mac-postgresql` 的 `get_current_environment` 和 **只读配置**。",
        },
        {
          icon: "Workflow",
          title: "分析 `__init__` 初始化链路",
          prompt: "走一遍 `chat_sdk/loop.py` 里的 `__init__` 逻辑。",
        },
      ],
    }),
  );
  assert.ok(parsed && parsed.length === 2);
  assert.equal(parsed[0].title, "查清 mac-postgresql 默认只读");
  assert.equal(parsed[0].prompt, "查一下 mac-postgresql 的 get_current_environment 和 只读配置。");
  assert.equal(parsed[1].title, "分析 __init__ 初始化链路");
  assert.equal(parsed[1].prompt, "走一遍 chat_sdk/loop.py 里的 __init__ 逻辑。");
});
