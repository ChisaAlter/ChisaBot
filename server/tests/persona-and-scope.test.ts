import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AbstractAgent, type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { Observable } from "rxjs";
import { botPersonaSchema, parseBotPersonaConfig } from "../../shared/bot-persona";
import { buildWakeUpInstruction, readWakeUpTurn } from "../../shared/follow-up-turn";
import { IM_PLATFORMS, type ImPlatform } from "../../shared/im";
import { resolveTurnContext } from "../../shared/turn-context";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import { CoreRoutedAgent } from "../src/agents/core-routed-agent";
import {
  AgentPersonaConflictError,
  createAgentProfileStore,
  DEFAULT_BOT,
  runForDuplicate,
} from "../src/agents/profile-store";
import { createAgentRoutes } from "../src/agents/routes";
import { parseAgentInput } from "../src/agents/service";
import {
  createWakeUpRunner,
  WAKE_UP_KIND,
  type WakeUpStore,
} from "../src/agents/wake-up";
import { PERSON_INITIATOR } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import {
  createGroupConversations,
  type GroupMessage,
  type GroupStore,
  type GroupTurn,
  resolveGroupTriggerMode,
} from "../src/channels/group";
import {
  builtInAgentConfiguration,
  currentAgentCoreRuntime,
  registeredAgentFromRow,
  resolveRuntimeAgents,
  setAgentCoreRuntime,
} from "../src/conversation-runtime";
import { encryptSecret } from "../src/credentials";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { agents, users } from "../src/db/schema";
import {
  createImService,
  formatImOutboundText,
  ImOutboundSourceError,
  resolveImInboundTurnContext,
  validateImOutboundSource,
} from "../src/im/service";
import type { AdapterContext, ImAdapter, ImReply } from "../src/im/types";
import { createSchedules } from "../src/schedules/service";
import { createTurnRunner } from "../src/turns/run-turn";
import type { WorkItem, WorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

class FakeScriptedAgent extends AbstractAgent {
  private readonly events: (input: RunAgentInput) => BaseEvent[];

  constructor(
    agentId: string,
    events: (input: RunAgentInput) => BaseEvent[],
  ) {
    super({ agentId, description: agentId });
    this.events = events;
  }

  override clone(): FakeScriptedAgent {
    return new FakeScriptedAgent(this.agentId ?? "bot", this.events);
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      for (const event of this.events(input)) {
        subscriber.next(event);
      }
      subscriber.complete();
    });
  }
}

describe("Slice 3: BotPersonaConfig, TurnContext ingress & ReplyGate", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-persona-scope-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-owner", email: "owner@example.com", name: "号主" },
      { id: "u-other", email: "other@example.com", name: "其他成员" },
    ]);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  }, 15_000);

  test("DEFAULT_BOT persona, JSONB persistence, DTO passthrough & optimistic revision conflict", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const store = createAgentProfileStore(db, undefined);
    const actor = { id: "u-owner", role: "user" as const };

    expect(botPersonaSchema.safeParse(DEFAULT_BOT.persona).success).toBe(true);
    expect(DEFAULT_BOT.persona.proactivity).toBe("restrained");
    expect(DEFAULT_BOT.persona.replyLength).toBe("natural");

    const seeded = await store.ensureDefaultBot?.(actor);
    expect(seeded).toBe(true);
    const profiles = await store.list(actor);
    expect(profiles).toHaveLength(1);
    const defaultProfile = profiles[0];
    if (!defaultProfile) throw new Error("expected default bot profile");
    expect(defaultProfile.persona).toEqual(DEFAULT_BOT.persona);

    // 验证 botPersonaSchema 与 parseAgentInput 校验规则
    const invalidParse = parseAgentInput({
      name: "小智",
      title: "助理",
      roleDescription: "协助整理文档",
      persona: {
        version: 1,
        identity: "带空字节\0的非法定位",
      },
    });
    expect(invalidParse.ok).toBe(false);

    const validParse = parseAgentInput({
      name: "小智",
      title: "研发助理",
      roleDescription: "协助研发排查问题",
      persona: {
        version: 1,
        identity: "直率简洁的协作伙伴",
        toneTraits: ["直爽", "简洁"],
        replyLength: "concise",
        proactivity: "restrained",
        avoidPhrases: ["好的，没问题"],
      },
    });
    expect(validParse.ok).toBe(true);
    if (validParse.ok) {
      expect(validParse.value.persona?.replyLength).toBe("concise");
    }

    // 挂载路由验证 POST/PATCH、agentDto 透传与 409 乐观锁防覆盖
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", { ...actor, email: "owner@example.com" });
      await next();
    };
    const app = new Hono<{ Variables: AppVariables }>();
    app.route("/api/agents", createAgentRoutes(store, requireUser));

    const createRes = await app.request("/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "审校官",
        title: "审校助手",
        roleDescription: "负责文本与结构审校。",
        persona: {
          version: 1,
          revision: 1,
          identity: "谨慎严谨的文字编辑",
          toneTraits: ["严谨"],
          replyLength: "natural",
          proactivity: "restrained",
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      agent: { id: string; persona?: { revision?: number; identity?: string } };
    };
    expect(createdBody.agent.persona?.revision).toBe(1);
    expect(createdBody.agent.persona?.identity).toBe("谨慎严谨的文字编辑");

    // 正常更新版本 1 -> 2
    const patchOk = await app.request(`/api/agents/${createdBody.agent.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "审校官",
        title: "审校助手",
        roleDescription: "负责文本与结构审校。",
        persona: {
          version: 1,
          revision: 1,
          identity: "克制精准的文字编辑",
          toneTraits: ["精准"],
        },
      }),
    });
    expect(patchOk.status).toBe(200);
    const patchedBody = (await patchOk.json()) as {
      agent: { persona?: { revision?: number; identity?: string } };
    };
    expect(patchedBody.agent.persona?.revision).toBe(2);

    // 携带过期 revision=1 并发覆盖，应返回 409 冲突并保留新内容
    const patchConflict = await app.request(
      `/api/agents/${createdBody.agent.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "审校官",
          title: "审校助手",
          roleDescription: "负责文本与结构审校。",
          persona: {
            version: 1,
            revision: 1,
            identity: "被并发覆盖的旧人设",
          },
        }),
      },
    );
    expect(patchConflict.status).toBe(409);
    const conflictJson = (await patchConflict.json()) as {
      code: string;
      currentRevision: number;
    };
    expect(conflictJson.code).toBe("persona_conflict");
    expect(conflictJson.currentRevision).toBe(2);

    // 未传 persona 的旧客户端编辑不应意外清空现有人设
    const legacyPatch = await store.update(actor, createdBody.agent.id, {
      name: "审校官V2",
      title: "审校助手",
      roleDescription: "负责文本与结构审校。",
      visibility: "private",
    });
    expect(legacyPatch.persona?.identity).toBe("克制精准的文字编辑");
    expect(legacyPatch.persona?.revision).toBe(2);

    // 传入 null 显式清空人设后，DTO 中 persona 保持可选省略
    const cleared = await store.update(actor, createdBody.agent.id, {
      name: "审校官V2",
      title: "审校助手",
      roleDescription: "负责文本与结构审校。",
      visibility: "private",
      persona: null,
    });
    expect(cleared.persona).toBeUndefined();

    // 直接插入无 persona 的遗留行，验证向后兼容且 store.update 直接抛 AgentPersonaConflictError
    await db.insert(agents).values({
      id: "agent_legacy_no_persona",
      name: "老助手",
      type: "built_in",
      configuration: { systemPrompt: "老提示词" },
    });
    const dupRun = runForDuplicate(
      {
        type: "built_in",
        configuration: {
          systemPrompt: "核心职责",
          persona: { version: 1, revision: 5, identity: "直爽助手" },
        },
      },
      undefined,
    );
    expect(dupRun).toEqual({
      type: "built_in",
      configuration: {
        systemPrompt: "核心职责",
        persona: { version: 1, revision: 1, identity: "直爽助手" },
      },
    });
    expect(
      store.update(actor, createdBody.agent.id, {
        name: "审校官V2",
        title: "审校助手",
        roleDescription: "负责文本与结构审校。",
        visibility: "private",
        persona: { version: 1, revision: 3, identity: "过期基线" },
      }),
    ).rejects.toBeInstanceOf(AgentPersonaConflictError);
  });

  test("conversation-runtime prompt delegation, persona injection & CoreRoutedAgent provider_core whitelist", async () => {
    const rowAgent = registeredAgentFromRow({
      id: "bot-p1",
      name: "阿哲",
      type: "built_in",
      title: "协作伙伴",
      roleDescription: "协助处理日常任务。",
      configuration: {
        systemPrompt: "你是阿哲，负责高效跟进工程事项。",
        persona: {
          version: 1,
          revision: 1,
          identity: "说话干练、直接给结论的同事",
          toneTraits: ["干练", "直接"],
          addressingUser: "老板",
          replyLength: "concise",
          proactivity: "restrained",
          avoidPhrases: ["非常乐意为您效劳"],
        },
      },
    });
    expect(rowAgent?.type).toBe("built_in");
    if (rowAgent?.type !== "built_in") throw new Error("unexpected");
    expect(rowAgent.persona?.addressingUser).toBe("老板");

    const panelTool = {
      name: "panel_create",
      ref: "generative-ui/panel_create",
      description: "Create a panel",
      parameters: {} as never,
      execute: async () => "",
    };

    const imConfigured = builtInAgentConfiguration(
      rowAgent,
      { provider: "openai", defaultModel: "gpt-test", useApiKey: false },
      null,
      [panelTool],
      "浏览器和桌面指南（含 ```doc 卡片示例）",
      [],
      null,
      undefined,
      undefined,
      {
        isAdmin: false,
        turnContext: resolveTurnContext({
          surface: "im",
          imPlatform: "feishu",
          conversationId: "conv-im-1",
        }),
      },
    );
    expect("prompt" in imConfigured && imConfigured.prompt).toContain(
      "说话干练、直接给结论的同事",
    );
    expect("prompt" in imConfigured && imConfigured.prompt).toContain("老板");
    expect("prompt" in imConfigured && imConfigured.prompt).not.toContain(
      "panel_create",
    );
    expect("prompt" in imConfigured && imConfigured.prompt).not.toContain("```doc");

    // 验证 CoreRoutedAgent 通过 resolveRuntimeAgents 注入的 provider_core 白名单回调
    const previousCoreRuntime = currentAgentCoreRuntime();
    setAgentCoreRuntime({
      coreEngineService: {
        resolveForTurn: async () => {
          throw new Error("not used in compileProviderCorePrompt");
        },
        store: {} as never,
        ledger: {} as never,
      },
      actorFor: async (id: string) => ({ id, role: "admin" }),
    } as never);
    let routed: AbstractAgent | undefined;
    try {
      const agentsMap = await resolveRuntimeAgents(
        async () => [rowAgent],
        { provider: "openai", defaultModel: "gpt-test", useApiKey: false },
        async () => null,
        undefined,
        async () => [panelTool],
        () => "signed-assertion",
        "有电脑控制权",
        async () => [],
        undefined,
        undefined,
        undefined,
        rowAgent.id,
        undefined,
        PERSON_INITIATOR,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { isAdmin: true },
      );
      routed = agentsMap[rowAgent.id];
    } finally {
      setAgentCoreRuntime(previousCoreRuntime);
    }
    expect(routed).toBeInstanceOf(CoreRoutedAgent);
    const compiledProvider = (routed as CoreRoutedAgent).compileProviderCorePrompt({
      threadId: "th-provider-1",
      forwardedProps: { isGroupChat: true },
    });
    expect(compiledProvider.targetCore).toBe("provider_core");
    expect(compiledProvider.systemPrompt).toContain("说话干练、直接给结论的同事");
    expect(compiledProvider.systemPrompt).not.toContain("panel_create");
    expect(compiledProvider.systemPrompt).not.toContain("device_mcp_call");
  });

  test("follow-up readWakeUpTurn backward compatibility & WakeUpRunner silent suppression", async () => {
    const legacyWake =
      "You scheduled this follow-up for yourself on 2026-10-01T08:00:00Z. Your reason: 检查构建\nWhat you meant to do: 看看流水线是否变绿\nPick it up now. Call the needed tools to check the latest status or finish the next step, and tell the person what you found or did in a sentence or two (if it is still in progress and needs another check later, you may call schedule_follow_up again).";
    expect(readWakeUpTurn(legacyWake)).toEqual({
      scheduledAt: "2026-10-01T08:00:00Z",
      reason: "检查构建",
      instruction: "看看流水线是否变绿",
    });

    const newWake = buildWakeUpInstruction({
      scheduledAt: "2026-12-09T09:00:00Z",
      reason: "查看发布",
      instruction: "检查是否无异常",
    });
    expect(readWakeUpTurn(newWake)).toEqual({
      scheduledAt: "2026-12-09T09:00:00Z",
      reason: "查看发布",
      instruction: "检查是否无异常",
    });

    const queueItems: WorkItem[] = [
      {
        kind: WAKE_UP_KIND,
        key: "wk-silent-1",
        attempts: 1,
        payload: {
          ownerUserId: "u-owner",
          agentId: "bot-1",
          reason: "巡检构建",
          instruction: "如果构建仍在进行中则不打扰",
          dueAt: new Date().toISOString(),
          scheduledAt: new Date().toISOString(),
        },
      },
      {
        kind: WAKE_UP_KIND,
        key: "wk-loud-2",
        attempts: 1,
        payload: {
          ownerUserId: "u-owner",
          agentId: "bot-1",
          reason: "确认发布",
          instruction: "检查并告知结果",
          dueAt: new Date().toISOString(),
          scheduledAt: new Date().toISOString(),
        },
      },
    ];
    const settled: Array<{ key: string; status: string; detail?: string }> = [];
    const activities: string[] = [];
    const notified: string[] = [];
    const streamed: Array<{ key: string; text: string }> = [];
    const wakePropsSeen: unknown[] = [];

    const runner = createWakeUpRunner({
      owner: "test-worker",
      actorFor: async (id) => ({ id, role: "user" }),
      queue: {
        claim: async () => queueItems.splice(0, 1),
        finish: async () => true,
        purge: async () => 0,
      },
      store: {
        settle: async (
          key: string,
          outcome: { status: string; detail?: string },
        ) => {
          settled.push({ key, status: outcome.status, detail: outcome.detail });
        },
      } as unknown as WakeUpStore,
      channels: {
        get: async () => null,
        direct: async () =>
          ({
            id: "ch-direct-1",
            threadId: "th-direct-1",
          }) as never,
        recordActivity: async (_actor, _channelId, activity) => {
          activities.push(activity.text);
        },
      },
      onText: (key, text) => {
        streamed.push({ key, text });
      },
      runTurn: async (input) => {
        wakePropsSeen.push(input.forwardedProps);
        if (input.routineId.endsWith("wk-silent-1")) {
          // 模拟流式分块出现 NO_REPLY 控制标记前缀：必须被 canFlushStreamingPrefix 拦截不闪烁
          input.onText?.("NO");
          input.onText?.("NO_REPLY");
          return { replyText: "NO_REPLY" };
        }
        input.onText?.("发布已绿灯完成");
        return { replyText: "发布已绿灯完成" };
      },
      notify: async (_scope, payload) => {
        notified.push(payload.text);
      },
    });

    const first = await runner.sweep();
    expect(first.ran).toEqual(["wk-silent-1"]);
    expect(settled[0]).toEqual({
      key: "wk-silent-1",
      status: "succeeded",
      detail: "wakeup_silent",
    });
    // 静默态：零流式控制标记闪烁、零频道活动、零外部通知
    expect(streamed).toEqual([]);
    expect(activities).toEqual([]);
    expect(notified).toEqual([]);
    expect(
      resolveTurnContext({ forwardedProps: wakePropsSeen[0] }),
    ).toMatchObject({ kind: "conversation", trigger: "wake_up" });

    const second = await runner.sweep();
    expect(second.ran).toEqual(["wk-loud-2"]);
    expect(streamed).toEqual([{ key: "wk-loud-2", text: "发布已绿灯完成" }]);
    expect(activities).toEqual(["发布已绿灯完成"]);
    expect(notified).toEqual(["发布已绿灯完成"]);
  });

  test("schedules service passes TurnContext(trigger: schedule) & ReplyGate silent/toolError gate", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const pushedIm: Array<{
      threadId: string;
      text: string;
      connectionId?: string;
    }> = [];
    const seenProps: Array<Record<string, unknown> | undefined> = [];
    let mode: "silent" | "silent_with_tool_err" | "im_loud" = "silent";

    const schedules = createSchedules(db, {
      botAvailable: async () => true,
      runTurn: async (input) => {
        seenProps.push(input.forwardedProps);
        if (mode === "silent") {
          return { replyText: "NO_REPLY" };
        }
        if (mode === "silent_with_tool_err") {
          return {
            replyText: "NO_REPLY",
            toolErrors: ["API timeout"],
          };
        }
        return { replyText: "日报：今日构建全部通过。" };
      },
      pushToIm: async (threadId, text, opts) => {
        pushedIm.push({ threadId, text, connectionId: opts?.connectionId });
      },
    });
    await schedules.ensure();

    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description) VALUES ('ch-sched-1', '主对话', '')
       ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_schedules (id, owner_user_id, agent_id, thread_id, im_connection_id, title, instruction, kind, cron, status, next_run_at)
       VALUES ('sched_silent_1', 'u-owner', 'bot-1', 'th-sched-im', 'im_conn123', '静默巡检', '检查是否有告警', 'cron', '0 * * * *', 'active', now() - interval '1 minute')
       ON CONFLICT (id) DO NOTHING`,
    );

    const waitSettled = async (minCount: number) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const view = await schedules.get("u-owner", "sched_silent_1", 10);
        const settled = (view.recentRuns ?? []).filter(
          (r) => r.status !== "running",
        );
        if (settled.length >= minCount) return view;
        await new Promise((r) => setTimeout(r, 20));
      }
      return schedules.get("u-owner", "sched_silent_1", 10);
    };

    const dueRes = await schedules.sweep();
    expect(dueRes.fired.length).toBeGreaterThanOrEqual(1);
    const viewAfterSilent = await waitSettled(1);
    expect(viewAfterSilent.recentRuns?.[0]?.status).toBe("ok");
    expect(viewAfterSilent.recentRuns?.[0]?.result).toBe(
      "巡检完成：暂无需要打扰用户的事项",
    );
    expect(pushedIm).toEqual([]);
    expect(
      resolveTurnContext({
        surface: "im",
        forwardedProps: seenProps[0],
      }),
    ).toMatchObject({ kind: "conversation", surface: "im", trigger: "schedule" });

    // 有 toolError 时，即使模型返回 NO_REPLY 也不许静默跳过
    mode = "silent_with_tool_err";
    await db.$client.unsafe(
      `UPDATE chisabot_schedules SET next_run_at = now() - interval '2 minutes', status='active' WHERE id='sched_silent_1'`,
    );
    await schedules.sweep();
    const viewAfterErr = await waitSettled(2);
    expect(viewAfterErr.recentRuns?.[0]?.status).toBe("failed");
    expect(pushedIm).toEqual([
      {
        threadId: "th-sched-im",
        text: "巡检未完成：本次有工具执行失败。",
        connectionId: "im_conn123",
      },
    ]);

    // 正常有实质内容时推送至 IM
    mode = "im_loud";
    await db.$client.unsafe(
      `UPDATE chisabot_schedules SET next_run_at = now() - interval '3 minutes', status='active' WHERE id='sched_silent_1'`,
    );
    await schedules.sweep();
    await waitSettled(3);
    expect(pushedIm).toEqual([
      {
        threadId: "th-sched-im",
        text: "巡检未完成：本次有工具执行失败。",
        connectionId: "im_conn123",
      },
      {
        threadId: "th-sched-im",
        text: "日报：今日构建全部通过。",
        connectionId: "im_conn123",
      },
    ]);
  });

  test("group conversations: 3-state skip/summoned/policy_allowed, [PASS] zero echo, self-dedup & no @Name chain relay", async () => {
    const messages: GroupMessage[] = [];
    const submittedTurns: GroupTurn[] = [];
    const workQueueItems: WorkItem[] = [];
    const runTurnCalls: Array<{
      agentId: string;
      text: string;
      forwardedProps?: Record<string, unknown>;
    }> = [];
    const activities: Array<{ agentId: string | null; text: string }> = [];

    const store: GroupStore = {
      list: async () => [...messages],
      hasSourceMessage: async (channelId, sourceKey) =>
        messages.some(
          (m) =>
            m.channelId === channelId &&
            Boolean(m.agentId) &&
            (m.id === sourceKey || m.details?.sourceMessageId === sourceKey),
        ),
      thread: async (_owner, _ch, agentId) => `th-group-${agentId}`,
      submit: async (turn) => {
        submittedTurns.push(turn);
        messages.push({
          id: turn.messageId,
          channelId: turn.channelId,
          ownerUserId: turn.ownerUserId,
          agentId: turn.senderAgentId ?? null,
          threadId: null,
          text: turn.text,
          status: "completed",
          details: turn.sourceMessageId
            ? { sourceMessageId: turn.sourceMessageId }
            : {},
          createdAt: new Date(),
        });
        workQueueItems.push({
          kind: "group.turn",
          key: turn.messageId,
          attempts: 1,
          payload: turn as unknown as Record<string, unknown>,
        });
      },
      start: async (turn, agentId, threadId) => {
        const id = `${turn.messageId}:${agentId}`;
        if (messages.some((m) => m.id === id)) return "done";
        messages.push({
          id,
          channelId: turn.channelId,
          ownerUserId: turn.ownerUserId,
          agentId,
          threadId,
          text: "",
          status: "running",
          details: {},
          createdAt: new Date(),
        });
        return "run";
      },
      finish: async (id, text, status, details) => {
        const row = messages.find((m) => m.id === id);
        if (row) {
          row.text = text;
          row.status = status;
          row.details = { ...(row.details ?? {}), ...(details ?? {}) };
        }
      },
      progress: async (id, text) => {
        const row = messages.find((m) => m.id === id);
        if (row) row.text = text;
      },
      seedOrder: async () => {},
      order: async () => ["bot-a", "bot-b"],
      waitingFor: async () => null,
      resetWaiting: async () => 0,
      threadRow: async () => null,
      append: async () => false,
      addMember: async () => ({ userId: "u-owner" }),
      members: async () => ["u-owner"],
      people: async () => [{ userId: "u-owner", email: "owner@example.com", name: "号主" }],
      removeMember: async () => {},
    };

    const queue: WorkQueue = {
      offer: async () => "queued",
      claim: async () => workQueueItems.splice(0, 1),
      renew: async () => true,
      release: async () => true,
      requeue: async () => true,
      requeueOwned: async () => 0,
      finish: async () => true,
      purge: async () => 0,
    };

    expect(
      resolveGroupTriggerMode({
        isExplicitTarget: false,
        isMentioned: false,
        policyAllowed: false,
      }),
    ).toBe("skip");
    expect(
      resolveGroupTriggerMode({ isMentioned: true, policyAllowed: false }),
    ).toBe("summoned");
    expect(
      resolveGroupTriggerMode({ isMentioned: false, policyAllowed: true }),
    ).toBe("policy_allowed");

    const group = createGroupConversations({
      store,
      queue,
      owner: "group-worker",
      roster: async () => [
        { id: "bot-a", name: "小甲" },
        { id: "bot-b", name: "小乙" },
      ],
      caps: { maxDepth: 4, maxPerRun: 3 },
      mayAddress: async () => true,
      auditStore: { record: async () => {} } as never,
      progressEveryMs: 0,
      activity: async (_turn, agentId, text) => {
        activities.push({ agentId, text });
      },
      runTurn: async (input) => {
        runTurnCalls.push({
          agentId: input.agentId,
          text: input.instruction,
          forwardedProps: input.forwardedProps,
        });
        if (input.agentId === "bot-a") {
          // 流式 [PASS] 必须被缓冲且不回显到进度行，终态也不落入可见消息流
          input.onText?.("[PA");
          input.onText?.("[PASS]");
          return { replyText: "[PASS]" };
        }
        // 正文包含 @小甲，但默认仅作纯文本展示，不连环唤醒小甲
        return { replyText: "这部分已经核实，@小甲 供参考。" };
      },
    });

    // 1. skip 状态：policyAllowed=false 且未点名 -> 零模型唤醒、零入队
    const skippedRes = await group.send("u-owner", "ch-g1", {
      id: "msg-skip-1",
      text: "大家早安",
      policyAllowed: false,
    });
    expect(skippedRes).toEqual({
      id: "msg-skip-1",
      queued: false,
      triggerMode: "skip",
    });
    expect(workQueueItems).toHaveLength(0);
    expect(runTurnCalls).toHaveLength(0);

    // 2. summoned 与 [PASS] 静默零回声 + @Name 纯文本不连环唤醒
    const sendRes = await group.send("u-owner", "ch-g1", {
      id: "msg-go-1",
      text: "请先确认情况",
      policyAllowed: true,
    });
    expect(sendRes.queued).toBe(true);
    await group.sweep();

    expect(runTurnCalls).toHaveLength(2);
    // 验证没有因 @小甲 而提交第 2 条 relay Turn
    expect(submittedTurns).toHaveLength(1);
    expect(workQueueItems).toHaveLength(0);

    // 3. list() 对 bot-a 的 [PASS] 静默行零回声，只保留 bot-b 的正常回复
    const listed = await group.list("u-owner", "ch-g1");
    const visibleBotMsgs = listed.messages.filter((m) => m.agentId !== null);
    expect(visibleBotMsgs.map((m) => m.agentId)).toEqual(["bot-b"]);
    expect(activities.filter((a) => a.agentId === "bot-a")).toHaveLength(0);

    // 4. Bot 自身入站消息按来源 ID 去重：直接投递 bot-b 自己的 reply id 或重复 sourceMessageId -> 0 次唤醒
    const dedupSend = await group.send("u-owner", "ch-g1", {
      id: "msg-echo-1",
      text: "这部分已经核实，@小甲 供参考。",
      sourceMessageId: "msg-go-1:bot-b",
      senderAgentId: "bot-b",
    });
    expect(dedupSend).toEqual({
      id: "msg-echo-1",
      queued: false,
      deduplicated: true,
    });
    expect(runTurnCalls).toHaveLength(2);

    // 队列里若出现发件人是自身的 GroupTurn，同样直接跳过零唤醒
    workQueueItems.push({
      kind: "group.turn",
      key: "msg-self-loop",
      attempts: 1,
      payload: {
        ownerUserId: "u-owner",
        channelId: "ch-g1",
        messageId: "msg-self-loop",
        agentIds: ["bot-b"],
        text: "自问自答回声",
        senderAgentId: "bot-b",
        triggerMode: "summoned",
      },
    });
    await group.sweep();
    expect(runTurnCalls).toHaveLength(2);
  });

  test("IM service: all 9 adapters TurnContext normalization, card degradation, silent zero-outbound & anti-mix source check", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const sentMessages: Array<{
      platform: ImPlatform;
      text: string;
      chunks: string[];
    }> = [];
    const adapters = new Map<
      string,
      {
        ctx: AdapterContext;
        platform: ImPlatform;
      }
    >();
    const recordedContexts: Array<Record<string, unknown> | undefined> = [];
    let nextReplyText = "普通回复\n```doc\n# 标题\n卡片正文内容\n```";

    const imService = createImService({
      database: db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async (_owner, agentId) => `th-im-${agentId}`,
      adapterFactory: (platform, ctx) => {
        adapters.set(ctx.connectionId, { ctx, platform });
        const adapter: ImAdapter = {
          platform,
          markdown: platform === "discord",
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: `${platform}-bot` });
          },
          stop: async () => {},
          send: async (msg: ImReply) => {
            sentMessages.push({
              platform,
              text: msg.text,
              chunks: msg.chunks,
            });
            return undefined;
          },
        };
        return adapter;
      },
      runTurn: async (input) => {
        recordedContexts.push(input.forwardedProps);
        return { replyText: nextReplyText };
      },
    });
    await imService.ensure();

    const encryptedSecrets = await encryptSecret(
      TEST_ENCRYPTION_KEY,
      JSON.stringify({ token: "secret" }),
    );
    const platforms = IM_PLATFORMS.map((p) => p.id);
    expect(platforms).toHaveLength(9);

    for (const [idx, platform] of platforms.entries()) {
      const connId = `im_${platform.replace(/_/g, "")}${idx}`;
      await db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ($1, 'u-owner', $2, $3, 'bot-im-1', true, '{}'::jsonb, $4, '["u-im-1"]'::jsonb, '["u-im-1"]'::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [connId, platform, `${platform}-连接`, encryptedSecrets],
      );
    }
    await imService.startAll();

    for (const [idx, platform] of platforms.entries()) {
      const connId = `im_${platform.replace(/_/g, "")}${idx}`;
      // 未 @ 的群聊消息经 resolveTurnContext 判定 skip，零唤醒
      const bound = adapters.get(connId);
      if (!bound) throw new Error(`missing adapter for ${connId}`);
      bound.ctx.onMessage({
        chatType: "group",
        chatId: `grp-${platform}`,
        userId: "u-im-1",
        text: "群聊闲聊",
        mentioned: false,
        messageId: `m-skip-${platform}`,
        reply: {},
      });
    }
    // 轮询等待异步队列消费（这里因全部 skip，零 runTurn）
    await new Promise((r) => setTimeout(r, 40));
    expect(recordedContexts).toHaveLength(0);

    // 验证全 9 平台正常入站均经过 resolveTurnContext(surface: "im") 且剥离 Web doc/draft 卡片语法
    for (const [idx, platform] of platforms.entries()) {
      const connId = `im_${platform.replace(/_/g, "")}${idx}`;
      const bound = adapters.get(connId);
      if (!bound) throw new Error(`missing adapter for ${connId}`);
      bound.ctx.onMessage({
        chatType: "private",
        chatId: `dm-${platform}`,
        userId: "u-im-1",
        text: "查看文档进度",
        mentioned: true,
        messageId: `m-ok-${platform}`,
        reply: {},
      });
    }
    const deadline = Date.now() + 5000;
    while (sentMessages.length < 9 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sentMessages).toHaveLength(9);
    for (const sent of sentMessages) {
      expect(sent.text).not.toContain("```doc");
      expect(sent.text).toContain("卡片正文内容");
    }
    expect(
      resolveTurnContext({
        threadId: "th-im-bot-im-1",
        forwardedProps: recordedContexts[0],
      }),
    ).toMatchObject({ kind: "conversation", surface: "im" });

    expect(
      resolveImInboundTurnContext({
        connectionId: "im_feishu0",
        platform: "feishu",
        inbound: { chatType: "group", chatId: "grp-1", mentioned: false },
        isOwnerPrivate: false,
      }),
    ).toMatchObject({
      kind: "conversation",
      surface: "im",
      audience: "group",
      groupTriggerMode: "skip",
    });

    // 验证静默标记 [PASS] 在 IM 零外发、不写入 outbox
    nextReplyText = "[PASS]";
    const feishuBound = adapters.get("im_feishu0");
    if (!feishuBound) throw new Error("missing feishu adapter");
    feishuBound.ctx.onMessage({
      chatType: "group",
      chatId: "grp-feishu-pass",
      userId: "u-im-1",
      text: "需要回复吗",
      mentioned: true,
      messageId: "m-pass-feishu",
      reply: {},
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(sentMessages).toHaveLength(9);

    // 验证网页专属语法降级纯函数
    expect(
      formatImOutboundText("说明：\n```draft\n草稿内容\n```", { markdown: false }),
    ).toBe("说明：\n草稿内容");

    // 验证防混源校验拒绝非 IM TurnContext、跨平台、跨连接与静默控制标记
    expect(() =>
      validateImOutboundSource({
        connectionId: "im_feishu0",
        ownerUserId: "u-owner",
        agentId: "bot-im-1",
        threadId: "th-im-bot-im-1",
        platform: "feishu",
        inbound: { userId: "u-im-1" },
        text: "正文",
        turnContext: resolveTurnContext({
          surface: "web",
          conversationId: "th-web-1",
        }),
      }),
    ).toThrow(ImOutboundSourceError);

    expect(
      imService.pushToThread("th-im-bot-im-1", "错发测试", {
        connectionId: "im_feishu0",
        turnContext: resolveTurnContext({
          kind: "internal",
          trigger: "worker",
        }),
      }),
    ).rejects.toBeInstanceOf(ImOutboundSourceError);

    expect(
      imService.pushToThread("th-im-bot-im-1", "跨机器人测试", {
        connectionId: "im_feishu0",
        agentId: "bot-wrong",
      }),
    ).rejects.toBeInstanceOf(ImOutboundSourceError);

    await imService.stopAll();
  });

  test("run-turn + agent-resolver end-to-end silent RUN_FINISHED & streaming token guard", async () => {
    const streamedChunks: string[] = [];
    const seenResolutionContexts: Array<boolean> = [];
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        {
          id: "bot-rt",
          name: "运行助手",
          type: "built_in",
          systemPrompt: "回答简洁。",
        },
      ],
      model: { provider: "openai", defaultModel: "gpt-test", useApiKey: false },
      resolveModelApiKey: async () => null,
      loadToolsForActor: (_actorId, _initiator, opts) => {
        seenResolutionContexts.push(Boolean(opts?.turnContext));
        return async () => [];
      },
    });
    const resolvedMap = await resolver.resolveAgentsForActor(
      { id: "u-owner", role: "user" },
      {
        turnContext: resolveTurnContext({
          surface: "im",
          trigger: "schedule",
          conversationId: "th-rt-1",
        }),
      },
    );
    expect(resolvedMap["bot-rt"]).toBeDefined();
    expect(seenResolutionContexts[0]).toBe(true);

    let agentMode: "streaming_no_reply" | "dsh_silent_meta" = "streaming_no_reply";
    const runTurn = createTurnRunner({
      conversations: {
        getOrCreateThread: async () => ({}),
        getThreadMessages: async () => ({ messages: [] }),
      },
      runner: {
        ownsThreadLease: true,
        stop: async () => true,
        run: ({ agent }) =>
          new Observable<BaseEvent>((subscriber) => {
            void agent
              .runAgent(
                { runId: "rt-run" },
                {
                  onEvent: ({ event }) => {
                    subscriber.next(event);
                  },
                },
              )
              .then(
                () => subscriber.complete(),
                (err) => subscriber.error(err),
              );
          }),
      },
      buildAgentFor: async () =>
        new FakeScriptedAgent("bot-rt", (input) => {
          if (agentMode === "streaming_no_reply") {
            return [
              {
                type: EventType.RUN_STARTED,
                threadId: input.threadId,
                runId: input.runId,
              } as BaseEvent,
              {
                type: EventType.TEXT_MESSAGE_START,
                messageId: "m-1",
                role: "assistant",
              } as BaseEvent,
              {
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: "m-1",
                delta: "NO",
              } as BaseEvent,
              {
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: "m-1",
                delta: "_REPLY",
              } as BaseEvent,
              {
                type: EventType.TEXT_MESSAGE_END,
                messageId: "m-1",
              } as BaseEvent,
              {
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              } as BaseEvent,
            ];
          }
          return [
            {
              type: EventType.RUN_STARTED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent,
            {
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
              metadata: {
                replyGate: { kind: "silent", reason: "schedule_silent" },
              },
            } as BaseEvent,
          ];
        }),
    });

    const res1 = await runTurn({
      ownerUserId: "u-owner",
      routineId: "follow-up:wk-1",
      agentId: "bot-rt",
      threadId: "th-1",
      instruction: "检查是否无异样",
      initiator: { kind: "routine", id: "follow-up:wk-1" },
      onText: (t) => streamedChunks.push(t),
      forwardedProps: { chisabotWakeUp: { key: "wk-1" } },
    });
    expect(streamedChunks).toEqual([]);
    expect(res1.replyText).toBe("");
    expect((res1 as { silent?: boolean }).silent).toBe(true);

    agentMode = "dsh_silent_meta";
    const res2 = await runTurn({
      ownerUserId: "u-owner",
      routineId: "schedule:s-1",
      agentId: "bot-rt",
      threadId: "th-2",
      instruction: "定时巡检",
      initiator: { kind: "routine", id: "schedule:s-1" },
      forwardedProps: { chisabotSchedule: { id: "s-1", runId: "r-1" } },
    });
    expect(res2.replyText).toBe("");
    expect((res2 as { silent?: boolean }).silent).toBe(true);
    expect(parseBotPersonaConfig(DEFAULT_BOT.persona)?.version).toBe(1);
  });
});
