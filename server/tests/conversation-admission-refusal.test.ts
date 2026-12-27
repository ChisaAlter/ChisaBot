import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { createConversationRoutes } from "../src/conversations/routes";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import { getRuntimeQuiesceController } from "../src/runtime/quiesce";

const OWNER = "user-admission-refusal";
const BOT = "bot-admission-refusal";

class ImmediateTextAgent extends AbstractAgent {
  constructor(private readonly replyText: string) {
    super({ agentId: BOT });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const msgId = `asst-${randomUUID()}`;
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: msgId,
        role: "assistant",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: msgId,
        delta: this.replyText,
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId: msgId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.complete();
    });
  }

  override clone(): ImmediateTextAgent {
    return new ImmediateTextAgent(this.replyText);
  }
}

function buildRoutes(backend: LocalConversationBackend) {
  return createConversationRoutes({
    backend,
    resolver: {
      resolveAgentForActor: async () => new ImmediateTextAgent("ok"),
      resolveAgentsForActor: async () => ({}),
    },
    identifyActor: async () => ({
      id: OWNER,
      email: `${OWNER}@example.com`,
      name: OWNER,
      role: "admin",
    }),
  });
}

function commandBody(threadId: string, messageId: string) {
  return JSON.stringify({
    agentId: BOT,
    input: {
      threadId,
      runId: `run-${randomUUID()}`,
      state: {},
      messages: [{ id: messageId, role: "user", content: "hello" }],
      tools: [],
      context: [],
    },
  });
}

describe("POST /api/conversations/:threadId/commands refusal contract", () => {
  let dbDir: string;
  let dbHandle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    dbDir = mkdtempSync(join(tmpdir(), "chisabot-admission-refusal-"));
    dbHandle = await createPgliteDatabase(`pglite://${dbDir}/db`);
    await ensureAllRuntimeTables(dbHandle.db.$client);
    backend = await createLocalConversations(dbHandle.db);
  }, 60_000);

  afterAll(async () => {
    getRuntimeQuiesceController().resumeAdmission();
    if (dbHandle) await dbHandle.close();
    rmSync(dbDir, { recursive: true, force: true });
  }, 60_000);

  test("quiescing admission returns 503 with a JSON error body the client can show verbatim", async () => {
    const controller = getRuntimeQuiesceController();
    controller.markQuiescing();
    try {
      const threadId = `thread-quiesce-${randomUUID()}`;
      const msgId = `msg-quiesce-${randomUUID()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER,
        agentId: BOT,
      });
      const routes = buildRoutes(backend);

      const res = await routes.request(
        `/api/conversations/${threadId}/commands`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: commandBody(threadId, msgId),
        },
      );

      expect(res.status).toBe(503);
      expect(res.headers.get("content-type") ?? "").toContain(
        "application/json",
      );
      const body = (await res.json()) as { error?: unknown };
      expect(typeof body.error).toBe("string");
      expect((body.error as string).length).toBeGreaterThan(0);
      expect(body.error as string).toContain("服务正在");

      // A refused admission must never create a command record: the client has nothing to look up.
      const record = await backend.commands.get(OWNER, threadId, msgId);
      expect(record).toBeUndefined();
    } finally {
      controller.resumeAdmission();
    }
  });

  test("open admission still accepts the command (control)", async () => {
    const threadId = `thread-open-${randomUUID()}`;
    const msgId = `msg-open-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });
    const routes = buildRoutes(backend);

    const res = await routes.request(
      `/api/conversations/${threadId}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: commandBody(threadId, msgId),
      },
    );

    expect([200, 202]).toContain(res.status);
    const body = (await res.json()) as { accepted?: unknown; commandId?: unknown };
    expect(body.accepted).toBe(true);
    expect(typeof body.commandId).toBe("string");
  });

  test("admission refusal from a failing core pin surfaces its own status and message as JSON", async () => {
    const threadId = `thread-pin-${randomUUID()}`;
    const msgId = `msg-pin-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });
    const { DshAccountPreparingError } = await import(
      "../src/conversations/runtime-targets"
    );
    const routes = createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () => new ImmediateTextAgent("ok"),
        resolveAgentsForActor: async () => ({}),
      },
      identifyActor: async () => ({
        id: OWNER,
        email: `${OWNER}@example.com`,
        name: OWNER,
        role: "admin",
      }),
      prepareAdmissionPin: async () => {
        throw new DshAccountPreparingError();
      },
      commitAdmissionPin: async () => {},
    });

    const res = await routes.request(
      `/api/conversations/${threadId}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: commandBody(threadId, msgId),
      },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type") ?? "").toContain("application/json");
    const body = (await res.json()) as { error?: unknown };
    expect(body.error).toBe("这个账号的执行环境正在准备，请稍后重试。");

    const record = await backend.commands.get(OWNER, threadId, msgId);
    expect(record).toBeUndefined();
  });
});
