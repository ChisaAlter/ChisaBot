/**
 * `builtin:dsh`（`agent_dsh`）一等子代理执行器。
 *
 * 设计契约（architecture-spec.md §5.3）：
 * 1. 通过共享 `dsh-session-executor.ts` 在独立私有 child DSH session 中执行，**零父线程租约占用**，
 *    从根源消除 `dsh Core -> codex` 与 `codex Core -> dsh` 互调死锁；
 * 2. 强制服务端派生 `depth`、`ancestors: CanonicalTargetId[]` 与深度上限交集（严禁信任模型入参），
 *    拦截直接自环（`dsh -> dsh`）与间接环（`dsh -> codex -> dsh`）；
 * 3. 拥有独立有界并发槽位，容量耗尽时 fail-closed 立即拒绝，绝不占着父线程租约死等；
 * 4. 维护按 `taskId` / `parentRunId` / `parentTaskId` 索引的取消句柄，父回合 Stop 立即级联中止所有活跃子会话；
 * 5. 子代理不继承父线程完整历史与私密记忆，返回给父模型的摘要强制经 `markUntrusted()` 封装。
 */

import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/client";
import {
  BUILTIN_DSH_TARGET_ID,
  type CanonicalTargetId,
} from "../../../shared/agent-core";
import type { LocalAgentLine } from "../../../shared/local-agents";
import type { AuditInitiator } from "../audit";
import type { RuntimeModelConnection } from "../conversation-runtime";
import { createModelConnectionProxy } from "../conversations/model-connection-proxy";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import type { GrantedTool } from "../plugins/tools";
import { markUntrusted } from "../untrusted-content";
import {
  decideSubagentDelegation,
  type SubagentDelegationVerdict,
} from "./core-switching-state";
import {
  type DshChildDisposalStore,
  type DshRuntimeTarget,
  runIsolatedDshSession,
} from "./dsh-session-executor";

const DEFAULT_MAX_CONCURRENT_PER_USER = 3;
const DEFAULT_MAX_CONCURRENT_GLOBAL = 12;
const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;

export class DshSubagentError extends Error {
  constructor(
    message: string,
    readonly reason:
      | "cycle_detected"
      | "nesting_forbidden"
      | "max_depth_exceeded"
      | "capacity_exhausted"
      | "dsh_unavailable"
      | "execution_failed",
    readonly status: 400 | 403 | 409 | 503 = 409,
  ) {
    super(message);
    this.name = "DshSubagentError";
  }
}

/** 统一封装子代理返回给父模型的文本输出，防间接提示词注入。 */
export function wrapSubagentOutputForParent(
  text: string | null | undefined,
  source: string,
): string | null {
  if (typeof text !== "string" || !text.trim()) return null;
  return markUntrusted(text.trim(), source);
}

export type DshSubagentRunnerOptions = {
  targetFor: (actorId: string) => Promise<DshRuntimeTarget>;
  gateway: ReturnType<typeof createDshToolGateway>;
  toolGatewayUrl: string;
  disposalStore?: DshChildDisposalStore;
  resolveConnectionForAgent: (
    agentId: string,
  ) => Promise<RuntimeModelConnection>;
  modelInfo?: (modelId: string) => Promise<{
    maxOutputTokens?: number;
    contextWindow?: number;
    supportsImages?: boolean;
  }>;
  fallbacks?: (modelId: string) => Promise<readonly string[]>;
  /**
   * 为子代理构建受限工具集（取交集，绝不暴露父线程私有状态与 `agent_dsh` 自身）。
   * 未提供时子代理以纯思考/无工具模式运行。
   */
  resolveChildTools?: (input: {
    ownerUserId: string;
    botId: string;
    taskId: string;
    parentTaskId: string | null;
    parentRunId: string | null;
    childDepth: number;
    childAncestors: readonly CanonicalTargetId[];
    effectiveMaxDepth: number;
    allowNestedSubagents: boolean;
    parentInitiator: AuditInitiator | null;
    parentAllowedToolNames: readonly string[] | null;
  }) => Promise<readonly GrantedTool[]>;
  maxConcurrentPerUser?: number;
  maxConcurrentGlobal?: number;
  defaultTimeoutMs?: number;
};

export type DshSubagentExecuteInput = {
  taskId?: string;
  ownerUserId: string;
  botId: string;
  botName?: string | null;
  parentRunId?: string | null;
  parentTaskId?: string | null;
  /** 父回合已验证的发起身份（避免子会话无条件提权为 PERSON_INITIATOR）。 */
  parentInitiator?: AuditInitiator | null;
  /** 父回合授予的工具权限集合（子会话基础工具必须与其取交集）。 */
  parentAllowedToolNames?: readonly string[] | null;
  /** 服务端从已验证父执行派生，严禁由模型入参提供。 */
  parentDepth: number;
  /** 服务端从已验证父执行派生（Core 为 `[coreCanonicalId]`），严禁由模型入参提供。 */
  parentAncestors: readonly CanonicalTargetId[];
  allowNestedSubagents: boolean;
  ancestorMaxDepths: readonly number[];
  task: string;
  title?: string;
  extraInstructions?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  initiator?: AuditInitiator;
  onLine?: (
    kind: LocalAgentLine["kind"],
    text: string,
    step?: string | null,
  ) => void;
  onAgUiEvent?: (event: BaseEvent) => void;
};

export type DshSubagentExecuteResult = {
  taskId: string;
  runId: string;
  sessionId: string | null;
  ok: boolean;
  aborted: boolean;
  released: boolean;
  childDepth: number;
  childAncestors: CanonicalTargetId[];
  effectiveMaxDepth: number;
  /** 面向任务卡片展示的原始结果摘要。 */
  summary: string;
  /** 返回给父模型前经 `markUntrusted()` 封装的结果摘要。 */
  untrustedSummary: string | null;
  error: string | null;
  usage?: Record<string, unknown>;
};

type ActiveChildHandle = {
  taskId: string;
  ownerUserId: string;
  parentRunId: string | null;
  parentTaskId: string | null;
  controller: AbortController;
};

function buildSubagentSystemPrompt(input: {
  botName?: string | null;
  childDepth: number;
  effectiveMaxDepth: number;
  extraInstructions?: string;
}): string {
  const lines = [
    `你是 ChisaBot 的独立 DSH 子代理（${BUILTIN_DSH_TARGET_ID}），正在隔离的子会话中为${input.botName ? `「${input.botName}」` : "主机器人"}完成一项受委派的专项任务。`,
    "执行原则：",
    "- 你看不到主对话历史与用户私密记忆，请仅基于本次收到的任务说明与授权工具完成工作。",
    "- 直接给出清晰、结构化、可验证的结论；若缺少必要条件或工具受限，如实说明，不要编造。",
    `- 当前嵌套层级：${input.childDepth} / ${input.effectiveMaxDepth}；严禁尝试反向委派给祖先智能体或形成循环调用。`,
  ];
  if (input.extraInstructions?.trim()) {
    lines.push("", input.extraInstructions.trim());
  }
  return lines.join("\n");
}

function projectAgUiEventToLine(
  event: BaseEvent,
  onLine?: DshSubagentExecuteInput["onLine"],
): void {
  if (!onLine) return;
  if (event.type === EventType.TOOL_CALL_START) {
    const toolName = String(
      (event as BaseEvent & { toolCallName?: unknown }).toolCallName ?? "tool",
    );
    onLine("tool", `调用工具 ${toolName}`, `正在调用 ${toolName}`);
  } else if (event.type === EventType.TEXT_MESSAGE_END) {
    onLine("status", "DSH 子代理生成回复段落", "正在整理结论");
  }
}

export function createDshSubagentRunner(options: DshSubagentRunnerOptions) {
  const maxPerUser = Math.max(
    1,
    options.maxConcurrentPerUser ?? DEFAULT_MAX_CONCURRENT_PER_USER,
  );
  const maxGlobal = Math.max(
    1,
    options.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL,
  );
  const defaultTimeoutMs = Math.max(
    5_000,
    options.defaultTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS,
  );

  const activeByTaskId = new Map<string, ActiveChildHandle>();
  const activeCountByUser = new Map<string, number>();

  function hasCapacity(ownerUserId: string): boolean {
    if (activeByTaskId.size >= maxGlobal) return false;
    return (activeCountByUser.get(ownerUserId) ?? 0) < maxPerUser;
  }

  function validateDelegation(
    input: Pick<
      DshSubagentExecuteInput,
      | "ownerUserId"
      | "parentDepth"
      | "parentAncestors"
      | "allowNestedSubagents"
      | "ancestorMaxDepths"
    >,
  ): SubagentDelegationVerdict {
    return decideSubagentDelegation({
      parentDepth: input.parentDepth,
      parentAncestors: input.parentAncestors,
      targetCanonicalId: "native:dsh",
      allowNestedSubagents: input.allowNestedSubagents,
      ancestorMaxDepths: input.ancestorMaxDepths,
      capacityAvailable: hasCapacity(input.ownerUserId),
    });
  }

  function stopTask(
    taskId: string,
    reason = "父任务或用户已停止子代理。",
  ): boolean {
    const handle = activeByTaskId.get(taskId);
    if (!handle) return false;
    if (!handle.controller.signal.aborted) {
      handle.controller.abort(new Error(reason));
    }
    return true;
  }

  function stopByParentRun(parentRunId: string): number {
    if (!parentRunId) return 0;
    let count = 0;
    for (const handle of activeByTaskId.values()) {
      if (handle.parentRunId === parentRunId) {
        if (!handle.controller.signal.aborted) {
          handle.controller.abort(new Error("父回合已停止，级联中止子代理。"));
        }
        count++;
      }
    }
    return count;
  }

  function stopByParentTask(parentTaskId: string): number {
    if (!parentTaskId) return 0;
    let count = 0;
    for (const handle of activeByTaskId.values()) {
      if (handle.parentTaskId === parentTaskId) {
        if (!handle.controller.signal.aborted) {
          handle.controller.abort(
            new Error("父子代理任务已停止，级联中止子任务。"),
          );
        }
        count++;
      }
    }
    return count;
  }

  async function execute(
    input: DshSubagentExecuteInput,
  ): Promise<DshSubagentExecuteResult> {
    const verdict = validateDelegation(input);
    if (!verdict.allowed) {
      throw new DshSubagentError(
        verdict.message,
        verdict.reason,
        verdict.reason === "nesting_forbidden" ? 403 : 409,
      );
    }

    const taskId = input.taskId?.trim() || randomUUID();
    const childRunId = `dsh-sub:${taskId}`;
    const childThreadId = `subagent:${taskId}`;
    const controller = new AbortController();

    const forwardOuterAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(input.signal?.reason ?? new Error("父任务已取消。"));
      }
    };
    input.signal?.addEventListener("abort", forwardOuterAbort, { once: true });
    if (input.signal?.aborted) forwardOuterAbort();

    const handle: ActiveChildHandle = {
      taskId,
      ownerUserId: input.ownerUserId,
      parentRunId: input.parentRunId ?? null,
      parentTaskId: input.parentTaskId ?? null,
      controller,
    };
    activeByTaskId.set(taskId, handle);
    activeCountByUser.set(
      input.ownerUserId,
      (activeCountByUser.get(input.ownerUserId) ?? 0) + 1,
    );

    try {
      input.onLine?.("status", "正在连接隔离的 DSH 子会话", "启动 DSH 子代理");

      const [target, resolvedConn] = await Promise.all([
        options.targetFor(input.ownerUserId),
        options.resolveConnectionForAgent(input.botId),
      ]);

      const rawTools = options.resolveChildTools
        ? await options.resolveChildTools({
            ownerUserId: input.ownerUserId,
            botId: input.botId,
            taskId,
            parentTaskId: input.parentTaskId ?? null,
            parentRunId: input.parentRunId ?? null,
            childDepth: verdict.childDepth,
            childAncestors: verdict.childAncestors,
            effectiveMaxDepth: verdict.effectiveMaxDepth,
            allowNestedSubagents: input.allowNestedSubagents,
            parentInitiator: input.parentInitiator ?? input.initiator ?? null,
            parentAllowedToolNames: input.parentAllowedToolNames ?? null,
          })
        : [];
      // 严禁子 DSH 再次直接拿到自身工具 `agent_dsh` 或绕过嵌套链的裸设备工具 `device_agent_*`
      const childTools = rawTools.filter(
        (tool) =>
          tool.name !== "agent_dsh" && !tool.name.startsWith("device_agent_"),
      );

      const primaryModelId = resolvedConn.model.defaultModel;
      const fallbackIds = options.fallbacks
        ? (await options.fallbacks(primaryModelId).catch(() => [])).filter(
            (id) => id && id !== primaryModelId,
          )
        : [];
      const requestedModels = [primaryModelId, ...fallbackIds];
      const modelDefs = await Promise.all(
        requestedModels.map(async (id) => {
          const info = options.modelInfo
            ? await options.modelInfo(id).catch(() => ({}))
            : {};
          return {
            id,
            contextWindow:
              (info as { contextWindow?: number }).contextWindow ??
              DEFAULT_CONTEXT_WINDOW,
            maxTokens:
              (info as { maxOutputTokens?: number }).maxOutputTokens ??
              DEFAULT_MAX_OUTPUT_TOKENS,
            input: ["text"],
          };
        }),
      );
      const contextWindow = Math.min(...modelDefs.map((m) => m.contextWindow));
      const [primaryDef, ...fallbackDefs] = modelDefs;
      if (!primaryDef) {
        throw new DshSubagentError(
          "当前没有可用于 DSH 子代理的模型配置。",
          "execution_failed",
          503,
        );
      }
      const primary = {
        provider: "configured",
        model: primaryDef.id,
        maxTokens: Math.min(
          primaryDef.maxTokens,
          Math.floor(contextWindow / 4),
        ),
      };
      const fallbacks = fallbackDefs.map((m) => ({
        provider: "configured",
        model: m.id,
        maxTokens: Math.min(m.maxTokens, Math.floor(contextWindow / 4)),
      }));

      const baseUrl =
        resolvedConn.model.baseUrl ??
        (resolvedConn.model.provider === "anthropic"
          ? "https://api.anthropic.com"
          : "https://api.openai.com/v1");

      const modelProxy = createModelConnectionProxy(
        {
          provider: resolvedConn.model.provider,
          baseUrl,
          apiKey: resolvedConn.apiKey,
          useApiKey: resolvedConn.model.useApiKey,
          ...(resolvedConn.pooledKeys
            ? { pooledKeys: resolvedConn.pooledKeys }
            : {}),
        },
        requestedModels,
        childTools.map((tool) => tool.name),
        controller.signal,
        {
          stickyKey: childThreadId,
          ...(resolvedConn.keyPool ? { keyPool: resolvedConn.keyPool } : {}),
          ...(resolvedConn.poolId ? { poolId: resolvedConn.poolId } : {}),
        },
      );

      let textLineBuffer = "";
      const flushTextBuffer = () => {
        const trimmed = textLineBuffer.trim();
        textLineBuffer = "";
        if (trimmed) {
          input.onLine?.("text", trimmed);
        }
      };

      const outcome = await runIsolatedDshSession({
        target,
        gateway: options.gateway,
        toolGatewayUrl: options.toolGatewayUrl,
        actorId: input.ownerUserId,
        botId: input.botId,
        threadId: childThreadId,
        runId: childRunId,
        systemPrompt: buildSubagentSystemPrompt({
          botName: input.botName,
          childDepth: verdict.childDepth,
          effectiveMaxDepth: verdict.effectiveMaxDepth,
          extraInstructions: input.extraInstructions,
        }),
        taskPrompt: input.task,
        tools: childTools,
        connection: {
          provider: resolvedConn.model.provider,
          baseUrl,
          model: primaryModelId,
          ...(resolvedConn.model.plan ? { plan: resolvedConn.model.plan } : {}),
        },
        models: modelDefs,
        primary,
        fallbacks,
        contextWindow,
        modelProxy,
        initiator: input.initiator ?? { kind: "routine", id: childRunId },
        signal: controller.signal,
        timeoutMs: input.timeoutMs ?? defaultTimeoutMs,
        ...(options.disposalStore
          ? { disposalStore: options.disposalStore }
          : {}),
        onEvent: (event) => {
          input.onAgUiEvent?.(event);
          if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
            const delta = String(
              (event as BaseEvent & { delta?: unknown }).delta ?? "",
            );
            textLineBuffer += delta;
            if (textLineBuffer.includes("\n") || textLineBuffer.length >= 240) {
              flushTextBuffer();
            }
          } else {
            flushTextBuffer();
            projectAgUiEventToLine(event, input.onLine);
          }
        },
      });
      flushTextBuffer();

      const ok = outcome.ok && outcome.released;
      return {
        taskId,
        runId: outcome.runId,
        sessionId: outcome.sessionId,
        ok,
        aborted: outcome.aborted,
        released: outcome.released,
        childDepth: verdict.childDepth,
        childAncestors: verdict.childAncestors,
        effectiveMaxDepth: verdict.effectiveMaxDepth,
        summary: outcome.summary,
        untrustedSummary: wrapSubagentOutputForParent(
          outcome.summary,
          `subagent:${BUILTIN_DSH_TARGET_ID}`,
        ),
        error:
          outcome.error ??
          (!outcome.released
            ? "DSH 一次性子会话未能确认持久化销毁，已保留回收重试并阻止标记完成。"
            : null),
        usage: outcome.usage,
      };
    } finally {
      input.signal?.removeEventListener("abort", forwardOuterAbort);
      activeByTaskId.delete(taskId);
      const remaining = (activeCountByUser.get(input.ownerUserId) ?? 1) - 1;
      if (remaining <= 0) {
        activeCountByUser.delete(input.ownerUserId);
      } else {
        activeCountByUser.set(input.ownerUserId, remaining);
      }
    }
  }

  return {
    execute,
    validateDelegation,
    stopTask,
    stopByParentRun,
    stopByParentTask,
    hasCapacity,
    isRunning: (taskId: string) => activeByTaskId.has(taskId),
    activeCount: (ownerUserId?: string) =>
      ownerUserId
        ? (activeCountByUser.get(ownerUserId) ?? 0)
        : activeByTaskId.size,
  };
}

export type DshSubagentRunner = ReturnType<typeof createDshSubagentRunner>;
