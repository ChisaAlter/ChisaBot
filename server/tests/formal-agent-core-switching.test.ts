/**
 * 智能体核心引擎热切换、执行固定（Execution Pinning）、乐观版本会话占用、
 * 持久化提交见证两阶段提升、一次性追问 CAS 与子代理防递归/级联停止的形式化验证。
 *
 * 严格直接驱动生产纯决策模块 `server/src/agents/core-switching-state.ts` 中与
 * `core-store.ts` / `core-session-ledger.ts` 共享的真实守卫函数
 * （`validateSessionClaimTransition` + `evaluateSessionPromotion` +
 * `decideSessionReuseOrFresh` + `validatePendingInputAnswer` + `decideSubagentDelegation`）：
 * 1. BFS 有限状态空间检验（干净模型 `ok === true` 且 `deadTransitions === []`）；
 * 2. 零人工失败标志：全部 5 个核心不变量与 3 个子代理不变量均直接从真实可观测会话/占用/见证/消费状态判定，
 *    9 组故障变异体全部通过真实弱化守卫或持久化步骤驱动真实状态偏离并被独立不变量精准击杀；
 * 3. `fast-check`（`numRuns: 350`）随机交错动作序列同步对比生产守卫与独立参考模型，
 *    显式覆盖空租约/租约易主占锁、持久化提交见证、提交与延迟提升之间截断及旧 attempt 晚到。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { CanonicalTargetId } from "../../shared/agent-core";
import {
  assertModelHolds,
  exploreModel,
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
  type RunCommitWitnessSnapshot,
  resolveEffectiveCoreTarget,
  type StoredSessionContinuity,
  validatePendingInputAnswer,
  validateSessionClaimTransition,
} from "../src/agents/core-switching-state";

type EngineId = "dsh" | "ext";
type ModelPhase = "idle" | "running" | "awaiting_input" | "stopping";

type CoreFault =
  | "none"
  | "recompute_target_on_recover"
  | "ignore_watermark_on_resume"
  | "accept_stale_attempt_promote"
  | "ignore_truncation_on_delayed_promote"
  | "bypass_session_claim_guard"
  | "skip_pending_input_cas";

type StaleAttempt = {
  runId: string;
  attempt: number;
  engine: EngineId;
};

type StaleClaimer = {
  runId: string;
  attempt: number;
  engine: EngineId;
  expectedRowVersion: number | null;
};

type DelayedPromoteWindow = {
  runId: string;
  attempt: number;
  engine: EngineId;
  pinnedCompleted: PinnedRunSnapshot;
};

/** 每次会话真正被提升为 `ready` 时的独立可观测来源证据（供不变量核验，绝非人工失败标志）。 */
type PromotionProvenance = {
  promotedByRunId: string;
  promotedByAttempt: number;
  witnessRunId: string | null;
  witnessAttempt: number | null;
  witnessTrunc: number | null;
  witnessCanonicalSeq: number | null;
  promotedAtTrunc: number;
};

/** 每次追问/审批被真正放行消费时的独立可观测记录。 */
type PendingInputAdmission = {
  actor: string;
  requestId: string;
  runPhase: ModelPhase;
};

type CoreSwitchState = {
  selectedEngine: EngineId;
  canonicalSeq: number;
  truncationCount: number;
  runsStarted: number;
  phase: ModelPhase;
  activeThreadRunId: string | null;
  pinned: PinnedRunSnapshot | null;
  dispatchedTarget: CanonicalTargetId | null;
  dispatchedResumeWatermark: CanonicalHistoryWatermark | null;
  providerDoneCurrent: boolean;
  sessions: Record<EngineId, StoredSessionContinuity | null>;
  sessionProvenance: Record<EngineId, PromotionProvenance | null>;
  witness: RunCommitWitnessSnapshot | null;
  delayedPromote: DelayedPromoteWindow | null;
  staleAttempt: StaleAttempt | null;
  staleClaimer: StaleClaimer | null;
  pendingInput: PendingInputRecord | null;
  pendingInputAdmissions: readonly PendingInputAdmission[];
};

const EXT_INSTANCE_TARGET = "instance:ext_codex_1" as const;
const CONFIG_FP = "fp-v1";

function toConcreteTarget(engine: EngineId) {
  return engine === "dsh" ? ("dsh" as const) : EXT_INSTANCE_TARGET;
}

function toCanonical(engine: EngineId): CanonicalTargetId {
  return engine === "dsh" ? "native:dsh" : EXT_INSTANCE_TARGET;
}

function engineOfCanonical(target: CanonicalTargetId): EngineId {
  return target === "native:dsh" ? "dsh" : "ext";
}

function watermarkFor(
  canonicalSeq: number,
  truncationCount: number,
): CanonicalHistoryWatermark {
  return {
    messageCount: canonicalSeq,
    lastMessageId: canonicalSeq > 0 ? `m${canonicalSeq}` : null,
    prefixSha256: `sha:${canonicalSeq}:t${truncationCount}`,
    truncationCount,
  };
}

function serializeSession(s: StoredSessionContinuity | null): string {
  if (!s) return "-";
  return [
    s.status[0],
    s.dshRevision ?? "",
    s.externalSessionId ?? "",
    s.watermark.messageCount,
    s.watermark.truncationCount,
    s.claimedByRunId ?? "",
    s.claimedByAttempt ?? "",
    s.candidateRunId ?? "",
    s.candidateAttempt ?? "",
  ].join(":");
}

function serializeProvenance(p: PromotionProvenance | null): string {
  if (!p) return "-";
  const consistent =
    p.witnessRunId !== null &&
    p.promotedByRunId === p.witnessRunId &&
    p.promotedByAttempt === p.witnessAttempt &&
    p.witnessTrunc === p.promotedAtTrunc;
  return consistent ? "ok" : "viol";
}

function buildCoreSwitchingModel(
  fault: CoreFault,
): StateModel<CoreSwitchState> {
  const MAX_RUNS = 3;
  const MAX_TRUNCS = 1;

  const isDone = (s: Readonly<CoreSwitchState>) =>
    s.phase === "idle" &&
    s.runsStarted >= MAX_RUNS &&
    s.delayedPromote === null &&
    s.staleAttempt === null &&
    s.staleClaimer === null;

  return {
    name: `agent-core-switching(${fault})`,
    initial: (): CoreSwitchState => ({
      selectedEngine: "dsh",
      canonicalSeq: 0,
      truncationCount: 0,
      runsStarted: 0,
      phase: "idle",
      activeThreadRunId: null,
      pinned: null,
      dispatchedTarget: null,
      dispatchedResumeWatermark: null,
      providerDoneCurrent: false,
      sessions: { dsh: null, ext: null },
      sessionProvenance: { dsh: null, ext: null },
      witness: null,
      delayedPromote: null,
      staleAttempt: null,
      staleClaimer: null,
      pendingInput: null,
      pendingInputAdmissions: [],
    }),
    canonicalize: (s) =>
      [
        s.selectedEngine,
        s.canonicalSeq,
        s.truncationCount,
        s.runsStarted,
        s.phase,
        s.activeThreadRunId ?? "-",
        s.pinned
          ? `${s.pinned.runId}/${s.pinned.attempt}/${s.pinned.canonicalTarget}/${s.pinned.state}`
          : "-",
        s.dispatchedTarget ?? "-",
        s.dispatchedResumeWatermark
          ? `${s.dispatchedResumeWatermark.messageCount}:${s.dispatchedResumeWatermark.truncationCount}`
          : "-",
        s.providerDoneCurrent ? "1" : "0",
        serializeSession(s.sessions.dsh),
        serializeSession(s.sessions.ext),
        serializeProvenance(s.sessionProvenance.dsh),
        serializeProvenance(s.sessionProvenance.ext),
        s.witness && (s.delayedPromote !== null || s.staleAttempt !== null)
          ? `${s.witness.runId}/${s.witness.attempt}/${s.witness.watermark.messageCount}/${s.witness.watermark.truncationCount}`
          : "-",
        s.delayedPromote
          ? `${s.delayedPromote.runId}/${s.delayedPromote.attempt}/${s.delayedPromote.engine}`
          : "-",
        s.staleAttempt
          ? `${s.staleAttempt.runId}/${s.staleAttempt.attempt}/${s.staleAttempt.engine}`
          : "-",
        s.staleClaimer
          ? `${s.staleClaimer.runId}/${s.staleClaimer.attempt}/${
              s.staleClaimer.expectedRowVersion ===
              (s.sessions[s.staleClaimer.engine]?.rowVersion ?? null)
                ? "eq"
                : "stale"
            }`
          : "-",
        s.pendingInput
          ? `${s.pendingInput.requestId}:${s.pendingInput.consumed ? "1" : "0"}`
          : "-",
        s.pendingInputAdmissions
          .map((a) => `${a.actor}:${a.requestId}:${a.runPhase}`)
          .join(","),
      ].join("|"),
    isTerminal: isDone,
    transitions: [
      {
        name: "changeSelectionToExt",
        guard: (s) =>
          !isDone(s) &&
          (s.runsStarted < MAX_RUNS || s.phase !== "idle") &&
          s.selectedEngine === "dsh",
        apply: (s) => ({ ...s, selectedEngine: "ext" }),
      },
      {
        name: "changeSelectionToDsh",
        guard: (s) =>
          !isDone(s) &&
          (s.runsStarted < MAX_RUNS || s.phase !== "idle") &&
          s.selectedEngine === "ext",
        apply: (s) => ({ ...s, selectedEngine: "dsh" }),
      },
      {
        name: "admitAndDispatch",
        guard: (s) =>
          s.phase === "idle" &&
          s.delayedPromote === null &&
          s.runsStarted < MAX_RUNS,
        apply: (s) => {
          const resolved = resolveEffectiveCoreTarget({
            userBotOverride: toConcreteTarget(s.selectedEngine),
            botPortableDefault: null,
            userPersonalDefault: null,
            deploymentDefault: "dsh",
            bootDefault: "dsh",
          });
          const engine = engineOfCanonical(resolved.canonicalId);
          const nextRuns = s.runsStarted + 1;
          const runId = `r${nextRuns}`;
          const currentWm = watermarkFor(s.canonicalSeq, s.truncationCount);
          const stored = s.sessions[engine];
          const expectedRowVersion = stored ? (stored.rowVersion ?? 1) : null;

          const pinned: PinnedRunSnapshot = {
            runId,
            threadId: "t1",
            ownerUserId: "owner",
            botId: "bot1",
            canonicalTarget: resolved.canonicalId,
            configFingerprint: CONFIG_FP,
            attempt: 1,
            state: "running",
          };

          const claimVerdict = validateSessionClaimTransition({
            activeThreadRunId: runId,
            requireThreadLease: true,
            pinned,
            stored,
            expectedRowVersion,
            incomingRunId: runId,
            incomingAttempt: 1,
          });
          if (!claimVerdict.allowed) return s;

          // 故障变异体：比对时用存储的旧水位冒充当前 canonical 水位（等价于忽略历史 prefixSha256/messageCount）
          const watermarkForDecision =
            fault === "ignore_watermark_on_resume" &&
            stored &&
            stored.status === "ready" &&
            stored.watermark.truncationCount === currentWm.truncationCount
              ? stored.watermark
              : currentWm;

          const decision = decideSessionReuseOrFresh({
            target: resolved.canonicalId,
            stored,
            currentWatermark: watermarkForDecision,
            currentConfigFingerprint: CONFIG_FP,
          });

          let dispatchedResumeWatermark: CanonicalHistoryWatermark | null =
            null;
          let nextSession: StoredSessionContinuity;
          if (decision.action === "resume" && stored) {
            dispatchedResumeWatermark = stored.watermark;
            nextSession = {
              canonicalTarget: resolved.canonicalId,
              externalSessionId: decision.externalSessionId,
              dshRevision: decision.dshRevision,
              watermark: currentWm,
              configFingerprint: CONFIG_FP,
              status: "in_flight",
              claimedByRunId: runId,
              claimedByAttempt: 1,
              candidateSessionId: null,
              candidateRunId: null,
              candidateAttempt: null,
              candidateDshRevision: null,
              rowVersion: claimVerdict.nextRowVersion,
            };
          } else {
            nextSession = {
              canonicalTarget: resolved.canonicalId,
              externalSessionId:
                engine === "ext" ? `ext-sess-${nextRuns}` : null,
              dshRevision:
                decision.action === "fresh" ? decision.nextDshRevision : null,
              watermark: currentWm,
              configFingerprint: CONFIG_FP,
              status: "in_flight",
              claimedByRunId: runId,
              claimedByAttempt: 1,
              candidateSessionId: null,
              candidateRunId: null,
              candidateAttempt: null,
              candidateDshRevision: null,
              rowVersion: claimVerdict.nextRowVersion,
            };
          }

          const nextStaleClaimer: StaleClaimer | null =
            s.staleClaimer ??
            (nextRuns === 2
              ? {
                  runId: `r${nextRuns - 1}`,
                  attempt: 1,
                  engine,
                  expectedRowVersion,
                }
              : null);

          return {
            ...s,
            runsStarted: nextRuns,
            phase: "running",
            activeThreadRunId: runId,
            pinned,
            dispatchedTarget: resolved.canonicalId,
            dispatchedResumeWatermark,
            providerDoneCurrent: false,
            sessions: { ...s.sessions, [engine]: nextSession },
            sessionProvenance: { ...s.sessionProvenance, [engine]: null },
            staleClaimer: nextStaleClaimer,
            pendingInput: null,
            pendingInputAdmissions: [],
          };
        },
      },
      {
        name: "staleClaimAttempt",
        guard: (s) => s.staleClaimer !== null,
        apply: (s) => {
          const sc = s.staleClaimer as StaleClaimer;
          const curSession = s.sessions[sc.engine];
          // 故障变异体：退化为无租约/无绑定/无行版本 CAS 的无条件 UPSERT
          const verdict =
            fault === "bypass_session_claim_guard"
              ? validateSessionClaimTransition({
                  activeThreadRunId: sc.runId,
                  requireThreadLease: false,
                  pinned: null,
                  stored: curSession,
                  expectedRowVersion: curSession
                    ? (curSession.rowVersion ?? 1)
                    : null,
                  incomingRunId: sc.runId,
                  incomingAttempt: sc.attempt,
                })
              : validateSessionClaimTransition({
                  activeThreadRunId: s.activeThreadRunId,
                  requireThreadLease: true,
                  pinned: s.pinned,
                  stored: curSession,
                  expectedRowVersion: sc.expectedRowVersion,
                  incomingRunId: sc.runId,
                  incomingAttempt: sc.attempt,
                });

          if (!verdict.allowed) {
            return { ...s, staleClaimer: null };
          }
          // 仅当守卫放行时真正执行会话行占用覆写，由独立不变量检验租约/绑定一致性！
          const overwritten: StoredSessionContinuity = {
            canonicalTarget: toCanonical(sc.engine),
            externalSessionId: curSession?.externalSessionId ?? null,
            dshRevision: curSession?.dshRevision ?? 1,
            watermark: watermarkFor(s.canonicalSeq, s.truncationCount),
            configFingerprint: CONFIG_FP,
            status: "in_flight",
            claimedByRunId: sc.runId,
            claimedByAttempt: sc.attempt,
            candidateSessionId: null,
            candidateRunId: null,
            candidateAttempt: null,
            candidateDshRevision: null,
            rowVersion: verdict.nextRowVersion,
          };
          return {
            ...s,
            staleClaimer: null,
            sessions: { ...s.sessions, [sc.engine]: overwritten },
          };
        },
      },
      {
        name: "requestInput",
        guard: (s) =>
          s.phase === "running" &&
          s.pinned !== null &&
          !s.providerDoneCurrent &&
          s.pendingInput === null,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const nextPinned: PinnedRunSnapshot = {
            ...pinned,
            state: "awaiting_input",
          };
          return {
            ...s,
            phase: "awaiting_input",
            pinned: nextPinned,
            pendingInput: {
              runId: pinned.runId,
              attempt: pinned.attempt,
              requestId: `q-${pinned.runId}-${pinned.attempt}`,
              ownerUserId: "owner",
              expiresAtMs: 1000,
              consumed: false,
            },
            pendingInputAdmissions: [],
          };
        },
      },
      {
        name: "answerInputValid",
        guard: (s) =>
          s.phase === "awaiting_input" &&
          s.pinned !== null &&
          s.pendingInput !== null &&
          !s.pendingInput.consumed,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const pending = s.pendingInput as PendingInputRecord;
          const verdict = validatePendingInputAnswer({
            runPhase: s.phase,
            pending,
            incomingRunId: pinned.runId,
            incomingAttempt: pinned.attempt,
            incomingRequestId: pending.requestId,
            actorUserId: "owner",
            nowMs: 500,
          });
          if (!verdict.allowed) return s;
          return {
            ...s,
            phase: "running",
            pinned: { ...pinned, state: "running" },
            pendingInput: { ...pending, consumed: true },
            pendingInputAdmissions: [
              ...s.pendingInputAdmissions,
              {
                actor: "owner",
                requestId: pending.requestId,
                runPhase: s.phase,
              },
            ],
          };
        },
      },
      {
        name: "answerInputReplayOrCrossRequest",
        guard: (s) =>
          s.pinned !== null &&
          s.pendingInput !== null &&
          (s.pendingInput.consumed ||
            s.phase === "awaiting_input" ||
            s.phase === "stopping"),
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const pending = s.pendingInput as PendingInputRecord;
          const actorUserId =
            s.phase === "stopping" || pending.consumed ? "owner" : "intruder";
          const incomingRequestId =
            s.phase === "stopping" || pending.consumed
              ? pending.requestId
              : `${pending.requestId}-stale`;
          // 故障变异体：消费时忽略已消费位、runPhase 或请求归属直接通过守卫
          const verdict =
            fault === "skip_pending_input_cas"
              ? validatePendingInputAnswer({
                  runPhase: "awaiting_input",
                  pending: { ...pending, consumed: false },
                  incomingRunId: pinned.runId,
                  incomingAttempt: pinned.attempt,
                  incomingRequestId: pending.requestId,
                  actorUserId: "owner",
                  nowMs: 500,
                })
              : validatePendingInputAnswer({
                  runPhase: s.phase,
                  pending,
                  incomingRunId: pinned.runId,
                  incomingAttempt: pinned.attempt,
                  incomingRequestId,
                  actorUserId,
                  nowMs: 500,
                });
          if (!verdict.allowed) {
            return s;
          }
          return {
            ...s,
            pendingInput: { ...pending, consumed: true },
            pendingInputAdmissions: [
              ...s.pendingInputAdmissions,
              {
                actor: actorUserId,
                requestId: incomingRequestId,
                runPhase: s.phase,
              },
            ],
          };
        },
      },
      {
        name: "recoverOrRetryAttempt",
        guard: (s) =>
          (s.phase === "running" || s.phase === "awaiting_input") &&
          s.pinned !== null &&
          !s.providerDoneCurrent &&
          s.pinned.attempt < 2 &&
          s.staleAttempt === null,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const pinnedEngine = engineOfCanonical(pinned.canonicalTarget);
          const nextAttempt = pinned.attempt + 1;

          // 故障变异体：恢复重试时错误地重读当前配置而不是沿用已固定目标
          const dispatchedTarget: CanonicalTargetId =
            fault === "recompute_target_on_recover"
              ? resolveEffectiveCoreTarget({
                  userBotOverride: toConcreteTarget(s.selectedEngine),
                  botPortableDefault: null,
                  userPersonalDefault: null,
                  deploymentDefault: "dsh",
                  bootDefault: "dsh",
                }).canonicalId
              : pinned.canonicalTarget;

          const nextPinned: PinnedRunSnapshot = {
            ...pinned,
            attempt: nextAttempt,
            state: "running",
          };
          const prevSession = s.sessions[pinnedEngine];
          const prevVersion = prevSession
            ? (prevSession.rowVersion ?? 1)
            : null;
          const claimVerdict = validateSessionClaimTransition({
            activeThreadRunId: s.activeThreadRunId,
            requireThreadLease: true,
            pinned: nextPinned,
            stored: prevSession,
            expectedRowVersion: prevVersion,
            incomingRunId: pinned.runId,
            incomingAttempt: nextAttempt,
          });
          if (!claimVerdict.allowed) return s;

          const nextSession: StoredSessionContinuity | null = prevSession
            ? {
                ...prevSession,
                status: "in_flight",
                claimedByRunId: pinned.runId,
                claimedByAttempt: nextAttempt,
                candidateSessionId: null,
                candidateRunId: null,
                candidateAttempt: null,
                candidateDshRevision: null,
                rowVersion: claimVerdict.nextRowVersion,
              }
            : null;
          return {
            ...s,
            phase: "running",
            pinned: nextPinned,
            dispatchedTarget,
            providerDoneCurrent: false,
            sessions: { ...s.sessions, [pinnedEngine]: nextSession },
            staleAttempt: {
              runId: pinned.runId,
              attempt: pinned.attempt,
              engine: pinnedEngine,
            },
            staleClaimer: s.staleClaimer ?? {
              runId: pinned.runId,
              attempt: pinned.attempt,
              engine: pinnedEngine,
              expectedRowVersion: prevVersion,
            },
            pendingInput: null,
            pendingInputAdmissions: [],
          };
        },
      },
      {
        name: "stopRun",
        guard: (s) =>
          (s.phase === "running" || s.phase === "awaiting_input") &&
          s.pinned !== null &&
          !s.providerDoneCurrent,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const engine = engineOfCanonical(pinned.canonicalTarget);
          return {
            ...s,
            phase: "stopping",
            pinned: { ...pinned, state: "stopping" },
            staleAttempt: s.staleAttempt ?? {
              runId: pinned.runId,
              attempt: pinned.attempt,
              engine,
            },
          };
        },
      },
      {
        name: "finalizeStop",
        guard: (s) => s.phase === "stopping" && s.pinned !== null,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const engine = engineOfCanonical(pinned.canonicalTarget);
          const prevSession = s.sessions[engine];
          return {
            ...s,
            phase: "idle",
            activeThreadRunId: null,
            pinned: null,
            dispatchedTarget: null,
            dispatchedResumeWatermark: null,
            providerDoneCurrent: false,
            sessions: {
              ...s.sessions,
              [engine]: prevSession
                ? {
                    ...prevSession,
                    status: "invalidated",
                    claimedByRunId: null,
                    claimedByAttempt: null,
                    candidateSessionId: null,
                    candidateRunId: null,
                    candidateAttempt: null,
                    candidateDshRevision: null,
                    rowVersion: (prevSession.rowVersion ?? 1) + 1,
                  }
                : null,
            },
            sessionProvenance: { ...s.sessionProvenance, [engine]: null },
            pendingInput: null,
            pendingInputAdmissions: [],
          };
        },
      },
      {
        name: "providerDone",
        guard: (s) =>
          s.phase === "running" && s.pinned !== null && !s.providerDoneCurrent,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const engine = engineOfCanonical(pinned.canonicalTarget);
          const curSession = s.sessions[engine];
          const stagedSession: StoredSessionContinuity | null = curSession
            ? {
                ...curSession,
                candidateSessionId:
                  engine === "ext"
                    ? (curSession.externalSessionId ?? `ext-${pinned.runId}`)
                    : null,
                candidateDshRevision:
                  engine === "dsh" ? (curSession.dshRevision ?? 1) : null,
                candidateRunId: pinned.runId,
                candidateAttempt: pinned.attempt,
                rowVersion: (curSession.rowVersion ?? 1) + 1,
              }
            : null;

          // 直接调用生产共享守卫 evaluateSessionPromotion：
          // providerDone 阶段尚无持久化提交见证，若守卫误放行则会真实写入无见证的 ready 会话并触发不变量！
          const preCommitVerdict = evaluateSessionPromotion({
            pinned,
            session: stagedSession,
            witness: null,
            currentTruncationCount: s.truncationCount,
            incomingRunId: pinned.runId,
            incomingAttempt: pinned.attempt,
            expectedConfigFingerprint: CONFIG_FP,
            allowCompletedPin: true,
          });
          if (preCommitVerdict.allowed && stagedSession) {
            return {
              ...s,
              providerDoneCurrent: true,
              sessions: {
                ...s.sessions,
                [engine]: {
                  ...stagedSession,
                  status: "ready",
                  watermark: preCommitVerdict.promotedWatermark,
                },
              },
              sessionProvenance: {
                ...s.sessionProvenance,
                [engine]: {
                  promotedByRunId: pinned.runId,
                  promotedByAttempt: pinned.attempt,
                  witnessRunId: null,
                  witnessAttempt: null,
                  witnessTrunc: null,
                  witnessCanonicalSeq: null,
                  promotedAtTrunc: s.truncationCount,
                },
              },
            };
          }
          return {
            ...s,
            providerDoneCurrent: true,
            sessions: { ...s.sessions, [engine]: stagedSession },
          };
        },
      },
      {
        name: "canonicalCommitImmediatePromote",
        guard: (s) =>
          s.phase === "running" && s.pinned !== null && s.providerDoneCurrent,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const engine = engineOfCanonical(pinned.canonicalTarget);
          const curSession = s.sessions[engine];
          const nextCanonicalSeq = s.canonicalSeq + 1;
          const witnessWm = watermarkFor(nextCanonicalSeq, s.truncationCount);
          const witness: RunCommitWitnessSnapshot = {
            threadId: pinned.threadId,
            runId: pinned.runId,
            attempt: pinned.attempt,
            canonicalTarget: pinned.canonicalTarget,
            configFingerprint: CONFIG_FP,
            externalSessionId:
              engine === "ext"
                ? (curSession?.candidateSessionId ??
                  curSession?.externalSessionId ??
                  `ext-${pinned.runId}`)
                : null,
            dshRevision:
              engine === "dsh"
                ? (curSession?.candidateDshRevision ??
                  curSession?.dshRevision ??
                  1)
                : null,
            watermark: witnessWm,
          };
          const completedPin: PinnedRunSnapshot = {
            ...pinned,
            state: "completed",
          };
          const decision = evaluateSessionPromotion({
            pinned: completedPin,
            session: curSession,
            witness,
            currentTruncationCount: s.truncationCount,
            incomingRunId: pinned.runId,
            incomingAttempt: pinned.attempt,
            expectedConfigFingerprint: CONFIG_FP,
            allowCompletedPin: true,
          });
          if (!decision.allowed) return s;

          const promoted: StoredSessionContinuity = {
            canonicalTarget: pinned.canonicalTarget,
            externalSessionId: decision.externalSessionId,
            dshRevision: decision.dshRevision,
            watermark: decision.promotedWatermark,
            configFingerprint: decision.configFingerprint,
            status: "ready",
            claimedByRunId: null,
            claimedByAttempt: null,
            candidateSessionId: null,
            candidateRunId: null,
            candidateAttempt: null,
            candidateDshRevision: null,
            rowVersion: (curSession?.rowVersion ?? 1) + 1,
          };
          return {
            ...s,
            canonicalSeq: nextCanonicalSeq,
            phase: "idle",
            activeThreadRunId: null,
            pinned: null,
            dispatchedTarget: null,
            dispatchedResumeWatermark: null,
            providerDoneCurrent: false,
            sessions: { ...s.sessions, [engine]: promoted },
            sessionProvenance: {
              ...s.sessionProvenance,
              [engine]: {
                promotedByRunId: pinned.runId,
                promotedByAttempt: pinned.attempt,
                witnessRunId: witness.runId,
                witnessAttempt: witness.attempt,
                witnessTrunc: witness.watermark.truncationCount,
                witnessCanonicalSeq: witness.watermark.messageCount,
                promotedAtTrunc: s.truncationCount,
              },
            },
            witness,
            pendingInput: null,
            pendingInputAdmissions: [],
          };
        },
      },
      {
        name: "canonicalCommitDeferPromote",
        guard: (s) =>
          s.phase === "running" &&
          s.pinned !== null &&
          s.providerDoneCurrent &&
          s.delayedPromote === null,
        apply: (s) => {
          const pinned = s.pinned as PinnedRunSnapshot;
          const engine = engineOfCanonical(pinned.canonicalTarget);
          const curSession = s.sessions[engine];
          const nextCanonicalSeq = s.canonicalSeq + 1;
          const witnessWm = watermarkFor(nextCanonicalSeq, s.truncationCount);
          const witness: RunCommitWitnessSnapshot = {
            threadId: pinned.threadId,
            runId: pinned.runId,
            attempt: pinned.attempt,
            canonicalTarget: pinned.canonicalTarget,
            configFingerprint: CONFIG_FP,
            externalSessionId:
              engine === "ext"
                ? (curSession?.candidateSessionId ??
                  curSession?.externalSessionId ??
                  `ext-${pinned.runId}`)
                : null,
            dshRevision:
              engine === "dsh"
                ? (curSession?.candidateDshRevision ??
                  curSession?.dshRevision ??
                  1)
                : null,
            watermark: witnessWm,
          };
          const pinnedCompleted: PinnedRunSnapshot = {
            ...pinned,
            state: "completed",
          };
          return {
            ...s,
            canonicalSeq: nextCanonicalSeq,
            phase: "idle",
            activeThreadRunId: null,
            pinned: null,
            dispatchedTarget: null,
            dispatchedResumeWatermark: null,
            providerDoneCurrent: false,
            witness,
            delayedPromote: {
              runId: pinned.runId,
              attempt: pinned.attempt,
              engine,
              pinnedCompleted,
            },
            pendingInput: null,
            pendingInputAdmissions: [],
          };
        },
      },
      {
        name: "reconcileDelayedPromote",
        guard: (s) => s.phase === "idle" && s.delayedPromote !== null,
        apply: (s) => {
          const dp = s.delayedPromote as DelayedPromoteWindow;
          const curSession = s.sessions[dp.engine];
          // 故障变异体：延迟提升时未读取最新线程截断代次，错误地拿见证时的旧截断代次调用守卫
          const truncationArg =
            fault === "ignore_truncation_on_delayed_promote" && s.witness
              ? s.witness.watermark.truncationCount
              : s.truncationCount;

          const decision = evaluateSessionPromotion({
            pinned: dp.pinnedCompleted,
            session: curSession,
            witness: s.witness,
            currentTruncationCount: truncationArg,
            incomingRunId: dp.runId,
            incomingAttempt: dp.attempt,
            expectedConfigFingerprint: CONFIG_FP,
            allowCompletedPin: true,
          });
          if (decision.allowed) {
            const promoted: StoredSessionContinuity = {
              canonicalTarget: dp.pinnedCompleted.canonicalTarget,
              externalSessionId: decision.externalSessionId,
              dshRevision: decision.dshRevision,
              watermark: decision.promotedWatermark,
              configFingerprint: decision.configFingerprint,
              status: "ready",
              claimedByRunId: null,
              claimedByAttempt: null,
              candidateSessionId: null,
              candidateRunId: null,
              candidateAttempt: null,
              candidateDshRevision: null,
              rowVersion: (curSession?.rowVersion ?? 1) + 1,
            };
            return {
              ...s,
              delayedPromote: null,
              sessions: { ...s.sessions, [dp.engine]: promoted },
              sessionProvenance: {
                ...s.sessionProvenance,
                [dp.engine]: {
                  promotedByRunId: dp.runId,
                  promotedByAttempt: dp.attempt,
                  witnessRunId: s.witness?.runId ?? null,
                  witnessAttempt: s.witness?.attempt ?? null,
                  witnessTrunc: s.witness?.watermark.truncationCount ?? null,
                  witnessCanonicalSeq:
                    s.witness?.watermark.messageCount ?? null,
                  promotedAtTrunc: s.truncationCount,
                },
              },
            };
          }
          const invalidated: StoredSessionContinuity | null = curSession
            ? {
                ...curSession,
                status: decision.shouldInvalidate
                  ? "invalidated"
                  : curSession.status,
                claimedByRunId: null,
                claimedByAttempt: null,
                candidateSessionId: null,
                candidateRunId: null,
                candidateAttempt: null,
                candidateDshRevision: null,
                rowVersion: (curSession.rowVersion ?? 1) + 1,
              }
            : null;
          return {
            ...s,
            delayedPromote: null,
            sessions: { ...s.sessions, [dp.engine]: invalidated },
            sessionProvenance: { ...s.sessionProvenance, [dp.engine]: null },
          };
        },
      },
      {
        name: "deliverLateStaleAttempt",
        guard: (s) => s.staleAttempt !== null,
        apply: (s) => {
          const stale = s.staleAttempt as StaleAttempt;
          const curSession = s.sessions[stale.engine];
          // 故障变异体：仅按 runId 校验忽略 attempt 与持久化见证，直接放行迟到的旧 attempt 提升会话
          const decision =
            fault === "accept_stale_attempt_promote" &&
            s.pinned &&
            s.pinned.runId === stale.runId &&
            curSession
              ? evaluateSessionPromotion({
                  pinned: { ...s.pinned, attempt: stale.attempt },
                  session: {
                    ...curSession,
                    status: "in_flight",
                    claimedByRunId: stale.runId,
                    claimedByAttempt: stale.attempt,
                    candidateRunId: stale.runId,
                    candidateAttempt: stale.attempt,
                  },
                  witness: {
                    threadId: "t1",
                    runId: stale.runId,
                    attempt: stale.attempt,
                    canonicalTarget: curSession.canonicalTarget,
                    configFingerprint: CONFIG_FP,
                    externalSessionId: curSession.externalSessionId,
                    dshRevision: curSession.dshRevision,
                    watermark: watermarkFor(s.canonicalSeq, s.truncationCount),
                  },
                  currentTruncationCount: s.truncationCount,
                  incomingRunId: stale.runId,
                  incomingAttempt: stale.attempt,
                  expectedConfigFingerprint: CONFIG_FP,
                  allowCompletedPin: true,
                })
              : evaluateSessionPromotion({
                  pinned: s.pinned,
                  session: curSession,
                  witness: s.witness,
                  currentTruncationCount: s.truncationCount,
                  incomingRunId: stale.runId,
                  incomingAttempt: stale.attempt,
                  expectedConfigFingerprint: CONFIG_FP,
                  allowCompletedPin: true,
                });

          if (!decision.allowed || !curSession) {
            return { ...s, staleAttempt: null };
          }
          // 若守卫误放行旧 attempt，真正把会话写为 ready 并如实记录真实 witness（非伪造），由独立不变量捕获！
          const promoted: StoredSessionContinuity = {
            ...curSession,
            status: "ready",
            externalSessionId: decision.externalSessionId,
            dshRevision: decision.dshRevision,
            watermark: decision.promotedWatermark,
            claimedByRunId: null,
            claimedByAttempt: null,
            candidateSessionId: null,
            candidateRunId: null,
            candidateAttempt: null,
            candidateDshRevision: null,
            rowVersion: (curSession.rowVersion ?? 1) + 1,
          };
          return {
            ...s,
            staleAttempt: null,
            sessions: { ...s.sessions, [stale.engine]: promoted },
            sessionProvenance: {
              ...s.sessionProvenance,
              [stale.engine]: {
                promotedByRunId: stale.runId,
                promotedByAttempt: stale.attempt,
                witnessRunId: s.witness?.runId ?? null,
                witnessAttempt: s.witness?.attempt ?? null,
                witnessTrunc: s.witness?.watermark.truncationCount ?? null,
                witnessCanonicalSeq: s.witness?.watermark.messageCount ?? null,
                promotedAtTrunc: s.truncationCount,
              },
            },
          };
        },
      },
      {
        name: "truncateHistory",
        guard: (s) =>
          s.phase === "idle" &&
          s.canonicalSeq > 0 &&
          s.truncationCount < MAX_TRUNCS &&
          (s.runsStarted < MAX_RUNS || s.delayedPromote !== null),
        apply: (s) => ({
          ...s,
          truncationCount: s.truncationCount + 1,
        }),
      },
    ],
    invariants: [
      {
        name: "executionTargetIsPinned",
        check: (s) =>
          s.pinned === null ||
          s.dispatchedTarget === null ||
          s.dispatchedTarget === s.pinned.canonicalTarget ||
          `固定目标为 ${s.pinned.canonicalTarget}，但实际派发了 ${s.dispatchedTarget}`,
      },
      {
        name: "resumedSessionMatchesCanonicalPrefix",
        check: (s) => {
          if (s.dispatchedResumeWatermark === null) return true;
          const expected = watermarkFor(s.canonicalSeq, s.truncationCount);
          const ok =
            s.dispatchedResumeWatermark.prefixSha256 ===
              expected.prefixSha256 &&
            s.dispatchedResumeWatermark.messageCount ===
              expected.messageCount &&
            s.dispatchedResumeWatermark.truncationCount ===
              expected.truncationCount;
          return (
            ok ||
            `续接会话水位 (${s.dispatchedResumeWatermark.messageCount}/t${s.dispatchedResumeWatermark.truncationCount}) 与当前 canonical (${expected.messageCount}/t${expected.truncationCount}) 不匹配`
          );
        },
      },
      {
        name: "onlyCurrentAttemptCanCommitOrPromote",
        check: (s) => {
          for (const eng of ["dsh", "ext"] as const) {
            const sess = s.sessions[eng];
            if (sess?.status !== "ready") continue;
            const prov = s.sessionProvenance[eng];
            if (!prov) {
              return `${eng} 会话进入 ready 但缺少提交来源记录`;
            }
            if (
              prov.witnessRunId === null ||
              prov.promotedByRunId !== prov.witnessRunId ||
              prov.promotedByAttempt !== prov.witnessAttempt
            ) {
              return `${eng} 会话由无匹配持久化见证的 (${prov.promotedByRunId}/${prov.promotedByAttempt}) 提升为 ready`;
            }
            if (prov.witnessTrunc !== prov.promotedAtTrunc) {
              return `${eng} 会话在截断代次 ${prov.promotedAtTrunc} 错误提升了旧代次 ${prov.witnessTrunc} 的提交见证`;
            }
            if (
              sess.watermark.truncationCount !== prov.witnessTrunc ||
              sess.watermark.messageCount !== prov.witnessCanonicalSeq
            ) {
              return `${eng} ready 会话水位与持久化提交见证不一致`;
            }
          }
          return true;
        },
      },
      {
        name: "sessionClaimRespectsLeaseAndVersion",
        check: (s) => {
          for (const eng of ["dsh", "ext"] as const) {
            const sess = s.sessions[eng];
            if (sess?.status !== "in_flight") continue;
            const isAwaitingDelayedPromote =
              s.delayedPromote !== null &&
              s.delayedPromote.engine === eng &&
              sess.claimedByRunId === s.delayedPromote.runId &&
              sess.claimedByAttempt === s.delayedPromote.attempt;
            if (isAwaitingDelayedPromote) continue;
            const matchesActiveLeaseAndPin =
              s.activeThreadRunId !== null &&
              sess.claimedByRunId === s.activeThreadRunId &&
              s.pinned !== null &&
              s.pinned.runId === sess.claimedByRunId &&
              s.pinned.attempt === sess.claimedByAttempt;
            if (!matchesActiveLeaseAndPin) {
              return `${eng} in_flight 会话占用 (${sess.claimedByRunId}/${sess.claimedByAttempt}) 与线程租约 (${s.activeThreadRunId}) 或绑定 (${s.pinned?.runId}/${s.pinned?.attempt}) 不一致`;
            }
          }
          return true;
        },
      },
      {
        name: "pendingInputIsBoundAndConsumedOnce",
        check: (s) => {
          if (s.pendingInputAdmissions.length > 1) {
            return `追问/审批请求被重复消费（count=${s.pendingInputAdmissions.length}）`;
          }
          for (const entry of s.pendingInputAdmissions) {
            if (
              entry.actor !== "owner" ||
              entry.runPhase !== "awaiting_input" ||
              entry.requestId !== s.pendingInput?.requestId
            ) {
              return `追问/审批被越权、跨请求或在非 awaiting_input 阶段放行（${entry.actor}/${entry.runPhase}/${entry.requestId}）`;
            }
          }
          return true;
        },
      },
    ],
  };
}

// ── 模型 2：子代理防循环、最严祖先深度上限与父 Stop 级联取消 ──

type SubagentFault =
  | "none"
  | "allow_cycle"
  | "use_max_instead_of_min_depth"
  | "skip_cascade_stop";

type SubagentNode = {
  id: string;
  target: CanonicalTargetId;
  depth: number;
  ancestors: readonly CanonicalTargetId[];
  maxDepthCap: number;
  status: "active" | "done" | "cancelled";
};

type SubagentState = {
  rootTarget: CanonicalTargetId;
  rootMaxDepth: number;
  parentStopped: boolean;
  nodes: readonly SubagentNode[];
};

const SUBAGENT_TARGETS: readonly CanonicalTargetId[] = [
  "native:dsh",
  "instance:codex_1",
  "instance:claude_1",
];

function buildSubagentDelegationModel(
  fault: SubagentFault,
): StateModel<SubagentState> {
  const MAX_NODES = 3;
  const isDone = (s: Readonly<SubagentState>) =>
    s.parentStopped ||
    (s.nodes.length >= MAX_NODES &&
      s.nodes.every((n) => n.status !== "active"));

  const spawnChild = (
    s: Readonly<SubagentState>,
    parentIndex: number | null,
    target: CanonicalTargetId,
    childMaxDepthCap: number,
  ): SubagentState => {
    const parent = parentIndex === null ? null : (s.nodes[parentIndex] ?? null);
    const parentDepth = parent ? parent.depth : 0;
    const parentAncestors = parent ? parent.ancestors : [s.rootTarget];
    const ancestorCaps = parent
      ? [s.rootMaxDepth, parent.maxDepthCap]
      : [s.rootMaxDepth];

    if (fault === "allow_cycle") {
      // 故障变异体：忽略祖先环检测
      const effectiveMax = Math.min(...ancestorCaps);
      if (parentDepth + 1 > effectiveMax) return s;
      return {
        ...s,
        nodes: [
          ...s.nodes,
          {
            id: `n${s.nodes.length + 1}`,
            target,
            depth: parentDepth + 1,
            ancestors: [...parentAncestors, target],
            maxDepthCap: childMaxDepthCap,
            status: "active",
          },
        ],
      };
    }

    if (fault === "use_max_instead_of_min_depth") {
      // 故障变异体：对祖先深度上限误取最大值而非最严交集最小值
      if (parentAncestors.includes(target)) return s;
      const looseCap = Math.max(...ancestorCaps);
      if (parentDepth + 1 > looseCap) return s;
      return {
        ...s,
        nodes: [
          ...s.nodes,
          {
            id: `n${s.nodes.length + 1}`,
            target,
            depth: parentDepth + 1,
            ancestors: [...parentAncestors, target],
            maxDepthCap: childMaxDepthCap,
            status: "active",
          },
        ],
      };
    }

    const verdict = decideSubagentDelegation({
      parentDepth,
      parentAncestors,
      targetCanonicalId: target,
      allowNestedSubagents: true,
      ancestorMaxDepths: ancestorCaps,
      capacityAvailable: true,
    });
    if (!verdict.allowed) return s;
    return {
      ...s,
      nodes: [
        ...s.nodes,
        {
          id: `n${s.nodes.length + 1}`,
          target,
          depth: verdict.childDepth,
          ancestors: verdict.childAncestors,
          maxDepthCap: childMaxDepthCap,
          status: "active",
        },
      ],
    };
  };

  return {
    name: `subagent-delegation(${fault})`,
    initial: (): SubagentState => ({
      rootTarget: "native:dsh",
      rootMaxDepth: 2,
      parentStopped: false,
      nodes: [],
    }),
    canonicalize: (s) =>
      `${s.parentStopped ? "S" : "R"}|${s.nodes
        .map((n) => `${n.target}@${n.depth}:${n.maxDepthCap}:${n.status[0]}`)
        .join(",")}`,
    isTerminal: isDone,
    transitions: [
      {
        name: "rootDelegateSelfDsh",
        guard: (s) => !s.parentStopped && s.nodes.length < MAX_NODES,
        apply: (s) => spawnChild(s, null, "native:dsh", 2),
      },
      {
        name: "rootDelegateCodexCap1",
        guard: (s) => !s.parentStopped && s.nodes.length < MAX_NODES,
        apply: (s) => spawnChild(s, null, "instance:codex_1", 1),
      },
      {
        name: "nestedDelegateBackToDsh",
        guard: (s) =>
          !s.parentStopped &&
          s.nodes.length < MAX_NODES &&
          s.nodes.some((n) => n.status === "active"),
        apply: (s) => {
          const idx = s.nodes.findIndex((n) => n.status === "active");
          return idx >= 0 ? spawnChild(s, idx, "native:dsh", 2) : s;
        },
      },
      {
        name: "nestedDelegateClaude",
        guard: (s) =>
          !s.parentStopped &&
          s.nodes.length < MAX_NODES &&
          s.nodes.some((n) => n.status === "active"),
        apply: (s) => {
          const idx = s.nodes.findIndex((n) => n.status === "active");
          return idx >= 0 ? spawnChild(s, idx, "instance:claude_1", 2) : s;
        },
      },
      {
        name: "completeActiveChild",
        guard: (s) =>
          !s.parentStopped && s.nodes.some((n) => n.status === "active"),
        apply: (s) => {
          const idx = s.nodes.findIndex((n) => n.status === "active");
          if (idx < 0) return s;
          return {
            ...s,
            nodes: s.nodes.map((n, i) =>
              i === idx ? { ...n, status: "done" } : n,
            ),
          };
        },
      },
      {
        name: "parentStop",
        guard: (s) => !s.parentStopped && s.nodes.length > 0,
        apply: (s) => {
          if (fault === "skip_cascade_stop") {
            return { ...s, parentStopped: true };
          }
          return {
            ...s,
            parentStopped: true,
            nodes: s.nodes.map((n) =>
              n.status === "active" ? { ...n, status: "cancelled" } : n,
            ),
          };
        },
      },
    ],
    invariants: [
      {
        name: "noCanonicalTargetCycle",
        check: (s) => {
          for (const node of s.nodes) {
            if (new Set(node.ancestors).size !== node.ancestors.length) {
              return `检测到祖先循环链：${node.ancestors.join(" -> ")}`;
            }
          }
          return true;
        },
      },
      {
        name: "depthBoundedByStrictestAncestor",
        check: (s) => {
          for (const node of s.nodes) {
            if (node.depth < 1) return `子代理深度非法：${node.depth}`;
            if (node.depth > s.rootMaxDepth) {
              return `子代理深度 ${node.depth} 超出根上限 ${s.rootMaxDepth}`;
            }
            if (node.depth > 1) {
              const parentNode = s.nodes.find(
                (p) => p.depth === node.depth - 1,
              );
              if (parentNode && node.depth > parentNode.maxDepthCap) {
                return `子代理深度 ${node.depth} 超出父节点最严上限 ${parentNode.maxDepthCap}`;
              }
            }
          }
          return true;
        },
      },
      {
        name: "parentStopCascadesToActiveChildren",
        check: (s) =>
          !s.parentStopped ||
          s.nodes.every((n) => n.status !== "active") ||
          "父回合已停止，但仍有子代理保持 active 状态",
      },
    ],
  };
}

describe("formal verification: agent core switching, pinning, claim CAS & witness promotion (BFS)", () => {
  test("clean core-switching model satisfies all 5 invariants with zero dead transitions", () => {
    const result = assertModelHolds(buildCoreSwitchingModel("none"), {
      maxStates: 40_000,
    });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(50);
    expect(result.deadTransitions).toEqual([]);
  });

  test("mutant kill 1: recomputing target on recovery violates executionTargetIsPinned", () => {
    const res = exploreModel(
      buildCoreSwitchingModel("recompute_target_on_recover"),
      { maxStates: 40_000 },
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe("executionTargetIsPinned");
  });

  test("mutant kill 2: ignoring canonical watermark on resume violates resumedSessionMatchesCanonicalPrefix", () => {
    const res = exploreModel(
      buildCoreSwitchingModel("ignore_watermark_on_resume"),
      { maxStates: 40_000 },
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "resumedSessionMatchesCanonicalPrefix",
    );
  });

  test("mutant kill 3: accepting stale attempt violates onlyCurrentAttemptCanCommitOrPromote", () => {
    const res = exploreModel(
      buildCoreSwitchingModel("accept_stale_attempt_promote"),
      { maxStates: 40_000 },
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "onlyCurrentAttemptCanCommitOrPromote",
    );
  });

  test("mutant kill 4: promoting delayed candidate after mid-window truncation violates onlyCurrentAttemptCanCommitOrPromote", () => {
    const res = exploreModel(
      buildCoreSwitchingModel("ignore_truncation_on_delayed_promote"),
      { maxStates: 40_000 },
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "onlyCurrentAttemptCanCommitOrPromote",
    );
  });

  test("mutant kill 5: bypassing lease & rowVersion CAS violates sessionClaimRespectsLeaseAndVersion", () => {
    const res = exploreModel(
      buildCoreSwitchingModel("bypass_session_claim_guard"),
      { maxStates: 40_000 },
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "sessionClaimRespectsLeaseAndVersion",
    );
  });

  test("mutant kill 6: skipping CAS on needs_input violates pendingInputIsBoundAndConsumedOnce", () => {
    const res = exploreModel(
      buildCoreSwitchingModel("skip_pending_input_cas"),
      { maxStates: 40_000 },
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "pendingInputIsBoundAndConsumedOnce",
    );
  });
});

describe("formal verification: subagent anti-cycle, depth intersection & cascading stop (BFS)", () => {
  test("clean subagent model satisfies all 3 invariants with zero dead transitions", () => {
    const result = assertModelHolds(buildSubagentDelegationModel("none"), {
      maxStates: 10_000,
    });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(5);
    expect(result.deadTransitions).toEqual([]);
  });

  test("mutant kill 7: omitting cycle guard violates noCanonicalTargetCycle", () => {
    const res = exploreModel(buildSubagentDelegationModel("allow_cycle"));
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe("noCanonicalTargetCycle");
  });

  test("mutant kill 8: loosening ancestor depth cap violates depthBoundedByStrictestAncestor", () => {
    const res = exploreModel(
      buildSubagentDelegationModel("use_max_instead_of_min_depth"),
    );
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "depthBoundedByStrictestAncestor",
    );
  });

  test("mutant kill 9: skipping child cancellation on parent stop violates parentStopCascadesToActiveChildren", () => {
    const res = exploreModel(buildSubagentDelegationModel("skip_cascade_stop"));
    expect(res.ok).toBe(false);
    expect(res.counterexample?.failedInvariant).toBe(
      "parentStopCascadesToActiveChildren",
    );
  });
});

describe("property testing: fast-check equivalence against independent reference model (numRuns >= 350)", () => {
  type Action =
    | { type: "changeSelection"; engine: EngineId }
    | { type: "admit" }
    | { type: "staleClaim"; nullLease: boolean }
    | { type: "requestInput" }
    | { type: "answer"; actor: "owner" | "other"; wrongRequest: boolean }
    | { type: "recover" }
    | { type: "stop" }
    | { type: "providerDone" }
    | { type: "canonicalCommit"; deferPromote: boolean }
    | { type: "reconcileDelayed" }
    | { type: "deliverLate" }
    | { type: "truncate" }
    | {
        type: "delegate";
        target: CanonicalTargetId;
        parentDepth: number;
        allowNested: boolean;
        caps: number[];
        capacity: boolean;
      };

  const actionArb: fc.Arbitrary<Action> = fc.oneof(
    fc.record({
      type: fc.constant("changeSelection" as const),
      engine: fc.constantFrom<EngineId>("dsh", "ext"),
    }),
    fc.constant({ type: "admit" as const }),
    fc.record({
      type: fc.constant("staleClaim" as const),
      nullLease: fc.boolean(),
    }),
    fc.constant({ type: "requestInput" as const }),
    fc.record({
      type: fc.constant("answer" as const),
      actor: fc.constantFrom<"owner" | "other">("owner", "other"),
      wrongRequest: fc.boolean(),
    }),
    fc.constant({ type: "recover" as const }),
    fc.constant({ type: "stop" as const }),
    fc.constant({ type: "providerDone" as const }),
    fc.record({
      type: fc.constant("canonicalCommit" as const),
      deferPromote: fc.boolean(),
    }),
    fc.constant({ type: "reconcileDelayed" as const }),
    fc.constant({ type: "deliverLate" as const }),
    fc.constant({ type: "truncate" as const }),
    fc.record({
      type: fc.constant("delegate" as const),
      target: fc.constantFrom<CanonicalTargetId>(...SUBAGENT_TARGETS),
      parentDepth: fc.integer({ min: 0, max: 3 }),
      allowNested: fc.boolean(),
      caps: fc.array(fc.integer({ min: 1, max: 4 }), {
        minLength: 1,
        maxLength: 3,
      }),
      capacity: fc.boolean(),
    }),
  );

  test("production core-switching-state guards match reference model across 350 random action traces", () => {
    fc.assert(
      fc.property(
        fc.array(actionArb, { minLength: 1, maxLength: 40 }),
        (actions) => {
          let selected: EngineId = "dsh";
          let canonicalSeq = 0;
          let truncCount = 0;
          let runSeq = 0;
          let activeThreadRunId: string | null = null;
          let pinned: PinnedRunSnapshot | null = null;
          let providerDone = false;
          let pending: PendingInputRecord | null = null;
          let stale: StaleAttempt | null = null;
          let staleClaimer: StaleClaimer | null = null;
          let witness: RunCommitWitnessSnapshot | null = null;
          let delayed: DelayedPromoteWindow | null = null;
          const sessions: Record<EngineId, StoredSessionContinuity | null> = {
            dsh: null,
            ext: null,
          };

          let refPinnedTarget: CanonicalTargetId | null = null;
          let refPinnedAttempt = 0;
          const refReadyWatermarks: Record<
            EngineId,
            { seq: number; trunc: number; dshRev: number } | null
          > = { dsh: null, ext: null };
          let refDelayedWitness: {
            engine: EngineId;
            seq: number;
            trunc: number;
            dshRev: number;
          } | null = null;
          let refPendingConsumed = false;
          let refPendingId: string | null = null;

          for (const act of actions) {
            if (act.type === "changeSelection") {
              selected = act.engine;
              continue;
            }
            if (act.type === "admit") {
              if (pinned !== null || delayed !== null) continue;
              const resolved = resolveEffectiveCoreTarget({
                userBotOverride: toConcreteTarget(selected),
                botPortableDefault: null,
                userPersonalDefault: null,
                deploymentDefault: "dsh",
                bootDefault: "dsh",
              });
              const expectedCanonical = toCanonical(selected);
              expect(resolved.canonicalId).toBe(expectedCanonical);

              const eng = engineOfCanonical(resolved.canonicalId);
              const wm = watermarkFor(canonicalSeq, truncCount);
              const stored = sessions[eng];
              const expectedRowVersion = stored
                ? (stored.rowVersion ?? 1)
                : null;
              const decision = decideSessionReuseOrFresh({
                target: resolved.canonicalId,
                stored,
                currentWatermark: wm,
                currentConfigFingerprint: CONFIG_FP,
              });

              const refReady = refReadyWatermarks[eng];
              const refCanResume =
                refReady !== null &&
                refReady.seq === canonicalSeq &&
                refReady.trunc === truncCount;
              expect(decision.action === "resume").toBe(refCanResume);

              runSeq += 1;
              const runId = `run_${runSeq}`;
              activeThreadRunId = runId;
              pinned = {
                runId,
                threadId: "t1",
                ownerUserId: "owner",
                botId: "bot1",
                canonicalTarget: resolved.canonicalId,
                configFingerprint: CONFIG_FP,
                attempt: 1,
                state: "running",
              };
              const claimVerdict = validateSessionClaimTransition({
                activeThreadRunId,
                requireThreadLease: true,
                pinned,
                stored,
                expectedRowVersion,
                incomingRunId: runId,
                incomingAttempt: 1,
              });
              expect(claimVerdict.allowed).toBe(true);
              if (!claimVerdict.allowed) continue;

              if (runSeq > 1) {
                staleClaimer = {
                  runId: `run_${runSeq - 1}`,
                  attempt: 1,
                  engine: eng,
                  expectedRowVersion,
                };
              }

              refPinnedTarget = expectedCanonical;
              refPinnedAttempt = 1;
              providerDone = false;
              pending = null;
              refPendingId = null;
              refPendingConsumed = false;

              if (decision.action === "resume") {
                sessions[eng] = {
                  canonicalTarget: resolved.canonicalId,
                  externalSessionId: decision.externalSessionId,
                  dshRevision: decision.dshRevision,
                  watermark: wm,
                  configFingerprint: CONFIG_FP,
                  status: "in_flight",
                  claimedByRunId: runId,
                  claimedByAttempt: 1,
                  candidateSessionId: null,
                  candidateRunId: null,
                  candidateAttempt: null,
                  candidateDshRevision: null,
                  rowVersion: claimVerdict.nextRowVersion,
                };
              } else {
                const nextRev =
                  eng === "dsh"
                    ? Math.max(sessions.dsh?.dshRevision ?? 0, truncCount) + 1
                    : null;
                expect(decision.nextDshRevision).toBe(nextRev);
                sessions[eng] = {
                  canonicalTarget: resolved.canonicalId,
                  externalSessionId: eng === "ext" ? `s_${runSeq}` : null,
                  dshRevision: nextRev,
                  watermark: wm,
                  configFingerprint: CONFIG_FP,
                  status: "in_flight",
                  claimedByRunId: runId,
                  claimedByAttempt: 1,
                  candidateSessionId: null,
                  candidateRunId: null,
                  candidateAttempt: null,
                  candidateDshRevision: null,
                  rowVersion: claimVerdict.nextRowVersion,
                };
              }
              refReadyWatermarks[eng] = null;
              continue;
            }
            if (act.type === "staleClaim") {
              if (!staleClaimer) continue;
              const verdict = validateSessionClaimTransition({
                activeThreadRunId: act.nullLease ? null : activeThreadRunId,
                requireThreadLease: true,
                pinned,
                stored: sessions[staleClaimer.engine],
                expectedRowVersion: staleClaimer.expectedRowVersion,
                incomingRunId: staleClaimer.runId,
                incomingAttempt: staleClaimer.attempt,
              });
              expect(verdict.allowed).toBe(false);
              staleClaimer = null;
              continue;
            }
            if (act.type === "requestInput") {
              if (pinned?.state !== "running" || providerDone || pending) {
                continue;
              }
              pinned = { ...pinned, state: "awaiting_input" };
              const reqId = `req_${pinned.runId}_${pinned.attempt}`;
              pending = {
                runId: pinned.runId,
                attempt: pinned.attempt,
                requestId: reqId,
                ownerUserId: "owner",
                expiresAtMs: 1000,
                consumed: false,
              };
              refPendingId = reqId;
              refPendingConsumed = false;
              continue;
            }
            if (act.type === "answer") {
              if (!pinned || !pending) continue;
              const reqId = act.wrongRequest
                ? `${pending.requestId}_wrong`
                : pending.requestId;
              const verdict = validatePendingInputAnswer({
                runPhase: pinned.state,
                pending,
                incomingRunId: pinned.runId,
                incomingAttempt: pinned.attempt,
                incomingRequestId: reqId,
                actorUserId: act.actor,
                nowMs: 500,
              });
              const refAllowed =
                pinned.state === "awaiting_input" &&
                !refPendingConsumed &&
                act.actor === "owner" &&
                reqId === refPendingId;
              expect(verdict.allowed).toBe(refAllowed);
              if (verdict.allowed) {
                pending = { ...pending, consumed: true };
                refPendingConsumed = true;
                pinned = { ...pinned, state: "running" };
              }
              continue;
            }
            if (act.type === "recover") {
              if (
                !pinned ||
                (pinned.state !== "running" &&
                  pinned.state !== "awaiting_input") ||
                providerDone
              ) {
                continue;
              }
              const eng = engineOfCanonical(pinned.canonicalTarget);
              const prevSession = sessions[eng];
              const prevVersion = prevSession
                ? (prevSession.rowVersion ?? 1)
                : null;
              stale = {
                runId: pinned.runId,
                attempt: pinned.attempt,
                engine: eng,
              };
              staleClaimer = {
                runId: pinned.runId,
                attempt: pinned.attempt,
                engine: eng,
                expectedRowVersion: prevVersion,
              };
              pinned = {
                ...pinned,
                attempt: pinned.attempt + 1,
                state: "running",
              };
              const claimVerdict = validateSessionClaimTransition({
                activeThreadRunId,
                requireThreadLease: true,
                pinned,
                stored: prevSession,
                expectedRowVersion: prevVersion,
                incomingRunId: pinned.runId,
                incomingAttempt: pinned.attempt,
              });
              expect(claimVerdict.allowed).toBe(true);
              if (prevSession && claimVerdict.allowed) {
                sessions[eng] = {
                  ...prevSession,
                  status: "in_flight",
                  claimedByRunId: pinned.runId,
                  claimedByAttempt: pinned.attempt,
                  candidateSessionId: null,
                  candidateRunId: null,
                  candidateAttempt: null,
                  candidateDshRevision: null,
                  rowVersion: claimVerdict.nextRowVersion,
                };
              }
              refPinnedAttempt += 1;
              expect(pinned.canonicalTarget).toBe(refPinnedTarget);
              expect(pinned.attempt).toBe(refPinnedAttempt);
              pending = null;
              refPendingId = null;
              refPendingConsumed = false;
              continue;
            }
            if (act.type === "stop") {
              if (!pinned) continue;
              const eng = engineOfCanonical(pinned.canonicalTarget);
              if (pending && !pending.consumed) {
                const blocked = validatePendingInputAnswer({
                  runPhase: "stopping",
                  pending,
                  incomingRunId: pinned.runId,
                  incomingAttempt: pinned.attempt,
                  incomingRequestId: pending.requestId,
                  actorUserId: "owner",
                  nowMs: 500,
                });
                expect(blocked.allowed).toBe(false);
              }
              stale = {
                runId: pinned.runId,
                attempt: pinned.attempt,
                engine: eng,
              };
              const prev = sessions[eng];
              if (prev) {
                sessions[eng] = {
                  ...prev,
                  status: "invalidated",
                  claimedByRunId: null,
                  claimedByAttempt: null,
                  candidateSessionId: null,
                  candidateRunId: null,
                  candidateAttempt: null,
                  candidateDshRevision: null,
                  rowVersion: (prev.rowVersion ?? 1) + 1,
                };
              }
              refReadyWatermarks[eng] = null;
              activeThreadRunId = null;
              pinned = null;
              refPinnedTarget = null;
              refPinnedAttempt = 0;
              providerDone = false;
              pending = null;
              refPendingId = null;
              continue;
            }
            if (act.type === "providerDone") {
              if (pinned?.state !== "running" || providerDone) continue;
              const eng = engineOfCanonical(pinned.canonicalTarget);
              const cur = sessions[eng];
              if (cur) {
                sessions[eng] = {
                  ...cur,
                  candidateSessionId:
                    eng === "ext" ? (cur.externalSessionId ?? "s") : null,
                  candidateDshRevision:
                    eng === "dsh" ? (cur.dshRevision ?? 1) : null,
                  candidateRunId: pinned.runId,
                  candidateAttempt: pinned.attempt,
                  rowVersion: (cur.rowVersion ?? 1) + 1,
                };
              }
              const pre = evaluateSessionPromotion({
                pinned,
                session: sessions[eng],
                witness: null,
                currentTruncationCount: truncCount,
                incomingRunId: pinned.runId,
                incomingAttempt: pinned.attempt,
                expectedConfigFingerprint: CONFIG_FP,
              });
              expect(pre.allowed).toBe(false);
              providerDone = true;
              continue;
            }
            if (act.type === "canonicalCommit") {
              if (pinned?.state !== "running" || !providerDone) continue;
              const eng = engineOfCanonical(pinned.canonicalTarget);
              canonicalSeq += 1;
              const cur = sessions[eng];
              const rev = eng === "dsh" ? (cur?.dshRevision ?? 1) : 0;
              const nextWitness: RunCommitWitnessSnapshot = {
                threadId: pinned.threadId,
                runId: pinned.runId,
                attempt: pinned.attempt,
                canonicalTarget: pinned.canonicalTarget,
                configFingerprint: CONFIG_FP,
                externalSessionId:
                  eng === "ext"
                    ? (cur?.candidateSessionId ?? cur?.externalSessionId ?? "s")
                    : null,
                dshRevision: eng === "dsh" ? rev : null,
                watermark: watermarkFor(canonicalSeq, truncCount),
              };
              witness = nextWitness;
              const completedPin: PinnedRunSnapshot = {
                ...pinned,
                state: "completed",
              };

              if (act.deferPromote) {
                delayed = {
                  runId: pinned.runId,
                  attempt: pinned.attempt,
                  engine: eng,
                  pinnedCompleted: completedPin,
                };
                refDelayedWitness = {
                  engine: eng,
                  seq: canonicalSeq,
                  trunc: truncCount,
                  dshRev: rev,
                };
              } else {
                const ok = evaluateSessionPromotion({
                  pinned: completedPin,
                  session: cur,
                  witness: nextWitness,
                  currentTruncationCount: truncCount,
                  incomingRunId: pinned.runId,
                  incomingAttempt: pinned.attempt,
                  expectedConfigFingerprint: CONFIG_FP,
                  allowCompletedPin: true,
                });
                expect(ok.allowed).toBe(true);
                if (ok.allowed) {
                  sessions[eng] = {
                    canonicalTarget: pinned.canonicalTarget,
                    externalSessionId: ok.externalSessionId,
                    dshRevision: ok.dshRevision,
                    watermark: ok.promotedWatermark,
                    configFingerprint: ok.configFingerprint,
                    status: "ready",
                    claimedByRunId: null,
                    claimedByAttempt: null,
                    candidateSessionId: null,
                    candidateRunId: null,
                    candidateAttempt: null,
                    candidateDshRevision: null,
                    rowVersion: (cur?.rowVersion ?? 1) + 1,
                  };
                  refReadyWatermarks[eng] = {
                    seq: canonicalSeq,
                    trunc: truncCount,
                    dshRev: rev,
                  };
                }
              }
              activeThreadRunId = null;
              pinned = null;
              refPinnedTarget = null;
              refPinnedAttempt = 0;
              providerDone = false;
              pending = null;
              refPendingId = null;
              continue;
            }
            if (act.type === "reconcileDelayed") {
              if (!delayed || !refDelayedWitness) continue;
              const cur = sessions[delayed.engine];
              const decision = evaluateSessionPromotion({
                pinned: delayed.pinnedCompleted,
                session: cur,
                witness,
                currentTruncationCount: truncCount,
                incomingRunId: delayed.runId,
                incomingAttempt: delayed.attempt,
                expectedConfigFingerprint: CONFIG_FP,
                allowCompletedPin: true,
              });
              const refShouldPromote = refDelayedWitness.trunc === truncCount;
              expect(decision.allowed).toBe(refShouldPromote);
              if (decision.allowed) {
                sessions[delayed.engine] = {
                  canonicalTarget: delayed.pinnedCompleted.canonicalTarget,
                  externalSessionId: decision.externalSessionId,
                  dshRevision: decision.dshRevision,
                  watermark: decision.promotedWatermark,
                  configFingerprint: decision.configFingerprint,
                  status: "ready",
                  claimedByRunId: null,
                  claimedByAttempt: null,
                  candidateSessionId: null,
                  candidateRunId: null,
                  candidateAttempt: null,
                  candidateDshRevision: null,
                  rowVersion: (cur?.rowVersion ?? 1) + 1,
                };
                refReadyWatermarks[delayed.engine] = {
                  seq: refDelayedWitness.seq,
                  trunc: refDelayedWitness.trunc,
                  dshRev: refDelayedWitness.dshRev,
                };
              } else if (cur) {
                expect(decision.shouldInvalidate).toBe(true);
                sessions[delayed.engine] = {
                  ...cur,
                  status: "invalidated",
                  claimedByRunId: null,
                  claimedByAttempt: null,
                  candidateSessionId: null,
                  candidateRunId: null,
                  candidateAttempt: null,
                  candidateDshRevision: null,
                  rowVersion: (cur.rowVersion ?? 1) + 1,
                };
                refReadyWatermarks[delayed.engine] = null;
              }
              delayed = null;
              refDelayedWitness = null;
              continue;
            }
            if (act.type === "deliverLate") {
              if (!stale) continue;
              const lateVerdict = evaluateSessionPromotion({
                pinned,
                session: sessions[stale.engine],
                witness,
                currentTruncationCount: truncCount,
                incomingRunId: stale.runId,
                incomingAttempt: stale.attempt,
                expectedConfigFingerprint: CONFIG_FP,
                allowCompletedPin: true,
              });
              expect(lateVerdict.allowed).toBe(false);
              stale = null;
              continue;
            }
            if (act.type === "truncate") {
              if (pinned !== null || canonicalSeq === 0) continue;
              truncCount += 1;
              continue;
            }
            if (act.type === "delegate") {
              const ancestors: CanonicalTargetId[] =
                act.parentDepth === 0
                  ? ["native:dsh"]
                  : act.parentDepth === 1
                    ? ["native:dsh", "instance:codex_1"]
                    : ["native:dsh", "instance:codex_1", "instance:claude_1"];
              const verdict = decideSubagentDelegation({
                parentDepth: act.parentDepth,
                parentAncestors: ancestors,
                targetCanonicalId: act.target,
                allowNestedSubagents: act.allowNested,
                ancestorMaxDepths: act.caps,
                capacityAvailable: act.capacity,
              });
              const minCap = Math.min(...act.caps);
              const refAllowed =
                !ancestors.includes(act.target) &&
                (act.parentDepth === 0 || act.allowNested) &&
                act.parentDepth + 1 <= minCap &&
                act.capacity;
              expect(verdict.allowed).toBe(refAllowed);
              if (verdict.allowed) {
                expect(verdict.childDepth).toBe(act.parentDepth + 1);
                expect(verdict.effectiveMaxDepth).toBe(minCap);
                expect(new Set(verdict.childAncestors).size).toBe(
                  verdict.childAncestors.length,
                );
              }
            }
          }

          // fail-closed 辅助校验：不可用核心绝不静默返回 ok
          const denied = evaluateCoreAdmissionError({
            ready: false,
            code: "core_dsh_unavailable",
            message: "DSH 不可用",
          });
          expect(denied.ok).toBe(false);
        },
      ),
      { numRuns: 350 },
    );
  });
});
