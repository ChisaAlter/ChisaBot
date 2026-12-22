/**
 * 形式化状态机证明：SSE Last-Event-ID 重放缓冲的有界性、单调 ID 与断线续传收敛。
 *
 * 结合 BFS 全状态空间探索与真实生产类 `SseReplayBuffer` 的 fast-check 属性测试，证明：
 * - 事件 ID 严格单调且无重复；
 * - 环形缓冲始终受 maxEvents 约束；
 * - 游标仍在缓冲窗口内时，重放恰好补齐缺失后缀；
 * - 游标早于窗口或超前时明确要求全量重同步，绝不静默丢事件。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";
import { SseReplayBuffer } from "../src/conversations/sse-replay";

type ReplayModelState = {
  events: readonly number[];
  nextId: number;
  maxEvents: number;
  clientCursor: number | null;
  connected: boolean;
  resyncRequired: boolean;
  completed: boolean;
};

const MAX_EVENTS = 2;
const MAX_APPENDS = 4;

function initialReplayState(): ReplayModelState {
  return {
    events: [],
    nextId: 1,
    maxEvents: MAX_EVENTS,
    clientCursor: 0,
    connected: true,
    resyncRequired: false,
    completed: false,
  };
}

function earliestId(state: ReplayModelState): number {
  return state.events[0] ?? state.nextId;
}

function latestId(state: ReplayModelState): number {
  return state.nextId - 1;
}

const replayModel: StateModel<ReplayModelState> = {
  name: "sse-replay-bounded-cursor-convergence",
  initial: initialReplayState,
  canonicalize: (s) =>
    [
      s.events.join(","),
      s.nextId,
      s.maxEvents,
      s.clientCursor ?? "none",
      s.connected ? 1 : 0,
      s.resyncRequired ? 1 : 0,
      s.completed ? 1 : 0,
    ].join("|"),
  isTerminal: (s) =>
    s.completed && s.connected && !s.resyncRequired && s.nextId > MAX_APPENDS,
  transitions: [
    {
      name: "append_event",
      guard: (s) => s.nextId <= MAX_APPENDS,
      apply: (s) => {
        const id = s.nextId;
        const nextEvents = [...s.events, id].slice(-s.maxEvents);
        const next: ReplayModelState = {
          ...s,
          events: nextEvents,
          nextId: id + 1,
        };
        if (next.connected && !next.resyncRequired) {
          const earliest = earliestId(next);
          if (next.clientCursor === null || next.clientCursor < earliest - 1) {
            next.resyncRequired = true;
          } else {
            next.clientCursor = id;
          }
        }
        return next;
      },
    },
    {
      name: "disconnect_client",
      guard: (s) => s.connected,
      apply: (s) => ({ ...s, connected: false }),
    },
    {
      name: "reconnect_with_last_event_id",
      guard: (s) => !s.connected && !s.resyncRequired,
      apply: (s) => {
        const earliest = earliestId(s);
        if (s.clientCursor === null || s.clientCursor < earliest - 1) {
          return { ...s, connected: true, resyncRequired: true };
        }
        return {
          ...s,
          connected: true,
          clientCursor: latestId(s),
        };
      },
    },
    {
      name: "resync_full_snapshot",
      guard: (s) => s.resyncRequired,
      apply: (s) => ({
        ...s,
        connected: true,
        resyncRequired: false,
        clientCursor: latestId(s),
      }),
    },
    {
      name: "complete_stream",
      guard: (s) => !s.completed,
      apply: (s) => ({ ...s, completed: true }),
    },
  ],
  invariants: [
    {
      name: "ids_strictly_increasing",
      check: (s) => {
        for (let i = 1; i < s.events.length; i += 1) {
          if ((s.events[i] ?? 0) <= (s.events[i - 1] ?? 0)) {
            return `事件 ID 非严格递增: ${s.events.join(",")}`;
          }
        }
        return true;
      },
    },
    {
      name: "buffer_bounded_by_max_events",
      check: (s) =>
        s.events.length <= s.maxEvents ||
        `缓冲长度 ${s.events.length} 超过上限 ${s.maxEvents}`,
    },
    {
      name: "no_duplicate_ids",
      check: (s) =>
        new Set(s.events).size === s.events.length || "缓冲出现重复事件 ID",
    },
    {
      name: "connected_client_has_latest_event",
      check: (s) => {
        if (!s.connected || s.resyncRequired) return true;
        return (
          s.clientCursor === latestId(s) ||
          `已连接客户端游标 ${s.clientCursor} 未收敛到最新事件 ${latestId(s)}`
        );
      },
    },
    {
      name: "replay_suffix_matches_buffer",
      check: (s) => {
        if (s.resyncRequired || s.clientCursor === null) return true;
        const earliest = earliestId(s);
        if (s.clientCursor < earliest - 1) return true;
        const expected: number[] = [];
        for (let id = s.clientCursor + 1; id <= latestId(s); id += 1) {
          expected.push(id);
        }
        const actual = s.events.filter((id) => id > (s.clientCursor ?? 0));
        return (
          actual.join(",") === expected.join(",") ||
          `重放后缀失配: expected=${expected.join(",")} actual=${actual.join(",")}`
        );
      },
    },
  ],
};

describe("formal: SSE Last-Event-ID replay buffer", () => {
  test("BFS proves bounded buffer, monotonic ids, and explicit resync convergence", () => {
    const result = assertModelHolds(replayModel, { maxStates: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(20);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check: production SseReplayBuffer replay is exact, bounded, and dedupe-safe", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.string({ maxLength: 24 }), { maxLength: 12 }),
        fc.integer({ min: -2, max: 16 }),
        (maxEvents, payloads, cursor) => {
          const buffer = new SseReplayBuffer(maxEvents, 10_000);
          for (const payload of payloads) buffer.append(payload);
          const total = payloads.length;
          expect(buffer.latestId).toBe(total);
          expect(buffer.size).toBeLessThanOrEqual(maxEvents);
          expect(buffer.earliestId).toBe(Math.max(1, total - maxEvents + 1));

          const replay = buffer.replayAfter(cursor);
          if (cursor < 0) {
            expect(replay).toEqual({ ok: false, reason: "invalid_cursor" });
            return;
          }
          if (cursor > total) {
            expect(replay).toEqual({ ok: false, reason: "future_cursor" });
            return;
          }
          if (cursor < buffer.earliestId - 1) {
            expect(replay).toEqual({ ok: false, reason: "expired" });
            return;
          }
          expect(replay.ok).toBe(true);
          if (!replay.ok) return;
          const replayedIds = replay.events.map((event) => event.id);
          const expectedIds: number[] = [];
          for (let id = cursor + 1; id <= total; id += 1) expectedIds.push(id);
          expect(replayedIds).toEqual(expectedIds);
          const clientPrefix = Array.from(
            { length: Math.min(cursor, total) },
            (_, index) => index + 1,
          );
          const merged = [...clientPrefix, ...replayedIds];
          expect(new Set(merged).size).toBe(merged.length);
          expect(merged).toEqual(
            Array.from({ length: total }, (_, index) => index + 1),
          );
        },
      ),
      { numRuns: 200 },
    );
  });
});
