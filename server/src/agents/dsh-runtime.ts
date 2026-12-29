import { setTimeout as delay } from "node:timers/promises";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { z } from "zod";
import type {
  DshBindingInput,
  DshHostClient,
} from "../../../runtime/dsh/src/client.mjs";
import { filesFromToolResult } from "../../../shared/chat-files";
import type { TriageExecutionPhase } from "../../../shared/interaction-protocol";
import { RENDER_UI_SHOWN } from "../../../shared/json-render/catalog";
import type { ResolvedReasoningEffort } from "../../../shared/model-routing";
import {
  applyChatScenarioRoute,
  capScenarioMaxTokens,
  defaultScenarioRoute,
  type ModelScenario,
  resolveScenarioEffort,
  type ScenarioRoute,
  type ScenarioRouteEventInput,
  scenarioRouteOverrides,
} from "../../../shared/model-scenario-routing";
import { isStoppedEmptyReplyId } from "../../../shared/stopped-reply";
import {
  resolveTurnContext,
  type TurnContext,
} from "../../../shared/turn-context";
import { CHISABOT_WAITING_METADATA } from "../approvals/native-context";
import type { ApprovalContinuation } from "../approvals/types";
import type { HeadlessTool } from "../computer/headless-tools";
import {
  currentConfirmToolCall,
  currentToolAbort,
} from "../confirmations/context";
import { readStepUsage } from "../context-usage";
import type { ConversationBindings } from "../conversations/bindings";
import {
  DshEventProjection,
  type DshTurnReason,
  isSteerCutReason,
} from "../conversations/dsh-events";
import {
  ACTIVE_CORE_PIN_STATES,
  assertNever,
  decideRecoveredBindingGate,
  EXECUTION_SETTLEMENT_PROTOCOL,
  type ExecutionSettlementParticipant,
  type ExecutionSettlementSnapshot,
} from "../conversations/dsh-settlement-kernel";
import { inboxInstructions } from "../conversations/inbox-message";
import type { ModelKeyPool } from "../conversations/key-pool";
import {
  type DemoteActiveTurnInput,
  type DemoteActiveTurnResult,
  MID_TURN_CONTROL_PROTOCOL,
  type MidTurnControlCapability,
  type MidTurnControlParticipant,
} from "../conversations/mid-turn-control";
import {
  createModelConnectionProxy,
  type ModelProxyQuotaOptions,
} from "../conversations/model-connection-proxy";
import { createPlanModelProxy } from "../conversations/plan-model-proxy";
import type { DshRunJournal } from "../conversations/run-journal";
import { createEventLifecycles } from "../conversations/runner";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import type { ToolImagePart } from "../conversations/tool-images";
import { collectImportedHistoryMessages } from "../imported-history";
import { sha256Hex } from "../lib/runtime-helpers";
import type { ModelConnectionPooledKeyRuntime } from "../model-settings";
import {
  createMcpLazyRequestTransform,
  foldMcpToolsForModel,
} from "../plugins/mcp-lazy";
import type { GrantedTool } from "../plugins/tools";
import {
  applyWorkbenchParentSlot,
  compileParentPromptWithWorkbench,
  type PromptWorkbenchStore,
} from "../prompts/workbench-store";
import type { UsageBreakdownService } from "../quotas/usage-breakdown";
import { buildMidTurnSteerContext, currentSteerSession } from "../thread-inbox";
import {
  createTurnOriginContext,
  currentTurnOriginContext,
  type TurnOriginContext,
} from "../workers/origin-context";
import type { AdaptiveRouter } from "./adaptive-router";
import type { RunAssertion } from "./callback-token";
import {
  getProviderCoreStopBridge,
  retireOtherEngineSessions,
} from "./core-engine-service";
import {
  type CoreSessionLedger,
  computeCoreConfigFingerprint,
} from "./core-session-ledger";
import type { AgentCoreStore } from "./core-store";
import {
  buildDshMigrationContext as migrationContext,
  splitPriorAndCurrentTurn,
} from "./cross-core-context";
import { currentTimeContext } from "./current-date";
import {
  acquireVerifiedDshHost,
  buildDshModelConnectionConfig,
  consumeDshFollowStream,
  createDshTimeoutSignal,
  DEFAULT_DSH_FIRST_OUTPUT_MS,
  type DshExtendedHealthSession,
  type DshRuntimeTarget,
  dshSessionHasActiveWork,
  reconnectVerifiedDshHost,
  registerDshGatewayCapability,
  releaseDshSessionAndClient,
  sendDshStop,
  toDshToolDefinitions,
  toDshUserContent,
} from "./dsh-session-executor";
import { guaranteeFinalAnswer } from "./final-answer-guard";
import type { ModelObservationService } from "./model-observation";
import { PLAN_RUN_COMPLETED, type PlanModelConfig } from "./plan-model";
import type { CompiledTurnPrompt } from "./prompt-compiler";
import {
  createStreamingReplyGateBuffer,
  defaultTurnRetryClaimLedger,
  type TurnRetryClaimLedger,
} from "./reply-gate";
import { markRunStage } from "./run-timing";
import { currentRuntimeSurfaceTools } from "./runtime-tool-context";

export type { DshRuntimeTarget };
export { migrationContext };

export type RuntimeToolBinding = {
  toolGatewayUrl: string;
  readRun: (assertion: unknown) => RunAssertion | null;
  loadSurfaceTools?: (scope: RunAssertion) => Promise<readonly HeadlessTool[]>;
};

export type DshRuntimeBinding = RuntimeToolBinding & {
  targetFor(actorId: string): Promise<DshRuntimeTarget>;
  bindings: ConversationBindings;
  gateway: ReturnType<typeof createDshToolGateway>;
  revisionFor?: (threadId: string) => Promise<number>;
  journal?: DshRunJournal;
  coreSessionLedger?: CoreSessionLedger;
  coreStore?: AgentCoreStore;
  /** 父回合触发 Stop 时级联中止活跃子代理任务（由运行时接线注入）。 */
  onParentStop?: (runId: string) => Promise<void> | void;
};
export type DshRuntimeConfiguration = {
  botId: string;
  binding: DshRuntimeBinding;
  signRun: (input: RunAgentInput) => string;
  tools: readonly GrantedTool[];
  selectTools?: (
    input: RunAgentInput,
    signal: AbortSignal,
  ) => Promise<readonly GrantedTool[]>;
  prompt: (tools: readonly GrantedTool[]) => string;
  compilePrompt?: (
    tools: readonly GrantedTool[],
    parentOverride: string | null,
  ) => CompiledTurnPrompt;
  turnContext?: TurnContext;
  replyGateLedger?: TurnRetryClaimLedger;
  prepareInput?: (input: RunAgentInput) => Promise<RunAgentInput>;
  connection: {
    provider: "openai" | "anthropic";
    baseUrl: string;
    apiKey: string | null;
    useApiKey?: boolean;
    model: string;
    pooledKeys?: readonly ModelConnectionPooledKeyRuntime[];
  };
  keyPool?: ModelKeyPool;
  poolId?: string;
  quota?: Omit<ModelProxyQuotaOptions, "userId"> & { userId?: string };
  plan?: PlanModelConfig;
  describeImage?: (part: ToolImagePart) => Promise<string | null>;
  modelInfo: (model: string) => Promise<{
    maxOutputTokens?: number;
    contextWindow?: number;
    summaryThresholdTokens?: number;
    supportsImages?: boolean;
  }>;
  fallbacks: () => Promise<readonly string[]>;
  toolsFor?: (
    input: RunAgentInput,
    signal: AbortSignal,
  ) => Promise<readonly GrantedTool[]>;
  adaptiveRouter?: AdaptiveRouter;
  /** 按场景读取路由（30 秒缓存的服务读取）；缺省或读取失败时完全沿用现状链。 */
  scenarioFor?: (scenario: ModelScenario) => Promise<ScenarioRoute>;
  /** PR3：场景路由决议日志回调（composition root 注入落库策略）；缺省不记。 */
  scenarioLog?: (event: ScenarioRouteEventInput) => Promise<void> | void;
  modelObserver?: Pick<ModelObservationService, "isEnabled" | "record">;
  usageBreakdown?: Pick<UsageBreakdownService, "record">;
  promptWorkbench?: PromptWorkbenchStore;
  /** 可选覆盖：本次固定回合的 attempt（来自 `chisabot_run_core_bindings`）。 */
  coreAttempt?: number;
  /** 可选覆盖：跨核心会话续接账本（默认回落到 `binding.coreSessionLedger`）。 */
  coreSessionLedger?: CoreSessionLedger;
  /** 可选覆盖：核心存储（默认回落到 `binding.coreStore`）。 */
  coreStore?: AgentCoreStore;
  /** 可选覆盖：当前核心配置指纹。 */
  coreConfigFingerprint?: string;
  /** 可选覆盖：DSH 断线重连最长等待时间（毫秒，默认 5 分钟）。 */
  reconnectMaxDurationMs?: number;
};

type Configuration = DshRuntimeConfiguration;

function priorCanonicalMessages(messages: readonly Message[]): Message[] {
  return splitPriorAndCurrentTurn(messages).priorMessages;
}

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content)
    ? message.content
        .filter((x) => x.type === "text")
        .map((x) => ("text" in x ? String(x.text) : ""))
        .join("\n")
    : "";
}

function emptyReplyAfterDelivery(
  reason: DshTurnReason | undefined,
  messages: Message[],
  original: readonly Message[],
): boolean {
  if (reason?.kind !== "error" || reason.error?.code !== "EMPTY_RESPONSE")
    return false;
  const originalIds = new Set(original.map((message) => message.id));
  const renderedCalls = new Set(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? (message.toolCalls
            ?.filter((call) => call.function.name === "render_ui")
            .map((call) => call.id) ?? [])
        : [],
    ),
  );
  // A file already delivered after this request is the reply. An older file or a delivery
  // before a later steering message cannot turn that later unanswered request into success.
  return messages
    .slice(messages.findLastIndex((message) => message.role === "user") + 1)
    .some(
      (message) =>
        message.role === "tool" &&
        !originalIds.has(message.id) &&
        (filesFromToolResult(message.content).length > 0 ||
          (renderedCalls.has(message.toolCallId) &&
            typeof message.content === "string" &&
            message.content.startsWith(RENDER_UI_SHOWN))),
    );
}

const STEER_CUT_HEALTH_RETRIES = 5;
const STEER_CUT_HEALTH_RETRY_MS = 50;

/** Transitional AG-UI adapter: the existing clients consume events; DSH owns persistent execution. */
export class DshRuntimeAgent
  extends AbstractAgent
  implements ExecutionSettlementParticipant, MidTurnControlParticipant
{
  private dshSettled = false;
  readonly [EXECUTION_SETTLEMENT_PROTOCOL] =
    (): ExecutionSettlementSnapshot => ({
      kind: "persistent_kernel",
      kernel: "dsh",
      acknowledgesStop: true,
      settled: this.dshSettled,
    });
  readonly [MID_TURN_CONTROL_PROTOCOL] = (): MidTurnControlCapability => ({
    kernel: "dsh",
    inspectExecutionPhase: () => this.inspectExecutionPhase(),
    inspectActiveContext: () => this.inspectActiveContext(),
    pushMidTurn: (input) => this.pushMidTurn(input),
    updateMidTurnQueue: (input) => this.updateMidTurnQueue(input),
    demoteActiveTurn: (input) => this.demoteActiveTurn(input),
  });
  private active?: {
    abort: AbortController;
    client?: DshHostClient;
    endpoint?: string;
    sessionId?: string;
    runId: string;
    input?: RunAgentInput;
    originContext?: TurnOriginContext;
    toolAbort: AbortController;
    stopping?: Promise<unknown>;
    startedAtMs: number;
    attemptStartedAtMs: number;
    lastEventAtMs: number;
    hasEmittedFirstChunkInAttempt: boolean;
    visiblePartialText: string;
    demotedToWorkerId?: string;
  };
  constructor(private readonly configuration: Configuration) {
    super({ agentId: configuration.botId });
  }

  private async toolsForRun(
    input: RunAgentInput,
    signal: AbortSignal,
    contributed: readonly HeadlessTool[] = [],
    select = false,
  ) {
    const scope = this.configuration.binding.readRun(
      this.configuration.signRun(input),
    );
    if (
      !scope ||
      scope.botId !== this.configuration.botId ||
      scope.threadId !== input.threadId ||
      scope.runId !== input.runId
    )
      throw new Error("DSH tool scope could not be authenticated.");
    const surfaces =
      (await this.configuration.binding.loadSurfaceTools?.(scope)) ?? [];
    const granted =
      select && this.configuration.selectTools
        ? await this.configuration.selectTools(input, signal)
        : this.configuration.tools;
    const tools = new Map(granted.map((x) => [x.name, x]));
    for (const tool of (await this.configuration.toolsFor?.(input, signal)) ??
      [])
      tools.set(tool.name, tool);
    for (const surface of [...surfaces, ...contributed]) {
      if (surface.hidden || tools.has(surface.definition.name)) continue;
      tools.set(surface.definition.name, {
        name: surface.definition.name,
        description: surface.definition.description ?? "",
        ref: `host/${surface.definition.name}`,
        ...(surface.effect ? { effect: surface.effect } : {}),
        parameters: z.fromJSONSchema(surface.definition.parameters),
        execute: async (args, context) => {
          const toolCallId = currentConfirmToolCall()?.toolCallId;
          if (!context?.signal || !toolCallId)
            throw new Error("Host tool execution lost its call context.");
          const value = await surface.execute(args, {
            toolCallId,
            signal: context.signal,
          });
          return typeof value === "string" ? value : JSON.stringify(value);
        },
      });
    }
    const folded = foldMcpToolsForModel([...tools.values()]);
    if (folded.active) {
      if (folded.searchTool)
        tools.set(folded.searchTool.name, folded.searchTool);
      if (folded.callTool) tools.set(folded.callTool.name, folded.callTool);
    }
    return tools;
  }

  async resumeConfirmation(input: {
    ownerUserId: string;
    requestId: string;
    approved: boolean;
    snapshot: ApprovalContinuation;
    signal: AbortSignal;
  }) {
    const saved: RunAgentInput = {
      ...input.snapshot,
      forwardedProps: input.snapshot.forwardedProps ?? {},
      tools: [],
    };
    const scope = this.configuration.binding.readRun(
      this.configuration.signRun(saved),
    );
    if (scope?.actorId !== input.ownerUserId)
      throw new Error("This confirmation belongs to another account.");
    const tools = await this.toolsForRun(saved, input.signal);
    return this.configuration.binding.gateway.resumeConfirmation({
      ...input,
      tools: [...tools.values()],
    });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.dshSettled = false;
    let hasRecoveredAssistantAnswer = false;
    const rawStream = new Observable<BaseEvent>((subscriber) => {
      const sub = this.runStream(input).subscribe({
        next: (event) => {
          if (event.type === EventType.MESSAGES_SNAPSHOT) {
            const snapshotMessages = (
              event as BaseEvent & { messages?: readonly Message[] }
            ).messages;
            if (Array.isArray(snapshotMessages)) {
              const lastUserIdx = snapshotMessages.findLastIndex(
                (m) => m.role === "user",
              );
              const tail = snapshotMessages.slice(lastUserIdx + 1);
              if (
                tail.some(
                  (m) =>
                    m.role === "assistant" &&
                    !isStoppedEmptyReplyId(m.id) &&
                    textOf(m).trim().length > 0,
                )
              ) {
                hasRecoveredAssistantAnswer = true;
              }
            }
          }
          subscriber.next(event);
        },
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });
      return () => sub.unsubscribe();
    });
    // 恢复回合通过 MESSAGES_SNAPSHOT 重放停止前已生成的局部助手回答时，guaranteeFinalAnswer 未见到 TEXT_MESSAGE_CONTENT；
    // 过滤其补发的重复空白停止提示气泡，保持恢复快照与实时停止对照组 100% 等价。
    return new Observable<BaseEvent>((subscriber) => {
      const sub = guaranteeFinalAnswer(rawStream).subscribe({
        next: (event) => {
          if (hasRecoveredAssistantAnswer) {
            const msgId = (event as BaseEvent & { messageId?: unknown })
              .messageId;
            if (typeof msgId === "string" && isStoppedEmptyReplyId(msgId)) {
              return;
            }
          }
          subscriber.next(event);
        },
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });
      return () => sub.unsubscribe();
    });
  }

  private runStream(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const startedAtMs = Date.now();
      const active = {
        abort: new AbortController(),
        toolAbort: new AbortController(),
        runId: input.runId,
        input,
        startedAtMs,
        attemptStartedAtMs: startedAtMs,
        lastEventAtMs: startedAtMs,
        hasEmittedFirstChunkInAttempt: false,
        visiblePartialText: "",
      } as NonNullable<DshRuntimeAgent["active"]>;
      this.active = active;
      const outerSignal = currentToolAbort();
      const contributed = [...currentRuntimeSurfaceTools()];
      const steering = currentSteerSession();
      const originContext =
        currentTurnOriginContext() ?? createTurnOriginContext(input.messages);
      active.originContext = originContext;
      const onAbort = () => {
        void this.stopActive(active)?.catch(() => {});
      };
      outerSignal?.addEventListener("abort", onAbort, { once: true });
      if (outerSignal?.aborted) onAbort();
      let capability: { capability: string; close(): void } | undefined;
      let followAbort: AbortController | undefined;
      let promptSubmitted = false;
      let isRecoveredRun = false;
      let emittedRunStarted = false;
      let transientRecoveryError: unknown;
      const coreLedger =
        this.configuration.coreSessionLedger ??
        this.configuration.binding.coreSessionLedger;
      const coreStore =
        this.configuration.coreStore ?? this.configuration.binding.coreStore;
      const coreAttempt = this.configuration.coreAttempt ?? 1;
      let ledgerActorId: string | undefined;
      let ledgerBotId: string | undefined;
      let ledgerClaimed = false;
      let ledgerConfigFingerprint = "";
      let activeDshRevision = 1;
      const emit = (event: BaseEvent) => {
        active.lastEventAtMs = Date.now();
        if (event.type === EventType.RUN_STARTED) emittedRunStarted = true;
        if (
          event.type === EventType.TEXT_MESSAGE_CONTENT ||
          event.type === EventType.REASONING_MESSAGE_CONTENT
        ) {
          active.hasEmittedFirstChunkInAttempt = true;
          if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
            const delta = (event as unknown as { delta?: unknown }).delta;
            if (typeof delta === "string") {
              active.visiblePartialText = (
                active.visiblePartialText + delta
              ).slice(-600);
            }
          }
        }
        if (!subscriber.closed) subscriber.next(event);
      };
      const work = async () => {
        const scope = this.configuration.binding.readRun(
          this.configuration.signRun(input),
        );
        if (
          !scope ||
          scope.botId !== this.configuration.botId ||
          scope.threadId !== input.threadId ||
          scope.runId !== input.runId
        )
          throw new Error("DSH run identity could not be authenticated.");
        ledgerActorId = scope.actorId;
        ledgerBotId = scope.botId;
        const resolved =
          input.resume?.filter((x) => x.status === "resolved") ?? [];
        const requestId = resolved.length
          ? `${input.runId}:resume:${resolved.map((item) => item.interruptId).join(",")}`
          : input.messages.findLast((message) => message.role === "user")?.id;
        if (!requestId) throw new Error("DSH requires a new user input.");
        // 在连接 DSH Host 之前先查本地 durable journal，识别是否为待恢复回合：
        // 若为已提交待恢复回合，立即置 promptSubmitted=true，确保重连遇单次短暂断连时
        // 保留 dshSettled=false、不误标 interrupted/failed、不写 DSH_RUNTIME_ERROR，交由下一轮扫盘重试。
        const previousRun = await this.configuration.binding.journal?.get(
          input.threadId,
          input.runId,
        );
        const recovered =
          previousRun?.request_id === requestId ? previousRun : undefined;
        if (
          previousRun &&
          (previousRun.owner_user_id !== scope.actorId ||
            previousRun.bot_id !== scope.botId)
        )
          throw new Error("The saved run belongs to a different actor or Bot.");
        if (previousRun && !recovered && previousRun.status !== "projecting")
          throw new Error("The previous execution segment has not settled.");
        if (recovered) {
          isRecoveredRun = true;
          promptSubmitted = true;
          active.sessionId = recovered.session_id;
        }
        if (previousRun?.stop_requested) active.abort.abort();
        const target = await this.configuration.binding.targetFor(
          scope.actorId,
        );
        const host = await acquireVerifiedDshHost({
          target,
          actorId: scope.actorId,
        });
        let client = host.client;
        active.client = client;
        active.endpoint = host.endpoint;
        const health = host.health;
        if (recovered && recovered.generation !== health.generation) {
          // Read the old durable execution before reporting the restart. No prompt or tool is
          // reissued: an API process may have missed its last committed output.
          const replay = new DshEventProjection(
            recovered.session_id,
            emit,
            input.messages,
          );
          const baseline = await client.eventsAfter(
            recovered.session_id,
            -1,
            recovered.baseline,
          );
          replay.baseline(baseline.records, baseline.cursor);
          emit({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          emit({
            type: EventType.MESSAGES_SNAPSHOT,
            messages: replay.snapshot(),
          } as BaseEvent);
          for (const record of (
            await client.eventsAfter(recovered.session_id, replay.cursor)
          ).records)
            replay.durable(record.event);
          this.dshSettled = true;
          await this.configuration.binding.journal?.status(
            input.threadId,
            input.runId,
            "interrupted",
          );
          await this.configuration.binding.gateway.abandonRun(input.runId);
          throw new Error(
            "执行内核已重启，已恢复保存的输出。已完成的操作保留；未确认的操作需要核对后再继续。",
          );
        }
        const truncationFloor =
          (await this.configuration.binding.revisionFor?.(input.threadId)) ?? 1;
        let revision = truncationFloor;
        const continuingSegment = Boolean(
          previousRun && !recovered && previousRun.status === "projecting",
        );
        const reusedRun =
          recovered ?? (continuingSegment ? previousRun : undefined);
        const resolveLedgerFingerprint = () => {
          const promptHash = sha256Hex(
            this.configuration.prompt(this.configuration.tools),
          );
          return (
            this.configuration.coreConfigFingerprint ??
            computeCoreConfigFingerprint({
              canonicalTarget: "native:dsh",
              model: this.configuration.connection.model,
              baseUrl: this.configuration.connection.baseUrl,
              systemPromptSha256: promptHash,
            })
          );
        };
        let retiredDshSessionIds: string[] = [];
        if (coreStore && !reusedRun && typeof coreStore.runInTx === "function") {
          retiredDshSessionIds = await coreStore
            .runInTx(async (tx) => {
              const rows = await tx.unsafe<
                { external_session_id: string | null }[]
              >(
                `SELECT external_session_id FROM chisabot_thread_core_sessions
                 WHERE thread_id = $1 AND owner_user_id = $2 AND bot_id = $3
                   AND canonical_target = 'native:dsh'
                   AND external_session_id IS NOT NULL
                   AND status <> 'invalidated'`,
                [input.threadId, scope.actorId, scope.botId],
              );
              return rows
                .map((row) => row.external_session_id)
                .filter((id): id is string => Boolean(id));
            })
            .catch(() => []);
        }
        if (coreLedger && !reusedRun) {
          const priorCanonical = priorCanonicalMessages(input.messages);
          ledgerConfigFingerprint = resolveLedgerFingerprint();
          const prepared = await coreLedger.prepareSessionForTurn({
            threadId: input.threadId,
            ownerUserId: scope.actorId,
            botId: scope.botId,
            canonicalTarget: "native:dsh",
            runId: input.runId,
            attempt: coreAttempt,
            priorMessages: priorCanonical,
            configFingerprint: ledgerConfigFingerprint,
          });
          ledgerClaimed = true;
          revision = Math.max(truncationFloor, prepared.dshRevision ?? 1);
          if (prepared.decision.action === "fresh") {
            const existingBinding = await this.configuration.binding.bindings
              .get(input.threadId)
              .catch(() => null);
            if (existingBinding && revision <= existingBinding.revision) {
              revision = existingBinding.revision + 1;
            }
          }
        } else if (reusedRun) {
          revision = reusedRun.binding_revision;
        }
        activeDshRevision = revision;
        if (reusedRun) {
          // 分别校验截断水位、当前活跃绑定（session/revision）与核心绑定状态（恢复与同回合续段共用），交由纯决策内核完备裁定：
          // 1. 合法跨核心切回或同回合多段续跑在未截断时 active binding 匹配；
          // 2. completed + canonicallyCommitted 幂等静默收敛，绝不误报「对话已被编辑」；
          // 3. cancelled + stop_requested 放行停机局部重放（根治 Stop 抢跑标 cancelled 后快照写库失败恢复误报编辑）。
          const activeBinding = await this.configuration.binding.bindings
            .get(input.threadId)
            .catch(() => null);
          const activeBindingMatches = Boolean(
            activeBinding &&
              activeBinding.sessionId === reusedRun.session_id &&
              activeBinding.revision === reusedRun.binding_revision,
          );
          let truncationWatermarkMatches = true;
          let runPin: Awaited<
            ReturnType<NonNullable<typeof coreStore>["getRunBinding"]>
          > = null;
          let fetchedThreadSession: Awaited<
            ReturnType<NonNullable<typeof coreStore>["getThreadSession"]>
          > = null;
          if (coreLedger && coreStore) {
            const [currentTruncations, threadSession, fetchedPin] =
              await Promise.all([
                coreLedger.readTruncationCount(input.threadId).catch(() => 0),
                coreStore
                  .getThreadSession({
                    threadId: input.threadId,
                    ownerUserId: scope.actorId,
                    botId: scope.botId,
                    canonicalTarget: "native:dsh",
                  })
                  .catch(() => null),
                coreStore.getRunBinding(input.runId).catch(() => null),
              ]);
            runPin = fetchedPin;
            fetchedThreadSession = threadSession;
            if (
              threadSession &&
              threadSession.claimedByRunId === input.runId &&
              threadSession.watermark.truncationCount !== currentTruncations
            ) {
              truncationWatermarkMatches = false;
            }
          }
          const canonicallyCommitted =
            runPin?.state === "completed" && coreLedger
              ? await coreLedger
                  .isRunCanonicallyCommitted(input.threadId, input.runId)
                  .catch(() => false)
              : false;
          const gate = decideRecoveredBindingGate({
            recoveredRevision: reusedRun.binding_revision,
            truncationFloor,
            activeBindingMatches,
            truncationWatermarkMatches,
            recoveredStopRequested: Boolean(reusedRun.stop_requested),
            pin: runPin
              ? {
                  canonicalTarget: runPin.canonicalTarget,
                  state: runPin.state,
                }
              : null,
            canonicallyCommitted,
          });
          switch (gate.kind) {
            case "reject_edited":
              this.dshSettled = true;
              await this.configuration.binding.journal?.status(
                input.threadId,
                input.runId,
                gate.journalNextStatus,
              );
              await this.configuration.binding.gateway.abandonRun(input.runId);
              throw new Error(gate.errorMessage);
            case "quiet_settle_completed":
              this.dshSettled = gate.markExecutionSettled;
              await this.configuration.binding.journal?.status(
                input.threadId,
                input.runId,
                gate.journalNextStatus,
              );
              await this.configuration.binding.gateway.abandonRun(input.runId);
              emit({
                type: EventType.RUN_STARTED,
                threadId: input.threadId,
                runId: input.runId,
              } as BaseEvent);
              emit({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              } as BaseEvent);
              return;
            case "fail_closed_completed":
            case "fail_closed_terminated":
              this.dshSettled = gate.markExecutionSettled;
              await this.configuration.binding.journal?.status(
                input.threadId,
                input.runId,
                gate.journalNextStatus,
              );
              await this.configuration.binding.gateway.abandonRun(input.runId);
              throw new Error(gate.errorMessage);
            case "resume_dsh":
              if (coreLedger) {
                if (
                  fetchedThreadSession &&
                  fetchedThreadSession.status === "in_flight" &&
                  fetchedThreadSession.claimedByRunId === input.runId &&
                  fetchedThreadSession.claimedByAttempt === coreAttempt
                ) {
                  ledgerClaimed = true;
                  ledgerConfigFingerprint =
                    fetchedThreadSession.configFingerprint;
                } else if (continuingSegment) {
                  ledgerConfigFingerprint = resolveLedgerFingerprint();
                  ledgerClaimed = true;
                }
              }
              if (gate.forceAbort) active.abort.abort();
              break;
            default:
              assertNever(gate, "DshRuntimeAgent.recoveredBindingGate");
          }
        }
        const binding = await this.configuration.binding.bindings.getOrCreate({
          threadId: input.threadId,
          ownerUserId: scope.actorId,
          botId: scope.botId,
          runtimeId: target.id,
          revision,
        });
        activeDshRevision = binding.revision;
        active.sessionId = binding.sessionId;
        if (coreStore && !reusedRun && typeof coreStore.runInTx === "function") {
          // 切到新的 DSH 会话前，先停掉旧 DSH 会话与旧 provider 任务，再失效其他核心缓存。
          await retireOtherEngineSessions({
            runInTx: coreStore.runInTx,
            ownerUserId: scope.actorId,
            botId: scope.botId,
            threadId: input.threadId,
            keepCanonicalTarget: "native:dsh",
            keepRunId: input.runId,
            keepDshSessionId: binding.sessionId,
            retiredDshSessionIds: retiredDshSessionIds.filter(
              (sessionId) => sessionId !== binding.sessionId,
            ),
            localAgents: getProviderCoreStopBridge(scope.actorId),
            reason: "已切换到新的 DSH 会话，旧会话已停止。",
            timeoutMs: 3_000,
          }).catch(() => {});
        }
        await coreStore
          ?.transitionRunState({
            runId: input.runId,
            attempt: coreAttempt,
            fromStates: ["admitted", "running"],
            nextState: "running",
          })
          .catch(() => {});
        const tools = await this.toolsForRun(
          input,
          active.toolAbort.signal,
          contributed,
          !recovered,
        );
        const foldedMcp = foldMcpToolsForModel([...tools.values()]);
        markRunStage("assembled");
        const rawPreparedInput = this.configuration.prepareInput
          ? await this.configuration.prepareInput(input)
          : input;
        const messageHasImages = (message: Message | undefined) =>
          Boolean(
            message &&
              Array.isArray(message.content) &&
              message.content.some((part) => part.type === "image"),
          );
        const latestUserInPrepared = rawPreparedInput.messages.findLast(
          (message) => message.role === "user",
        );
        const latestNeedsImages = messageHasImages(latestUserInPrepared);
        const anyNeedsImages = rawPreparedInput.messages.some((message) =>
          messageHasImages(message),
        );
        const forwardedProps = input.forwardedProps as
          | { isSummarizationSession?: unknown }
          | undefined;
        const isSummarizationSession =
          forwardedProps?.isSummarizationSession === true;
        const scenarioRoute =
          this.configuration.scenarioFor && !this.configuration.plan
            ? await this.configuration
                .scenarioFor(isSummarizationSession ? "summarization" : "chat")
                .catch(() => null)
            : null;
        let routedEffort: ResolvedReasoningEffort = "default";
        let adaptiveModel: string | null = null;
        if (
          this.configuration.adaptiveRouter &&
          !this.configuration.plan &&
          scenarioRoute?.useAdaptive !== false
        ) {
          const decision = await this.configuration.adaptiveRouter
            .decideRoute({
              messages: rawPreparedInput.messages,
              fallbackModel:
                scenarioRoute?.model || this.configuration.connection.model,
              providerKind: this.configuration.connection.provider,
              ownerUserId: scope.actorId,
              isSummarizationSession,
              signal: active.toolAbort.signal,
            })
            .catch(() => null);
          if (decision) {
            adaptiveModel = decision.model || null;
            routedEffort = decision.effort;
          }
        }
        if (scenarioRoute)
          routedEffort = resolveScenarioEffort(
            scenarioRoute.effort,
            routedEffort,
          );
        const requestedModels = this.configuration.plan
          ? [this.configuration.plan.provider]
          : applyChatScenarioRoute({
              route: scenarioRoute ?? defaultScenarioRoute(),
              adaptiveModel,
              baseModel: this.configuration.connection.model,
              globalFallbacks: await this.configuration.fallbacks(),
            }).models;
        if (scenarioRoute && !this.configuration.plan) {
          void this.configuration
            .scenarioLog?.({
              scenario: isSummarizationSession ? "summarization" : "chat",
              consumer: "chat",
              configured: scenarioRouteOverrides(scenarioRoute).length > 0,
              chain: requestedModels.slice(),
              chosenModel: requestedModels[0] ?? null,
              outcome: "resolved",
            })
            ?.catch?.(() => {});
        }
        const catalog = await Promise.all(
          requestedModels.map(async (id) => {
            const info = this.configuration.plan
              ? {
                  contextWindow: 128_000,
                  maxOutputTokens: 16_000,
                  summaryThresholdTokens: undefined,
                  supportsImages: true,
                }
              : await this.configuration.modelInfo(id);
            const resolvedContextWindow = info.contextWindow ?? 128_000;
            const resolvedSummaryThreshold =
              typeof info.summaryThresholdTokens === "number" &&
              Number.isFinite(info.summaryThresholdTokens) &&
              info.summaryThresholdTokens > 0 &&
              info.summaryThresholdTokens < resolvedContextWindow
                ? info.summaryThresholdTokens
                : undefined;
            return {
              id,
              contextWindow: resolvedContextWindow,
              ...(resolvedSummaryThreshold !== undefined
                ? { summaryThresholdTokens: resolvedSummaryThreshold }
                : {}),
              maxTokens: info.maxOutputTokens ?? 32_000,
              input: info.supportsImages ? ["text", "image"] : ["text"],
            };
          }),
        );
        const imageCapable = catalog.filter((model) =>
          model.input.includes("image"),
        );
        if (latestNeedsImages && !imageCapable.length)
          throw new Error(
            "当前主模型和备用模型都不能读取这段对话中的图片，请选择支持图片的模型。",
          );
        const definitions =
          anyNeedsImages && imageCapable.length ? imageCapable : catalog;
        const stripHistoricalImages = anyNeedsImages && !imageCapable.length;
        const preparedInput = stripHistoricalImages
          ? {
              ...rawPreparedInput,
              messages: rawPreparedInput.messages.map((message) =>
                message.id !== latestUserInPrepared?.id &&
                Array.isArray(message.content) &&
                message.content.some((part) => part.type === "image")
                  ? ({
                      ...message,
                      content: message.content.map((part) =>
                        part.type === "image"
                          ? {
                              type: "text",
                              text: "[历史图片附件：当前模型不支持读取图片]",
                            }
                          : part,
                      ),
                    } as Message)
                  : message,
              ),
            }
          : rawPreparedInput;
        const models = definitions.map((model) => model.id);
        const contextWindow = Math.min(
          ...definitions.map((model) => model.contextWindow),
        );
        const summaryThresholds = definitions
          .map((model) => model.summaryThresholdTokens)
          .filter(
            (value): value is number =>
              typeof value === "number" &&
              Number.isFinite(value) &&
              value > 0 &&
              value < contextWindow,
          );
        const migrationBudget = summaryThresholds.length
          ? Math.min(contextWindow, ...summaryThresholds)
          : contextWindow;
        // The connection proxy maps effort to the upstream API. DSH's local
        // adapter cannot validate reasoning capabilities of custom model IDs.
        const [primary, ...fallbacks] = definitions.map((model) => ({
          provider: "configured",
          model: model.id,
          maxTokens: capScenarioMaxTokens(
            Math.min(model.maxTokens, Math.floor(contextWindow / 4)),
            scenarioRoute?.maxTokens ?? null,
          ),
        }));
        if (!primary) throw new Error("没有可用的模型。");
        const primarySupportsImages = Boolean(
          this.configuration.plan || definitions[0]?.input.includes("image"),
        );
        const identity = {
          sessionId: binding.sessionId,
          runId: input.runId,
          threadId: input.threadId,
          botId: scope.botId,
          actorId: scope.actorId,
          revision: binding.revision,
          generation: health.generation,
        };
        let projection!: DshEventProjection;
        const connection = this.configuration.connection;
        const quotaOptions: ModelProxyQuotaOptions | undefined = this
          .configuration.quota
          ? {
              ...this.configuration.quota,
              userId: this.configuration.quota.userId ?? scope.actorId,
            }
          : undefined;
        const modelProxy = this.configuration.plan
          ? createPlanModelProxy(
              this.configuration.plan,
              scope.botId,
              input,
              [...tools.keys()],
              active.toolAbort.signal,
              quotaOptions ? { quota: quotaOptions } : undefined,
            )
          : createModelConnectionProxy(
              connection,
              models,
              [...tools.keys()],
              active.toolAbort.signal,
              {
                stickyKey:
                  input.threadId || identity.sessionId || scope.actorId,
                ...(this.configuration.keyPool
                  ? { keyPool: this.configuration.keyPool }
                  : {}),
                ...(this.configuration.poolId
                  ? { poolId: this.configuration.poolId }
                  : {}),
                ...(quotaOptions ? { quota: quotaOptions } : {}),
                ...(foldedMcp.active
                  ? {
                      transformRequest:
                        createMcpLazyRequestTransform(foldedMcp),
                    }
                  : {}),
                ...(routedEffort !== "default"
                  ? { reasoningEffort: routedEffort }
                  : {}),
                ...(this.configuration.modelObserver
                  ? { observer: this.configuration.modelObserver }
                  : {}),
                ...(this.configuration.usageBreakdown
                  ? {
                      ownerUserId: scope.actorId,
                      usageKind: isSummarizationSession
                        ? ("summary" as const)
                        : ("chat" as const),
                      agentId: scope.botId,
                      scenario: isSummarizationSession
                        ? "summarization"
                        : "chat",
                      onUsageBreakdown: (event) =>
                        this.configuration.usageBreakdown?.record(event),
                    }
                  : {}),
              },
            );
        capability = registerDshGatewayCapability(
          this.configuration.binding.gateway,
          {
            bindingId: binding.bindingId,
            identity,
            input,
            tools: [...tools.values()],
            signal: active.toolAbort.signal,
            supportsImages: primarySupportsImages,
            ...(this.configuration.describeImage
              ? { describeImage: this.configuration.describeImage }
              : {}),
            steering,
            originContext,
            prepareSteering: async (messages) => {
              const prepared = this.configuration.prepareInput
                ? await this.configuration.prepareInput({ ...input, messages })
                : { ...input, messages };
              originContext.record(messages);
              const steerContext = buildMidTurnSteerContext(messages, {
                originCatalog: originContext.catalog(),
              });
              const instructions = [
                ...inboxInstructions(messages),
                ...(steerContext ? [steerContext] : []),
              ];
              return {
                messages: prepared.messages.map((message) => ({
                  id: message.id,
                  content: toDshUserContent([message]),
                })),
                instructions,
              };
            },
            modelProxy,
            continuationMessages: async (throughSeq) => {
              if (!projection)
                throw new Error("The DSH observer is not ready.");
              const missing = await client.eventsAfter(
                binding.sessionId,
                projection.cursor,
                throughSeq,
                active.toolAbort.signal,
              );
              for (const record of missing.records)
                projection.durable(record.event);
              return projection.snapshot();
            },
            ...(scope.initiator ? { initiator: scope.initiator } : {}),
          },
        );
        const users = preparedInput.messages.filter((x) => x.role === "user");
        const latest = users.at(-1);
        if (!latest) throw new Error("DSH requires a new user input.");
        const lastAssistant = preparedInput.messages.findLastIndex(
          (message) => message.role === "assistant",
        );
        const inputs = preparedInput.messages
          .slice(lastAssistant + 1)
          .filter((message) => message.role === "user");
        const at = preparedInput.messages.indexOf(inputs[0] ?? latest);
        const previous = preparedInput.messages
          .slice(0, at)
          .filter((x) => x.role !== "system");
        const systemMessagesText = preparedInput.messages
          .filter((message) => message.role === "system")
          .map(textOf);
        const inboxText = inboxInstructions(preparedInput.messages);
        const turnContext =
          this.configuration.turnContext ??
          resolveTurnContext({
            threadId: input.threadId,
            forwardedProps: input.forwardedProps,
          });
        const turnPrompt = this.configuration.promptWorkbench
          ? await this.configuration.promptWorkbench
              .snapshot()
              .catch(() => null)
          : null;
        const dynamicNames = new Set(
          contributed.map((surface) => surface.definition.name),
        );
        let effectivePromptText: string;
        let compiledDynamicMessages: string[] = [];
        if (this.configuration.compilePrompt) {
          const compiled = turnPrompt
            ? compileParentPromptWithWorkbench({
                turnPrompt,
                spec: {
                  targetCore: "native",
                  turnContext,
                  bot: { id: scope.botId, name: scope.botId },
                },
                tools: [...tools.values()],
                dynamicToolNames: dynamicNames,
              })
            : this.configuration.compilePrompt([...tools.values()], null);
          const resolvedCompiled = turnPrompt
            ? this.configuration.compilePrompt(
                [...tools.values()],
                turnPrompt.isModified("parent")
                  ? turnPrompt.resolve("parent")
                  : null,
              )
            : compiled;
          effectivePromptText = resolvedCompiled.systemPrompt;
          compiledDynamicMessages = resolvedCompiled.dynamicSystemMessages;
        } else {
          const assembledPrompt = this.configuration.prompt([
            ...tools.values(),
          ]);
          effectivePromptText = turnPrompt
            ? applyWorkbenchParentSlot({
                turnPrompt,
                assembledPrompt,
                systemMessagesText,
                inboxText,
                tools: [...tools.values()],
                dynamicToolNames: dynamicNames,
              })
            : assembledPrompt;
        }
        const request: DshBindingInput = {
          ...identity,
          prompt: [
            effectivePromptText,
            ...compiledDynamicMessages,
            ...systemMessagesText,
            ...inboxText,
          ]
            .filter(Boolean)
            .join("\n\n"),
          initialContext: migrationContext(previous, migrationBudget, {
            state: input.state,
            threadId: input.threadId,
          }),
          toolCapability: capability.capability,
          steering: Boolean(steering),
          model: {
            primary,
            fallbacks,
            // 首包空闲看门狗：既容纳深度推理模型的长思考，又防止上游半开静默挂死 25 分钟。
            firstOutputMs: DEFAULT_DSH_FIRST_OUTPUT_MS,
            contextWindow,
          },
          connection: buildDshModelConnectionConfig({
            toolGatewayUrl: this.configuration.binding.toolGatewayUrl,
            capability: capability.capability,
            provider: connection.provider,
            baseUrl: connection.baseUrl,
            plan: this.configuration.plan,
            models: definitions,
          }),
          tools: toDshToolDefinitions([...tools.values()]),
        };
        if (active.abort.signal.aborted && !recovered)
          throw new Error("This run was stopped before admission.");
        const owned = health.sessions.find(
          (session) =>
            session.sessionId === binding.sessionId &&
            session.runId === input.runId,
        );
        markRunStage("sent");
        if (recovered && owned)
          await client.reattach({
            ...identity,
            toolCapability: capability.capability,
            steering: Boolean(steering),
          });
        else await client.bind(request);
        const page = await client.eventsAfter(
          binding.sessionId,
          -1,
          recovered?.baseline,
        );
        let replaying = Boolean(recovered);
        const recoveredLifecycles = createEventLifecycles();
        const logicalTurnId = `${scope.botId}:${input.threadId}:${requestId}`;
        const replyGate = createStreamingReplyGateBuffer({
          turnId: logicalTurnId,
          context: turnContext,
          hasTools: tools.size > 0,
          ledger:
            this.configuration.replyGateLedger ?? defaultTurnRetryClaimLedger,
        });
        let finalGateResult: ReturnType<typeof replyGate.finalizeTurn> | null =
          null;
        let replyGateRetried = false;
        projection = new DshEventProjection(
          binding.sessionId,
          (event) => {
            if (replaying) {
              recoveredLifecycles.accept(event);
            } else {
              for (const gatedEvent of replyGate.acceptEvent(event)) {
                emit(gatedEvent);
              }
            }
          },
          input.messages,
          new Set([requestId, `${requestId}:reply-gate-retry`]),
        );
        projection.baseline(page.records, page.cursor);
        if (!recovered)
          await this.configuration.binding.journal?.accept({
            thread_id: input.threadId,
            run_id: input.runId,
            owner_user_id: scope.actorId,
            bot_id: scope.botId,
            session_id: binding.sessionId,
            binding_revision: binding.revision,
            generation: health.generation,
            baseline: page.cursor,
            input,
            initiator: scope.initiator ?? { kind: "person" },
            request_id: requestId,
          });
        emit({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        emit({
          type: EventType.CUSTOM,
          name: "chisabot.backend-owned-tools",
          value: { names: [...tools.keys()] },
        } as BaseEvent);
        const follow = new AbortController();
        followAbort = follow;
        let openedResolve!: () => void;
        let openedReject!: (error: unknown) => void;
        const opened = new Promise<void>((resolve, reject) => {
          openedResolve = resolve;
          openedReject = reject;
        });
        let streamError: unknown;
        let reconnecting: Promise<void> | undefined;
        let awaitingCatchup = false;
        const reconnect = () =>
          (reconnecting ??= (async () => {
            await reconnectVerifiedDshHost({
              target,
              actorId: scope.actorId,
              expectedGeneration: health.generation,
              getCurrentClient: () => client,
              setCurrentClient: (nextClient, nextEndpoint) => {
                client = active.client = nextClient;
                active.endpoint = nextEndpoint;
              },
              signal: follow.signal,
              stopSignal: active.abort.signal,
              maxDurationMs:
                this.configuration.reconnectMaxDurationMs ?? 5 * 60_000,
              onReconnecting: () => {
                if (!awaitingCatchup) {
                  awaitingCatchup = true;
                  emit({
                    type: EventType.CUSTOM,
                    name: "chisabot.connection",
                    value: { status: "reconnecting" },
                  } as BaseEvent);
                }
              },
              onReconnectTimeout: async () => {
                this.dshSettled = true;
                await this.configuration.binding.journal?.status(
                  input.threadId,
                  input.runId,
                  "interrupted",
                );
                await this.configuration.binding.gateway.abandonRun(
                  input.runId,
                );
              },
              onHostRestarted: async (current) => {
                if (current.ownerUserId === scope.actorId) {
                  this.dshSettled = true;
                  await this.configuration.binding.journal?.status(
                    input.threadId,
                    input.runId,
                    "interrupted",
                  );
                  await this.configuration.binding.gateway.abandonRun(
                    input.runId,
                  );
                }
              },
            });
          })().finally(() => {
            reconnecting = undefined;
          }));
        const observing = consumeDshFollowStream({
          sessionId: binding.sessionId,
          projection,
          signal: follow.signal,
          getClient: () => client,
          reconnect,
          onSnapshotApplied: (followedClient) => {
            if (replaying) {
              emit({
                type: EventType.MESSAGES_SNAPSHOT,
                messages: projection.snapshot(),
              } as BaseEvent);
              for (const opening of recoveredLifecycles.openings())
                emit(opening);
              replaying = false;
            }
            // A live transport alone is not a recovered transcript. Announce recovery
            // only after this connection's persisted prefix and live snapshot are applied.
            if (awaitingCatchup && followedClient === client) {
              awaitingCatchup = false;
              emit({
                type: EventType.CUSTOM,
                name: "chisabot.connection",
                value: { status: "online" },
              } as BaseEvent);
            }
            openedResolve();
          },
          onProjectionUnrecoverable: async (fatal) => {
            streamError = fatal;
            await this.stopActive(active);
            openedReject(fatal);
          },
          onFatalError: (failure) => {
            streamError = failure;
            openedReject(failure);
          },
        });
        await opened;
        const admittedUserIds = new Set<string>();
        for (const record of page.records) {
          if (record.event.type !== "user/message") continue;
          const rpcId = (
            record.event.data as
              | { source?: { kind?: unknown; rpcId?: unknown } }
              | undefined
          )?.source?.rpcId;
          if (typeof rpcId === "string" && rpcId) admittedUserIds.add(rpcId);
        }
        const pendingInputs = inputs.filter(
          (message) => !admittedUserIds.has(message.id),
        );
        const importedInputs = collectImportedHistoryMessages(
          preparedInput.messages,
          { state: input.state, threadId: input.threadId },
        );
        const content = toDshUserContent(
          pendingInputs.length ? pendingInputs : [latest],
          { importedMessages: importedInputs },
        );
        if (resolved.length)
          content.splice(0, content.length, {
            type: "text",
            text: `ChisaBot 已恢复并完成以下获授权操作。请根据这些真实回执继续，勿重复执行：\n${JSON.stringify(resolved.map((x) => ({ toolCallId: x.interruptId, result: x.payload })))}`,
          });
        // 分钟级时间只放在本轮 user content 尾部，不进入 DSH 的 system prompt 前缀（PERF-01）。
        content.push({ type: "text", text: currentTimeContext() });
        const receipt = await client.receipt(
          binding.sessionId,
          input.runId,
          requestId,
        );
        if (receipt.accepted || recovered) {
          promptSubmitted = true;
        }
        if (!receipt.accepted && !recovered?.stop_requested) {
          promptSubmitted = true;
          await coreStore
            ?.invalidateOtherEngineSessions({
              threadId: input.threadId,
              ownerUserId: scope.actorId,
              botId: scope.botId,
              keepCanonicalTarget: "native:dsh",
            })
            .catch(() => {});
          await client.prompt({
            sessionId: binding.sessionId,
            requestId,
            mode: "queue",
            content,
          });
        }
        if (recovered?.stop_requested) active.abort.abort();
        await this.configuration.binding.journal?.status(
          input.threadId,
          input.runId,
          "observing",
        );
        let waitAfterSeq = page.cursor;
        let idleProbes = 0;
        for (;;) {
          let result: { reason: string };
          do {
            if (
              (
                await this.configuration.binding.journal?.get(
                  input.threadId,
                  input.runId,
                )
              )?.stop_requested
            )
              active.abort.abort();
            if (streamError) throw streamError;
            try {
              if (active.abort.signal.aborted) await this.stopActive(active);
              result = await client.wait(binding.sessionId, {
                timeoutMs: 10_000,
                afterSeq: waitAfterSeq,
              });
            } catch {
              if (streamError) throw streamError;
              await reconnect();
              result = { reason: "timeout" };
            }
            if (result.reason === "timeout") {
              /*
               * 前台与恢复回合统一启用周期探活：先补拉已落盘事件避免错过刚完成的 turn/end，
               * 若内核中确已无在途执行（既非 running 也无等待决议或排队插话），及时收敛为
               * interrupted，不再拖死到 25 分钟墙钟。
               */
              let sawTurnEnd = false;
              try {
                const catchup = await client.eventsAfter(
                  binding.sessionId,
                  projection.cursor,
                );
                for (const record of catchup.records) {
                  if (record.event.seq > projection.cursor) {
                    projection.durable(record.event);
                    if (record.event.type === "turn/end") sawTurnEnd = true;
                  }
                }
              } catch {
                // 补拉失败由下一次 wait/reconnect 接管。
              }
              if (sawTurnEnd) {
                idleProbes = 0;
                result = { reason: "idle" };
                break;
              }
              let alive = true;
              try {
                const status = await client.health();
                const session = status.sessions.find(
                  (x) => x.sessionId === binding.sessionId,
                ) as DshExtendedHealthSession | undefined;
                alive = dshSessionHasActiveWork(session);
              } catch {
                // 探活失败按存活处理；下一次 wait 超时会重新检查。
              }
              if (alive) {
                idleProbes = 0;
              } else {
                idleProbes += 1;
                if (recovered || idleProbes >= 2) {
                  this.dshSettled = true;
                  await this.configuration.binding.journal?.status(
                    input.threadId,
                    input.runId,
                    "interrupted",
                  );
                  await this.configuration.binding.gateway.abandonRun(
                    input.runId,
                  );
                  throw new Error(
                    "执行内核中已没有这一轮的在途执行，本轮按未完成收尾。已完成的操作保留；未确认的操作需要核对后再继续。",
                  );
                }
              }
            } else {
              idleProbes = 0;
            }
          } while (result.reason === "timeout");
          if (active.abort.signal.aborted)
            await this.configuration.binding.gateway.whenIdle(
              input.threadId,
              input.runId,
            );
          const settled = await client.eventsAfter(
            binding.sessionId,
            projection.cursor,
          );
          for (const record of settled.records)
            if (record.event.seq > projection.cursor)
              projection.durable(record.event);
          if (!active.abort.signal.aborted) {
            if (isSteerCutReason(projection.lastReason)) {
              let shouldContinue = false;
              for (
                let attempt = 0;
                attempt < STEER_CUT_HEALTH_RETRIES;
                attempt++
              ) {
                const steerCheck = await client.health();
                const activeSession = steerCheck.sessions.find(
                  (x) => x.sessionId === binding.sessionId,
                ) as DshExtendedHealthSession | undefined;
                if (
                  activeSession &&
                  !activeSession.stopped &&
                  !activeSession.waiting &&
                  (activeSession.state !== "idle" ||
                    (activeSession.pendingInbox ?? 0) > 0 ||
                    activeSession.steerCutPending === true)
                ) {
                  shouldContinue = true;
                  break;
                }
                const extra = await client.eventsAfter(
                  binding.sessionId,
                  projection.cursor,
                );
                let progressed = false;
                for (const record of extra.records) {
                  if (record.event.seq > projection.cursor) {
                    projection.durable(record.event);
                    progressed = true;
                  }
                }
                if (progressed && !isSteerCutReason(projection.lastReason)) {
                  break;
                }
                if (attempt + 1 < STEER_CUT_HEALTH_RETRIES) {
                  await delay(STEER_CUT_HEALTH_RETRY_MS);
                }
              }
              if (shouldContinue) {
                waitAfterSeq = projection.cursor;
                continue;
              }
            } else {
              // 正常 turn/end 后若尾部 leftover steer 已自动转交为下一轮，继续等待直至真正空闲。
              const postTurnHealth = await client.health().catch(() => null);
              const activeSession = postTurnHealth?.sessions.find(
                (x) => x.sessionId === binding.sessionId,
              ) as DshExtendedHealthSession | undefined;
              if (
                activeSession &&
                !activeSession.stopped &&
                !activeSession.waiting &&
                (activeSession.state !== "idle" ||
                  (activeSession.pendingInbox ?? 0) > 0)
              ) {
                waitAfterSeq = projection.cursor;
                continue;
              }
              if (
                !activeSession?.waiting &&
                projection.lastReason?.kind === "completed"
              ) {
                const propsSchedule =
                  input.forwardedProps &&
                  typeof input.forwardedProps === "object" &&
                  !Array.isArray(input.forwardedProps)
                    ? (
                        input.forwardedProps as {
                          chisabotSchedule?: { manual?: unknown };
                        }
                      ).chisabotSchedule
                    : null;
                const gateOutcome = replyGate.finalizeTurn({
                  userText: textOf(latest),
                  waitingForApproval: false,
                  manual: propsSchedule?.manual === true,
                });
                if (
                  gateOutcome.decision.kind === "retry_once" &&
                  !replyGateRetried
                ) {
                  replyGateRetried = true;
                  replyGate.resetForRetry();
                  await client.prompt({
                    sessionId: binding.sessionId,
                    requestId: `${requestId}:reply-gate-retry`,
                    mode: "queue",
                    content: [
                      {
                        type: "text",
                        text: gateOutcome.decision.nudgeMessage,
                      },
                    ],
                  });
                  waitAfterSeq = projection.cursor;
                  continue;
                }
                finalGateResult = gateOutcome;
              }
            }
          }
          break;
        }
        this.dshSettled = true;
        follow.abort();
        await observing;
        if (streamError) throw streamError;
        const status = await client.health();
        const waiting = status.sessions.find(
          (x) => x.sessionId === binding.sessionId,
        )?.waiting;
        await this.configuration.binding.journal?.status(
          input.threadId,
          input.runId,
          waiting ? "waiting" : "projecting",
        );
        if (waiting) {
          const waitingGate =
            finalGateResult ??
            replyGate.finalizeTurn({
              userText: textOf(latest),
              waitingForApproval: true,
            });
          for (const gatedEvent of waitingGate.flushEvents) {
            emit(gatedEvent);
          }
          emit({
            type: EventType.CUSTOM,
            name: "chisabot.headless.waiting",
            value: waiting,
          } as BaseEvent);
          const continuation = waiting.continuation as
            | { toolCallId?: string }
            | undefined;
          emit({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            outcome: {
              type: "interrupt",
              interrupts: [
                {
                  id:
                    continuation?.toolCallId ??
                    String(waiting.requestId ?? "approval"),
                  reason: "human_input",
                  message: String(waiting.message ?? "等待你的决定。"),
                  metadata: { [CHISABOT_WAITING_METADATA]: waiting },
                },
              ],
            },
          } as BaseEvent);
        } else if (active.demotedToWorkerId) {
          emit({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            metadata: {
              demotedToWorkerId: active.demotedToWorkerId,
              reason: "demoted_to_background",
            },
          } as BaseEvent);
        } else if (
          active.abort.signal.aborted ||
          (projection.lastReason?.kind === "aborted" &&
            !isSteerCutReason(projection.lastReason))
        ) {
          if (coreLedger && ledgerClaimed && ledgerActorId && ledgerBotId) {
            await coreLedger
              .abortRunSession({
                threadId: input.threadId,
                ownerUserId: ledgerActorId,
                botId: ledgerBotId,
                canonicalTarget: "native:dsh",
                runId: input.runId,
                attempt: coreAttempt,
              })
              .catch(() => {});
          }
          await coreStore
            ?.transitionRunState({
              runId: input.runId,
              attempt: coreAttempt,
              fromStates: ACTIVE_CORE_PIN_STATES,
              nextState: "cancelled",
              failureCode: "core_cancelled",
            })
            .catch(() => {});
          emit({
            type: EventType.RUN_ERROR,
            threadId: input.threadId,
            runId: input.runId,
            code: "DSH_RUN_CANCELLED",
            message: "用户已停止这一轮。",
          } as BaseEvent);
        } else if (
          (projection.lastReason?.kind === "error" ||
            projection.lastReason?.kind === "interrupted") &&
          !emptyReplyAfterDelivery(
            projection.lastReason,
            projection.snapshot(),
            input.messages,
          )
        )
          throw new Error(
            projection.lastReason.error?.message ??
              "DSH execution was interrupted.",
          );
        else {
          const resolvedGate =
            finalGateResult ??
            replyGate.finalizeTurn({
              userText: textOf(latest),
            });
          for (const gatedEvent of resolvedGate.flushEvents) {
            emit(gatedEvent);
          }
          if (resolvedGate.decision.kind === "failed") {
            const failMsgId = `${input.runId}:reply-gate-failed`;
            emit({
              type: EventType.TEXT_MESSAGE_START,
              messageId: failMsgId,
              role: "assistant",
            } as BaseEvent);
            emit({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: failMsgId,
              delta: resolvedGate.decision.reason,
            } as BaseEvent);
            emit({
              type: EventType.TEXT_MESSAGE_END,
              messageId: failMsgId,
            } as BaseEvent);
          }
          if (coreLedger && ledgerClaimed && ledgerActorId && ledgerBotId) {
            await coreLedger
              .stageRunCompletion({
                threadId: input.threadId,
                ownerUserId: ledgerActorId,
                botId: ledgerBotId,
                canonicalTarget: "native:dsh",
                runId: input.runId,
                attempt: coreAttempt,
                externalSessionId: binding.sessionId,
                dshRevision: activeDshRevision,
              })
              .catch(() => {});
            coreLedger.registerPostCommitPromotion({
              threadId: input.threadId,
              ownerUserId: ledgerActorId,
              botId: ledgerBotId,
              canonicalTarget: "native:dsh",
              runId: input.runId,
              attempt: coreAttempt,
              configFingerprint: ledgerConfigFingerprint,
              onPromoted: () => {
                void coreStore
                  ?.transitionRunState({
                    runId: input.runId,
                    attempt: coreAttempt,
                    nextState: "completed",
                  })
                  .catch(() => {});
              },
            });
          }
          emit({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            metadata: {
              ...(resolvedGate.decision.kind === "silent"
                ? { replyGate: resolvedGate.decision }
                : {}),
              ...(projection.model &&
              projection.model.model !== this.configuration.connection.model
                ? {
                    modelFallback: {
                      from: this.configuration.connection.model,
                      to: projection.model.model,
                      reason: "unavailable",
                    },
                  }
                : {}),
              ...(projection.usage ? { usage: projection.usage } : {}),
              ...(readStepUsage(projection.usage)
                ? {
                    contextUsage: {
                      ...readStepUsage(projection.usage),
                      model:
                        projection.model?.model ??
                        this.configuration.connection.model,
                    },
                  }
                : {}),
            },
          } as BaseEvent);
        }
      };
      void work()
        .catch(async (error) => {
          // Leave an unreachable execution pending for reconciliation. Any failure before prompt
          // submission, or a verified absent/idle session on Host, must settle chisabot_dsh_runs
          // immediately so the thread never looks falsely busy for 5 minutes.
          if (!this.dshSettled) {
            let canSettleInterrupted = !promptSubmitted;
            if (!canSettleInterrupted && active.client && active.sessionId) {
              const probeTimeout = createDshTimeoutSignal(5000);
              try {
                const health = await active.client.health(probeTimeout.signal);
                const owned = health.sessions.find(
                  (session) =>
                    session.sessionId === active.sessionId &&
                    session.runId === active.runId,
                ) as DshExtendedHealthSession | undefined;
                if (!owned || !dshSessionHasActiveWork(owned)) {
                  canSettleInterrupted = true;
                }
              } catch {
                /* The durable pending run remains the recovery owner's responsibility. */
              } finally {
                probeTimeout.dispose();
              }
            }
            if (canSettleInterrupted) {
              this.dshSettled = true;
              await this.configuration.binding.journal
                ?.status(input.threadId, input.runId, "interrupted")
                .catch(() => {});
              await this.configuration.binding.gateway
                .abandonRun(input.runId)
                .catch(() => {});
            }
          }
          // 仅当本次 DSH 回合已终结（dshSettled=true）时才推进 pin 终态；
          // 若未终结且收到用户中止信号，推进到 stopping（允许恢复继续投递停机）；
          // 避免短暂断连保留 observing 待恢复时提前把 pin 锁死为 failed 污染恢复门禁。
          if (this.dshSettled) {
            if (coreLedger && ledgerClaimed && ledgerActorId && ledgerBotId) {
              await coreLedger
                .abortRunSession({
                  threadId: input.threadId,
                  ownerUserId: ledgerActorId,
                  botId: ledgerBotId,
                  canonicalTarget: "native:dsh",
                  runId: input.runId,
                  attempt: coreAttempt,
                })
                .catch(() => {});
            }
            await coreStore
              ?.transitionRunState({
                runId: input.runId,
                attempt: coreAttempt,
                fromStates: ACTIVE_CORE_PIN_STATES,
                nextState: active.abort.signal.aborted ? "cancelled" : "failed",
                failureCode: active.abort.signal.aborted
                  ? "core_cancelled"
                  : "core_dsh_unavailable",
              })
              .catch(() => {});
          } else if (active.abort.signal.aborted) {
            await coreStore
              ?.transitionRunState({
                runId: input.runId,
                attempt: coreAttempt,
                fromStates: ["admitted", "running", "awaiting_input"],
                nextState: "stopping",
              })
              .catch(() => {});
          }
          if (!this.dshSettled && isRecoveredRun && !emittedRunStarted) {
            // 恢复阶段在挂接执行流前遇到短暂断连：不落 DSH_RUNTIME_ERROR，
            // 向上抛给恢复调度器计次并在下一轮 15s 扫盘重试收敛。
            transientRecoveryError = error;
            return;
          }
          emit({
            type: EventType.RUN_ERROR,
            code: "DSH_RUNTIME_ERROR",
            message:
              error instanceof Error ? error.message : "DSH execution failed.",
          } as BaseEvent);
        })
        .finally(async () => {
          followAbort?.abort();
          capability?.close();
          active.toolAbort.abort(
            this.dshSettled ? PLAN_RUN_COMPLETED : undefined,
          );
          outerSignal?.removeEventListener("abort", onAbort);
          await releaseDshSessionAndClient({
            client: active.client,
            endpoint: active.endpoint,
            sessionId: active.sessionId,
            runId: active.runId,
            settled: this.dshSettled,
            aborted: active.abort.signal.aborted,
          });
          if (this.active === active) this.active = undefined;
          if (transientRecoveryError !== undefined) {
            subscriber.error(transientRecoveryError);
          } else {
            subscriber.complete();
          }
        });
      // A lost observer is not a Stop command: the execution continues and is persisted by its runner.
      return () => {};
    });
  }

  private stopActive(active: NonNullable<DshRuntimeAgent["active"]>) {
    active.abort.abort();
    active.toolAbort.abort();
    const coreStore =
      this.configuration.coreStore ?? this.configuration.binding.coreStore;
    void coreStore
      ?.transitionRunState({
        runId: active.runId,
        attempt: this.configuration.coreAttempt ?? 1,
        fromStates: ["admitted", "running", "awaiting_input"],
        nextState: "stopping",
      })
      .catch(() => {});
    void this.configuration.binding.onParentStop?.(active.runId);
    if (active.client && active.sessionId)
      active.stopping ??= sendDshStop({
        client: active.client,
        sessionId: active.sessionId,
        runId: active.runId,
      }).catch((error) => {
        active.stopping = undefined;
        throw error;
      });
    return active.stopping;
  }
  async pushMidTurn(input: {
    id: string;
    message: Message;
    mode: "steer" | "queue";
  }): Promise<{ delivered: boolean; action?: "cut" | "next-step" | "queued" }> {
    const active = this.active;
    if (
      !active?.client ||
      !active.sessionId ||
      !active.input ||
      active.abort.signal.aborted
    )
      return { delivered: false };
    try {
      const prepared = this.configuration.prepareInput
        ? await this.configuration.prepareInput({
            ...active.input,
            messages: [input.message],
          })
        : { ...active.input, messages: [input.message] };
      const content = toDshUserContent(prepared.messages);
      if (!content.length) return { delivered: false };
      const originCtx =
        active.originContext ??
        this.configuration.binding.gateway.originContextFor(active.runId) ??
        currentTurnOriginContext();
      originCtx?.record([input.message]);
      const steerContext = buildMidTurnSteerContext([input.message], {
        ...(originCtx ? { originCatalog: originCtx.catalog() } : {}),
      });
      const instructions = [
        ...inboxInstructions([input.message]),
        ...(steerContext ? [steerContext] : []),
      ];
      if (input.mode === "steer") {
        const result = await active.client.steer({
          sessionId: active.sessionId,
          runId: active.runId,
          requestId: input.id,
          content,
          ...(instructions.length ? { instructions } : {}),
        });
        return { delivered: true, action: result.action };
      }
      await active.client.prompt({
        sessionId: active.sessionId,
        requestId: input.id,
        mode: "queue",
        content,
      });
      return { delivered: true, action: "queued" };
    } catch {
      return { delivered: false };
    }
  }

  async updateMidTurnQueue(input: {
    itemId: string;
    action:
      | { kind: "steer" }
      | { kind: "remove" }
      | { kind: "edit"; text: string };
  }): Promise<{ updated: boolean; action?: "cut" | "next-step" | "queued" }> {
    const active = this.active;
    if (!active?.client || !active.sessionId || active.abort.signal.aborted)
      return { updated: false };
    try {
      const result = await active.client.updateQueuedItem({
        sessionId: active.sessionId,
        runId: active.runId,
        itemId: input.itemId,
        action:
          input.action.kind === "edit"
            ? {
                kind: "edit",
                content: [{ type: "text", text: input.action.text }],
              }
            : input.action,
      });
      return {
        updated: result.accepted,
        ...(result.action ? { action: result.action } : {}),
      };
    } catch {
      return { updated: false };
    }
  }

  inspectExecutionPhase(): TriageExecutionPhase {
    const active = this.active;
    if (!active || active.abort.signal.aborted) return "boundary";
    return this.configuration.binding.gateway.inspectExecutionPhase(
      active.runId,
    );
  }

  inspectActiveContext() {
    const active = this.active;
    if (!active || active.abort.signal.aborted) return null;
    const now = Date.now();
    return {
      runId: active.runId,
      phase: this.inspectExecutionPhase(),
      kernel: "dsh" as const,
      partialOutputExcerpt: active.visiblePartialText.slice(-600),
      elapsedMs: Math.max(0, now - active.startedAtMs),
      msSinceLastEvent: Math.max(0, now - active.lastEventAtMs),
      msSinceAttemptStart: Math.max(0, now - active.attemptStartedAtMs),
      hasEmittedFirstChunkInAttempt: active.hasEmittedFirstChunkInAttempt,
    };
  }

  async demoteActiveTurn(
    input: DemoteActiveTurnInput,
  ): Promise<DemoteActiveTurnResult> {
    const active = this.active;
    if (!active || active.abort.signal.aborted) {
      return { accepted: false, reason: "no_active_run" };
    }
    const partial = active.visiblePartialText.slice(-600);
    active.demotedToWorkerId = input.workerId;
    if (
      active.sessionId &&
      active.client &&
      typeof active.client.demote === "function"
    ) {
      try {
        const res = await active.client.demote({
          sessionId: active.sessionId,
          runId: active.runId,
          workerId: input.workerId,
          replacedByMessageId: input.replacedByMessageId,
          fork: true,
        });
        if (res?.accepted !== false) {
          return {
            accepted: true,
            mode:
              res?.mode ??
              (res?.forkedSessionId ? "dsh_fork" : "snapshot_handoff"),
            deferredToSafeBoundary: Boolean(res?.deferredToSafeBoundary),
            adoptedDshSessionId: res?.forkedSessionId ?? null,
            adoptedToolOperationId: res?.adoptedToolOperationId ?? null,
            visiblePartialText: res?.partialText ?? partial,
          };
        }
      } catch {
        // Fallback to clean stop + snapshot_handoff below.
      }
    }
    void this.stopActive(active)?.catch(() => {});
    return {
      accepted: true,
      mode: "snapshot_handoff",
      deferredToSafeBoundary: false,
      visiblePartialText: partial,
    };
  }

  override abortRun() {
    if (this.active) void this.stopActive(this.active)?.catch(() => {});
  }
  override clone(): DshRuntimeAgent {
    return new DshRuntimeAgent(this.configuration);
  }
}
