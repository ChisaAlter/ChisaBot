import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  CONSECUTIVE_FAILURE_STOP,
  canonicalArgs,
  ensureLoopGuard,
  isMutatingTool,
  ToolLoopGuard,
  toolLoopLimits,
  UNRECOVERABLE_FAILURE_STOP,
} from "../src/tool-loop-guard.mjs";

describe("runtime/dsh ToolLoopGuard", () => {
  it("normalizes args canonically and validates toolLoopLimits", () => {
    assert.equal(
      canonicalArgs({ b: 2, a: { y: 1, x: 0 } }),
      canonicalArgs({ a: { x: 0, y: 1 }, b: 2 }),
    );
    assert.equal(isMutatingTool("write_file"), true);
    assert.equal(isMutatingTool("read_file"), false);
    assert.deepEqual(toolLoopLimits({ maxCalls: 12, maxRepeats: 3, grace: 1 }), {
      maxCalls: 12,
      maxRepeats: 3,
      grace: 1,
    });
    assert.throws(() => toolLoopLimits({ maxRepeats: 1 }), /Invalid toolLoop/);
    assert.throws(() => toolLoopLimits({ grace: -1 }), /Invalid toolLoop/);
  });

  it("stops repeat streaks, enforces call limits with budget notices, and concludes after grace", () => {
    const guard = new ToolLoopGuard({ maxCalls: 8, maxRepeats: 3, grace: 1 });

    // Same call 2 times with identical result runs; 3rd consecutive repeat triggers stop + refuse
    assert.equal(guard.admit(1, "search", { q: "x" }, "c1").kind, "run");
    assert.equal(guard.observe({ result: "same" }, "c1").stop, false);

    assert.equal(guard.admit(1, "search", { q: "x" }, "c2").kind, "run");
    assert.equal(guard.observe({ result: "same" }, "c2").stop, false);

    const third = guard.admit(1, "search", { q: "x" }, "c3");
    assert.equal(third.kind, "refuse");
    assert.match(third.message, /TOOL_LOOP_STOPPED/);
    assert.equal(guard.isStopped(1), true);

    // 1st post-stop call uses grace (refuse); 2nd exceeds grace and concludes
    assert.equal(guard.admit(1, "other", {}, "c4").kind, "refuse");
    const concluded = guard.admit(1, "other", {}, "c5");
    assert.equal(concluded.kind, "conclude");
    assert.match(concluded.text, /这一轮我停下来了/);

    // New turn resets cleanly and emits 50% / 75% budget notices
    const guard2 = new ToolLoopGuard({ maxCalls: 4, maxRepeats: 10, grace: 0 });
    assert.equal(guard2.admit(2, "t1", {}, "a1").notice, undefined);
    const half = guard2.admit(2, "t2", {}, "a2");
    assert.match(half.notice ?? "", /过半/);
    const threeQuarters = guard2.admit(2, "t3", {}, "a3");
    assert.match(threeQuarters.notice ?? "", /75%/);
    assert.equal(guard2.admit(2, "t4", {}, "a4").kind, "run");
    // 5th exceeds maxCalls with grace=0 -> immediate conclude
    assert.equal(guard2.admit(2, "t5", {}, "a5").kind, "conclude");
  });

  it("detects 2-state and 3-state cycles with unchanged fingerprints and blocks re-entry", () => {
    // 2-state cycle: A -> B -> A -> B
    const g2 = new ToolLoopGuard({ maxCalls: 20, maxRepeats: 5, grace: 0 });
    const seq2 = [
      ["toolA", { k: 1 }, "resA"],
      ["toolB", { k: 2 }, "resB"],
      ["toolA", { k: 1 }, "resA"],
      ["toolB", { k: 2 }, "resB"],
    ];
    let lastObs;
    for (let i = 0; i < seq2.length; i += 1) {
      const [name, args, result] = seq2[i];
      assert.equal(g2.admit(1, name, args, `s2-${i}`).kind, "run");
      lastObs = g2.observe({ result }, `s2-${i}`);
    }
    assert.match(lastObs.notice ?? "", /2 态无进展循环/);
    // Re-entering either state in the cycle stops immediately (grace=0 -> conclude)
    const blocked2 = g2.admit(1, "toolA", { k: 1 }, "s2-block");
    assert.equal(blocked2.kind, "conclude");
    assert.match(blocked2.text, /2 态工具循环/);

    // 3-state cycle: A -> B -> C -> A -> B -> C
    const g3 = new ToolLoopGuard({ maxCalls: 20, maxRepeats: 5, grace: 0 });
    const seq3 = [
      ["a", {}, "ra"],
      ["b", {}, "rb"],
      ["c", {}, "rc"],
      ["a", {}, "ra"],
      ["b", {}, "rb"],
      ["c", {}, "rc"],
    ];
    for (let i = 0; i < seq3.length; i += 1) {
      const [name, args, result] = seq3[i];
      assert.equal(g3.admit(1, name, args, `s3-${i}`).kind, "run");
      lastObs = g3.observe({ result }, `s3-${i}`);
    }
    assert.match(lastObs.notice ?? "", /3 态无进展循环/);
    const blocked3 = g3.admit(1, "b", {}, "s3-block");
    assert.equal(blocked3.kind, "conclude");
    assert.match(blocked3.text, /3 态工具循环/);
  });

  it("stops on consecutive failures, unrecoverable error codes, and rolls back deferred approvals", () => {
    // Deferred approval rollback must not double-count attempts or repeat streak
    const deferredGuard = new ToolLoopGuard({
      maxCalls: 3,
      maxRepeats: 2,
      grace: 0,
    });
    assert.equal(deferredGuard.admit(1, "send", { to: "a" }, "d1").kind, "run");
    assert.equal(deferredGuard.observe({ deferred: true }, "d1").stop, false);
    assert.equal(deferredGuard.attempts, 0);
    assert.equal(deferredGuard.streak, 0);
    // Resumed call after approval must be admitted cleanly once
    assert.equal(deferredGuard.admit(1, "send", { to: "a" }, "d2").kind, "run");
    assert.equal(deferredGuard.observe({ result: "sent" }, "d2").stop, false);
    assert.equal(deferredGuard.attempts, 1);

    // Unrecoverable error code stops at UNRECOVERABLE_FAILURE_STOP
    const unrec = new ToolLoopGuard({ maxCalls: 20, maxRepeats: 10, grace: 1 });
    for (let i = 0; i < UNRECOVERABLE_FAILURE_STOP; i += 1) {
      assert.equal(unrec.admit(1, `cmd_${i}`, {}, `u-${i}`).kind, "run");
      const obs = unrec.observe(
        { result: { errorCode: "COMMAND_BUDGET_EXHAUSTED" } },
        `u-${i}`,
      );
      if (i < UNRECOVERABLE_FAILURE_STOP - 1) {
        assert.equal(obs.stop, false);
      } else {
        assert.equal(obs.stop, true);
        assert.equal(obs.reason, "unrecoverable");
      }
    }

    // Consecutive failures stop at CONSECUTIVE_FAILURE_STOP
    const failGuard = new ToolLoopGuard({
      maxCalls: 20,
      maxRepeats: 10,
      grace: 1,
    });
    for (let i = 0; i < CONSECUTIVE_FAILURE_STOP; i += 1) {
      assert.equal(failGuard.admit(1, `op_${i}`, {}, `f-${i}`).kind, "run");
      const obs = failGuard.observe({ failed: true, result: "boom" }, `f-${i}`);
      if (i < CONSECUTIVE_FAILURE_STOP - 1) {
        assert.equal(obs.stop, false);
      } else {
        assert.equal(obs.stop, true);
        assert.equal(obs.reason, "consecutive_failures");
      }
    }

    // ensureLoopGuard keeps one guard per runId and resets on new runId
    const state = { binding: { runId: "run-1" } };
    const first = ensureLoopGuard(state, { maxCalls: 5 });
    assert.equal(ensureLoopGuard(state, { maxCalls: 5 }), first);
    state.binding.runId = "run-2";
    assert.notEqual(ensureLoopGuard(state, { maxCalls: 5 }), first);
  });

  it("fast-check property: arbitrary admit/observe traces never exceed maxCalls or run after stop", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 0, max: 3 }),
        fc.array(
          fc.record({
            tool: fc.constantFrom("read", "search", "list", "write"),
            arg: fc.constantFrom("a", "b"),
            outcome: fc.constantFrom("ok", "fail", "deferred", "rejected"),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        (maxCalls, maxRepeats, grace, steps) => {
          const guard = new ToolLoopGuard({ maxCalls, maxRepeats, grace });
          let everStopped = false;
          let executedCount = 0;
          for (let i = 0; i < steps.length; i += 1) {
            const step = steps[i];
            const decision = guard.admit(1, step.tool, { v: step.arg }, `id-${i}`);
            if (everStopped) {
              assert.notEqual(decision.kind, "run");
              continue;
            }
            if (decision.kind !== "run") {
              everStopped = true;
              continue;
            }
            if (step.outcome === "deferred") {
              guard.observe({ deferred: true }, `id-${i}`);
            } else if (step.outcome === "rejected") {
              guard.observe({ rejected: true }, `id-${i}`);
            } else {
              executedCount += 1;
              const obs = guard.observe(
                step.outcome === "fail"
                  ? { failed: true, result: "error: failed" }
                  : { result: `ok-${step.tool}-${step.arg}` },
                `id-${i}`,
              );
              if (obs.stop) everStopped = true;
            }
            assert.ok(guard.attempts <= maxCalls);
            assert.ok(executedCount <= maxCalls);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
