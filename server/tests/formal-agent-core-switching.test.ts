/**
 * 形式化状态机证明：单 Agent Core 切换、执行固定（Execution Pinning）、
 * 防重入占行、父子任务级联停止与子代理防递归（DAG）。
 * 直接驱动生产模块 `server/src/agents/core-switching-state.ts`。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type {
  CanonicalTargetId,
  ConcreteCoreEngineTarget,
  NativeCoreKind,
} from "../../shared/agent-core";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  type CanonicalHistoryWatermark,
  decideSessionReuseOrFresh,
  decideSubagentDelegation,
  evaluateCoreAdmissionError,
  evaluateSessionPromotion,
  type PendingInputRecord,
  type PinnedRunSnapshot,
  resolveEffectiveCoreTarget,
  type RunCommitWitnessSnapshot,
  type StoredSessionContinuity,
  validatePendingInputAnswer,
  validateSessionClaimTransition,
} from "../src/agents/core-switching-state";

const TARGETS: readonly CanonicalTargetId[] = [
  "native:dsh",
  "native:builtin",
  "instance:codex",
];
const mkWatermark = (
  count: number,
  trunc: number,
): CanonicalHistoryWatermark => ({
  messageCount: count,
  lastMessageId: count > 0 ? `m-${count}-t${trunc}` : null,
  prefixSha256: `sha-${count}-t${trunc}`,
  truncationCount: trunc,
});

type CoreSwitchState = {
  configuredTarget: CanonicalTargetId;
  activeThreadRunId: string | null;
  runSeq: number;
  pinned: PinnedRunSnapshot | null;
  pinnedAtStartTarget: CanonicalTargetId | null;
  stored: StoredSessionContinuity | null;
  msgCount: number;
  truncationCount: number;
  pendingInput: PendingInputRecord | null;
  reentrantViolation: boolean;
  stalePromotionViolation: boolean;
};

const initialCoreSwitchState = (): CoreSwitchState => ({
  configuredTarget: "native:dsh",
  activeThreadRunId: null,
  runSeq: 0,
  pinned: null,
  pinnedAtStartTarget: null,
  stored: null,
  msgCount: 0,
  truncationCount: 0,
  pendingInput: null,
  reentrantViolation: false,
  stalePromotionViolation: false,
});

const coreSwitchModel: StateModel<CoreSwitchState> = {
  name: "agent-core-switching-and-anti-reentrancy",
  initial: initialCoreSwitchState,
  canonicalize: (s) =>
    [
      s.configuredTarget,
      s.activeThreadRunId ?? "_",
      s.runSeq,
      s.pinned
        ? `${s.pinned.runId}:${s.pinned.canonicalTarget}:${s.pinned.state}`
        : "_",
      s.stored
        ? `${s.stored.canonicalTarget}:${s.stored.status}:${s.stored.dshRevision ?? "_"}:${s.stored.rowVersion ?? 0}:${s.stored.watermark.truncationCount}`
        : "_",
      s.msgCount,
      s.truncationCount,
      s.pendingInput
        ? `${s.pendingInput.requestId}:${s.pendingInput.consumed ? 1 : 0}`
        : "_",
      s.reentrantViolation ? 1 : 0,
      s.stalePromotionViolation ? 1 : 0,
    ].join("|"),
  isTerminal: (s) =>
    s.activeThreadRunId === null && s.pinned === null && s.runSeq >= 2,
  transitions: [
    {
      name: "switch_configured_target",
      guard: (s) => s.configuredTarget !== "instance:codex",
      apply: (s) => ({ ...s, configuredTarget: "instance:codex" }),
    },
    {
      name: "admit_and_claim_run",
      guard: (s) =>
        s.activeThreadRunId === null && s.pinned === null && s.runSeq < 2,
      apply: (s) => {
        const nextSeq = s.runSeq + 1;
        const runId = `run-${nextSeq}`;
        const wm = mkWatermark(s.msgCount, s.truncationCount);
        const reuse = decideSessionReuseOrFresh({
          target: s.configuredTarget,
          stored: s.stored,
          currentWatermark: wm,
          currentConfigFingerprint: "cfg-1",
        });
        const claim = validateSessionClaimTransition({
          activeThreadRunId: runId,
          requireThreadLease: true,
          pinned: null,
          stored: s.stored,
          expectedRowVersion: s.stored ? (s.stored.rowVersion ?? 1) : null,
          incomingRunId: runId,
          incomingAttempt: 1,
        });
        if (!claim.allowed) return { ...s, reentrantViolation: true };
        const dshRev =
          reuse.action === "resume" ? reuse.dshRevision : reuse.nextDshRevision;
        const extId = s.configuredTarget.startsWith("instance:")
          ? `ext-${nextSeq}`
          : null;
        return {
          ...s,
          activeThreadRunId: runId,
          runSeq: nextSeq,
          pinned: {
            runId,
            threadId: "th-1",
            ownerUserId: "u-1",
            botId: "bot-1",
            canonicalTarget: s.configuredTarget,
            configFingerprint: "cfg-1",
            attempt: 1,
            state: "running",
          },
          pinnedAtStartTarget: s.configuredTarget,
          stored: {
            canonicalTarget: s.configuredTarget,
            externalSessionId: extId,
            dshRevision: dshRev,
            watermark: wm,
            configFingerprint: "cfg-1",
            status: "in_flight",
            claimedByRunId: runId,
            claimedByAttempt: 1,
            candidateSessionId: extId,
            candidateRunId: runId,
            candidateAttempt: 1,
            candidateDshRevision: dshRev,
            rowVersion: claim.nextRowVersion,
          },
        };
      },
    },
    {
      name: "reentrant_claim_blocked",
      guard: (s) => s.activeThreadRunId !== null && s.pinned !== null,
      apply: (s) => {
        const verdict = validateSessionClaimTransition({
          activeThreadRunId: s.activeThreadRunId,
          requireThreadLease: true,
          pinned: s.pinned,
          stored: s.stored,
          expectedRowVersion: s.stored?.rowVersion ?? null,
          incomingRunId: "intruder-run",
          incomingAttempt: 1,
        });
        return {
          ...s,
          reentrantViolation: s.reentrantViolation || verdict.allowed,
        };
      },
    },
    {
      name: "enter_awaiting_input",
      guard: (s) => s.pinned?.state === "running" && s.pendingInput === null,
      apply: (s) =>
        s.pinned
          ? {
              ...s,
              pinned: { ...s.pinned, state: "awaiting_input" },
              pendingInput: {
                runId: s.pinned.runId,
                attempt: 1,
                requestId: `req-${s.runSeq}`,
                ownerUserId: "u-1",
                expiresAtMs: 1000,
                consumed: false,
              },
            }
          : { ...s },
    },
    {
      name: "answer_pending_input_once",
      guard: (s) =>
        s.pinned?.state === "awaiting_input" && s.pendingInput !== null,
      apply: (s) => {
        if (!s.pinned || !s.pendingInput) return { ...s };
        const base = {
          runPhase: s.pinned.state,
          incomingRunId: s.pinned.runId,
          incomingAttempt: 1,
          incomingRequestId: s.pendingInput.requestId,
          actorUserId: "u-1",
          nowMs: 500,
        };
        const first = validatePendingInputAnswer({
          ...base,
          pending: s.pendingInput,
        });
        const replay = validatePendingInputAnswer({
          ...base,
          pending: { ...s.pendingInput, consumed: true },
        });
        return {
          ...s,
          pinned: { ...s.pinned, state: "running" },
          pendingInput: null,
          reentrantViolation:
            s.reentrantViolation || !first.allowed || replay.allowed,
        };
      },
    },
    {
      name: "truncate_during_run",
      guard: (s) => s.pinned?.state === "running" && s.truncationCount === 0,
      apply: (s) => ({ ...s, truncationCount: 1 }),
    },
    {
      name: "commit_witness_and_promote",
      guard: (s) => s.pinned?.state === "running" && s.stored !== null,
      apply: (s) => {
        if (!s.pinned || !s.stored) return { ...s };
        const nextCount = s.msgCount + 1;
        const witness: RunCommitWitnessSnapshot = {
          threadId: "th-1",
          runId: s.pinned.runId,
          attempt: 1,
          canonicalTarget: s.pinned.canonicalTarget,
          configFingerprint: "cfg-1",
          externalSessionId: s.stored.candidateSessionId ?? null,
          dshRevision: s.stored.candidateDshRevision ?? null,
          watermark: mkWatermark(nextCount, s.truncationCount),
        };
        const decision = evaluateSessionPromotion({
          pinned: { ...s.pinned, state: "completed" },
          session: s.stored,
          witness,
          currentTruncationCount: s.truncationCount,
          incomingRunId: s.pinned.runId,
          incomingAttempt: 1,
        });
        const truncatedMismatch =
          s.stored.watermark.truncationCount !== s.truncationCount;
        const nextStored: StoredSessionContinuity = decision.allowed
          ? {
              ...s.stored,
              status: "ready",
              externalSessionId: decision.externalSessionId,
              dshRevision: decision.dshRevision,
              watermark: decision.promotedWatermark,
              claimedByRunId: null,
              claimedByAttempt: null,
            }
          : {
              ...s.stored,
              status: "invalidated",
              claimedByRunId: null,
              claimedByAttempt: null,
            };
        return {
          ...s,
          activeThreadRunId: null,
          pinned: null,
          pinnedAtStartTarget: null,
          stored: nextStored,
          msgCount: nextCount,
          pendingInput: null,
          stalePromotionViolation:
            s.stalePromotionViolation ||
            (truncatedMismatch && decision.allowed),
        };
      },
    },
    {
      name: "stop_active_run",
      guard: (s) =>
        s.pinned !== null &&
        (s.pinned.state === "running" || s.pinned.state === "awaiting_input"),
      apply: (s) => ({
        ...s,
        activeThreadRunId: null,
        pinned: null,
        pinnedAtStartTarget: null,
        stored: s.stored
          ? {
              ...s.stored,
              status: "invalidated",
              claimedByRunId: null,
              claimedByAttempt: null,
            }
          : null,
        pendingInput: null,
      }),
    },
  ],
  invariants: [
    {
      name: "pinned_core_never_drifts_mid_run",
      check: (s) =>
        s.pinned === null || s.pinned.canonicalTarget === s.pinnedAtStartTarget,
    },
    { name: "anti_reentrancy_enforced", check: (s) => !s.reentrantViolation },
    {
      name: "truncated_session_never_promoted",
      check: (s) => !s.stalePromotionViolation,
    },
  ],
};

type TaskPhase = "idle" | "running" | "stopping" | "cancelled" | "done";
type CascadeState = {
  parent: Exclude<TaskPhase, "idle">;
  child1: TaskPhase;
  child2: TaskPhase;
  dagViolation: boolean;
};
const isInactive = (p: TaskPhase) => p !== "running" && p !== "stopping";

const cascadeStopModel: StateModel<CascadeState> = {
  name: "parent-child-cascade-stop-and-dag",
  initial: () => ({
    parent: "running",
    child1: "idle",
    child2: "idle",
    dagViolation: false,
  }),
  canonicalize: (s) =>
    `${s.parent}|${s.child1}|${s.child2}|${s.dagViolation ? 1 : 0}`,
  isTerminal: (s) =>
    (s.parent === "cancelled" || s.parent === "done") &&
    isInactive(s.child1) &&
    isInactive(s.child2),
  transitions: [
    {
      name: "spawn_child1_valid",
      guard: (s) => s.parent === "running" && s.child1 === "idle",
      apply: (s) => {
        const v = decideSubagentDelegation({
          parentDepth: 0,
          parentAncestors: ["native:dsh"],
          targetCanonicalId: "instance:codex",
          allowNestedSubagents: true,
          ancestorMaxDepths: [2],
          capacityAvailable: true,
        });
        return v.allowed
          ? { ...s, child1: "running" }
          : { ...s, dagViolation: true };
      },
    },
    {
      name: "spawn_child2_nested_valid",
      guard: (s) =>
        s.parent === "running" && s.child1 === "running" && s.child2 === "idle",
      apply: (s) => {
        const v = decideSubagentDelegation({
          parentDepth: 1,
          parentAncestors: ["native:dsh", "instance:codex"],
          targetCanonicalId: "native:builtin",
          allowNestedSubagents: true,
          ancestorMaxDepths: [2, 3],
          capacityAvailable: true,
        });
        return v.allowed
          ? { ...s, child2: "running" }
          : { ...s, dagViolation: true };
      },
    },
    {
      name: "reject_indirect_cycle",
      guard: (s) => s.child1 === "running",
      apply: (s) => {
        const v = decideSubagentDelegation({
          parentDepth: 1,
          parentAncestors: ["native:dsh", "instance:codex"],
          targetCanonicalId: "native:dsh",
          allowNestedSubagents: true,
          ancestorMaxDepths: [3],
          capacityAvailable: true,
        });
        return { ...s, dagViolation: s.dagViolation || v.allowed };
      },
    },
    {
      name: "parent_stop_cascades_to_children",
      guard: (s) => s.parent === "running",
      apply: (s) => ({
        ...s,
        parent: "stopping",
        child1: s.child1 === "running" ? "stopping" : s.child1,
        child2: s.child2 === "running" ? "stopping" : s.child2,
      }),
    },
    {
      name: "child2_complete_or_stop",
      guard: (s) => !isInactive(s.child2),
      apply: (s) => ({
        ...s,
        child2: s.child2 === "stopping" ? "cancelled" : "done",
      }),
    },
    {
      name: "child1_complete_or_stop",
      guard: (s) => !isInactive(s.child1) && isInactive(s.child2),
      apply: (s) => ({
        ...s,
        child1: s.child1 === "stopping" ? "cancelled" : "done",
      }),
    },
    {
      name: "parent_finish_cancel",
      guard: (s) =>
        s.parent === "stopping" && isInactive(s.child1) && isInactive(s.child2),
      apply: (s) => ({ ...s, parent: "cancelled" }),
    },
    {
      name: "parent_finish_done",
      guard: (s) =>
        s.parent === "running" && isInactive(s.child1) && isInactive(s.child2),
      apply: (s) => ({ ...s, parent: "done" }),
    },
  ],
  invariants: [
    {
      name: "cancelled_parent_leaves_no_active_children",
      check: (s) =>
        s.parent !== "cancelled" ||
        (isInactive(s.child1) && isInactive(s.child2)),
    },
    { name: "dag_cycle_and_depth_guard_holds", check: (s) => !s.dagViolation },
  ],
};

describe("formal: single agent core switching, cascade stop & anti-reentrancy", () => {
  test("BFS exhaustive proof: execution pinning, anti-reentrancy & promotion witness", () => {
    const res = assertModelHolds(coreSwitchModel, { maxStates: 20_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThanOrEqual(40);
    expect(res.deadTransitions).toEqual([]);
  });

  test("BFS exhaustive proof: parent-child cascade stop & subagent DAG recursion guard", () => {
    const res = assertModelHolds(cascadeStopModel, { maxStates: 5_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThanOrEqual(10);
    expect(res.deadTransitions).toEqual([]);
  });

  test("fast-check: 5-tier target resolution, fail-closed admission & subagent cycle prevention", () => {
    const nativeArb = fc.constantFrom<NativeCoreKind>("dsh", "builtin");
    const concreteArb = fc.constantFrom<ConcreteCoreEngineTarget>(
      "dsh",
      "builtin",
      "instance:codex",
    );
    fc.assert(
      fc.property(
        fc.option(concreteArb, { nil: null }),
        fc.option(nativeArb, { nil: null }),
        fc.option(concreteArb, { nil: null }),
        fc.option(nativeArb, { nil: null }),
        nativeArb,
        fc.array(fc.constantFrom(...TARGETS), { minLength: 1, maxLength: 3 }),
        fc.constantFrom(...TARGETS),
        (
          userBot,
          botDefault,
          userDefault,
          deployDefault,
          bootDefault,
          ancestors,
          target,
        ) => {
          const resolved = resolveEffectiveCoreTarget({
            userBotOverride: userBot,
            botPortableDefault: botDefault,
            userPersonalDefault: userDefault,
            deploymentDefault: deployDefault,
            bootDefault,
          });
          const expected = userBot
            ? "user_bot_override"
            : botDefault
              ? "bot_default"
              : userDefault
                ? "user_default"
                : deployDefault
                  ? "deployment_default"
                  : "boot_default";
          expect(resolved.source).toBe(expected);
          expect(
            evaluateCoreAdmissionError({ ready: false, message: "offline" }).ok,
          ).toBe(false);
          const del = decideSubagentDelegation({
            parentDepth: ancestors.length - 1,
            parentAncestors: ancestors,
            targetCanonicalId: target,
            allowNestedSubagents: true,
            ancestorMaxDepths: [3],
            capacityAvailable: true,
          });
          if (ancestors.includes(target)) {
            expect(del.allowed).toBe(false);
            if (!del.allowed) expect(del.reason).toBe("cycle_detected");
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
