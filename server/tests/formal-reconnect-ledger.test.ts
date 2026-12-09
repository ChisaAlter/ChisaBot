/**
 * 形式化状态机证明：断线重连事件账本有序性与消息去重幂等性。
 *
 * 结合 BFS 全状态空间探索与真实生产函数（`mergeConversationMessages`、`slimReplay`、
 * `messagesDelta`、`prefixHashes`、`messagesPageBefore`、`snapshotSince`、
 * `createEventLifecycles`、`createRunEventFinalizer`），证明：
 * - 客户端消息集合零重复 ID、严格保序；
 * - 乱序/重复实时事件投递幂等；
 * - 服务端历史截断后触发全量重同步并收敛至权威账本；
 * - 协议流生命周期去重与断连闭合幂等。
 */
import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import fc from "fast-check";
import {
  capConnectMessages,
  snapshotSince,
} from "../../shared/connect-snapshot";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  createEventLifecycles,
  createRunEventFinalizer,
} from "../src/conversations/runner";
import {
  mergeConversationMessages,
  slimReplay,
} from "../src/local-conversations";
import {
  messagesDelta,
  messagesPageBefore,
  prefixHashes,
} from "../src/thread-messages-delta";

type LedgerMsg = { id: string; seq: number };

type ReconnectLedgerState = {
  server: readonly LedgerMsg[];
  nextSeq: number;
  truncEpoch: number;
  connected: boolean;
  client: readonly LedgerMsg[];
  clientEpoch: number;
  clientHighWater: number;
  resyncRequired: boolean;
  duplicateDelivered: boolean;
};

const MAX_SEQ = 3;

function initialLedgerState(): ReconnectLedgerState {
  return {
    server: [],
    nextSeq: 0,
    truncEpoch: 0,
    connected: true,
    client: [],
    clientEpoch: 0,
    clientHighWater: 0,
    resyncRequired: false,
    duplicateDelivered: false,
  };
}

function dedupeAppendOrdered(
  current: readonly LedgerMsg[],
  incoming: readonly LedgerMsg[],
): LedgerMsg[] {
  const seen = new Set(current.map((m) => m.id));
  const out = [...current];
  for (const m of incoming) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

const reconnectLedgerModel: StateModel<ReconnectLedgerState> = {
  name: "reconnect-event-ledger-order-and-idempotency",
  initial: initialLedgerState,
  canonicalize: (s) =>
    [
      s.server.map((m) => `${m.id}@${m.seq}`).join(","),
      s.nextSeq,
      s.truncEpoch,
      s.connected ? 1 : 0,
      s.client.map((m) => `${m.id}@${m.seq}`).join(","),
      s.clientEpoch,
      s.clientHighWater,
      s.resyncRequired ? 1 : 0,
      s.duplicateDelivered ? 1 : 0,
    ].join("|"),
  isTerminal: (s) =>
    s.connected &&
    !s.resyncRequired &&
    s.nextSeq >= MAX_SEQ &&
    s.clientEpoch === s.truncEpoch &&
    s.client.length === s.server.length,
  transitions: [
    {
      name: "server_append_event",
      guard: (s) => s.nextSeq < MAX_SEQ,
      apply: (s) => {
        const seq = s.nextSeq + 1;
        const msg: LedgerMsg = { id: `m${seq}`, seq };
        return {
          ...s,
          server: [...s.server, msg],
          nextSeq: seq,
        };
      },
    },
    {
      name: "deliver_live_next",
      guard: (s) =>
        s.connected &&
        !s.resyncRequired &&
        s.clientEpoch === s.truncEpoch &&
        s.client.length < s.server.length,
      apply: (s) => {
        const nextMsg = s.server[s.client.length];
        if (!nextMsg) return { ...s };
        return {
          ...s,
          client: dedupeAppendOrdered(s.client, [nextMsg]),
          clientHighWater: Math.max(s.clientHighWater, nextMsg.seq),
        };
      },
    },
    {
      name: "deliver_duplicate_replay",
      guard: (s) => s.connected && s.client.length > 0 && !s.duplicateDelivered,
      apply: (s) => {
        const replay = s.client[s.client.length - 1];
        if (!replay) return { ...s };
        return {
          ...s,
          client: dedupeAppendOrdered(s.client, [replay]),
          duplicateDelivered: true,
        };
      },
    },
    {
      name: "disconnect_client",
      guard: (s) => s.connected,
      apply: (s) => ({ ...s, connected: false }),
    },
    {
      name: "server_truncate_history",
      guard: (s) => s.server.length >= 2 && s.truncEpoch === 0,
      apply: (s) => ({
        ...s,
        server: s.server.slice(0, 1),
        truncEpoch: 1,
        resyncRequired: true,
      }),
    },
    {
      name: "reconnect_incremental_snapshot",
      guard: (s) =>
        !s.connected && !s.resyncRequired && s.clientEpoch === s.truncEpoch,
      apply: (s) => {
        const anchors = s.client.map((m) => m.id);
        const suffix = snapshotSince(s.server, anchors);
        if (!suffix) {
          return {
            ...s,
            connected: true,
            client: [...s.server],
            clientEpoch: s.truncEpoch,
            clientHighWater: s.server[s.server.length - 1]?.seq ?? 0,
            resyncRequired: false,
          };
        }
        const merged = dedupeAppendOrdered(s.client, suffix);
        return {
          ...s,
          connected: true,
          client: merged,
          clientHighWater: merged[merged.length - 1]?.seq ?? s.clientHighWater,
        };
      },
    },
    {
      name: "reconnect_or_resync_full_snapshot",
      guard: (s) =>
        !s.connected || s.resyncRequired || s.clientEpoch !== s.truncEpoch,
      apply: (s) => ({
        ...s,
        connected: true,
        client: [...s.server],
        clientEpoch: s.truncEpoch,
        clientHighWater: s.server[s.server.length - 1]?.seq ?? 0,
        resyncRequired: false,
      }),
    },
  ],
  invariants: [
    {
      name: "client_message_ids_unique",
      check: (s) =>
        new Set(s.client.map((m) => m.id)).size === s.client.length ||
        "客户端消息账本出现重复 ID",
    },
    {
      name: "client_sequences_strictly_increasing",
      check: (s) => {
        for (let i = 1; i < s.client.length; i++) {
          const prev = s.client[i - 1];
          const curr = s.client[i];
          if (prev && curr && curr.seq <= prev.seq) {
            return `客户端序号乱序: ${prev.seq} -> ${curr.seq}`;
          }
        }
        return true;
      },
    },
    {
      name: "client_prefix_matches_authoritative_server_within_epoch",
      check: (s) => {
        if (s.clientEpoch !== s.truncEpoch) return true;
        if (s.client.length > s.server.length)
          return "客户端条数超过服务端权威账本";
        for (let i = 0; i < s.client.length; i++) {
          if (s.client[i]?.id !== s.server[i]?.id) {
            return `位置 ${i} 失配: client=${s.client[i]?.id} server=${s.server[i]?.id}`;
          }
        }
        return true;
      },
    },
    {
      name: "high_water_bounded_by_server_seq",
      check: (s) =>
        s.clientEpoch !== s.truncEpoch || s.clientHighWater <= s.nextSeq,
    },
  ],
};

describe("formal: reconnect event ledger ordering & message dedupe idempotency", () => {
  test("BFS exhaustive verification proves ordered convergence, dedupe & truncation resync", () => {
    const res = assertModelHolds(reconnectLedgerModel, { maxStates: 15_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThan(30);
    expect(res.deadTransitions).toEqual([]);
  });

  test("fast-check: production mergeConversationMessages & messagesDelta are idempotent and exact", () => {
    const msgArb = fc
      .record({
        id: fc.stringMatching(/^m[0-9]{1,2}$/),
        role: fc.constantFrom<"user" | "assistant">("user", "assistant"),
        content: fc.string({ maxLength: 24 }),
      })
      .map((m) => m as Message);

    fc.assert(
      fc.property(
        fc.uniqueArray(msgArb, { selector: (m) => m.id, maxLength: 10 }),
        fc.array(msgArb, { maxLength: 8 }),
        (base, incoming) => {
          // 1. mergeConversationMessages 幂等 + 已落库消息权威不可改写 + 零重复 ID
          const mergedOnce = mergeConversationMessages(base, incoming);
          const mergedTwice = mergeConversationMessages(mergedOnce, incoming);
          expect(mergedTwice).toEqual(mergedOnce);
          expect(new Set(mergedOnce.map((m) => m.id)).size).toBe(
            mergedOnce.length,
          );
          for (let i = 0; i < base.length; i++) {
            expect(mergedOnce[i]).toEqual(base[i]);
          }

          // 2. messagesDelta 增量重连拼合严格收敛到服务端权威序列
          const baseDelta = messagesDelta(base, null, null);
          expect("unchanged" in baseDelta).toBe(false);
          const sameDelta = messagesDelta(
            base,
            baseDelta.version,
            baseDelta.cursor,
          );
          expect("unchanged" in sameDelta && sameDelta.unchanged).toBe(true);

          const nextDelta = messagesDelta(
            mergedOnce,
            baseDelta.version,
            baseDelta.cursor,
          );
          if (!("unchanged" in nextDelta)) {
            const reconstructed = [
              ...base.slice(0, nextDelta.start),
              ...nextDelta.messages,
            ];
            expect(reconstructed).toEqual(mergedOnce);
          } else {
            expect(mergedOnce).toEqual(base);
          }

          // 3. 中间编辑破坏前缀哈希时，messagesPageBefore 拒绝静默拼接（返回 null）
          if (base.length >= 2) {
            const oldPrefix = prefixHashes(base);
            const edited = base.map((m, idx) =>
              idx === 0
                ? ({ ...m, content: `${String(m.content ?? "")}!` } as Message)
                : m,
            );
            const staleCursor = `m1.${base.length - 1}.${oldPrefix[base.length - 1] ?? ""}`;
            expect(messagesPageBefore(edited, staleCursor, 5)).toBeNull();
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  test("production slimReplay, capConnectMessages, event lifecycles & finalizer idempotency", () => {
    const lifecycles = createEventLifecycles();
    const startEvt = {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "a1",
      role: "assistant",
    } as BaseEvent;
    expect(lifecycles.accept(startEvt)).toBe(true);
    expect(lifecycles.accept(startEvt)).toBe(false);
    expect(lifecycles.closeStreams()).toHaveLength(1);

    const finalizer = createRunEventFinalizer();
    finalizer.observe({
      type: EventType.RUN_STARTED,
      threadId: "th-1",
      runId: "r-1",
    } as BaseEvent);
    finalizer.observe(startEvt);
    const firstClose = finalizer.finalize({ stopRequested: true });
    expect(firstClose.map((e) => e.type)).toEqual([
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(finalizer.finalize({ stopRequested: true })).toEqual([]);

    const m1 = { id: "u1", role: "user", content: "hi" } as Message;
    const m2 = { id: "u2", role: "user", content: "next" } as Message;
    const slimmed = slimReplay([
      {
        type: EventType.RUN_STARTED,
        threadId: "t",
        runId: "r1",
        input: { messages: [m1], context: [{ x: 1 }], tools: [{ name: "t" }] },
      } as unknown as BaseEvent,
      {
        type: EventType.RUN_STARTED,
        threadId: "t",
        runId: "r2",
        input: {
          messages: [m1, m2],
          context: [{ x: 2 }],
          tools: [{ name: "t" }],
        },
      } as unknown as BaseEvent,
    ]);
    const secondInput = (
      slimmed[1] as unknown as {
        input: { messages: Message[]; context: unknown[]; tools: unknown[] };
      }
    ).input;
    expect(secondInput.messages.map((m) => m.id)).toEqual(["u2"]);
    expect(secondInput.context).toEqual([]);
    expect(secondInput.tools).toEqual([]);

    const capped = capConnectMessages([m1, m2], { maxMessages: 2 });
    expect(capped.truncated).toBe(false);
    expect(capped.messages).toHaveLength(2);
  });
});
