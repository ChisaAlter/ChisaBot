/**
 * 形式化状态机证明与随机属性测试：
 * 问题回答的全局锁（open → claimed → answered/closed，失败/超时/断线回到 open）。
 * 证明无论双击、双端并发、失败重试还是超时释放，最多只有一个答案被接受。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";

type QuestionPhase = "open" | "claimed" | "answered" | "closed";
type QuestionHolder = "none" | "a" | "b";

type QuestionLockState = {
  phase: QuestionPhase;
  holder: QuestionHolder;
  answers: number;
  everClaimed: boolean;
  everReleased: boolean;
  everTimedOut: boolean;
  everClosed: boolean;
};

const initialQuestionLockState = (): QuestionLockState => ({
  phase: "open",
  holder: "none",
  answers: 0,
  everClaimed: false,
  everReleased: false,
  everTimedOut: false,
  everClosed: false,
});

const questionLockModel: StateModel<QuestionLockState> = {
  name: "question-answer-global-lock",
  initial: initialQuestionLockState,
  canonicalize: (s) =>
    [
      s.phase,
      s.holder,
      s.answers,
      s.everClaimed ? 1 : 0,
      s.everReleased ? 1 : 0,
      s.everTimedOut ? 1 : 0,
      s.everClosed ? 1 : 0,
    ].join("|"),
  isTerminal: (s) => s.phase === "answered" || s.phase === "closed",
  transitions: [
    {
      name: "claim_a",
      guard: (s) => s.phase === "open",
      apply: (s) => ({
        ...s,
        phase: "claimed",
        holder: "a",
        everClaimed: true,
      }),
    },
    {
      name: "claim_b",
      guard: (s) => s.phase === "open",
      apply: (s) => ({
        ...s,
        phase: "claimed",
        holder: "b",
        everClaimed: true,
      }),
    },
    {
      name: "claim_contended",
      guard: (s) => s.phase === "claimed",
      apply: (s) => s,
    },
    {
      name: "commit_holder",
      guard: (s) => s.phase === "claimed",
      apply: (s) => ({
        ...s,
        phase: "answered",
        holder: "none",
        answers: s.answers + 1,
      }),
    },
    {
      name: "release_holder",
      guard: (s) => s.phase === "claimed",
      apply: (s) => ({
        ...s,
        phase: "open",
        holder: "none",
        everReleased: true,
      }),
    },
    {
      name: "timeout_holder",
      guard: (s) => s.phase === "claimed",
      apply: (s) => ({
        ...s,
        phase: "open",
        holder: "none",
        everTimedOut: true,
      }),
    },
    {
      name: "dismiss_holder",
      guard: (s) => s.phase === "claimed",
      apply: (s) => ({
        ...s,
        phase: "closed",
        holder: "none",
        everClosed: true,
      }),
    },
    {
      name: "dismiss_without_token",
      guard: (s) => s.phase === "claimed",
      apply: (s) => s,
    },
    {
      name: "claim_after_answered",
      guard: (s) => s.phase === "answered",
      apply: (s) => s,
    },
    {
      name: "commit_after_answered",
      guard: (s) => s.phase === "answered",
      apply: (s) => s,
    },
    {
      name: "dismiss_after_answered",
      guard: (s) => s.phase === "answered",
      apply: (s) => s,
    },
    {
      name: "claim_after_closed",
      guard: (s) => s.phase === "closed",
      apply: (s) => s,
    },
  ],
  invariants: [
    {
      name: "at_most_one_answer",
      check: (s) => s.answers <= 1 || `问题被接受了 ${s.answers} 个答案`,
    },
    {
      name: "answered_iff_one_answer",
      check: (s) =>
        (s.phase === "answered" ? s.answers === 1 : s.answers === 0) ||
        "answered 状态与答案数量不一致",
    },
    {
      name: "claimed_has_holder",
      check: (s) =>
        (s.phase === "claimed" ? s.holder !== "none" : s.holder === "none") ||
        "锁持有者与阶段不一致",
    },
    {
      name: "closed_is_final",
      check: (s) => !s.everClosed || s.phase === "closed" || "关闭后重新开放",
    },
    {
      name: "answer_requires_claim",
      check: (s) => s.answers === 0 || s.everClaimed || "未加锁就接受了答案",
    },
  ],
};

describe("formal: question answer global lock", () => {
  test("BFS exhaustive verification proves one answer and no reopen after close", () => {
    const result = assertModelHolds(questionLockModel, { maxStates: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThanOrEqual(8);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check randomized interleavings never accept a second answer", () => {
    const ops = questionLockModel.transitions;
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: ops.length - 1 }), {
          minLength: 1,
          maxLength: 40,
        }),
        (sequence) => {
          let state = initialQuestionLockState();
          for (const index of sequence) {
            const transition = ops[index];
            if (transition?.guard(state)) state = transition.apply(state);
            for (const invariant of questionLockModel.invariants) {
              expect(invariant.check(state)).toBe(true);
            }
          }
          expect(state.answers).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 200 },
    );
  });
});
