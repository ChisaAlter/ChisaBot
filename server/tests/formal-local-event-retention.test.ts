import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  exploreModel,
  type StateModel,
} from "../../shared/verification/model-checker";

/**
 * 对应 `server/src/audit-retention.ts`（CB-031）与 `server/src/local-conversations.ts` /
 * `server/src/message-timestamps.ts`（CB-160）的线程级两阶段事件保留状态机。
 *
 * 验证在并发运行、`flushCheckpoint` 运行中推进 `snapshot_sequence`、崩溃未快照 tail、
 * `closeInterruptedRun` 崩溃恢复、`truncateThread` 截断与后台 sweeper 任意交错下：
 * 1. 永不丢失未快照事件（`sequence > snapshot_sequence`），崩溃恢复链完整；
 * 2. 永不丢失 CB-160 权威消息时间戳（裁剪前必须先具化写回或保留源事件）；
 * 3. `max(sequence)` 永不因裁剪回退；
 * 4. 生命周期行（`RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR`）与最近 `keepRuns` 次运行完整保留；
 * 5. 时间戳具化与裁剪绝不改写 `chisabot_local_threads.updated_at`（不破坏侧栏排序）。
 */

type EventKind =
  | "RUN_STARTED"
  | "TEXT_MESSAGE_START"
  | "TEXT_MESSAGE_CONTENT"
  | "RUN_FINISHED"
  | "RUN_ERROR";

interface SimEvent {
  seq: number;
  runId: number;
  kind: EventKind;
  msgId?: string;
  userMsgId?: string;
  createdAt: number;
  expired: boolean;
}

interface SimMessage {
  id: string;
  role: "user" | "assistant";
  runId: number;
  materializedCreatedAt: number | null;
  trueCreatedAt: number;
}

interface RetentionState {
  nextSeq: number;
  nextRunId: number;
  snapshotSequence: number | null;
  activeRunId: number | null;
  activeRunStreamed: boolean;
  localRunActive: boolean;
  dshRunActive: boolean;
  commandPending: boolean;
  events: readonly SimEvent[];
  messages: readonly SimMessage[];
  threadUpdatedAt: number;
  crashedOnce: boolean;
  truncatedOnce: boolean;
  unrecoveredCrashRunId: number | null;
  /** 仅追踪非截断路径下的安全违背，由不变式统一断言。 */
  lostUnsnapshottedEvent: boolean;
  sweptWhileNotIdleOrHasTail: boolean;
  maxSeqRegressedOnSweep: boolean;
  updatedAtMutatedOnSweep: boolean;
  lifecycleDeletedBySweep: boolean;
  recentRunPrunedBySweep: boolean;
}

interface RetentionFaults {
  /** 变异体 1：省略 CB-160 时间戳先具化步骤（复现旧版直接删 TEXT_MESSAGE_START 的缺陷）。 */
  skipTimestampMaterialization?: boolean;
  /** 变异体 2：省略 6 重在飞运行与崩溃 tail 守卫（导致并发改写/裁剪活跃或待恢复线程）。 */
  skipActiveAndTailGuards?: boolean;
  /** 变异体 3：省略 keepRuns 保护且不豁免生命周期行（导致 max(sequence) 回退与元数据失效）。 */
  dropLifecycleAndRecentRuns?: boolean;
  /** 变异体 4：具化时间戳时错误更新 updated_at（破坏侧栏排序）。 */
  bumpUpdatedAtOnSweep?: boolean;
  /** 变异体 5：同时跳过未快照 tail 守卫与 keepRuns 保护（复现未快照事件被直接删除）。 */
  pruneUnsnapshottedTail?: boolean;
}

const MAX_RUNS = 4;
const KEEP_RUNS = 2;

const LIFECYCLE_KINDS: ReadonlySet<EventKind> = new Set([
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
]);

function maxSequenceOf(events: readonly SimEvent[]): number {
  let max = 0;
  for (const event of events) {
    if (event.seq > max) max = event.seq;
  }
  return max;
}

function protectedRunIdsOf(
  events: readonly SimEvent[],
  keepRuns: number,
): Set<number> {
  const maxByRun = new Map<number, number>();
  for (const event of events) {
    const prev = maxByRun.get(event.runId) ?? 0;
    if (event.seq > prev) maxByRun.set(event.runId, event.seq);
  }
  const ordered = [...maxByRun.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, keepRuns)
    .map(([runId]) => runId);
  return new Set(ordered);
}

function resolveTimestampFromEvents(
  events: readonly SimEvent[],
  message: SimMessage,
): number | null {
  let minTs: number | null = null;
  for (const event of events) {
    if (
      message.role === "assistant" &&
      event.kind === "TEXT_MESSAGE_START" &&
      event.msgId === message.id
    ) {
      minTs =
        minTs === null ? event.createdAt : Math.min(minTs, event.createdAt);
    }
    if (
      message.role === "user" &&
      event.kind === "RUN_STARTED" &&
      event.userMsgId === message.id
    ) {
      minTs =
        minTs === null ? event.createdAt : Math.min(minTs, event.createdAt);
    }
  }
  return minTs;
}

function hasUnsnapshottedTail(state: Readonly<RetentionState>): boolean {
  if (state.snapshotSequence === null) return state.events.length > 0;
  const snap = state.snapshotSequence;
  return state.events.some((event) => event.seq > snap);
}

function createRetentionModel(
  faults: RetentionFaults = {},
  name = "本地对话事件两阶段保留策略状态机",
): StateModel<RetentionState> {
  return {
    name,
    initial: (): RetentionState => ({
      nextSeq: 1,
      nextRunId: 1,
      snapshotSequence: null,
      activeRunId: null,
      activeRunStreamed: false,
      localRunActive: false,
      dshRunActive: false,
      commandPending: false,
      events: [],
      messages: [],
      threadUpdatedAt: 100,
      crashedOnce: false,
      truncatedOnce: false,
      unrecoveredCrashRunId: null,
      lostUnsnapshottedEvent: false,
      sweptWhileNotIdleOrHasTail: false,
      maxSeqRegressedOnSweep: false,
      updatedAtMutatedOnSweep: false,
      lifecycleDeletedBySweep: false,
      recentRunPrunedBySweep: false,
    }),
    canonicalize: (s) =>
      JSON.stringify({
        ns: s.nextSeq,
        nr: s.nextRunId,
        ss: s.snapshotSequence,
        ar: s.activeRunId,
        as: s.activeRunStreamed,
        lr: s.localRunActive,
        dr: s.dshRunActive,
        cp: s.commandPending,
        ev: s.events.map((e) => [e.seq, e.runId, e.kind, e.expired ? 1 : 0]),
        ms: s.messages.map((m) => [
          m.id,
          m.materializedCreatedAt !== null ? 1 : 0,
        ]),
        c: s.crashedOnce,
        t: s.truncatedOnce,
        uc: s.unrecoveredCrashRunId,
        f1: s.lostUnsnapshottedEvent,
        f1b: s.sweptWhileNotIdleOrHasTail,
        f2: s.maxSeqRegressedOnSweep,
        f3: s.updatedAtMutatedOnSweep,
        f4: s.lifecycleDeletedBySweep,
        f5: s.recentRunPrunedBySweep,
      }),
    isTerminal: (s) =>
      s.nextRunId > MAX_RUNS &&
      s.activeRunId === null &&
      !s.localRunActive &&
      !s.dshRunActive &&
      !s.commandPending &&
      s.unrecoveredCrashRunId === null,
    allowStutterWhenNoEnabledTransition: true,
    transitions: [
      {
        name: "startRun",
        guard: (s) =>
          s.activeRunId === null &&
          !s.localRunActive &&
          !s.dshRunActive &&
          s.unrecoveredCrashRunId === null &&
          s.nextRunId <= MAX_RUNS,
        apply: (s): RetentionState => {
          const runId = s.nextRunId;
          const seq = s.nextSeq;
          const ts = runId * 10;
          return {
            ...s,
            nextSeq: seq + 1,
            nextRunId: runId + 1,
            activeRunId: runId,
            activeRunStreamed: false,
            localRunActive: true,
            dshRunActive: runId % 2 === 0,
            commandPending: false,
            threadUpdatedAt: s.threadUpdatedAt + 1,
            events: [
              ...s.events,
              {
                seq,
                runId,
                kind: "RUN_STARTED",
                userMsgId: `u${runId}`,
                createdAt: ts,
                expired: false,
              },
            ],
          };
        },
      },
      {
        name: "streamAndFlushCheckpointMidRun",
        guard: (s) => s.activeRunId !== null && !s.activeRunStreamed,
        apply: (s): RetentionState => {
          const runId = s.activeRunId;
          if (runId === null) return s;
          const startSeq = s.nextSeq;
          const contentSeq = s.nextSeq + 1;
          const ts = runId * 10 + 1;
          return {
            ...s,
            nextSeq: contentSeq + 1,
            activeRunStreamed: true,
            // 模拟 local-conversations.ts:2212 在运行中调用 flushCheckpoint 推进 snapshot_sequence
            snapshotSequence: startSeq,
            threadUpdatedAt: s.threadUpdatedAt + 1,
            events: [
              ...s.events,
              {
                seq: startSeq,
                runId,
                kind: "TEXT_MESSAGE_START",
                msgId: `a${runId}`,
                createdAt: ts,
                expired: false,
              },
              {
                seq: contentSeq,
                runId,
                kind: "TEXT_MESSAGE_CONTENT",
                msgId: `a${runId}`,
                createdAt: ts + 1,
                expired: false,
              },
            ],
          };
        },
      },
      {
        name: "finishRun",
        guard: (s) => s.activeRunId !== null && s.activeRunStreamed,
        apply: (s): RetentionState => {
          const runId = s.activeRunId;
          if (runId === null) return s;
          const finishSeq = s.nextSeq;
          const userTs = runId * 10;
          const assistantTs = runId * 10 + 1;
          // 模拟 run 1 为 CB-160 之前的老消息（缺失 metadata.createdAt），run 2..N 为已带时间戳消息
          const isLegacyRun = runId === 1;
          const nextMessages: SimMessage[] = [
            ...s.messages,
            {
              id: `u${runId}`,
              role: "user",
              runId,
              materializedCreatedAt: isLegacyRun ? null : userTs,
              trueCreatedAt: userTs,
            },
            {
              id: `a${runId}`,
              role: "assistant",
              runId,
              materializedCreatedAt: isLegacyRun ? null : assistantTs,
              trueCreatedAt: assistantTs,
            },
          ];
          return {
            ...s,
            nextSeq: finishSeq + 1,
            snapshotSequence: finishSeq,
            activeRunId: null,
            activeRunStreamed: false,
            localRunActive: false,
            dshRunActive: false,
            messages: nextMessages,
            threadUpdatedAt: s.threadUpdatedAt + 1,
            events: [
              ...s.events,
              {
                seq: finishSeq,
                runId,
                kind: "RUN_FINISHED",
                createdAt: assistantTs + 1,
                expired: false,
              },
            ],
          };
        },
      },
      {
        name: "crashMidRunLeaveTail",
        guard: (s) =>
          s.activeRunId !== null && s.activeRunStreamed && !s.crashedOnce,
        apply: (s): RetentionState => {
          const runId = s.activeRunId;
          if (runId === null) return s;
          // 模拟进程崩溃：租约被回收，但 sequence > snapshotSequence 的未快照 tail 尚未收尾
          return {
            ...s,
            activeRunId: null,
            activeRunStreamed: false,
            localRunActive: false,
            dshRunActive: false,
            crashedOnce: true,
            unrecoveredCrashRunId: runId,
          };
        },
      },
      {
        name: "closeInterruptedRun",
        guard: (s) =>
          s.activeRunId === null && s.unrecoveredCrashRunId !== null,
        apply: (s): RetentionState => {
          const runId = s.unrecoveredCrashRunId;
          if (runId === null) return s;
          const hasContentTail = s.events.some(
            (event) =>
              event.runId === runId && event.kind === "TEXT_MESSAGE_CONTENT",
          );
          const errorSeq = s.nextSeq;
          const userTs = runId * 10;
          const assistantTs = runId * 10 + 1;
          return {
            ...s,
            nextSeq: errorSeq + 1,
            snapshotSequence: errorSeq,
            unrecoveredCrashRunId: null,
            lostUnsnapshottedEvent: s.lostUnsnapshottedEvent || !hasContentTail,
            threadUpdatedAt: s.threadUpdatedAt + 1,
            messages: [
              ...s.messages,
              {
                id: `u${runId}`,
                role: "user",
                runId,
                materializedCreatedAt: userTs,
                trueCreatedAt: userTs,
              },
              {
                id: `a${runId}`,
                role: "assistant",
                runId,
                materializedCreatedAt: assistantTs,
                trueCreatedAt: assistantTs,
              },
            ],
            events: [
              ...s.events,
              {
                seq: errorSeq,
                runId,
                kind: "RUN_ERROR",
                createdAt: assistantTs + 2,
                expired: false,
              },
            ],
          };
        },
      },
      {
        name: "enqueuePendingCommand",
        guard: (s) =>
          s.activeRunId === null &&
          !s.commandPending &&
          s.unrecoveredCrashRunId === null &&
          s.events.length > 0 &&
          s.nextRunId <= MAX_RUNS,
        apply: (s): RetentionState => ({
          ...s,
          commandPending: true,
        }),
      },
      {
        name: "advanceClockExpireEvents",
        guard: (s) => s.events.some((event) => !event.expired),
        apply: (s): RetentionState => ({
          ...s,
          events: s.events.map((event) => ({ ...event, expired: true })),
        }),
      },
      {
        name: "truncateLatestRun",
        guard: (s) =>
          !s.truncatedOnce &&
          s.activeRunId === null &&
          !s.localRunActive &&
          !s.dshRunActive &&
          !s.commandPending &&
          s.unrecoveredCrashRunId === null &&
          s.messages.length >= 2,
        apply: (s): RetentionState => {
          const lastMsg = s.messages[s.messages.length - 1];
          if (!lastMsg) return s;
          const cutRunId = lastMsg.runId;
          const startEvent = s.events.find(
            (event) => event.runId === cutRunId && event.kind === "RUN_STARTED",
          );
          if (!startEvent) {
            return {
              ...s,
              truncatedOnce: true,
              lifecycleDeletedBySweep: true,
            };
          }
          const remainingEvents = s.events.filter(
            (event) => event.seq < startEvent.seq,
          );
          const remainingMessages = s.messages.filter(
            (msg) => msg.runId !== cutRunId,
          );
          return {
            ...s,
            truncatedOnce: true,
            events: remainingEvents,
            messages: remainingMessages,
            snapshotSequence: maxSequenceOf(remainingEvents),
            threadUpdatedAt: s.threadUpdatedAt + 1,
          };
        },
      },
      {
        name: "sweepLocalEvents",
        guard: (s) => s.events.some((event) => event.expired),
        apply: (s): RetentionState => {
          // 守卫 1：snapshot_sequence IS NOT NULL
          if (s.snapshotSequence === null) return s;
          const isThreadBusyOrHasTail =
            s.activeRunId !== null ||
            s.localRunActive ||
            s.dshRunActive ||
            s.commandPending ||
            hasUnsnapshottedTail(s);
          // 守卫 2-6：空闲与崩溃 tail 守卫
          if (
            !faults.skipActiveAndTailGuards &&
            !faults.pruneUnsnapshottedTail &&
            isThreadBusyOrHasTail
          ) {
            return s;
          }

          const beforeMaxSeq = maxSequenceOf(s.events);
          const beforeUpdatedAt = s.threadUpdatedAt;
          const recentProtected = protectedRunIdsOf(s.events, KEEP_RUNS);

          // 阶段 1：先具化 CB-160 权威时间戳（显式不修改 updated_at）
          let nextMessages = s.messages;
          let materializedAny = false;
          if (!faults.skipTimestampMaterialization) {
            nextMessages = s.messages.map((msg) => {
              if (msg.materializedCreatedAt !== null) return msg;
              const resolved = resolveTimestampFromEvents(s.events, msg);
              if (resolved === null) return msg;
              materializedAny = true;
              return { ...msg, materializedCreatedAt: resolved };
            });
          }
          const nextUpdatedAt =
            materializedAny && faults.bumpUpdatedAtOnSweep
              ? s.threadUpdatedAt + 1
              : s.threadUpdatedAt;

          // 阶段 2：安全裁剪（保留最近 keepRuns 个 run 与全量生命周期行）
          const keepSet =
            faults.dropLifecycleAndRecentRuns || faults.pruneUnsnapshottedTail
              ? new Set<number>()
              : recentProtected;
          const snapshotCutoff = s.snapshotSequence;

          let deletedUnsnapshotted = false;
          let deletedLifecycle = false;
          let deletedRecent = false;
          let deletedAny = false;

          const remainingEvents = s.events.filter((event) => {
            if (!event.expired) return true;
            const withinSnapshot = faults.pruneUnsnapshottedTail
              ? true
              : event.seq <= snapshotCutoff;
            if (!withinSnapshot) return true;
            if (!faults.dropLifecycleAndRecentRuns) {
              if (LIFECYCLE_KINDS.has(event.kind)) return true;
              if (keepSet.has(event.runId)) return true;
            }
            // 将被删除：记录是否违背任何安全边界
            deletedAny = true;
            if (event.seq > snapshotCutoff) deletedUnsnapshotted = true;
            if (LIFECYCLE_KINDS.has(event.kind)) deletedLifecycle = true;
            if (recentProtected.has(event.runId)) deletedRecent = true;
            return false;
          });

          const afterMaxSeq = maxSequenceOf(remainingEvents);
          const mutatedThread = materializedAny || deletedAny;
          return {
            ...s,
            messages: nextMessages,
            events: remainingEvents,
            threadUpdatedAt: nextUpdatedAt,
            lostUnsnapshottedEvent:
              s.lostUnsnapshottedEvent || deletedUnsnapshotted,
            sweptWhileNotIdleOrHasTail:
              s.sweptWhileNotIdleOrHasTail ||
              (mutatedThread && isThreadBusyOrHasTail),
            maxSeqRegressedOnSweep:
              s.maxSeqRegressedOnSweep ||
              (beforeMaxSeq > 0 && afterMaxSeq < beforeMaxSeq),
            updatedAtMutatedOnSweep:
              s.updatedAtMutatedOnSweep || nextUpdatedAt !== beforeUpdatedAt,
            lifecycleDeletedBySweep:
              s.lifecycleDeletedBySweep || deletedLifecycle,
            recentRunPrunedBySweep: s.recentRunPrunedBySweep || deletedRecent,
          };
        },
      },
    ],
    invariants: [
      {
        name: "noUnsnapshottedEventLost",
        check: (s) =>
          !s.lostUnsnapshottedEvent ||
          "未快照事件（sequence > snapshot_sequence）被裁剪删除，破坏崩溃恢复链",
      },
      {
        name: "sweeperOnlyMutatesIdleSnapshottedThread",
        check: (s) =>
          !s.sweptWhileNotIdleOrHasTail ||
          "sweeper 在线程仍有在飞运行、待处理命令或未快照崩溃 tail 时执行了写回或裁剪",
      },
      {
        name: "cb160TimestampsNeverLost",
        check: (s) => {
          for (const msg of s.messages) {
            if (msg.materializedCreatedAt === msg.trueCreatedAt) continue;
            const fromEvents = resolveTimestampFromEvents(s.events, msg);
            if (fromEvents !== msg.trueCreatedAt) {
              return `消息 ${msg.id}（${msg.role}）丢失权威时间戳：既未具化写回，也无法从事件表回查`;
            }
          }
          return true;
        },
      },
      {
        name: "maxSequenceNeverRegressesOnSweep",
        check: (s) =>
          !s.maxSeqRegressedOnSweep ||
          "裁剪导致线程 max(sequence) 回退，破坏同步游标单调性",
      },
      {
        name: "lifecycleAndRecentRunsPreserved",
        check: (s) => {
          if (s.lifecycleDeletedBySweep) {
            return "生命周期事件（RUN_STARTED / RUN_FINISHED / RUN_ERROR）被误删";
          }
          if (s.recentRunPrunedBySweep) {
            return `最近 ${KEEP_RUNS} 次运行的中间事件被误删`;
          }
          return true;
        },
      },
      {
        name: "sweepPreservesThreadUpdatedAt",
        check: (s) =>
          !s.updatedAtMutatedOnSweep ||
          "具化时间戳或裁剪错误改写了 chisabot_local_threads.updated_at",
      },
    ],
  };
}

describe("formal verification: local event retention two-phase state machine (CB-031)", () => {
  test("BFS exhaustive check proves all 5 safety invariants hold across all interleavings", () => {
    const result = assertModelHolds(createRetentionModel(), {
      maxStates: 20_000,
    });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(200);
    expect(result.exploredTransitions).toBeGreaterThan(500);
  });

  test("kills mutant 1: omitting CB-160 timestamp materialization loses legacy timestamps", () => {
    const result = exploreModel(
      createRetentionModel(
        { skipTimestampMaterialization: true },
        "变异体1：跳过时间戳先具化",
      ),
      { maxStates: 20_000 },
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.failedInvariant).toBe(
      "cb160TimestampsNeverLost",
    );
  });

  test("kills mutant 2: omitting active run & crash tail guards mutates busy or unrecovered threads", () => {
    const result = exploreModel(
      createRetentionModel(
        { skipActiveAndTailGuards: true },
        "变异体2：跳过在飞运行与崩溃 tail 守卫",
      ),
      { maxStates: 20_000 },
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.failedInvariant).toBe(
      "sweeperOnlyMutatesIdleSnapshottedThread",
    );
  });

  test("kills mutant 5: bypassing tail guard & keepRuns loses unsnapshotted crash-tail events", () => {
    const result = exploreModel(
      createRetentionModel(
        { pruneUnsnapshottedTail: true },
        "变异体5：绕过未快照边界与 keepRuns 裁剪崩溃 tail",
      ),
      { maxStates: 20_000 },
    );
    expect(result.ok).toBe(false);
    expect([
      "noUnsnapshottedEventLost",
      "sweeperOnlyMutatesIdleSnapshottedThread",
    ]).toContain(result.counterexample?.failedInvariant);
  });

  test("kills mutant 3: dropping lifecycle rows and keepRuns regresses max(sequence)", () => {
    const result = exploreModel(
      createRetentionModel(
        { dropLifecycleAndRecentRuns: true },
        "变异体3：误删生命周期行与最近运行",
      ),
      { maxStates: 20_000 },
    );
    expect(result.ok).toBe(false);
    expect([
      "maxSequenceNeverRegressesOnSweep",
      "lifecycleAndRecentRunsPreserved",
    ]).toContain(result.counterexample?.failedInvariant);
  });

  test("kills mutant 4: updating thread updated_at during materialization breaks sort invariant", () => {
    const result = exploreModel(
      createRetentionModel(
        { bumpUpdatedAtOnSweep: true },
        "变异体4：具化时间戳时错误改写 updated_at",
      ),
      { maxStates: 20_000 },
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.failedInvariant).toBe(
      "sweepPreservesThreadUpdatedAt",
    );
  });

  test("fast-check property: randomized run histories & keepRuns always preserve timestamps, lifecycle, keepRuns and max(sequence)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        (runCount, keepRuns, expiredFlags) => {
          const events: SimEvent[] = [];
          const messages: SimMessage[] = [];
          let seq = 1;
          for (let r = 1; r <= runCount; r += 1) {
            const expired =
              expiredFlags[(r - 1) % expiredFlags.length] ?? false;
            const tUser = r * 100;
            const tAssistant = r * 100 + 5;
            events.push(
              {
                seq: seq++,
                runId: r,
                kind: "RUN_STARTED",
                userMsgId: `u${r}`,
                createdAt: tUser,
                expired,
              },
              {
                seq: seq++,
                runId: r,
                kind: "TEXT_MESSAGE_START",
                msgId: `a${r}`,
                createdAt: tAssistant,
                expired,
              },
              {
                seq: seq++,
                runId: r,
                kind: "TEXT_MESSAGE_CONTENT",
                msgId: `a${r}`,
                createdAt: tAssistant + 1,
                expired,
              },
              {
                seq: seq++,
                runId: r,
                kind: "RUN_FINISHED",
                createdAt: tAssistant + 2,
                expired,
              },
            );
            messages.push(
              {
                id: `u${r}`,
                role: "user",
                runId: r,
                materializedCreatedAt: null,
                trueCreatedAt: tUser,
              },
              {
                id: `a${r}`,
                role: "assistant",
                runId: r,
                materializedCreatedAt: null,
                trueCreatedAt: tAssistant,
              },
            );
          }

          const beforeMaxSeq = maxSequenceOf(events);
          const protectedSet = protectedRunIdsOf(events, keepRuns);

          const materialized = messages.map((msg) => ({
            ...msg,
            materializedCreatedAt:
              msg.materializedCreatedAt ??
              resolveTimestampFromEvents(events, msg),
          }));
          const remaining = events.filter(
            (event) =>
              !event.expired ||
              LIFECYCLE_KINDS.has(event.kind) ||
              protectedSet.has(event.runId),
          );

          expect(maxSequenceOf(remaining)).toBe(beforeMaxSeq);
          for (const msg of materialized) {
            expect(msg.materializedCreatedAt).toBe(msg.trueCreatedAt);
          }
          for (let r = 1; r <= runCount; r += 1) {
            expect(
              remaining.some((e) => e.runId === r && e.kind === "RUN_STARTED"),
            ).toBe(true);
            expect(
              remaining.some((e) => e.runId === r && e.kind === "RUN_FINISHED"),
            ).toBe(true);
          }
          for (const protectedRun of protectedSet) {
            expect(
              remaining.some(
                (e) =>
                  e.runId === protectedRun && e.kind === "TEXT_MESSAGE_CONTENT",
              ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
