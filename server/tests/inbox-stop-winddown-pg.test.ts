/**
 * 真实 Docker PG16 + 真实 HTTP（Bun.serve 随机端口）+ 真实 PostgresAgentRunner / ThreadInbox 集成测试：
 * - P1-1：stopping wind-down 窗口内 smart 发送走 CB-104 `{queued:false, stopping:true}` 幂等轮询交接，绝不落
 *   `paused(user_stop)`；queue 模式落 `held`；`/commands` 直连 `runner.run` 在 wind-down 内走 `resumeAfter(running.done)`，
 *   旧流收尾后自动开新 run 回答并 `startExplicitTurn` 解暂停；连按停止两次仍收敛；held queue 行不被顺手偷跑。
 * - P1-2：`steer_cut` 同 run 继续后 PATCH `restore_interrupted_to_background` 不再 409 `run_still_active`，
 *   真实后台 worker 行落 PG，handoff 锁 + `demotedWorkerId` 保证并发/重复点击幂等（只起一个 worker），
 *   服务端 inbox 行 `override_eligible` 同步清 false。
 *
 * 模型侧使用仓库既有 AbstractAgent 流协议驱动真实 runner（与被测收件箱/runner/DB/HTTP 状态机完全分离），
 * CHISABOT_TEST_PG_URL 缺失时直接 throw（fail-closed，绝不 skip）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  MID_TURN_CONTROL_PROTOCOL,
  type MidTurnControlCapability,
} from "../src/conversations/mid-turn-control";
import { createDatabase, type Database } from "../src/db/client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import type { PostgresAgentRunner } from "../src/local-conversations/agent-runner";
import { createPgWorkerRepository } from "../src/workers/repository";

function requirePgUrl(): string {
  const url = process.env.CHISABOT_TEST_PG_URL;
  if (!url) {
    throw new Error(
      "CHISABOT_TEST_PG_URL is required for PG16 inbox wind-down tests (run via bun run test:server).",
    );
  }
  return url;
}

let db: Database;
let backend: LocalConversationBackend;
let httpServer: ReturnType<typeof Bun.serve>;
let baseUrl = "";
const pgRunner = () => backend.runner as unknown as PostgresAgentRunner;
let ownerId = "";
let botId = "";

async function inboxHttp(
  threadId: string,
  method: "GET" | "POST" | "PATCH",
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(
    `${baseUrl}/api/conversations/threads/${threadId}/inbox`,
    {
      method,
      ...(body !== undefined
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    },
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

function lastUserText(input: RunAgentInput): string {
  const m = input.messages.filter((x) => x.role === "user").at(-1);
  if (!m) return "";
  return typeof m.content === "string"
    ? m.content
    : (m.content ?? [])
        .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
        .join("");
}

class ControlledWindDownAgent extends AbstractAgent {
  readonly held = new Map<string, { subscriber: { next: (e: BaseEvent) => void; complete: () => void } }>();
  readonly startedRuns: string[] = [];
  steerCutEnabled = false;

  constructor(id: string) {
    super({ agentId: id });
  }

  [MID_TURN_CONTROL_PROTOCOL](): MidTurnControlCapability {
    return {
      kernel: "classic",
      inspectExecutionPhase: () => "model_streaming",
      inspectActiveContext: () => ({
        phase: "model_streaming",
        kernel: "classic",
        currentTaskGoal: "原始长报告任务",
        partialOutputExcerpt: "已完成前半部分报告内容",
        workspaceLockKey: null,
      }),
      pushMidTurn: async () =>
        this.steerCutEnabled ? { delivered: true, action: "cut" } : { delivered: false },
    };
  }

  override abortRun() {
    // 不在 abort 立即完成流，让 runner 的 CB-104 wind-down 窗口按真实 STOP_GRACE_MS 展开。
  }

  detachActiveRun(): Promise<void> {
    return Promise.resolve();
  }

  releaseHeld(runId: string): void {
    const entry = this.held.get(runId);
    if (!entry) return;
    this.held.delete(runId);
    entry.subscriber.next({
      type: EventType.TEXT_MESSAGE_END,
      messageId: `asst-p-${runId}`,
    } as BaseEvent);
    const textMsgId = `asst-end-${runId}`;
    entry.subscriber.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: textMsgId,
      role: "assistant",
    } as BaseEvent);
    entry.subscriber.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: textMsgId,
      delta: "旧回合收尾片段",
    } as BaseEvent);
    entry.subscriber.next({
      type: EventType.TEXT_MESSAGE_END,
      messageId: textMsgId,
    } as BaseEvent);
    entry.subscriber.next({
      type: EventType.RUN_FINISHED,
      threadId: "",
      runId,
    } as BaseEvent);
    entry.subscriber.complete();
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    this.startedRuns.push(input.runId);
    const isFirstSlow = this.startedRuns.length === 1;
    return new Observable<BaseEvent>((subscriber) => {
      const partialId = `asst-p-${input.runId}`;
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      if (isFirstSlow || this.steerCutEnabled) {
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: partialId,
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: partialId,
          delta: "旧任务正在流式输出",
        } as BaseEvent);
        this.held.set(input.runId, { subscriber });
        return () => {
          this.held.delete(input.runId);
        };
      }
      const reply = `REPLY:${lastUserText(input)}`;
      const textId = `asst-r-${input.runId}`;
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: textId,
        role: "assistant",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: textId,
        delta: reply,
      } as BaseEvent);
      subscriber.next({ type: EventType.TEXT_MESSAGE_END, messageId: textId } as BaseEvent);
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.complete();
      return undefined;
    });
  }

  override clone(): ControlledWindDownAgent {
    return new ControlledWindDownAgent(this.agentId ?? botId);
  }
}

function userMessage(id: string, text: string): Message {
  return { id, role: "user", content: text } as Message;
}

function runInput(threadId: string, runId: string, messages: Message[]): RunAgentInput {
  return {
    threadId,
    runId,
    messages,
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
  };
}

function subscribeDone(obs: Observable<BaseEvent>): Promise<void> {
  return new Promise<void>((resolve) => {
    obs.subscribe({
      next: () => {},
      error: () => resolve(),
      complete: () => resolve(),
    });
  });
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function threadMessages(threadId: string): Promise<Message[]> {
  const [row] = await db.$client.unsafe<{ messages: Message[] }[]>(
    "SELECT messages FROM chisabot_local_threads WHERE id = $1",
    [threadId],
  );
  return row?.messages ?? [];
}

beforeAll(async () => {
  db = createDatabase(requirePgUrl(), { max: 8 });
  await createPgWorkerRepository(db).ensureTables();
  backend = await createLocalConversations(db, {
    releaseLocksOnStart: false,
  });
  httpServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const res = await backend.handle(req, ownerId);
      return res ?? Response.json({ error: "未找到对应路由。" }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${httpServer.port}`;
  ownerId = `u-linec-${randomUUID().slice(0, 10)}`;
  botId = `bot-linec-${randomUUID().slice(0, 10)}`;
});

afterAll(async () => {
  httpServer.stop(true);
  await db.$client.close();
});

describe("PG16: P1-1 stop wind-down explicit handoff & resumeAfter on real runner", () => {
  test("smart never parks, queue held stays held, double-stop + resumeAfter answers after wind-down", async () => {
    const threadId = `th-wd-${randomUUID().slice(0, 10)}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: ownerId,
      agentId: botId,
    });
    const agent = new ControlledWindDownAgent(botId);
    const run1Id = `run-wd-1-${randomUUID().slice(0, 8)}`;
    const run1Promise = subscribeDone(
      backend.runner.run({
        threadId,
        agent,
        input: runInput(threadId, run1Id, [userMessage(`u-orig-${run1Id}`, "第一轮慢任务")]),
      }),
    );
    for (let i = 0; i < 100 && !agent.startedRuns.includes(run1Id); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(pgRunner().isStopping(threadId)).toBe(false);
    expect(pgRunner().isActive(threadId)).toBe(true);

    await backend.runner.stop({ threadId, runId: run1Id });
    expect(pgRunner().isStopping(threadId)).toBe(true);

    const smartId = `smart-wd-${randomUUID().slice(0, 8)}`;
    const smartText = "wind-down 内的 smart 新消息";
    const firstSmart = await inboxHttp(threadId, "POST", { id: smartId, text: smartText, mode: "smart" });
    expect(firstSmart.status).toBe(200);
    expect(firstSmart.json.queued).toBe(false);
    expect(firstSmart.json.stopping).toBe(true);

    const queueId = `queue-wd-${randomUUID().slice(0, 8)}`;
    const q1 = await inboxHttp(threadId, "POST", { id: queueId, text: "wind-down 的 queue 项", mode: "queue" });
    expect(q1.status).toBe(200);
    expect(q1.json.queued).toBe(true);
    expect(q1.json.status).toBe("held");
    const q2 = await inboxHttp(threadId, "POST", { id: queueId, text: "wind-down 的 queue 项", mode: "queue" });
    expect(q2.status).toBe(200);
    expect(q2.json.queued).toBe(true);

    const secondSmart = await inboxHttp(threadId, "POST", { id: smartId, text: smartText, mode: "smart" });
    expect(secondSmart.json.stopping).toBe(true);
    expect(secondSmart.json.queued).toBe(false);
    expect(pgRunner().isStopping(threadId)).toBe(true);

    // 直连 runner.run（等价 /commands fresh turn 入口）在 wind-down 内必须走 resumeAfter 等待旧流收尾，绝不 join 旧流。
    const normalMsgId = `u-normal-${randomUUID().slice(0, 8)}`;
    const run2Id = `run-wd-2-${randomUUID().slice(0, 8)}`;
    const run2Promise = subscribeDone(
      backend.runner.run({
        threadId,
        agent,
        input: runInput(threadId, run2Id, [
          ...((await threadMessages(threadId)) as Message[]),
          userMessage(normalMsgId, "NORMAL_DURING_WIND_DOWN"),
        ]),
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(agent.startedRuns.includes(run2Id)).toBe(false);
    expect(pgRunner().isStopping(threadId)).toBe(true);

    // 连按第二次停止：状态不撕裂，新消息仍不丢。
    await backend.runner.stop({ threadId, runId: run1Id });
    expect(pgRunner().isStopping(threadId)).toBe(true);

    // wind-down 内 inbox 列表没有 smartId 的 parked/paused 行；queue 行唯一且 held。
    const duringInbox = await inboxHttp(threadId, "GET");
    const duringItems = duringInbox.json.items as Array<{ id: string; status: string }>;
    expect(duringItems.some((i) => i.id === smartId)).toBe(false);
    expect(duringItems.filter((i) => i.id === queueId).length).toBe(1);
    expect(duringItems.find((i) => i.id === queueId)?.status).toBe("held");

    await withTimeout(run1Promise, 15_000, "old run wind-down settle");
    await withTimeout(run2Promise, 15_000, "normal run after wind-down");

    const afterMsgs = await threadMessages(threadId);
    const nIdx = afterMsgs.findIndex((m) => m.id === normalMsgId);
    expect(nIdx).toBeGreaterThanOrEqual(0);
    const nReply = afterMsgs
      .slice(nIdx + 1)
      .find((m) => m.role === "assistant" && typeof m.content === "string" && m.content.includes("REPLY:NORMAL_DURING_WIND_DOWN"));
    expect(nReply).toBeDefined();

    // 显式新回合已解线程暂停位，但 queue 的 held 项不被偷偷自动执行。
    expect(await backend.inbox.isPaused(threadId)).toBe(false);
    const afterQueueInbox = await inboxHttp(threadId, "GET");
    const afterItems = afterQueueInbox.json.items as Array<{ id: string; status: string }>;
    expect(afterItems.find((i) => i.id === queueId)?.status).toBe("held");

    // 客户端 CB-104 循环在 wind-down 结束后重投同 id：服务端回 queued:false（无 stopping），调用方发一轮新回合。
    const finalPoll = await inboxHttp(threadId, "POST", { id: smartId, text: smartText, mode: "smart" });
    expect(finalPoll.status).toBe(200);
    expect(finalPoll.json.queued).toBe(false);
    expect(Boolean(finalPoll.json.stopping)).toBe(false);

    const smartRunId = `run-smart-${randomUUID().slice(0, 8)}`;
    await withTimeout(
      subscribeDone(
        backend.runner.run({
          threadId,
          agent,
          input: runInput(threadId, smartRunId, [
            ...((await threadMessages(threadId)) as Message[]),
            userMessage(smartId, smartText),
          ]),
        }),
      ),
      15_000,
      "smart fresh run after wind-down",
    );
    const finalMsgs = await threadMessages(threadId);
    const sIdx = finalMsgs.findIndex((m) => m.id === smartId);
    expect(sIdx).toBeGreaterThanOrEqual(0);
    expect(
      finalMsgs
        .slice(sIdx + 1)
        .some((m) => m.role === "assistant" && typeof m.content === "string" && m.content.includes(`REPLY:${smartText}`)),
    ).toBe(true);
    expect(await backend.inbox.isPaused(threadId)).toBe(false);
  }, 60_000);
});

describe("PG16: P1-2 steer_cut restore_interrupted_to_background idempotent 200", () => {
  test("same-run steer_cut restore returns real worker 200, concurrent & repeat clicks idempotent, DB override cleared", async () => {
    const threadId = `th-rs-${randomUUID().slice(0, 10)}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: ownerId,
      agentId: botId,
    });
    const agent = new ControlledWindDownAgent(botId);
    agent.steerCutEnabled = true;
    const runAId = `run-rs-a-${randomUUID().slice(0, 8)}`;
    const runAPromise = subscribeDone(
      backend.runner.run({
        threadId,
        agent,
        input: runInput(threadId, runAId, [userMessage(`u-rs-orig-${randomUUID().slice(0, 6)}`, "原始长报告任务")]),
      }),
    );
    for (let i = 0; i < 100 && !agent.startedRuns.includes(runAId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(pgRunner().isActive(threadId)).toBe(true);

    backend.setTriageClassifier(async () => ({
      status: "revision",
      action: "interrupt_steer",
      subIntent: "revision",
      confidence: 0.58,
      rationaleZh: "低置信插话，测试 restore 契约",
    }));
    backend.setWorkers({
      list: async () => [],
      start: async (input) => {
        const id = `wk-pg-${randomUUID().slice(0, 10)}`;
        await db.$client.unsafe(
          `INSERT INTO chisabot_workers (id, owner_user_id, parent_thread_id, agent_id, thread_id, title, task, status, origin_message_id, dispatch_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9)
           ON CONFLICT (id) DO NOTHING`,
          [
            id,
            input.ownerUserId,
            input.parentThreadId,
            input.agentId,
            `th-${id}`,
            input.title,
            input.task,
            input.originMessageId ?? null,
            input.dispatchKey ?? null,
          ],
        );
        return { id, title: input.title, status: "queued" };
      },
      steer: async () => {},
      cancel: async () => undefined,
    });

    try {
      const steerId = `steer-rs-${randomUUID().slice(0, 8)}`;
      const steered = await inboxHttp(threadId, "POST", {
        id: steerId,
        text: "能不能调整一下方向，我觉得不太对劲",
        mode: "smart",
      });
      expect(steered.status).toBe(200);
      expect(steered.json.committedAction).toBe("steer_cut");
      expect(steered.json.overrideEligible).toBe(true);
      expect(steered.json.overrideAction).toBe("restore_interrupted_to_background");
      expect(pgRunner().activeRunId(threadId)).toBe(runAId);

      const [r1, r2] = await Promise.all([
        inboxHttp(threadId, "PATCH", { id: steerId, action: "restore_interrupted_to_background" }),
        inboxHttp(threadId, "PATCH", { id: steerId, action: "triage_override", override: "restore_interrupted_to_background" }),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.json.committedAction).toBe("demoted_current_to_background");
      const workerId = String(r1.json.workerId ?? "");
      expect(workerId).not.toBe("");
      expect(r2.json.workerId).toBe(workerId);

      const r3 = await inboxHttp(threadId, "PATCH", { id: steerId, action: "restore_interrupted_to_background" });
      expect(r3.status).toBe(200);
      expect(r3.json.workerId).toBe(workerId);
      expect(r3.json.alreadyApplied).toBe(true);

      const workerCount = await db.$client.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_workers WHERE dispatch_key = $1",
        [`demote:${threadId}:${runAId}`],
      );
      expect(workerCount[0]?.n).toBe(1);

      const [row] = await db.$client.unsafe<{ demoted_worker_id: string | null; override_eligible: boolean | null }[]>(
        "SELECT demoted_worker_id, override_eligible FROM chisabot_thread_inbox WHERE thread_id=$1 AND id=$2",
        [threadId, steerId],
      );
      expect(row?.demoted_worker_id).toBe(workerId);
      expect(row?.override_eligible).toBe(false);

      const getAfter = await inboxHttp(threadId, "GET");
      const itemsAfter = getAfter.json.items as Array<{ id: string; demotedWorkerId?: string | null; overrideEligible?: boolean }>;
      expect(itemsAfter.find((i) => i.id === steerId)?.demotedWorkerId).toBe(workerId);
      expect(itemsAfter.find((i) => i.id === steerId)?.overrideEligible).toBe(false);

      const expired = await inboxHttp(threadId, "PATCH", {
        id: `nonexistent-${randomUUID().slice(0, 6)}`,
        action: "restore_interrupted_to_background",
      });
      expect(expired.status).toBe(409);
      expect(expired.json.code).toBe("restore_window_expired");
      expect(/[\u4e00-\u9fff]/.test(String(expired.json.error ?? ""))).toBe(true);
    } finally {
      backend.setTriageClassifier(undefined);
      agent.releaseHeld(runAId);
      await withTimeout(runAPromise, 15_000, "steer run A settle");
    }
  }, 60_000);
});
