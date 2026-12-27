import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { Subject } from "rxjs";
import type { AgentActor } from "../src/agents/profile-types";
import { createGroupStore } from "../src/channels/group";
import { searchChannelMessages } from "../src/channels/search";
import { markChannelSearchBackfillComplete } from "../src/channels/search-index";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { SseReplayHub, sseDeltaKey } from "../src/lib/sse";
import {
  DELTA_FLUSH_MS,
  deltaCoalesceKey,
} from "../src/local-conversations/run-support";
import { messagesDelta } from "../src/thread-messages-delta";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER = "delta-owner";
const ACTOR: AgentActor = { id: OWNER, role: "user" };

function content(messageId: string, delta: string): BaseEvent {
  return {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId,
    delta,
  } as BaseEvent;
}

describe("delta event granularity contract", () => {
  test("durable delta coalescing is keyed by one messageId/toolCallId per batch", () => {
    expect(DELTA_FLUSH_MS).toBe(50);
    expect(deltaCoalesceKey(content("assistant-1", "你"))).toBe(
      "text:assistant-1",
    );
    expect(deltaCoalesceKey(content("assistant-2", "好"))).toBe(
      "text:assistant-2",
    );
    expect(
      deltaCoalesceKey({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: "assistant-1",
        delta: "想",
      } as BaseEvent),
    ).toBe("reasoning:assistant-1");
    expect(
      deltaCoalesceKey({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "call-1",
        delta: "{}",
      } as BaseEvent),
    ).toBe("tool:call-1");
    expect(
      deltaCoalesceKey({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "assistant-1",
        role: "assistant",
      } as BaseEvent),
    ).toBeNull();
    expect(sseDeltaKey(content("assistant-1", "你"))).toBe("text:assistant-1");
  });

  test("SSE replay narrows token streams to per-message deltas without changing the wire shape old clients parse", async () => {
    const source = new Subject<BaseEvent>();
    const hub = new SseReplayHub({
      key: "delta-key",
      ownerId: OWNER,
      threadId: "delta-thread",
      source,
      maxCoalesceDelayMs: 5,
    });
    try {
      source.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-1",
        role: "assistant",
      } as BaseEvent);
      source.next(content("m-1", "你"));
      source.next(content("m-1", "好"));
      source.next(content("m-1", "！"));
      source.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-2",
        role: "assistant",
      } as BaseEvent);
      source.next(content("m-2", "另"));
      source.next(content("m-2", "一段"));
      source.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId: "m-1",
      } as BaseEvent);
      source.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId: "m-2",
      } as BaseEvent);
      source.next({
        type: EventType.RUN_FINISHED,
        threadId: "delta-thread",
        runId: "run-1",
      } as BaseEvent);

      const replay = hub.replayAfter(null);
      expect(replay.ok).toBe(true);
      if (!replay.ok) return;
      const parsed = replay.events.map(
        (event) => JSON.parse(event.data) as Record<string, unknown>,
      );
      const contents = parsed.filter(
        (event) => event.type === EventType.TEXT_MESSAGE_CONTENT,
      );
      // Six raw tokens collapsed to one delta per messageId, preserving order and payload shape.
      expect(contents).toEqual([
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m-1",
          delta: "你好！",
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m-2",
          delta: "另一段",
        },
      ]);
      expect(parsed[0]).toMatchObject({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-1",
      });
      expect(parsed.at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
      expect(hub.latestId).toBe(7);
    } finally {
      hub.dispose("expired");
      source.complete();
    }
  });

  test("conversation delta returns only messages after the last shared cursor", () => {
    const base: Message[] = [
      { id: "u-1", role: "user", content: "旧消息" },
      { id: "a-1", role: "assistant", content: "正在思考" },
    ];
    const initial = messagesDelta(base, null, null);
    expect("messages" in initial && initial.messages).toHaveLength(2);
    if (!("messages" in initial)) return;

    const next: Message[] = [
      { id: "u-1", role: "user", content: "旧消息" },
      { id: "a-1", role: "assistant", content: "正在思考，已经回答" },
      { id: "a-2", role: "assistant", content: "新消息" },
    ];
    const delta = messagesDelta(next, initial.version, initial.cursor);
    expect("messages" in delta && delta.start).toBe(1);
    expect(
      "messages" in delta && delta.messages.map((m) => (m as Message).id),
    ).toEqual(["a-1", "a-2"]);

    if (!("messages" in delta)) return;
    const unchanged = messagesDelta(next, delta.version, delta.cursor);
    expect("unchanged" in unchanged && unchanged.unchanged).toBe(true);
  });

  test("streaming group progress coalesces GIN search updates while keeping visible text and finish immediate", async () => {
    let handle: PgliteDatabaseHandle | undefined;
    try {
      handle = await createPgliteDatabase("pglite://memory", {
        migrationsDir: MIGRATIONS_DIR,
      });
      const db = handle.db;
      const sql = db.$client;
      await sql.unsafe(
        `INSERT INTO users (id, email, name) VALUES ('${OWNER}', 'delta@example.com', 'Delta')`,
      );
      await sql.unsafe(
        `INSERT INTO agents (id, name, type, configuration) VALUES ('agent-alpha', 'Alpha', 'built_in', '{}'::text::jsonb)`,
      );
      await sql.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at) VALUES ('delta-ch', '群', '', now())`,
      );
      await sql.unsafe(
        `INSERT INTO channel_memberships (channel_id, user_id) VALUES ('delta-ch', '${OWNER}')`,
      );
      await sql.unsafe(
        `INSERT INTO channel_agents (channel_id, agent_id) VALUES ('delta-ch', 'agent-alpha')`,
      );
      await markChannelSearchBackfillComplete(db);

      const store = createGroupStore(db, () => "minted-thread");
      const turn = {
        ownerUserId: OWNER,
        channelId: "delta-ch",
        messageId: "delta-message",
        text: "帮我分析轨道数据",
        agentIds: ["agent-alpha"],
        depth: 0,
      };
      await store.submit(turn);
      await store.start(turn, "agent-alpha", "delta-group-thread");

      const found = async (query: string) =>
        (await searchChannelMessages(db, ACTOR, query)).map(
          (hit) => hit.messageId,
        );

      await store.progress("delta-message:agent-alpha", "正在分析火星轨道数据");
      expect(await found("火星轨道")).toEqual(["delta-message:agent-alpha"]);

      // Later progress within the coalesce window updates the visible row immediately, while the
      // search row keeps its recent prefix instead of rewriting all GIN grams every 400ms.
      const appended = "正在分析火星轨道数据，下一阶段检查木星轨道";
      await store.progress("delta-message:agent-alpha", appended);
      const [visible] = await sql.unsafe<{ text: string }[]>(
        `SELECT text FROM group_messages WHERE id = 'delta-message:agent-alpha'`,
      );
      expect(visible?.text).toBe(appended);
      expect(await found("木星轨道")).toEqual([]);
      expect(await found("火星轨道")).toEqual(["delta-message:agent-alpha"]);

      // Once the window elapses, the next progress write refreshes the search row.
      await sql.unsafe(
        `UPDATE channel_search_messages SET updated_at = now() - interval '2 seconds'
         WHERE source_kind = 'group' AND message_id = 'delta-message:agent-alpha'`,
      );
      await store.progress(
        "delta-message:agent-alpha",
        "正在分析火星轨道数据，下一阶段检查木星轨道，最后确认土星光环",
      );
      expect(await found("土星光环")).toEqual(["delta-message:agent-alpha"]);

      // Finish always indexes the exact final reply, even inside the coalesce window.
      await store.finish(
        "delta-message:agent-alpha",
        "最终结论：海王星轨道数据已更新",
        "completed",
      );
      expect(await found("海王星轨道")).toEqual(["delta-message:agent-alpha"]);
      expect(await found("土星光环")).toEqual([]);
    } finally {
      await handle?.close();
    }
  });
});
