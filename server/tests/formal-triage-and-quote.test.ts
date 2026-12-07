import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  exploreModel,
  type StateModel,
} from "../../shared/verification/model-checker";

/**
 * 对应 `server/src/conversations/mid-turn-triage.ts`、`server/src/thread-inbox.ts`、
 * `server/src/workers/service.ts`、`server/src/local-conversations.ts` 与
 * `server/src/conversations/tool-gateway.ts` 的真实提交边界形式化状态机。
 *
 * 按真实提交边界拆分独立原子步：
 * 1. 「入队/抢占 inbox」与「创建 worker」分离，引入并发重复提交（`duplicateSubmitAutoParallel`）；
 * 2. 「取消旧 worker（含延迟、已完成、取消抛错）」与「发布主回合可认领 queued」分离；
 * 3. 「worker 完成写入父收件箱（可多条积压）」与「父回合批量/逐条回流标注来源」分离；
 * 4. 直插消息入队即落盘正式线程历史，验证刷新/快照不丢失。
 *
 * 强制验证四条核心不变量（及无死锁活性）：
 * 1. `noOrphanToolUseDuringWriteBlock`：写工具或审批阻塞期内绝不强切遗留孤儿 `tool_use`；
 * 2. `noDuplicateOriginConsumption`：任意直插消息绝不同时存在双活 worker 或被主回合与 worker 双消费；
 * 3. `deterministicOriginQuoteBinding`：单条或批量回流汇报的 `replyToMessageId` 恒等于其独立 `deliveryId` 对应的 `originMessageId`；
 * 4. `formalTranscriptPreservesAllSentMessages`：已受理直插（含自动派生）恒保留在正式线程历史中。
 */

type MsgId = "u1" | "u2";
type Phase = "idle" | "model_streaming" | "write_tool" | "waiting_approval";
type MsgState =
  | "not_sent"
  | "queued_for_main"
  | "delegated_pending_worker"
  | "delegated_to_worker"
  | "consumed_by_main"
  | "reported_by_worker";

interface WorkerSlot {
  workerId: string;
  originMessageId: MsgId;
  status: "running" | "cancelling" | "done" | "cancelled";
}

interface PendingDelivery {
  deliveryId: string;
  workerId: string;
  originMessageId: MsgId;
}

interface ReportRecord {
  deliveryId: string;
  workerId: string;
  expectedOrigin: MsgId;
  replyToMessageId: MsgId;
}

interface TriageQuoteState {
  phase: Phase;
  /** 当前活跃未闭合的写工具调用 ID（非 null 时严禁 STEER_CUT 粗暴截断）。 */
  openWriteToolCallId: string | null;
  /** 历史上被违规截断遗留的孤儿 tool_use 计数（健康模型恒为 0）。 */
  orphanToolUseCount: number;
  /** 主线程记录的最近一条用户消息 ID（用于构造变异体 3：误用全局最新消息）。 */
  latestUserMessageId: MsgId | null;
  /** 已正式持久化到线程历史的用户消息集合（直插受理即落盘，不因 delegated 丢失）。 */
  persistedTranscriptIds: readonly MsgId[];
  msgStatus: Record<MsgId, MsgState>;
  mainConsumedIds: readonly MsgId[];
  workerFinishedIds: readonly MsgId[];
  workers: readonly WorkerSlot[];
  /** 父回合忙时积压在收件箱中的多条已完成 worker 回流（按独立 deliveryId 标识）。 */
  pendingDeliveries: readonly PendingDelivery[];
  reports: readonly ReportRecord[];
  overrideCount: number;
  dupSubmitCount: number;
  cancelFailCount: number;
}

interface TriageFaults {
  /** 变异体 1：写工具阻塞期违规直接 STEER_CUT 切断会话，遗留孤儿未闭合 tool_use。 */
  allowSteerCutDuringWriteTool?: boolean;
  /** 变异体 2：旁路派生后台任务或 switch_to_parallel 时未将 inbox 原子置为 delegated，导致双消费。 */
  delegateWithoutAtomicClaim?: boolean;
  /** 变异体 3：并行后台任务乱序完成汇报时，未读 worker.origin_message_id，误绑最新消息。 */
  reportBindsLatestInsteadOfOrigin?: boolean;
  /** 变异体 4：并发重复提交丢弃 enqueue() 返回值且无 dispatch_key 幂等键，启动第二个 worker。 */
  duplicateSubmitWithoutDispatchKey?: boolean;
  /** 变异体 5：switch_to_revision 先把 inbox 置 queued 再取消 worker 或吞掉取消失败/已完成错误。 */
  reclaimBeforeWorkerCancelOrSwallowError?: boolean;
  /** 变异体 6：多条 worker 结果批量回流时共享单一 activeDeliveryOrigin（最后一条覆盖前面所有汇报）。 */
  batchDeliverySharesSingleActiveOrigin?: boolean;
}

const MSG_IDS: readonly MsgId[] = ["u1", "u2"];
const MAX_OVERRIDES = 1;
const MAX_DUP_SUBMITS = 1;
const MAX_CANCEL_FAILS = 1;

function withTranscriptId(
  ids: readonly MsgId[],
  msgId: MsgId,
): readonly MsgId[] {
  return ids.includes(msgId) ? ids : [...ids, msgId];
}

function createTriageAndQuoteModel(
  faults: TriageFaults = {},
  name = "真实提交边界直插分诊与并行引用汇报状态机",
): StateModel<TriageQuoteState> {
  return {
    name,
    initial: (): TriageQuoteState => ({
      phase: "model_streaming",
      openWriteToolCallId: null,
      orphanToolUseCount: 0,
      latestUserMessageId: null,
      persistedTranscriptIds: [],
      msgStatus: { u1: "not_sent", u2: "not_sent" },
      mainConsumedIds: [],
      workerFinishedIds: [],
      workers: [],
      pendingDeliveries: [],
      reports: [],
      overrideCount: 0,
      dupSubmitCount: 0,
      cancelFailCount: 0,
    }),
    canonicalize: (s) =>
      JSON.stringify({
        p: s.phase,
        wt: s.openWriteToolCallId,
        o: s.orphanToolUseCount,
        lu: s.latestUserMessageId,
        pt: s.persistedTranscriptIds,
        ms: s.msgStatus,
        mc: s.mainConsumedIds,
        wf: s.workerFinishedIds,
        w: s.workers,
        pd: s.pendingDeliveries,
        r: s.reports,
        ov: s.overrideCount,
        ds: s.dupSubmitCount,
        cf: s.cancelFailCount,
      }),
    isTerminal: (s) =>
      s.phase === "idle" &&
      s.openWriteToolCallId === null &&
      s.pendingDeliveries.length === 0 &&
      MSG_IDS.every(
        (id) =>
          s.msgStatus[id] === "consumed_by_main" ||
          s.msgStatus[id] === "reported_by_worker",
      ) &&
      s.workers.every((w) => w.status === "done" || w.status === "cancelled"),
    transitions: [
      {
        name: "enterWriteTool",
        guard: (s) =>
          s.phase === "model_streaming" && s.openWriteToolCallId === null,
        apply: (s): TriageQuoteState => ({
          ...s,
          phase: "write_tool",
          openWriteToolCallId: "tc-write-1",
        }),
      },
      {
        name: "suspendForApproval",
        guard: (s) =>
          s.phase === "write_tool" && s.openWriteToolCallId !== null,
        apply: (s): TriageQuoteState => ({
          ...s,
          phase: "waiting_approval",
        }),
      },
      {
        name: "completeWriteTool",
        guard: (s) =>
          (s.phase === "write_tool" || s.phase === "waiting_approval") &&
          s.openWriteToolCallId !== null,
        apply: (s): TriageQuoteState => ({
          ...s,
          phase: "model_streaming",
          openWriteToolCallId: null,
        }),
      },
      ...MSG_IDS.flatMap((msgId) => [
        {
          name: `sendSteerRevision(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.msgStatus[msgId] === "not_sent" && s.phase !== "idle",
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => {
            const unsafeCut =
              Boolean(faults.allowSteerCutDuringWriteTool) &&
              (s.phase === "write_tool" || s.phase === "waiting_approval") &&
              s.openWriteToolCallId !== null;
            if (unsafeCut) {
              return {
                ...s,
                phase: "model_streaming",
                openWriteToolCallId: null,
                orphanToolUseCount: s.orphanToolUseCount + 1,
                latestUserMessageId: msgId,
                persistedTranscriptIds: withTranscriptId(
                  s.persistedTranscriptIds,
                  msgId,
                ),
                msgStatus: { ...s.msgStatus, [msgId]: "queued_for_main" },
              };
            }
            return {
              ...s,
              latestUserMessageId: msgId,
              persistedTranscriptIds: withTranscriptId(
                s.persistedTranscriptIds,
                msgId,
              ),
              msgStatus: { ...s.msgStatus, [msgId]: "queued_for_main" },
            };
          },
        },
        // 提交边界 1a：先落库正式消息并抢占 inbox 为 delegated（尚未创建 worker）
        {
          name: `enqueueAutoParallel(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.msgStatus[msgId] === "not_sent" &&
            (s.phase === "write_tool" || s.phase === "waiting_approval"),
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => ({
            ...s,
            latestUserMessageId: msgId,
            persistedTranscriptIds: withTranscriptId(
              s.persistedTranscriptIds,
              msgId,
            ),
            msgStatus: {
              ...s.msgStatus,
              [msgId]: faults.delegateWithoutAtomicClaim
                ? "queued_for_main"
                : "delegated_pending_worker",
            },
            ...(faults.delegateWithoutAtomicClaim
              ? {
                  workers: [
                    ...s.workers,
                    {
                      workerId: `w-${msgId}-${s.workers.length + 1}`,
                      originMessageId: msgId,
                      status: "running" as const,
                    },
                  ],
                }
              : {}),
          }),
        },
        // 提交边界 1b：并发重复提交在 worker 创建前/后到达
        {
          name: `duplicateSubmitAutoParallel(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.dupSubmitCount < MAX_DUP_SUBMITS &&
            (s.msgStatus[msgId] === "delegated_pending_worker" ||
              s.msgStatus[msgId] === "delegated_to_worker"),
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => {
            if (faults.duplicateSubmitWithoutDispatchKey) {
              // 缺陷变异体：丢弃 enqueue() 返回值且无 dispatch_key 唯一约束，误启第二个 worker。
              return {
                ...s,
                dupSubmitCount: s.dupSubmitCount + 1,
                msgStatus: { ...s.msgStatus, [msgId]: "delegated_to_worker" },
                workers: [
                  ...s.workers,
                  {
                    workerId: `w-dup-${msgId}-${s.workers.length + 1}`,
                    originMessageId: msgId,
                    status: "running",
                  },
                ],
              };
            }
            // 健康模型：dispatch_key 唯一约束保证并发重试幂等复原同一个 worker，绝不启第二个。
            const hasActive = s.workers.some(
              (w) => w.originMessageId === msgId && w.status !== "cancelled",
            );
            if (hasActive) {
              return {
                ...s,
                dupSubmitCount: s.dupSubmitCount + 1,
                msgStatus: { ...s.msgStatus, [msgId]: "delegated_to_worker" },
              };
            }
            return {
              ...s,
              dupSubmitCount: s.dupSubmitCount + 1,
              msgStatus: { ...s.msgStatus, [msgId]: "delegated_to_worker" },
              workers: [
                ...s.workers,
                {
                  workerId: `w-${msgId}-${s.workers.length + 1}`,
                  originMessageId: msgId,
                  status: "running",
                },
              ],
            };
          },
        },
        // 提交边界 1c：为已抢占的 delegated_pending_worker 正式创建单个 worker
        {
          name: `createWorkerForDelegated(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.msgStatus[msgId] === "delegated_pending_worker",
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => ({
            ...s,
            msgStatus: { ...s.msgStatus, [msgId]: "delegated_to_worker" },
            workers: [
              ...s.workers,
              {
                workerId: `w-${msgId}-${s.workers.length + 1}`,
                originMessageId: msgId,
                status: "running",
              },
            ],
          }),
        },
        {
          name: `overrideSwitchToParallel(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.msgStatus[msgId] === "queued_for_main" &&
            s.overrideCount < MAX_OVERRIDES,
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => ({
            ...s,
            overrideCount: s.overrideCount + 1,
            msgStatus: {
              ...s.msgStatus,
              [msgId]: faults.delegateWithoutAtomicClaim
                ? "queued_for_main"
                : "delegated_pending_worker",
            },
            ...(faults.delegateWithoutAtomicClaim
              ? {
                  workers: [
                    ...s.workers,
                    {
                      workerId: `w-${msgId}-${s.workers.length + 1}`,
                      originMessageId: msgId,
                      status: "running" as const,
                    },
                  ],
                }
              : {}),
          }),
        },
        // 提交边界 2a：发起 switch_to_revision，先进入取消旧 worker 阶段，此时 inbox 仍保持 delegated
        {
          name: `beginSwitchToRevision(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.phase !== "idle" &&
            s.msgStatus[msgId] === "delegated_to_worker" &&
            s.overrideCount < MAX_OVERRIDES &&
            s.workers.some(
              (w) => w.originMessageId === msgId && w.status === "running",
            ),
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => {
            if (faults.reclaimBeforeWorkerCancelOrSwallowError) {
              // 缺陷变异体：先发布 queued 再去取消 worker，主线程可在两步之间并发消费！
              return {
                ...s,
                overrideCount: s.overrideCount + 1,
                msgStatus: { ...s.msgStatus, [msgId]: "queued_for_main" },
                workers: s.workers.map((w) =>
                  w.originMessageId === msgId && w.status === "running"
                    ? { ...w, status: "cancelling" }
                    : w,
                ),
              };
            }
            return {
              ...s,
              overrideCount: s.overrideCount + 1,
              workers: s.workers.map((w) =>
                w.originMessageId === msgId && w.status === "running"
                  ? { ...w, status: "cancelling" }
                  : w,
              ),
            };
          },
        },
        // 提交边界 2b：worker 确认已停止释放执行权后，才原子发布 queued_for_main
        {
          name: `confirmCancelAndPublishQueued(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.workers.some(
              (w) => w.originMessageId === msgId && w.status === "cancelling",
            ),
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => ({
            ...s,
            msgStatus:
              s.msgStatus[msgId] === "delegated_to_worker"
                ? { ...s.msgStatus, [msgId]: "queued_for_main" }
                : s.msgStatus,
            workers: s.workers.map((w) =>
              w.originMessageId === msgId && w.status === "cancelling"
                ? { ...w, status: "cancelled" }
                : w,
            ),
          }),
        },
        // 提交边界 2c：取消抛错（不吞错，拒绝转移并保持 delegated）
        {
          name: `cancelWorkerFails(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.cancelFailCount < MAX_CANCEL_FAILS &&
            s.workers.some(
              (w) => w.originMessageId === msgId && w.status === "cancelling",
            ),
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => ({
            ...s,
            cancelFailCount: s.cancelFailCount + 1,
            msgStatus: faults.reclaimBeforeWorkerCancelOrSwallowError
              ? { ...s.msgStatus, [msgId]: "queued_for_main" }
              : s.msgStatus,
            workers: s.workers.map((w) =>
              w.originMessageId === msgId && w.status === "cancelling"
                ? { ...w, status: "running" }
                : w,
            ),
          }),
        },
        {
          name: `mainConsumeAtSafeBoundary(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.phase === "model_streaming" &&
            s.openWriteToolCallId === null &&
            s.msgStatus[msgId] === "queued_for_main",
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => ({
            ...s,
            msgStatus: { ...s.msgStatus, [msgId]: "consumed_by_main" },
            mainConsumedIds: [...s.mainConsumedIds, msgId],
          }),
        },
        // 提交边界 3a：worker 完成（含在取消落地前抢先完成）并将带独立 deliveryId 的结果入父收件箱
        {
          name: `workerFinishToInbox(${msgId})`,
          guard: (s: Readonly<TriageQuoteState>) =>
            s.workers.some(
              (w) =>
                w.originMessageId === msgId &&
                (w.status === "running" || w.status === "cancelling"),
            ),
          apply: (s: Readonly<TriageQuoteState>): TriageQuoteState => {
            const active = s.workers.find(
              (w) =>
                w.originMessageId === msgId &&
                (w.status === "running" || w.status === "cancelling"),
            );
            if (!active) return s;
            const deliveryId = `worker-result-${active.workerId}`;
            return {
              ...s,
              workerFinishedIds: [...s.workerFinishedIds, msgId],
              workers: s.workers.map((w) =>
                w.workerId === active.workerId ? { ...w, status: "done" } : w,
              ),
              pendingDeliveries: [
                ...s.pendingDeliveries,
                {
                  deliveryId,
                  workerId: active.workerId,
                  originMessageId: active.originMessageId,
                },
              ],
            };
          },
        },
      ]),
      // 提交边界 3b：父回合在安全边界认领并回流收件箱中的 worker 交付（支持单条与批量积压）
      {
        name: "deliverPendingWorkerResults",
        guard: (s) =>
          s.phase === "model_streaming" &&
          s.openWriteToolCallId === null &&
          s.pendingDeliveries.length > 0,
        apply: (s): TriageQuoteState => {
          if (
            faults.batchDeliverySharesSingleActiveOrigin &&
            s.pendingDeliveries.length >= 2
          ) {
            // 缺陷变异体：批量认领多条回流时共享最后一个交付的 activeDeliveryOrigin，导致前面汇报串台。
            const shared = s.pendingDeliveries.at(-1)!;
            const nextStatus = { ...s.msgStatus };
            const newReports: ReportRecord[] = [];
            for (const delivery of s.pendingDeliveries) {
              if (nextStatus[delivery.originMessageId] === "delegated_to_worker") {
                nextStatus[delivery.originMessageId] = "reported_by_worker";
              }
              newReports.push({
                deliveryId: delivery.deliveryId,
                workerId: delivery.workerId,
                expectedOrigin: delivery.originMessageId,
                replyToMessageId: shared.originMessageId,
              });
            }
            return {
              ...s,
              msgStatus: nextStatus,
              pendingDeliveries: [],
              reports: [...s.reports, ...newReports],
            };
          }
          // 健康模型：按独立 deliveryId 逐条隔离回流，每条汇报精准绑定自身 originMessageId。
          const [first, ...rest] = s.pendingDeliveries;
          if (!first) return s;
          const boundReplyTo: MsgId = faults.reportBindsLatestInsteadOfOrigin
            ? (s.latestUserMessageId ?? first.originMessageId)
            : first.originMessageId;
          return {
            ...s,
            msgStatus:
              s.msgStatus[first.originMessageId] === "delegated_to_worker"
                ? {
                    ...s.msgStatus,
                    [first.originMessageId]: "reported_by_worker",
                  }
                : s.msgStatus,
            pendingDeliveries: rest,
            reports: [
              ...s.reports,
              {
                deliveryId: first.deliveryId,
                workerId: first.workerId,
                expectedOrigin: first.originMessageId,
                replyToMessageId: boundReplyTo,
              },
            ],
          };
        },
      },
      {
        name: "finishMainTurnToIdle",
        guard: (s) =>
          s.phase === "model_streaming" &&
          s.openWriteToolCallId === null &&
          s.pendingDeliveries.length === 0 &&
          MSG_IDS.every((id) => s.msgStatus[id] !== "not_sent") &&
          MSG_IDS.every((id) => s.msgStatus[id] !== "queued_for_main") &&
          MSG_IDS.every(
            (id) => s.msgStatus[id] !== "delegated_pending_worker",
          ) &&
          s.workers.every(
            (w) => w.status === "done" || w.status === "cancelled",
          ),
        apply: (s): TriageQuoteState => ({
          ...s,
          phase: "idle",
        }),
      },
    ],
    invariants: [
      {
        name: "noOrphanToolUseDuringWriteBlock",
        check: (s) => {
          if (s.orphanToolUseCount > 0) {
            return `写工具/审批阻塞期违规截断产生了 ${s.orphanToolUseCount} 个孤儿未闭合 tool_use`;
          }
          if (
            (s.phase === "write_tool" || s.phase === "waiting_approval") &&
            s.openWriteToolCallId === null
          ) {
            return "写工具/审批态缺失在途工具帧记录";
          }
          return true;
        },
      },
      {
        name: "noDuplicateOriginConsumption",
        check: (s) => {
          for (const msgId of MSG_IDS) {
            const mainCount = s.mainConsumedIds.filter(
              (id) => id === msgId,
            ).length;
            const workerDoneCount = s.workerFinishedIds.filter(
              (id) => id === msgId,
            ).length;
            const workerLiveCount = s.workers.filter(
              (w) =>
                w.originMessageId === msgId &&
                (w.status === "running" || w.status === "cancelling"),
            ).length;
            if (workerLiveCount > 1) {
              return `消息 ${msgId} 并发启动了 ${workerLiveCount} 个活跃 worker`;
            }
            if (mainCount > 1) {
              return `消息 ${msgId} 被主线程重复消费 ${mainCount} 次`;
            }
            if (workerDoneCount > 1) {
              return `消息 ${msgId} 被后台任务重复交付 ${workerDoneCount} 次`;
            }
            if (mainCount > 0 && (workerDoneCount > 0 || workerLiveCount > 0)) {
              return `消息 ${msgId} 同时被主线程消费且被后台任务运行/交付（重复消费冲突）`;
            }
            if (
              s.msgStatus[msgId] === "queued_for_main" &&
              (workerLiveCount > 0 || workerDoneCount > 0)
            ) {
              return `消息 ${msgId} 在旧 worker 未确认取消/已完成的情况下被发布为 queued_for_main`;
            }
          }
          return true;
        },
      },
      {
        name: "deterministicOriginQuoteBinding",
        check: (s) => {
          for (const report of s.reports) {
            if (report.replyToMessageId !== report.expectedOrigin) {
              return `汇报 ${report.deliveryId}(${report.workerId}) 引用串台：期望 ${report.expectedOrigin}，实际绑定 ${report.replyToMessageId}`;
            }
          }
          return true;
        },
      },
      {
        name: "formalTranscriptPreservesAllSentMessages",
        check: (s) => {
          for (const msgId of MSG_IDS) {
            if (
              s.msgStatus[msgId] !== "not_sent" &&
              !s.persistedTranscriptIds.includes(msgId)
            ) {
              return `已受理消息 ${msgId}（状态 ${s.msgStatus[msgId]}）未持久化到正式线程历史`;
            }
          }
          return true;
        },
      },
    ],
  };
}

describe("真实提交边界阶段自适应分诊与并行引用汇报形式化验证", () => {
  test("BFS 全可达状态空间证明四条核心不变量与无死锁活性（且零死分支）", () => {
    const result = assertModelHolds(createTriageAndQuoteModel(), {
      maxStates: 200_000,
    });
    expect(result.exploredStates).toBeGreaterThan(500);
    expect(result.exploredTransitions).toBeGreaterThan(1500);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check 随机长交错指令序列保持四条不变量（numRuns=500）", () => {
    const model = createTriageAndQuoteModel();
    const actionArb = fc.array(
      fc.integer({ min: 0, max: model.transitions.length - 1 }),
      { minLength: 1, maxLength: 80 },
    );

    fc.assert(
      fc.property(actionArb, (indices) => {
        let state = model.initial();
        for (const rawIndex of indices) {
          const transition =
            model.transitions[rawIndex % model.transitions.length];
          if (transition?.guard(state)) {
            state = transition.apply(state);
            for (const inv of model.invariants) {
              expect(inv.check(state)).toBe(true);
            }
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  test("变异体 1 捕杀：写工具阻塞期违规 STEER_CUT 触发 noOrphanToolUseDuringWriteBlock 反例", () => {
    const result = exploreModel(
      createTriageAndQuoteModel(
        { allowSteerCutDuringWriteTool: true },
        "变异体-写工具阻塞期强切",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.failedInvariant).toBe(
      "noOrphanToolUseDuringWriteBlock",
    );
    expect(result.counterexample?.actions.length).toBeGreaterThanOrEqual(2);
  });

  test("变异体 2 捕杀：旁路派生后台未原子置 delegated 导致重复消费触发 noDuplicateOriginConsumption 反例", () => {
    const result = exploreModel(
      createTriageAndQuoteModel(
        { delegateWithoutAtomicClaim: true },
        "变异体-派生未原子抢占导致重复消费",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.failedInvariant).toBe(
      "noDuplicateOriginConsumption",
    );
    expect(result.counterexample?.actions.length).toBeGreaterThanOrEqual(2);
  });

  test("变异体 3 捕杀：乱序完成汇报误绑全局最新消息触发 deterministicOriginQuoteBinding 反例", () => {
    const result = exploreModel(
      createTriageAndQuoteModel(
        { reportBindsLatestInsteadOfOrigin: true },
        "变异体-乱序汇报串台绑定最新消息",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.failedInvariant).toBe(
      "deterministicOriginQuoteBinding",
    );
    expect(result.counterexample?.actions.length).toBeGreaterThanOrEqual(4);
  });

  test("变异体 4 捕杀：并发重复提交无 dispatch_key 幂等键启动双 worker 触发 noDuplicateOriginConsumption 反例", () => {
    const result = exploreModel(
      createTriageAndQuoteModel(
        { duplicateSubmitWithoutDispatchKey: true },
        "变异体-并发重复提交启动双worker",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.failedInvariant).toBe(
      "noDuplicateOriginConsumption",
    );
    expect(result.counterexample?.actions.length).toBeGreaterThanOrEqual(3);
  });

  test("变异体 5 捕杀：switch_to_revision 先发布 queued 再取消 worker 或吞错触发 noDuplicateOriginConsumption 反例", () => {
    const result = exploreModel(
      createTriageAndQuoteModel(
        { reclaimBeforeWorkerCancelOrSwallowError: true },
        "变异体-纠偏先放行后取消竞态",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.failedInvariant).toBe(
      "noDuplicateOriginConsumption",
    );
    expect(result.counterexample?.actions.length).toBeGreaterThanOrEqual(4);
  });

  test("变异体 6 捕杀：多 worker 批量回流共享单一 activeDeliveryOrigin 触发 deterministicOriginQuoteBinding 反例", () => {
    const result = exploreModel(
      createTriageAndQuoteModel(
        { batchDeliverySharesSingleActiveOrigin: true },
        "变异体-批量回流共享单一来源引用",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.failedInvariant).toBe(
      "deterministicOriginQuoteBinding",
    );
    expect(result.counterexample?.actions.length).toBeGreaterThanOrEqual(6);
  });
});
