import { createHash } from "node:crypto";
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
import { RENDER_UI_SHOWN } from "../../../shared/json-render/catalog";
import { LOCAL_AGENT_RESULT_MARKER } from "../../../shared/local-agents";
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
import { inboxInstructions } from "../conversations/inbox-message";
import type { TriageExecutionPhase } from "../conversations/mid-turn-triage";
import type { ModelKeyPool } from "../conversations/key-pool";
import {
  createModelConnectionProxy,
  type ModelProxyQuotaOptions,
} from "../conversations/model-connection-proxy";
import { createPlanModelProxy } from "../conversations/plan-model-proxy";
import type { DshRunJournal } from "../conversations/run-journal";
import { createEventLifecycles } from "../conversations/runner";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import type { ToolImagePart } from "../conversations/tool-images";
import type { ModelConnectionPooledKeyRuntime } from "../model-settings";
import type { GrantedTool } from "../plugins/tools";
import {
  composeParentPromptWithWorkbench,
  type PromptWorkbenchStore,
} from "../prompts/workbench-store";
import type { UsageBreakdownService } from "../quotas/usage-breakdown";
import { buildMidTurnSteerContext, currentSteerSession } from "../thread-inbox";
import { markUntrusted } from "../untrusted-content";
import {
  createTurnOriginContext,
  currentTurnOriginContext,
  type TurnOriginContext,
} from "../workers/origin-context";
import type { AdaptiveRouter } from "./adaptive-router";
import type { RunAssertion } from "./callback-token";
import {
  type CoreSessionLedger,
  computeCoreConfigFingerprint,
} from "./core-session-ledger";
import type { AgentCoreStore } from "./core-store";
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
import { prunePriorTurnPreambles } from "./preamble-prune";
import { currentRuntimeSurfaceTools } from "./runtime-tool-context";

export type { DshRuntimeTarget };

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
};

type Configuration = DshRuntimeConfiguration;

function priorCanonicalMessages(messages: readonly Message[]): Message[] {
  const users = messages.filter((x) => x.role === "user");
  const latest = users.at(-1);
  if (!latest) return [...messages];
  const lastAssistant = messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  const currentInputs = messages
    .slice(lastAssistant + 1)
    .filter((message) => message.role === "user");
  const cut = messages.indexOf(currentInputs[0] ?? latest);
  return cut > 0 ? messages.slice(0, cut) : [];
}

function schedulePostCommitPromotion(input: {
  ledger: CoreSessionLedger;
  store?: AgentCoreStore;
  threadId: string;
  ownerUserId: string;
  botId: string;
  runId: string;
  attempt: number;
  configFingerprint: string;
}): void {
  const delaysMs = [30, 120, 400, 1200];
  let idx = 0;
  const poll = () => {
    void input.ledger
      .confirmRunCommitted({
        threadId: input.threadId,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        canonicalTarget: "native:dsh",
        runId: input.runId,
        attempt: input.attempt,
        configFingerprint: input.configFingerprint,
      })
      .then((promoted) => {
        if (promoted) {
          void input.store
            ?.transitionRunState({
              runId: input.runId,
              attempt: input.attempt,
              nextState: "completed",
            })
            .catch(() => {});
          return;
        }
        if (idx < delaysMs.length) {
          const wait = delaysMs[idx++] ?? 500;
          const timer = setTimeout(poll, wait);
          timer.unref?.();
        }
      })
      .catch(() => {});
  };
  const firstTimer = setTimeout(poll, delaysMs[idx++] ?? 30);
  firstTimer.unref?.();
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

export function migrationContext(
  messages: readonly Message[],
  contextWindow: number,
): string | undefined {
  if (!messages.length) return undefined;
  // `previous` 已在调用侧排除当前轮用户输入，所有已闭合历史工作回合都可在迁移视图里裁剪过程话；
  // 持久化消息历史本身一字节不改，未闭合/停止/CB-150/纯记忆/仅 render_ui 回合保持原样。
  const pruned = prunePriorTurnPreambles(messages, {
    protectCurrentTurn: false,
  });
  if (!pruned.length) return undefined;
  // The complete original transcript remains in PostgreSQL. The runtime receives an explicitly
  // bounded continuation, with binary attachment contents represented by their historical names.
  const limit = Math.max(4000, Math.floor(contextWindow));
  const retained: unknown[] = [];
  let size = 0;
  for (const message of [...pruned].reverse()) {
    const clipPlain = (text: string, max = 8000): string =>
      text.length > max
        ? `${text.slice(0, Math.min(6000, max - 1200))}\n[长内容节选；完整原文保留在旧对话]\n${text.slice(-1000)}`
        : text;
    const rawPlainText =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .map(
                (part: { type: string; text?: string; filename?: string }) =>
                  part.type === "text"
                    ? (part.text ?? "")
                    : `[历史附件 ${String(part.filename ?? part.type).slice(0, 200)}]`,
              )
              .join("\n")
          : "";
    const isSubagentDelivery =
      message.role === "user" &&
      ((typeof message.id === "string" &&
        (message.id.startsWith("local-agent-result-") ||
          message.id.startsWith("worker-result-"))) ||
        rawPlainText.includes(LOCAL_AGENT_RESULT_MARKER) ||
        rawPlainText.includes("⟦chisabot:worker-result:"));

    // 严格先截断原始字段再封装不可信边界，严禁截断操作切穿 `<untrusted_data>` 标签。
    let safeContent: string;
    if (
      message.role === "assistant" ||
      message.role === "tool" ||
      isSubagentDelivery
    ) {
      const clipped = clipPlain(rawPlainText, 8000);
      safeContent = !clipped
        ? ""
        : message.role === "assistant"
          ? markUntrusted(clipped, "prior assistant output")
          : message.role === "tool"
            ? markUntrusted(clipped, "prior tool result")
            : markUntrusted(clipped, "prior subagent delivery");
    } else if (typeof message.content === "string") {
      safeContent = clipPlain(message.content, 8000);
    } else if (Array.isArray(message.content)) {
      let remainingTextBudget = 8000;
      const parts: string[] = [];
      for (const part of message.content as Array<{
        type: string;
        text?: string;
        filename?: string;
      }>) {
        if (part.type === "text") {
          const raw = part.text ?? "";
          if (!raw) continue;
          if (remainingTextBudget <= 0) continue;
          const clipped =
            raw.length > remainingTextBudget
              ? remainingTextBudget > 1600
                ? clipPlain(raw, remainingTextBudget)
                : `${raw.slice(0, remainingTextBudget)}\n[长内容节选；完整原文保留在旧对话]`
              : raw;
          remainingTextBudget = Math.max(0, remainingTextBudget - raw.length);
          parts.push(clipped);
        } else {
          const safeName = String(part.filename ?? part.type).slice(0, 200);
          parts.push(
            markUntrusted(
              `[历史附件 ${safeName}]`,
              "prior attachment metadata",
            ),
          );
        }
      }
      safeContent = parts.join("\n");
    } else {
      safeContent = "";
    }
    const entry = {
      id: message.id,
      role: message.role,
      content: safeContent,
      ...(message.role === "assistant" && message.toolCalls
        ? {
            toolCalls: message.toolCalls.map((call) => ({
              id: call.id,
              name: call.function.name,
              args: markUntrusted(
                call.function.arguments.slice(0, 2000),
                "prior assistant tool call",
              ),
            })),
          }
        : {}),
      ...(message.role === "tool" ? { toolCallId: message.toolCallId } : {}),
    };
    const length = JSON.stringify(entry).length;
    if (size + length > limit) break;
    retained.unshift(entry);
    size += length;
  }
  return JSON.stringify({
    kind: "legacy-continuation",
    omittedMessages: pruned.length - retained.length,
    note: "这是已发生的历史；只继续新的请求，不重新执行历史工具。",
    messages: retained,
  });
}

const STEER_CUT_HEALTH_RETRIES = 5;
const STEER_CUT_HEALTH_RETRY_MS = 50;

/** Transitional AG-UI adapter: the existing clients consume events; DSH owns persistent execution. */
export class DshRuntimeAgent extends AbstractAgent {
  readonly acknowledgesStop = true;
  executionSettled = false;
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
    this.executionSettled = false;
    return guaranteeFinalAnswer(this.runStream(input));
  }

  private runStream(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const active = {
        abort: new AbortController(),
        toolAbort: new AbortController(),
        runId: input.runId,
        input,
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
        const resolved =
          input.resume?.filter((x) => x.status === "resolved") ?? [];
        const requestId = resolved.length
          ? `${input.runId}:resume:${resolved.map((item) => item.interruptId).join(",")}`
          : input.messages.findLast((message) => message.role === "user")?.id;
        if (!requestId) throw new Error("DSH requires a new user input.");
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
        if (previousRun?.stop_requested) active.abort.abort();
        if (recovered && recovered.generation !== health.generation) {
          // Read the old durable execution before reporting the restart. No prompt or tool is
          // reissued: an API process may have missed its last committed output.
          const replay = new DshEventProjection(
            recovered.session_id,
            emit,
            recovered.input.messages,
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
          this.executionSettled = true;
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
        if (coreLedger && !recovered) {
          const priorCanonical = priorCanonicalMessages(input.messages);
          const promptHash = createHash("sha256")
            .update(this.configuration.prompt(this.configuration.tools))
            .digest("hex");
          ledgerConfigFingerprint =
            this.configuration.coreConfigFingerprint ??
            computeCoreConfigFingerprint({
              canonicalTarget: "native:dsh",
              model: this.configuration.connection.model,
              baseUrl: this.configuration.connection.baseUrl,
              systemPromptSha256: promptHash,
            });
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
        } else if (recovered) {
          revision = recovered.binding_revision;
        }
        activeDshRevision = revision;
        if (recovered) {
          // 分别校验截断水位、当前活跃绑定（session/revision）与核心绑定状态：
          // 合法的跨核心切回（如 dsh → 外部 → dsh 分配 revision 2）在未截断时 active binding 仍匹配，
          // 绝不因 binding_revision > truncationFloor 被误判为对话编辑。
          const activeBinding = await this.configuration.binding.bindings
            .get(input.threadId)
            .catch(() => null);
          let editedOrSuperseded =
            recovered.binding_revision < truncationFloor ||
            !activeBinding ||
            activeBinding.sessionId !== recovered.session_id ||
            activeBinding.revision !== recovered.binding_revision;
          if (!editedOrSuperseded && coreLedger && coreStore) {
            const [currentTruncations, threadSession, runPin] =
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
            if (
              threadSession &&
              threadSession.claimedByRunId === input.runId &&
              threadSession.watermark.truncationCount !== currentTruncations
            ) {
              editedOrSuperseded = true;
            }
            if (
              runPin &&
              (runPin.canonicalTarget !== "native:dsh" ||
                runPin.state === "cancelled" ||
                runPin.state === "failed" ||
                runPin.state === "completed")
            ) {
              editedOrSuperseded = true;
            }
          }
          if (editedOrSuperseded) {
            await this.configuration.binding.journal?.status(
              input.threadId,
              input.runId,
              "interrupted",
            );
            await this.configuration.binding.gateway.abandonRun(input.runId);
            throw new Error("这段对话已被编辑，旧版本的执行不能写入当前对话。");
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
        const [primary, ...fallbacks] = definitions.map((model, index) => ({
          provider: "configured",
          model: model.id,
          maxTokens: capScenarioMaxTokens(
            Math.min(model.maxTokens, Math.floor(contextWindow / 4)),
            scenarioRoute?.maxTokens ?? null,
          ),
          ...(index === 0 && routedEffort !== "default"
            ? { reasoningEffort: routedEffort }
            : {}),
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
        const baseAssembledPrompt = this.configuration.prompt([
          ...tools.values(),
        ]);
        const systemMessagesText = preparedInput.messages
          .filter((message) => message.role === "system")
          .map(textOf);
        const inboxText = inboxInstructions(preparedInput.messages);
        let effectiveBasePrompt = baseAssembledPrompt;
        if (this.configuration.promptWorkbench) {
          const turnPrompt = await this.configuration.promptWorkbench
            .snapshot()
            .catch(() => null);
          if (turnPrompt) {
            const dynamicNames = new Set(
              contributed.map((surface) => surface.definition.name),
            );
            effectiveBasePrompt = composeParentPromptWithWorkbench({
              turnPrompt,
              baseAssembledPrompt,
              systemMessagesText,
              inboxText,
              tools: [...tools.values()],
              dynamicToolNames: dynamicNames,
            });
          }
        }
        const request: DshBindingInput = {
          ...identity,
          prompt: [
            effectiveBasePrompt,
            ...systemMessagesText,
            ...inboxText,
          ].join("\n\n"),
          initialContext: migrationContext(previous, migrationBudget),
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
        projection = new DshEventProjection(
          binding.sessionId,
          (event) => {
            if (replaying) recoveredLifecycles.accept(event);
            else emit(event);
          },
          recovered?.input.messages ?? input.messages,
          new Set([requestId]),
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
              ...(recovered ? { maxDurationMs: 5 * 60_000 } : {}),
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
                this.executionSettled = true;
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
                  this.executionSettled = true;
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
        const content = toDshUserContent(
          pendingInputs.length ? pendingInputs : [latest],
        );
        if (resolved.length)
          content.splice(0, content.length, {
            type: "text",
            text: `ChisaBot 已恢复并完成以下获授权操作。请根据这些真实回执继续，勿重复执行：\n${JSON.stringify(resolved.map((x) => ({ toolCallId: x.interruptId, result: x.payload })))}`,
          });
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
                  this.executionSettled = true;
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
            }
          }
          break;
        }
        this.executionSettled = true;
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
            schedulePostCommitPromotion({
              ledger: coreLedger,
              store: coreStore,
              threadId: input.threadId,
              ownerUserId: ledgerActorId,
              botId: ledgerBotId,
              runId: input.runId,
              attempt: coreAttempt,
              configFingerprint: ledgerConfigFingerprint,
            });
          }
          emit({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            metadata: {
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
          if (!this.executionSettled) {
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
              this.executionSettled = true;
              await this.configuration.binding.journal
                ?.status(input.threadId, input.runId, "interrupted")
                .catch(() => {});
              await this.configuration.binding.gateway
                .abandonRun(input.runId)
                .catch(() => {});
            }
          }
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
              nextState: active.abort.signal.aborted ? "cancelled" : "failed",
              failureCode: active.abort.signal.aborted
                ? "core_cancelled"
                : "core_dsh_unavailable",
            })
            .catch(() => {});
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
            this.executionSettled ? PLAN_RUN_COMPLETED : undefined,
          );
          outerSignal?.removeEventListener("abort", onAbort);
          await releaseDshSessionAndClient({
            client: active.client,
            endpoint: active.endpoint,
            sessionId: active.sessionId,
            runId: active.runId,
            settled: this.executionSettled,
            aborted: active.abort.signal.aborted,
          });
          if (this.active === active) this.active = undefined;
          subscriber.complete();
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

  override abortRun() {
    if (this.active) void this.stopActive(this.active)?.catch(() => {});
  }
  override clone(): DshRuntimeAgent {
    return new DshRuntimeAgent(this.configuration);
  }
}
