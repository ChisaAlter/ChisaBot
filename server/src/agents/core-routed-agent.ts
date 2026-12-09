import { createHash } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import {
  finalize,
  fromEvent,
  Observable,
  type Subscription,
  takeUntil,
} from "rxjs";
import type { CanonicalTargetId } from "../../../shared/agent-core";
import type { BotPersonaConfig } from "../../../shared/bot-persona";
import {
  resolveTurnContext,
  type TurnContext,
} from "../../../shared/turn-context";
import { PERSON_INITIATOR } from "../audit";
import { HeadlessToolsMiddleware } from "../computer/headless-tools";
import type { AgentCoreRuntime } from "../conversation-runtime";
import {
  EXECUTION_SETTLEMENT_PROTOCOL,
  type ExecutionSettlementParticipant,
  type ExecutionSettlementSnapshot,
  readExecutionSettlement,
} from "../conversations/dsh-settlement-kernel";
import type { TriageExecutionPhase } from "../conversations/mid-turn-triage";
import { redactPublicText } from "../public-error";
import {
  type AgentCoreEngineService,
  AgentCoreError,
  type PreparedAdmissionPin,
} from "./core-engine-service";
import type { CoreSessionLedger } from "./core-session-ledger";
import type { AgentCoreStore } from "./core-store";
import type { DshRuntimeAgent, DshRuntimeBinding } from "./dsh-runtime";
import { type CompiledTurnPrompt, compileTurnPrompt } from "./prompt-compiler";
import type { AgentActor } from "./profile-types";
import { ProviderCoreRuntimeAgent } from "./provider-core-runtime";

const PLAN_RUN_COMPLETED = "plan-run-completed";

export type CoreRoutedAgentConfig = {
  botId: string;
  botName: string;
  runtime: AgentCoreRuntime;
  whole: AbstractAgent;
  builtinAgent: AbstractAgent;
  buildDshAgent: (
    binding: DshRuntimeBinding,
    coreMeta?: {
      coreAttempt: number;
      coreConfigFingerprint: string;
      coreSessionLedger: CoreSessionLedger;
      coreStore: AgentCoreStore;
    },
  ) => Promise<DshRuntimeAgent>;
  signRun: (input: RunAgentInput) => string;
  prepareInput: (input: RunAgentInput) => Promise<RunAgentInput>;
  systemPromptPreview: () => string;
  providerCorePrompt?: (context: TurnContext) => CompiledTurnPrompt;
  botSystemPrompt?: string;
  botPersona?: BotPersonaConfig | null;
  standingInstructions?: string | null;
  turnContext?: TurnContext;
};

/**
 * 每回合动态核心路由器：在 `run(input)` 阶段按 `chisabot_run_core_bindings` 固定目标
 * 路由至 `DshRuntimeAgent`、`ProviderCoreRuntimeAgent` 或 ChisaBot 内置循环；
 * 严格 fail-closed，永不静默降级至 `builtin`。
 */
export class CoreRoutedAgent
  extends AbstractAgent
  implements ExecutionSettlementParticipant
{
  private config: CoreRoutedAgentConfig;
  private chatSurfaceToolsEnabled = false;
  private pinnedTargetHint?: {
    canonicalTarget: CanonicalTargetId;
    runId?: string;
  };
  private active?: {
    controller: AbortController;
    runId: string;
    stopped: boolean;
    resolvedKind?: "dsh" | "builtin" | "instance";
    inner?: AbstractAgent;
  };
  /** 跨越 RxJS Observable teardown 保留本轮已解析内层代理的结算快照，防止 teardown 清空 active 后丢失终态。 */
  private lastResolvedInner?: AbstractAgent;

  constructor(config: CoreRoutedAgentConfig) {
    super({ agentId: config.botId, description: config.botName });
    this.config = config;
  }

  /** 标记由聊天路由发起的回合，在路由到 `builtin` 时按需装载会话表面工具。 */
  enableChatSurfaceTools(): void {
    this.chatSurfaceToolsEnabled = true;
  }

  /** 绑定恢复阶段显式指定的固定核心提示（如来自 `chisabot_run_core_bindings` 或 `chisabot_dsh_runs`）。 */
  setPinnedTargetHint(
    canonicalTarget: CanonicalTargetId,
    runId?: string,
  ): void {
    this.pinnedTargetHint = { canonicalTarget, ...(runId ? { runId } : {}) };
  }

  /** 按目标核编译外部 `ProviderCore` 专属白名单提示词，杜绝注入网页/桌面专属工具幻觉。 */
  compileProviderCorePrompt(
    input?: Pick<RunAgentInput, "threadId" | "forwardedProps">,
  ): CompiledTurnPrompt {
    const turnContext =
      this.config.turnContext ??
      resolveTurnContext({
        threadId: input?.threadId,
        forwardedProps: input?.forwardedProps,
      });
    if (this.config.providerCorePrompt) {
      return this.config.providerCorePrompt(turnContext);
    }
    return compileTurnPrompt({
      targetCore: "provider_core",
      turnContext,
      bot: {
        id: this.config.botId,
        name: this.config.botName,
        systemPrompt: this.config.botSystemPrompt,
        persona: this.config.botPersona,
      },
      standingInstructions: this.config.standingInstructions,
    });
  }

  private async resolvePromptForEffectiveTarget(
    actor: AgentActor,
    input?: Pick<RunAgentInput, "threadId" | "forwardedProps">,
  ): Promise<{
    systemPrompt: string;
    systemPromptSha256: string;
    compiledProvider?: CompiledTurnPrompt;
  }> {
    const runtime = this.config.runtime;
    let isInstanceTarget = Boolean(
      this.pinnedTargetHint?.canonicalTarget.startsWith("instance:"),
    );
    if (
      !isInstanceTarget &&
      typeof runtime.coreEngineService.getBotCore === "function"
    ) {
      const botCore = await runtime.coreEngineService
        .getBotCore(actor, this.config.botId)
        .catch(() => null);
      if (botCore?.effectiveTarget.startsWith("instance:")) {
        isInstanceTarget = true;
      }
    }
    if (isInstanceTarget) {
      const compiledProvider = this.compileProviderCorePrompt(input);
      return {
        systemPrompt: compiledProvider.systemPrompt,
        systemPromptSha256: compiledProvider.sha256,
        compiledProvider,
      };
    }
    const systemPrompt = this.config.systemPromptPreview();
    const systemPromptSha256 = createHash("sha256")
      .update(systemPrompt)
      .digest("hex");
    return { systemPrompt, systemPromptSha256 };
  }

  /** 事务外预解析入队固定计划，供入队事务内经 `commitAdmissionPin(prepared, tx)` 原子落库。 */
  async prepareAdmissionPin(input: {
    actorId: string;
    threadId: string;
    runId: string;
  }): Promise<PreparedAdmissionPin | null> {
    const runtime = this.config.runtime;
    const actor = await runtime.actorFor(input.actorId);
    const { systemPromptSha256 } = await this.resolvePromptForEffectiveTarget(
      actor,
      { threadId: input.threadId },
    );
    return runtime.coreEngineService.prepareAdmissionPin({
      actor,
      botId: this.config.botId,
      threadId: input.threadId,
      runId: input.runId,
      systemPromptSha256,
    });
  }

  /** 为已持久化的 DSH 确认卡片恢复构造真正的 `DshRuntimeAgent`。 */
  async createDshAgentForConfirmation(): Promise<DshRuntimeAgent> {
    const dshBinding = this.config.runtime.dshBinding;
    if (!dshBinding) {
      throw new AgentCoreError(
        "DSH 执行内核当前未启用，无法恢复 DSH 确认操作。",
        409,
        "core_dsh_unavailable",
      );
    }
    return this.config.buildDshAgent(dshBinding);
  }

  readonly [EXECUTION_SETTLEMENT_PROTOCOL] = (): ExecutionSettlementSnapshot =>
    readExecutionSettlement(this.active?.inner ?? this.lastResolvedInner);

  async pushMidTurn(input: {
    id: string;
    message: Message;
    mode: "steer" | "queue";
  }): Promise<{ delivered: boolean; action?: "cut" | "next-step" | "queued" }> {
    const inner = this.active?.inner as
      | (AbstractAgent & {
          pushMidTurn?: (payload: typeof input) => Promise<{
            delivered: boolean;
            action?: "cut" | "next-step" | "queued";
          }>;
        })
      | undefined;
    if (typeof inner?.pushMidTurn === "function") {
      return inner.pushMidTurn(input);
    }
    return { delivered: false };
  }

  async updateMidTurnQueue(input: {
    itemId: string;
    action:
      | { kind: "steer" }
      | { kind: "remove" }
      | { kind: "edit"; text: string };
  }): Promise<{ updated: boolean; action?: "cut" | "next-step" | "queued" }> {
    const inner = this.active?.inner as
      | (AbstractAgent & {
          updateMidTurnQueue?: (payload: typeof input) => Promise<{
            updated: boolean;
            action?: "cut" | "next-step" | "queued";
          }>;
        })
      | undefined;
    if (typeof inner?.updateMidTurnQueue === "function") {
      return inner.updateMidTurnQueue(input);
    }
    return { updated: false };
  }

  inspectExecutionPhase(): TriageExecutionPhase {
    const inner = this.active?.inner as
      | (AbstractAgent & {
          inspectExecutionPhase?: () => TriageExecutionPhase;
        })
      | undefined;
    if (typeof inner?.inspectExecutionPhase === "function") {
      return inner.inspectExecutionPhase();
    }
    return "boundary";
  }

  getCapabilities() {
    return this.config.whole.getCapabilities?.() ?? Promise.resolve({});
  }

  override clone(): CoreRoutedAgent {
    const cloned = super.clone() as CoreRoutedAgent;
    cloned.config = this.config;
    cloned.chatSurfaceToolsEnabled = this.chatSurfaceToolsEnabled;
    cloned.pinnedTargetHint = this.pinnedTargetHint
      ? { ...this.pinnedTargetHint }
      : undefined;
    cloned.active = undefined;
    cloned.lastResolvedInner = undefined;
    return cloned;
  }

  override abortRun(): void {
    const active = this.active;
    if (active) {
      active.stopped = true;
      if (active.inner) {
        active.inner.abortRun();
        if (active.resolvedKind === "builtin") {
          active.controller.abort();
          void this.config.runtime.localAgents
            ?.stopChildrenForParentRun?.(active.runId)
            .catch(() => {});
        }
      } else {
        active.controller.abort();
      }
    }
    super.abortRun();
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const active: NonNullable<CoreRoutedAgent["active"]> = {
        controller: new AbortController(),
        runId: input.runId,
        stopped: false,
      };
      this.active = active;
      this.lastResolvedInner = undefined;
      let innerSub: Subscription | undefined;

      const emitFailClosed = (code: string, message: string) => {
        if (subscriber.closed) return;
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.RUN_ERROR,
          code,
          message: redactPublicText(message),
        } as BaseEvent);
        subscriber.complete();
      };

      const start = async () => {
        const runtime = this.config.runtime;
        const readRun = (runtime.toolBinding ?? runtime.dshBinding)?.readRun;
        if (!readRun) {
          throw new Error(
            "Core runtime requires a verified run assertion reader.",
          );
        }
        const scope = readRun(this.config.signRun(input));
        if (!scope) {
          throw new Error("Core runtime could not verify run assertion.");
        }
        const actor = await runtime.actorFor(scope.actorId);
        const { systemPromptSha256, compiledProvider } =
          await this.resolvePromptForEffectiveTarget(actor, input);

        let resolved: Awaited<
          ReturnType<AgentCoreEngineService["resolveForTurn"]>
        >;
        try {
          if (
            this.pinnedTargetHint &&
            (!this.pinnedTargetHint.runId ||
              this.pinnedTargetHint.runId === input.runId)
          ) {
            const existing = await runtime.coreEngineService.getPinnedRun(
              input.runId,
            );
            if (!existing) {
              const targetHint = this.pinnedTargetHint.canonicalTarget;
              const instanceId = targetHint.startsWith("instance:")
                ? targetHint.slice("instance:".length)
                : null;
              await runtime.coreEngineService.store.pinRun({
                runId: input.runId,
                threadId: input.threadId,
                ownerUserId: actor.id,
                botId: this.config.botId,
                canonicalTarget: targetHint,
                instanceId,
                configFingerprint: createHash("sha256")
                  .update(`${targetHint}:${systemPromptSha256}`)
                  .digest("hex"),
              });
            }
          }
          resolved = await runtime.coreEngineService.resolveForTurn({
            actor,
            botId: this.config.botId,
            threadId: input.threadId,
            runId: input.runId,
            systemPromptSha256,
          });
        } catch (error) {
          if (error instanceof AgentCoreError) {
            emitFailClosed(error.code ?? "CORE_UNAVAILABLE", error.message);
            return;
          }
          throw error;
        }

        if (
          active.stopped ||
          active.controller.signal.aborted ||
          subscriber.closed ||
          this.active !== active
        ) {
          if (!subscriber.closed) {
            subscriber.next({
              type: EventType.RUN_STARTED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent);
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent);
            subscriber.complete();
          }
          return;
        }

        if (resolved.kind === "dsh") {
          const dshBinding = runtime.dshBinding;
          if (!dshBinding) {
            emitFailClosed(
              "core_dsh_unavailable",
              "DSH 执行内核当前未启用或未就绪，请先前往「设置 → 智能体提供方」检查并探活 DSH。",
            );
            return;
          }
          const dshAgent = await this.config.buildDshAgent(dshBinding, {
            coreAttempt: resolved.binding.attempt,
            coreConfigFingerprint: resolved.configFingerprint,
            coreSessionLedger: runtime.coreEngineService.ledger,
            coreStore: runtime.coreEngineService.store,
          });
          if (
            active.stopped ||
            active.controller.signal.aborted ||
            subscriber.closed ||
            this.active !== active
          ) {
            if (!subscriber.closed) {
              subscriber.next({
                type: EventType.RUN_STARTED,
                threadId: input.threadId,
                runId: input.runId,
              } as BaseEvent);
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              } as BaseEvent);
              subscriber.complete();
            }
            return;
          }
          active.resolvedKind = "dsh";
          active.inner = dshAgent;
          this.lastResolvedInner = dshAgent;
          innerSub = dshAgent.run(input).subscribe({
            next: (event) => subscriber.next(event),
            error: (err) => subscriber.error(err),
            complete: () => subscriber.complete(),
          });
          if (active.stopped) dshAgent.abortRun();
          return;
        }

        if (resolved.kind === "instance") {
          if (!resolved.instance || !runtime.localAgents) {
            emitFailClosed(
              "core_instance_missing",
              "绑定的外部智能体核心不可用，请前往「设置 → 智能体提供方」检查实例状态。",
            );
            return;
          }
          if (
            active.stopped ||
            active.controller.signal.aborted ||
            subscriber.closed ||
            this.active !== active
          ) {
            if (!subscriber.closed) subscriber.complete();
            return;
          }
          const effectiveCompiledProvider =
            compiledProvider ?? this.compileProviderCorePrompt(input);
          const providerAgent = new ProviderCoreRuntimeAgent({
            botId: this.config.botId,
            botName: this.config.botName,
            ownerUserId: actor.id,
            instance: resolved.instance,
            workspaceRoot: resolved.workspaceRoot,
            profileOverride: resolved.profileOverride,
            configFingerprint: resolved.configFingerprint,
            configSnapshot: resolved.configSnapshot,
            pinnedRun: resolved.binding,
            systemPrompt: effectiveCompiledProvider.systemPrompt,
            coreStore: runtime.coreEngineService.store,
            coreSessionLedger: runtime.coreEngineService.ledger,
            localAgents: runtime.localAgents,
            prepareInput: this.config.prepareInput,
          });
          active.resolvedKind = "instance";
          active.inner = providerAgent;
          this.lastResolvedInner = providerAgent;
          innerSub = providerAgent.run(input).subscribe({
            next: (event) => subscriber.next(event),
            error: (err) => subscriber.error(err),
            complete: () => subscriber.complete(),
          });
          if (active.stopped) providerAgent.abortRun();
          return;
        }

        await runtime.coreEngineService.store
          .invalidateOtherEngineSessions({
            threadId: input.threadId,
            ownerUserId: actor.id,
            botId: this.config.botId,
            keepCanonicalTarget: "native:builtin",
          })
          .catch(() => {});
        await runtime.coreEngineService.store
          .transitionRunState({
            runId: input.runId,
            attempt: resolved.binding.attempt,
            nextState: "running",
          })
          .catch(() => {});

        const builtinAgent = this.config.builtinAgent.clone();
        let source$: Observable<BaseEvent>;
        const loadSurfaceTools = this.chatSurfaceToolsEnabled
          ? (runtime.toolBinding ?? runtime.dshBinding)?.loadSurfaceTools
          : undefined;
        if (loadSurfaceTools) {
          const surfaceTools = await loadSurfaceTools({
            actorId: actor.id,
            botId: this.config.botId,
            threadId: input.threadId,
            runId: input.runId,
            depth: 0,
            initiator: PERSON_INITIATOR,
          });
          source$ =
            surfaceTools.length > 0
              ? new HeadlessToolsMiddleware(
                  [...surfaceTools],
                  PERSON_INITIATOR,
                ).run(input, builtinAgent)
              : builtinAgent.run(input);
        } else {
          source$ = builtinAgent.run(input);
        }

        if (
          active.stopped ||
          active.controller.signal.aborted ||
          subscriber.closed ||
          this.active !== active
        ) {
          await runtime.coreEngineService.store
            .transitionRunState({
              runId: input.runId,
              attempt: resolved.binding.attempt,
              nextState: "cancelled",
            })
            .catch(() => {});
          if (!subscriber.closed) subscriber.complete();
          return;
        }

        active.resolvedKind = "builtin";
        active.inner = builtinAgent;
        this.lastResolvedInner = builtinAgent;

        let sawError = false;
        innerSub = source$
          .pipe(
            takeUntil(fromEvent(active.controller.signal, "abort")),
            finalize(() => {
              const finalState = active.stopped
                ? "cancelled"
                : sawError
                  ? "failed"
                  : "completed";
              void runtime.coreEngineService.store
                .transitionRunState({
                  runId: input.runId,
                  attempt: resolved.binding.attempt,
                  nextState: finalState,
                })
                .catch(() => {});
            }),
          )
          .subscribe({
            next: (event) => {
              if (event.type === EventType.RUN_ERROR) sawError = true;
              subscriber.next(event);
            },
            error: (err) => {
              sawError = true;
              subscriber.error(err);
            },
            complete: () => subscriber.complete(),
          });
      };

      void start().catch((error) => {
        if (!subscriber.closed) subscriber.error(error);
      });

      return () => {
        innerSub?.unsubscribe();
        if (this.active === active) this.active = undefined;
        active.controller.abort(PLAN_RUN_COMPLETED);
      };
    });
  }
}

export function isCoreRoutedAgent(
  agent: AbstractAgent,
): agent is CoreRoutedAgent {
  return agent instanceof CoreRoutedAgent;
}
