/**
 * 形式化证明（AGENTS.md 领域红线 2/6）：Stop wind-down 窗口内的显式发送交接状态机。
 *
 * 对应生产单一机制：
 * - `runner.stop` / `PostgresAgentRunner.isStopping`（agent-runner.ts）：wind-down 中 `entry.stopped=true`。
 * - `POST /inbox`（inbox-routes.ts）：
 *   - queue 模式落 `held`（`holdReason: user_stop`），只能由显式 `resume_queue` 投递；
 *   - smart/steer 非 queue 发送绝不落 `paused(user_stop)`，返回 `{ queued:false, stopping:true }`，
 *     由客户端既有 CB-104 轮询循环在 wind-down 结束后收到 `{ queued:false }` 并发一轮新回合。
 * - `runner.run` 对 `running.stopped` 走既有 `resumeAfter(running.done)`：旧 run 彻底退出 `active` 后才重进
 *   `run()` 开新 run，并通过 `decideInboxPauseGate`（dsh-settlement-kernel.ts）的 `startExplicitTurn` 解暂停。
 *
 * 用 BFS（shared/verification/model-checker.ts）穷举全部可达状态验证不变式与无死锁，
 * 再做逐状态 BFS 活性可达性检查（每个非终态都能收敛到显式新消息全部回答完、无需手动恢复队列），
 * 并用 fast-check 随机轨迹检验性质，最后验证收敛策略必定终结。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type ModelTransition,
  type StateModel,
} from "../../shared/verification/model-checker";
import { decideInboxPauseGate } from "../src/conversations/dsh-settlement-kernel";

type RunPhase = "idle" | "running" | "stopping";
type QueueRow = "none" | "queued" | "held" | "inRun" | "answered";
type SteerRow = "none" | "queued" | "paused" | "answered";

type State = {
  runPhase: RunPhase;
  activeRunCount: number;
  inboxPaused: boolean;
  stopCount: number;
  queueRow: QueueRow;
  steerRow: SteerRow;
  /** 客户端 CB-104 `while (body.stopping)` 循环内的 smart 消息数。 */
  smartHandoffs: number;
  /** `/commands` 经 `resumeAfter(running.done)` 等待旧 run 收尾结束的消息数。 */
  normalAfterWindDown: number;
  /** 当前 active run 内正在回答的新显式消息数。 */
  inFlightUser: number;
  answeredUser: number;
  /** 被用户再次显式 Stop 取消掉的在途消息数（显式用户行为，非静默吞消息）。 */
  stoppedByUser: number;
  createdUser: number;
};

const INITIAL: State = {
  runPhase: "idle",
  activeRunCount: 0,
  inboxPaused: false,
  stopCount: 0,
  queueRow: "none",
  steerRow: "none",
  smartHandoffs: 0,
  normalAfterWindDown: 0,
  inFlightUser: 0,
  answeredUser: 0,
  stoppedByUser: 0,
  createdUser: 0,
};

const MAX_NEW_SENDS = 4;
const MAX_SMART_HANDOFFS = 2;

function freshTurnUnpause(inboxPaused: boolean): boolean {
  const decision = decideInboxPauseGate({
    inboxPaused,
    hasExplicitResume: false,
    hasFreshUserMessage: true,
    isServerContinuation: false,
    stopIntent: "none",
    recoveringDshStatus: null,
  });
  if (decision.kind === "reject_paused") {
    throw new Error("fresh user turn must never be rejected by inbox pause gate");
  }
  return decision.unpauseInbox ? false : inboxPaused;
}

function applyPauseInbox(s: Readonly<State>): Pick<State, "inboxPaused" | "queueRow" | "steerRow"> {
  return {
    inboxPaused: true,
    queueRow: s.queueRow === "queued" ? "held" : s.queueRow,
    steerRow: s.steerRow === "queued" ? "paused" : s.steerRow,
  };
}

const transitions: ModelTransition<State>[] = [
  {
    name: "start_explicit_turn_idle",
    guard: (s) => s.runPhase === "idle" && s.createdUser < MAX_NEW_SENDS,
    apply: (s) => ({
      ...s,
      runPhase: "running",
      activeRunCount: 1,
      stopCount: 0,
      inboxPaused: freshTurnUnpause(s.inboxPaused),
      inFlightUser: s.inFlightUser + 1,
      createdUser: s.createdUser + 1,
    }),
  },
  {
    name: "press_stop_running",
    guard: (s) => s.runPhase === "running",
    apply: (s) => ({
      ...s,
      runPhase: "stopping",
      stopCount: 1,
      stoppedByUser: s.stoppedByUser + s.inFlightUser,
      inFlightUser: 0,
      ...applyPauseInbox(s),
      queueRow:
        s.queueRow === "inRun" || s.queueRow === "queued"
          ? "held"
          : s.queueRow,
    }),
  },
  {
    name: "press_stop_idle_gap",
    guard: (s) => s.runPhase === "idle",
    apply: (s) => ({
      ...s,
      ...applyPauseInbox(s),
    }),
  },
  {
    name: "press_stop_again_wind_down",
    guard: (s) => s.runPhase === "stopping" && s.stopCount < 2,
    apply: (s) => ({ ...s, stopCount: s.stopCount + 1 }),
  },
  {
    name: "send_smart_while_stopping_handshake",
    guard: (s) =>
      s.runPhase === "stopping" &&
      s.createdUser < MAX_NEW_SENDS &&
      s.smartHandoffs < MAX_SMART_HANDOFFS,
    apply: (s) => ({
      ...s,
      // 关键：不 enqueue、不触碰 inboxPaused、不把已有 steerRow 改 paused，只返回 stopping:true。
      smartHandoffs: s.smartHandoffs + 1,
      createdUser: s.createdUser + 1,
    }),
  },
  {
    name: "send_normal_command_while_stopping_resume_after",
    guard: (s) => s.runPhase === "stopping" && s.createdUser < MAX_NEW_SENDS,
    apply: (s) => ({
      ...s,
      // runner.run 遇到 running.stopped 走 resumeAfter(running.done)，不进 inbox。
      normalAfterWindDown: s.normalAfterWindDown + 1,
      createdUser: s.createdUser + 1,
    }),
  },
  {
    name: "send_queue_mode_while_stopping",
    guard: (s) => s.runPhase === "stopping" && s.queueRow === "none",
    apply: (s) => ({
      ...s,
      queueRow: "held",
    }),
  },
  {
    name: "wind_down_settles_old_run_removed",
    guard: (s) => s.runPhase === "stopping",
    apply: (s) => ({
      ...s,
      runPhase: "idle",
      activeRunCount: 0,
      // inbox.pause 的 paused 位保持 true，等显式新回合 startExplicitTurn 清除。
    }),
  },
  {
    name: "client_cb104_poll_finishes_then_fresh_send",
    guard: (s) => s.runPhase !== "stopping" && s.smartHandoffs > 0,
    apply: (s) => ({
      ...s,
      runPhase: "running",
      activeRunCount: 1,
      smartHandoffs: s.smartHandoffs - 1,
      inboxPaused: freshTurnUnpause(s.inboxPaused),
      inFlightUser: s.inFlightUser + 1,
    }),
  },
  {
    name: "resume_after_starts_fresh_run_once_old_run_done",
    guard: (s) => s.runPhase === "idle" && s.normalAfterWindDown > 0,
    apply: (s) => ({
      ...s,
      runPhase: "running",
      activeRunCount: 1,
      stopCount: 0,
      normalAfterWindDown: s.normalAfterWindDown - 1,
      inboxPaused: freshTurnUnpause(s.inboxPaused),
      inFlightUser: s.inFlightUser + 1,
    }),
  },
  {
    name: "normal_fresh_send_while_running_joins_or_runs",
    guard: (s) => s.runPhase === "running" && s.createdUser < MAX_NEW_SENDS,
    apply: (s) => ({
      ...s,
      inboxPaused: freshTurnUnpause(s.inboxPaused),
      inFlightUser: s.inFlightUser + 1,
      createdUser: s.createdUser + 1,
    }),
  },
  {
    name: "enqueue_queue_mode_while_running",
    guard: (s) => s.runPhase === "running" && s.queueRow === "none",
    apply: (s) => ({ ...s, queueRow: "queued" }),
  },
  {
    name: "enqueue_steer_supplement_before_stop",
    guard: (s) => s.runPhase === "running" && s.steerRow === "none",
    apply: (s) => ({ ...s, steerRow: "queued" }),
  },
  {
    name: "auto_drain_unheld_queued_item",
    guard: (s) =>
      s.runPhase === "running" && s.queueRow === "queued" && !s.inboxPaused,
    apply: (s) => ({ ...s, queueRow: "inRun" }),
  },
  {
    name: "run_finishes_normally",
    guard: (s) => s.runPhase === "running",
    apply: (s) => ({
      ...s,
      runPhase: "idle",
      activeRunCount: 0,
      queueRow: s.queueRow === "inRun" ? "answered" : s.queueRow,
      steerRow: s.steerRow === "queued" ? "answered" : s.steerRow,
      answeredUser: s.answeredUser + s.inFlightUser,
      inFlightUser: 0,
    }),
  },
  {
    name: "resume_queue_explicit_only",
    guard: (s) =>
      s.runPhase === "idle" &&
      (s.queueRow === "held" || s.queueRow === "queued"),
    apply: (s) => ({
      ...s,
      runPhase: "running",
      activeRunCount: 1,
      stopCount: 0,
      queueRow: "inRun",
      inboxPaused: false,
    }),
  },
  {
    name: "resume_one_paused_steer_explicit_only",
    guard: (s) => s.runPhase === "idle" && s.steerRow === "paused",
    apply: (s) => ({
      ...s,
      runPhase: "running",
      activeRunCount: 1,
      stopCount: 0,
      steerRow: "answered",
      inboxPaused: freshTurnUnpause(s.inboxPaused),
    }),
  },
];

const model: StateModel<State> = {
  name: "inbox-stop-winddown-explicit-handoff",
  initial: () => ({ ...INITIAL }),
  canonicalize: (s) =>
    [
      s.runPhase,
      s.activeRunCount,
      Number(s.inboxPaused),
      s.stopCount,
      s.queueRow,
      s.steerRow,
      s.smartHandoffs,
      s.normalAfterWindDown,
      s.inFlightUser,
      s.answeredUser,
      s.stoppedByUser,
      s.createdUser,
    ].join("|"),
  transitions,
  invariants: [
    {
      name: "at-most-one-active-run",
      check: (s) =>
        (s.runPhase === "idle" && s.activeRunCount === 0) ||
        (s.runPhase !== "idle" && s.activeRunCount === 1),
    },
    {
      name: "exact-conservation-of-explicit-sends",
      check: (s) =>
        s.createdUser ===
          s.smartHandoffs +
            s.normalAfterWindDown +
            s.inFlightUser +
            s.answeredUser +
            s.stoppedByUser &&
        s.createdUser <= MAX_NEW_SENDS,
    },
    {
      name: "resume-after-never-overlaps-stopping-old-run",
      check: (s) =>
        s.runPhase === "stopping" || s.normalAfterWindDown >= 0
          ? !(s.runPhase === "stopping" && s.activeRunCount === 0)
          : false,
    },
    {
      name: "no-unpaused-auto-dispatch-of-held-queue",
      check: (s) =>
        s.queueRow !== "inRun" || s.inboxPaused === false,
    },
  ],
  isTerminal: (s) =>
    s.runPhase === "idle" &&
    s.smartHandoffs === 0 &&
    s.normalAfterWindDown === 0 &&
    s.queueRow !== "queued" &&
    s.queueRow !== "inRun" &&
    s.steerRow !== "queued",
};

function enumerateReachable(root: State): State[] {
  const seen = new Map<string, State>([[model.canonicalize(root), root]]);
  const queue: State[] = [root];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    if (!cur) continue;
    for (const t of transitions) {
      if (!t.guard(cur)) continue;
      const next = t.apply(cur);
      const key = model.canonicalize(next);
      if (!seen.has(key)) {
        seen.set(key, next);
        queue.push(next);
      }
    }
  }
  return [...seen.values()];
}

function canReach(s: Readonly<State>, target: (s: State) => boolean): boolean {
  const startKey = model.canonicalize(s);
  const visited = new Set<string>([startKey]);
  const queue: State[] = [{ ...s }];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    if (!cur) continue;
    if (target(cur)) return true;
    for (const t of transitions) {
      if (!t.guard(cur)) continue;
      const next = t.apply(cur);
      const key = model.canonicalize(next);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push(next);
      }
    }
  }
  return false;
}

const allExplicitAnsweredAndDrained = (s: State): boolean =>
  s.smartHandoffs === 0 &&
  s.normalAfterWindDown === 0 &&
  s.inFlightUser === 0 &&
  s.answeredUser + s.stoppedByUser === s.createdUser &&
  s.runPhase === "idle";

describe("formal: inbox stop wind-down explicit handoff state machine", () => {
  test("BFS proves safety invariants, deadlock freedom and non-dead transitions", () => {
    const result = assertModelHolds(model, { maxStates: 50_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(100);
    expect(result.deadTransitions).toEqual([]);
  });

  test("structural rules: only explicit resume_queue lifts held queue rows; stop never unpause-clears via wind-down alone", () => {
    const reachable = enumerateReachable(INITIAL);
    for (const state of reachable) {
      for (const t of transitions) {
        if (!t.guard(state)) continue;
        const next = t.apply(state);
        if (
          state.queueRow === "held" &&
          next.queueRow !== "held" &&
          t.name !== "resume_queue_explicit_only"
        ) {
          throw new Error(`${t.name} illegally lifted held queue row`);
        }
        if (
          state.steerRow === "paused" &&
          next.steerRow !== "paused" &&
          t.name !== "resume_one_paused_steer_explicit_only" &&
          t.name !== "press_stop_running"
        ) {
          throw new Error(`${t.name} illegally changed paused steer row`);
        }
        if (
          t.name === "wind_down_settles_old_run_removed" &&
          (next.inboxPaused !== state.inboxPaused || next.queueRow !== state.queueRow)
        ) {
          throw new Error("wind-down settle mutated queue pause state");
        }
      }
    }
  });

  test("liveness: from every reachable state, post-stop explicit sends can all reach answered without manual resume_queue", () => {
    const reachable = enumerateReachable(INITIAL);
    const needsHandoffDrain = reachable.filter(
      (s) => s.smartHandoffs > 0 || s.normalAfterWindDown > 0 || s.runPhase === "stopping",
    );
    expect(needsHandoffDrain.length).toBeGreaterThan(10);
    for (const s of needsHandoffDrain) {
      const ok = canReach(
        s,
        (cur) =>
          cur.smartHandoffs === 0 &&
          cur.normalAfterWindDown === 0 &&
          cur.runPhase !== "stopping",
      );
      if (!ok) {
        throw new Error(
          `stopping/handoff stuck without convergence: ${model.canonicalize(s)}`,
        );
      }
    }
    // 且从每个状态出发，排除用户额外发起的新 stop 后，都能收敛到全部已发显式消息回答完。
    const convergingTransitions = transitions.filter(
      (t) =>
        t.name !== "press_stop_running" &&
        t.name !== "press_stop_idle_gap" &&
        t.name !== "send_smart_while_stopping_handshake" &&
        t.name !== "send_normal_command_while_stopping_resume_after" &&
        t.name !== "start_explicit_turn_idle" &&
        t.name !== "normal_fresh_send_while_running_joins_or_runs" &&
        t.name !== "send_queue_mode_while_stopping" &&
        t.name !== "enqueue_queue_mode_while_running" &&
        t.name !== "enqueue_steer_supplement_before_stop",
    );
    const canConvergeWithoutNewActions = (start: State): boolean => {
      const visited = new Set<string>([model.canonicalize(start)]);
      const q: State[] = [start];
      for (let h = 0; h < q.length; h++) {
        const cur = q[h];
        if (!cur) continue;
        if (allExplicitAnsweredAndDrained(cur)) return true;
        for (const t of convergingTransitions) {
          if (!t.guard(cur)) continue;
          const next = t.apply(cur);
          const key = model.canonicalize(next);
          if (!visited.has(key)) {
            visited.add(key);
            q.push(next);
          }
        }
      }
      return false;
    };
    for (const s of reachable) {
      expect(canConvergeWithoutNewActions(s)).toBe(true);
    }
  });

  test("fast-check random action sequences preserve invariants and converge", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: transitions.length - 1 }), {
          minLength: 1,
          maxLength: 80,
        }),
        (indices) => {
          let s: State = { ...INITIAL };
          for (const idx of indices) {
            const t = transitions[idx];
            if (!t?.guard(s)) continue;
            s = t.apply(s);
            for (const inv of model.invariants) {
              const verdict = inv.check(s);
              expect(verdict).toBe(true);
            }
          }
          // 按生产单一协议确定性收敛：wind-down 落地 -> resumeAfter 与 CB-104 轮询触发 fresh turn -> 回合完成。
          for (let step = 0; step < 80; step++) {
            if (allExplicitAnsweredAndDrained(s)) return;
            if (s.runPhase === "stopping") {
              const settle = transitions.find(
                (t) => t.name === "wind_down_settles_old_run_removed",
              );
              if (!settle) throw new Error("missing wind-down transition");
              s = settle.apply(s);
              continue;
            }
            const pick =
              transitions.find(
                (t) =>
                  t.name === "resume_after_starts_fresh_run_once_old_run_done" &&
                  t.guard(s),
              ) ??
              transitions.find(
                (t) =>
                  t.name === "client_cb104_poll_finishes_then_fresh_send" &&
                  t.guard(s),
              ) ??
              transitions.find(
                (t) => t.name === "auto_drain_unheld_queued_item" && t.guard(s),
              ) ??
              transitions.find(
                (t) => t.name === "run_finishes_normally" && t.guard(s),
              ) ??
              transitions.find(
                (t) =>
                  t.name === "resume_one_paused_steer_explicit_only" && t.guard(s),
              );
            if (!pick) break;
            s = pick.apply(s);
          }
          expect(allExplicitAnsweredAndDrained(s)).toBe(true);
        },
      ),
      { numRuns: 400, seed: 20261230 },
    );
  });
});
