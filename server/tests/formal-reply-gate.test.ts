/**
 * 形式化状态机证明：`ReplyGate`（静默零闪烁 + 空承诺 `PROMISED_WORK` 至多 1 次原子重试 + 重连/取消防死循环）。
 * 直接驱动生产模块 `shared/reply-gate.ts` 与 `server/src/agents/reply-gate.ts`。
 */
import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType } from "@ag-ui/client";
import fc from "fast-check";
import {
  canFlushStreamingPrefix,
  evaluateReplyGate,
  parseSilentControlToken,
  type TurnRetryClaimPort,
} from "../../shared/reply-gate";
import {
  resolveTurnContext,
  type TurnContext,
} from "../../shared/turn-context";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  createStreamingReplyGateBuffer,
  TurnRetryClaimLedger,
} from "../src/agents/reply-gate";

type GateScenarioKind = "schedule" | "wake_up" | "group" | "direct";
type CandidateScript = "silent" | "promise" | "answer" | "second_promise";

interface ReplyGateModelState {
  scenario: GateScenarioKind;
  hasTools: boolean;
  phase:
    | "streaming"
    | "waiting_approval"
    | "retrying"
    | "terminal_published"
    | "terminal_silent"
    | "terminal_failed";
  script: CandidateScript;
  chunkIdx: number;
  streamedPrefix: string;
  flushedToClient: string;
  toolExecuted: boolean;
  toolFailed: boolean;
  aborted: boolean;
  reconnected: boolean;
  retryClaimed: boolean;
  retryCount: number;
  publishedCount: number;
  invariantViolation: string | null;
}

const SCRIPT_CHUNKS: Record<
  GateScenarioKind,
  Record<CandidateScript, readonly string[]>
> = {
  schedule: {
    silent: ["⟦chisabot:", "silent", "⟧"],
    promise: ["好的，", "我去查一下。"],
    answer: ["今日有", "2 条待办需要确认。"],
    second_promise: ["我马上去", "看下状态。"],
  },
  wake_up: {
    silent: ["NO", "_RE", "PLY"],
    promise: ["正在", "为你查询，请稍等。"],
    answer: ["构建已经", "完成通过。"],
    second_promise: ["我这就", "再去检查。"],
  },
  group: {
    silent: ["[PA", "SS]"],
    promise: ["我这就", "去帮大家查。"],
    answer: ["今天", "例会改在 15:00。"],
    second_promise: ["马上", "去查下详情。"],
  },
  direct: {
    silent: ["NO", "_RE", "PLY"],
    promise: ["好的，", "我去查一下。"],
    answer: ["北京今天晴，", "16–24℃。"],
    second_promise: ["正在帮你", "核实中。"],
  },
};

function turnContextForScenario(scenario: GateScenarioKind): TurnContext {
  switch (scenario) {
    case "schedule":
      return resolveTurnContext({
        threadId: "th-formal",
        isSchedule: true,
      });
    case "wake_up":
      return resolveTurnContext({
        threadId: "th-formal",
        isWakeUp: true,
      });
    case "group":
      return resolveTurnContext({
        threadId: "th-formal",
        isGroupChat: true,
        policyAllowed: true,
      });
    case "direct":
      return resolveTurnContext({ threadId: "th-formal" });
  }
}

function makeLedgerView(claimedAlready: boolean): TurnRetryClaimPort {
  let claimed = claimedAlready;
  return {
    hasClaimed: () => claimed,
    tryClaim: () => {
      if (claimed) return null;
      claimed = true;
      return "claim-formal";
    },
  };
}

function buildReplyGateModel(
  scenario: GateScenarioKind,
  hasTools: boolean,
): StateModel<ReplyGateModelState> {
  const ctx = turnContextForScenario(scenario);
  return {
    name: `reply-gate-${scenario}-${hasTools ? "tools" : "notools"}`,
    initial: (): ReplyGateModelState => ({
      scenario,
      hasTools,
      phase: "streaming",
      script: "answer",
      chunkIdx: 0,
      streamedPrefix: "",
      flushedToClient: "",
      toolExecuted: false,
      toolFailed: false,
      aborted: false,
      reconnected: false,
      retryClaimed: false,
      retryCount: 0,
      publishedCount: 0,
      invariantViolation: null,
    }),
    canonicalize: (s) =>
      [
        s.phase,
        s.script,
        s.chunkIdx,
        s.flushedToClient.length > 0 ? 1 : 0,
        s.toolExecuted ? 1 : 0,
        s.toolFailed ? 1 : 0,
        s.aborted ? 1 : 0,
        s.reconnected ? 1 : 0,
        s.retryClaimed ? 1 : 0,
        s.retryCount,
        s.publishedCount,
        s.invariantViolation ?? "_",
      ].join("|"),
    isTerminal: (s) =>
      s.phase === "terminal_published" ||
      s.phase === "terminal_silent" ||
      s.phase === "terminal_failed",
    transitions: [
      {
        name: "pick_silent_script",
        guard: (s) =>
          s.phase === "streaming" && s.chunkIdx === 0 && s.script !== "silent",
        apply: (s) => ({ ...s, script: "silent" }),
      },
      {
        name: "pick_promise_script",
        guard: (s) =>
          s.phase === "streaming" && s.chunkIdx === 0 && s.script !== "promise",
        apply: (s) => ({ ...s, script: "promise" }),
      },
      {
        name: "stream_chunk",
        guard: (s) => {
          if (s.phase !== "streaming" && s.phase !== "retrying") return false;
          const chunks = SCRIPT_CHUNKS[s.scenario][s.script];
          return s.chunkIdx < chunks.length;
        },
        apply: (s) => {
          const chunks = SCRIPT_CHUNKS[s.scenario][s.script];
          const nextChunk = chunks[s.chunkIdx] ?? "";
          const nextPrefix = `${s.streamedPrefix}${nextChunk}`;
          const canFlush = canFlushStreamingPrefix(
            nextPrefix,
            ctx,
            s.hasTools && !s.toolExecuted,
          );
          const flushedToClient =
            s.flushedToClient.length > 0
              ? `${s.flushedToClient}${nextChunk}`
              : canFlush
                ? nextPrefix
                : "";
          return {
            ...s,
            chunkIdx: s.chunkIdx + 1,
            streamedPrefix: nextPrefix,
            flushedToClient,
          };
        },
      },
      {
        name: "tool_exec",
        guard: (s) =>
          (s.phase === "streaming" || s.phase === "retrying") &&
          s.hasTools &&
          !s.toolExecuted &&
          !s.toolFailed,
        apply: (s) => ({ ...s, toolExecuted: true }),
      },
      {
        name: "tool_fail",
        guard: (s) =>
          (s.phase === "streaming" || s.phase === "retrying") &&
          s.hasTools &&
          !s.toolFailed,
        apply: (s) => ({ ...s, toolFailed: true }),
      },
      {
        name: "approval_wait",
        guard: (s) =>
          (s.phase === "streaming" || s.phase === "retrying") && s.hasTools,
        apply: (s) => ({ ...s, phase: "waiting_approval" }),
      },
      {
        name: "approval_resume",
        guard: (s) => s.phase === "waiting_approval",
        apply: (s) => ({ ...s, phase: "streaming", toolExecuted: true }),
      },
      {
        name: "reconnect",
        guard: (s) =>
          (s.phase === "streaming" || s.phase === "retrying") && !s.reconnected,
        apply: (s) => ({ ...s, reconnected: true }),
      },
      {
        name: "cancel",
        guard: (s) =>
          s.phase === "streaming" ||
          s.phase === "retrying" ||
          s.phase === "waiting_approval",
        apply: (s) => ({ ...s, aborted: true, phase: "terminal_failed" }),
      },
      {
        name: "finish_and_evaluate",
        guard: (s) => {
          if (s.phase !== "streaming" && s.phase !== "retrying") return false;
          const chunks = SCRIPT_CHUNKS[s.scenario][s.script];
          return s.chunkIdx === chunks.length;
        },
        apply: (s) => {
          const ledger = makeLedgerView(s.retryClaimed);
          const decision = evaluateReplyGate(
            {
              turnId: "turn-formal-1",
              context: ctx,
              candidateText: s.streamedPrefix,
              userText: "请帮我查一下今天上海的天气并核对结果",
              executedToolCount: s.toolExecuted ? 1 : 0,
              hasToolsAvailable: s.hasTools,
              waitingForApproval: false,
              aborted: s.aborted,
              hasToolErrors: s.toolFailed,
            },
            ledger,
          );

          if (decision.kind === "retry_once") {
            if (s.flushedToClient.length > 0) {
              return {
                ...s,
                invariantViolation: "retry_once 触发前向客户端泄漏了部分前缀",
              };
            }
            return {
              ...s,
              phase: "retrying",
              script: "second_promise",
              chunkIdx: 0,
              streamedPrefix: "",
              flushedToClient: "",
              retryClaimed: true,
              retryCount: s.retryCount + 1,
            };
          }

          if (decision.kind === "silent") {
            if (s.flushedToClient.length > 0) {
              return {
                ...s,
                phase: "terminal_silent",
                invariantViolation: "silent 终态前已向客户端闪烁输出字符",
              };
            }
            return {
              ...s,
              phase: "terminal_silent",
              flushedToClient: "",
            };
          }

          if (decision.kind === "failed") {
            return {
              ...s,
              phase: "terminal_failed",
            };
          }

          return {
            ...s,
            phase: "terminal_published",
            flushedToClient: decision.text,
            publishedCount: s.publishedCount + 1,
          };
        },
      },
      {
        name: "retry_switch_to_answer",
        guard: (s) =>
          s.phase === "retrying" &&
          s.chunkIdx === 0 &&
          s.script === "second_promise",
        apply: (s) => ({ ...s, script: "answer" }),
      },
    ],
    invariants: [
      {
        name: "no_local_violation",
        check: (s) => s.invariantViolation ?? true,
      },
      {
        name: "at_most_one_retry",
        check: (s) =>
          s.retryCount <= 1 ||
          `同一逻辑 turnId 重试次数超过 1 次: ${s.retryCount}`,
      },
      {
        name: "at_most_one_publish",
        check: (s) =>
          s.publishedCount <= 1 ||
          `同一逻辑 turnId 发布次数超过 1 次: ${s.publishedCount}`,
      },
      {
        name: "silent_zero_flicker",
        check: (s) =>
          s.phase !== "terminal_silent" ||
          s.flushedToClient === "" ||
          `silent 终态仍存在可见输出: "${s.flushedToClient}"`,
      },
      {
        name: "tool_failure_never_silent",
        check: (s) =>
          !(s.toolFailed && s.phase === "terminal_silent") ||
          "存在工具失败时绝不允许静默吞掉运行结果",
      },
    ],
  };
}

describe("Formal ReplyGate verification (BFS model checker + fast-check)", () => {
  for (const scenario of ["schedule", "wake_up", "group", "direct"] as const) {
    for (const hasTools of [false, true]) {
      test(`BFS proves silent zero-flicker and <=1 retry for ${scenario} (hasTools=${hasTools})`, () => {
        const result = assertModelHolds(
          buildReplyGateModel(scenario, hasTools),
          { maxStates: 30_000 },
        );
        expect(result.ok).toBe(true);
        if (hasTools) {
          expect(result.deadTransitions).toEqual([]);
        } else {
          expect(
            result.deadTransitions.every((name) =>
              [
                "tool_exec",
                "tool_fail",
                "approval_wait",
                "approval_resume",
                "retry_switch_to_answer",
              ].includes(name),
            ),
          ).toBe(true);
        }
      });
    }
  }

  test("fast-check property: arbitrary chunk splits of silent tokens emit zero streaming text events", () => {
    const silentTokens = [
      "⟦chisabot:silent⟧",
      "HEARTBEAT_OK",
      "NO_REPLY",
      "[PASS]",
    ] as const;
    const silentTriggers = ["schedule", "wake_up", "group"] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...silentTokens),
        fc.constantFrom(...silentTriggers),
        fc.boolean(),
        fc.array(fc.integer({ min: 1, max: 5 }), {
          minLength: 1,
          maxLength: 12,
        }),
        (token, triggerKind, hasTools, cutSizes) => {
          const ctx = turnContextForScenario(triggerKind);
          const buffer = createStreamingReplyGateBuffer({
            turnId: `fc-silent-${triggerKind}-${token}`,
            context: ctx,
            hasTools,
            ledger: new TurnRetryClaimLedger(),
          });

          const emitted: BaseEvent[] = [];
          for (const ev of buffer.acceptEvent({
            type: EventType.TEXT_MESSAGE_START,
            messageId: "msg-1",
            role: "assistant",
          } as BaseEvent)) {
            emitted.push(ev);
          }

          let cursor = 0;
          let sizeIdx = 0;
          while (cursor < token.length) {
            const step = cutSizes[sizeIdx % cutSizes.length] ?? 1;
            const slice = token.slice(cursor, cursor + step);
            cursor += step;
            sizeIdx += 1;
            for (const ev of buffer.acceptEvent({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: "msg-1",
              delta: slice,
            } as BaseEvent)) {
              emitted.push(ev);
            }
          }

          for (const ev of buffer.acceptEvent({
            type: EventType.TEXT_MESSAGE_END,
            messageId: "msg-1",
          } as BaseEvent)) {
            emitted.push(ev);
          }

          const final = buffer.finalizeTurn({
            userText: "例行巡检",
            waitingForApproval: false,
            manual: false,
          });
          expect(final.decision.kind).toBe("silent");
          expect(final.flushEvents).toEqual([]);
          expect(
            emitted.some((e) => e.type === EventType.TEXT_MESSAGE_CONTENT),
          ).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("fast-check property: quoted or prose mentions of silent tokens always publish intact", () => {
    const tokens = ["⟦chisabot:silent⟧", "HEARTBEAT_OK", "NO_REPLY", "[PASS]"];
    fc.assert(
      fc.property(
        fc.constantFrom(...tokens),
        /*
         * D6（OpenBot #40124 借鉴）收窄了这条属性的前缀空间：原文用 "```\n" 前缀 + "\n```" 后缀
         * 组合出的恰好是「整段 code fence 包裹纯净控制值」——D6 起这种形态按静默裁决（小模型把
         * 控制值写进 fence 是「无更新」的文本化，不是引用）。这条属性锁的纪律是「控制值之外还有
         * 别的话必须原样发布」，所以 fence 前缀固定带上说明文字，使生成的文本永远落在「引用/ prose」
         * 一侧——这不是放宽测试：整段 fence 的静默判定由 server/tests/routine-silent-wrapped-text.test.ts
         * 正向锁定，这里锁的是互补的另一半。
         */
        fc.constantFrom(
          "说明：",
          "`",
          "当无异常时输出 ",
          "```\n注意这个标记：",
        ),
        fc.constantFrom(" 表示跳过。", "` 已配置。", "\n```", "；详情见日志。"),
        fc.constantFrom("schedule", "wake_up", "group") as fc.Arbitrary<
          "schedule" | "wake_up" | "group"
        >,
        (token, prefix, suffix, trigger) => {
          const text = `${prefix}${token}${suffix}`;
          expect(parseSilentControlToken(text)).toBeNull();
          const decision = evaluateReplyGate(
            {
              turnId: "fc-quoted",
              context: turnContextForScenario(trigger),
              candidateText: text,
              userText: "解释下静默标记",
              executedToolCount: 0,
              hasToolsAvailable: false,
            },
            new TurnRetryClaimLedger(),
          );
          expect(decision).toEqual({ kind: "publish", text });
        },
      ),
      { numRuns: 100 },
    );
  });

  test("fast-check property: TurnRetryClaimLedger enforces <=1 retry across reconnects and repeat promises", () => {
    const promises = [
      "好的，我去查一下。",
      "收到，我这就去帮你看看。",
      "正在为你查询，请稍等。",
      "Let me check that for you.",
    ];
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 24 }),
        fc.constantFrom(...promises),
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        fc.boolean(),
        (rawTurnId, promiseText, attempts, waitingForApproval, aborted) => {
          const turnId = `turn-${rawTurnId}`;
          const ledger = new TurnRetryClaimLedger();
          const ctx = turnContextForScenario("direct");
          let retries = 0;
          let lastDecisionKind = "";

          for (let i = 0; i < attempts; i += 1) {
            const d = evaluateReplyGate(
              {
                turnId,
                context: ctx,
                candidateText: promiseText,
                userText: "帮我查一下今天的天气和汇率",
                executedToolCount: 0,
                hasToolsAvailable: true,
                waitingForApproval,
                aborted,
              },
              ledger,
            );
            lastDecisionKind = d.kind;
            if (d.kind === "retry_once") {
              retries += 1;
            }
          }

          expect(retries).toBeLessThanOrEqual(1);
          if (waitingForApproval || aborted) {
            expect(retries).toBe(0);
          } else if (attempts >= 2) {
            expect(retries).toBe(1);
            expect(lastDecisionKind).toBe("publish");
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
