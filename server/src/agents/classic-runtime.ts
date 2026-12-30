import { createHash } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  type RunAgentInput,
} from "@ag-ui/client";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import {
  jsonSchema,
  type LanguageModel,
  type ModelMessage,
  stepCountIs,
  streamText,
  type ToolCallRepairFunction,
  type ToolSet,
} from "ai";
import { Observable } from "rxjs";
import type { z } from "zod";
import type {
  ActiveToolSummary,
  TriageExecutionPhase,
} from "../../../shared/interaction-protocol";
import { buildLengthTruncationContinuation } from "../../../shared/model-routing";
import { meterLanguageModel } from "../context-usage";
import {
  MID_TURN_CONTROL_PROTOCOL,
  type MidTurnControlCapability,
  type MidTurnControlParticipant,
} from "../conversations/mid-turn-control";
import { wrapImportedMessagesForModel } from "../imported-history";
import {
  applyWorkbenchParentSlot,
  compileParentPromptWithWorkbench,
  type PromptWorkbenchStore,
} from "../prompts/workbench-store";
import type {
  ModelCallContext,
  ModelCallMeter,
} from "../quotas/model-call-meter";
import { currentTimeContext } from "./current-date";
import { prunePriorTurnPreambles } from "./preamble-prune";
import type { CompiledTurnPrompt } from "./prompt-compiler";
import { pruneSkillLoadResults } from "./skill-content-prune";

/** Compatibility for existing builtin bindings. New DSH bindings own their own loop. */
export type ClassicAgentConfiguration =
  | {
      model: LanguageModel;
      prompt?: string;
      compiledPrompt?: CompiledTurnPrompt;
      compilePrompt?: (parentOverride: string | null) => CompiledTurnPrompt;
      promptWorkbench?: PromptWorkbenchStore;
      apiKey?: string;
      maxSteps?: number;
      /** PERF-04：builtin kernel 的模型调用统一走配额与用量账本。 */
      meter?: ModelCallMeter;
      meterContext?: Omit<ModelCallContext, "model">;
      /** 折叠 MCP schema 后，把模型直接调用的 mcp__* 名称修复为 mcp_call。 */
      repairToolCall?: ToolCallRepairFunction<ToolSet>;
      tools?: {
        name: string;
        description: string;
        effect?: "read" | "write" | "yield";
        parameters: z.ZodType;
        execute: (
          args: unknown,
          context?: { toolCallId: string; abortSignal?: AbortSignal },
        ) => Promise<unknown>;
      }[];
    }
  | {
      type: "custom";
      factory: () => AsyncIterable<BaseEvent>;
    };

const contentResult = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value ?? null);
const resultOutput = (value: unknown) =>
  typeof value === "string"
    ? { type: "text" as const, value }
    : { type: "json" as const, value: value as never };

function systemTextOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      "type" in part &&
      (part as { type?: unknown }).type === "text" &&
      "text" in part &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n")
    .trim();
}

/** Product history stays AG-UI; only the provider boundary converts it to AI SDK messages. */
export function modelMessages(
  input: RunAgentInput,
  prompt?: string,
  extraSystemMessages?: readonly string[],
  options?: { now?: Date },
): ModelMessage[] {
  const outboundMessages = wrapImportedMessagesForModel(
    prunePriorTurnPreambles(pruneSkillLoadResults(input.messages).messages),
    { state: input.state, threadId: input.threadId },
  );
  const names = new Map<string, string>();
  for (const message of outboundMessages)
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? [])
        names.set(call.id, call.function.name);
    }
  const messages: ModelMessage[] = [];
  const systemMessagesFromInput = outboundMessages
    .filter((message) => message.role === "system")
    .map((message) => systemTextOf(message.content))
    .filter(Boolean);
  const system: Array<string | undefined> = [
    prompt,
    ...(extraSystemMessages ?? []),
    ...systemMessagesFromInput,
    ...input.context.map(
      (context) => `${context.description}:\n${context.value}`,
    ),
  ];
  if (input.state && Object.keys(input.state).length)
    system.push(`Application state:\n${JSON.stringify(input.state)}`);
  const dedupedSystem: string[] = [];
  const seenSystem = new Set<string>();
  for (const part of system) {
    const clean = part?.trim();
    if (!clean || seenSystem.has(clean)) continue;
    seenSystem.add(clean);
    dedupedSystem.push(clean);
  }
  if (dedupedSystem.length > 0)
    messages.push({
      role: "system",
      content: dedupedSystem.join("\n\n"),
    });
  const answered = new Set<string>();
  for (const message of outboundMessages) {
    if (message.role === "user") {
      if (typeof message.content === "string")
        messages.push({ role: "user", content: message.content });
      else {
        const content: Exclude<
          Extract<ModelMessage, { role: "user" }>["content"],
          string
        > = [];
        for (const part of message.content) {
          if (part.type === "text")
            content.push({ type: "text", text: part.text });
          else if ("source" in part) {
            const source = part.source;
            if (source.type === "file")
              throw new Error(
                "The attachment must be loaded before model execution.",
              );
            const data =
              source.type === "url" ? new URL(source.value) : source.value;
            if (part.type === "image")
              content.push({
                type: "image",
                image: data,
                mediaType: source.mimeType,
              });
            else
              content.push({
                type: "file",
                data,
                mediaType: source.mimeType ?? "application/octet-stream",
              });
          }
        }
        messages.push({ role: "user", content });
      }
    } else if (message.role === "assistant") {
      messages.push({
        role: "assistant",
        content: [
          ...(message.content
            ? [{ type: "text" as const, text: message.content }]
            : []),
          ...(message.toolCalls ?? []).map((call) => ({
            type: "tool-call" as const,
            toolCallId: call.id,
            toolName: call.function.name,
            input: JSON.parse(call.function.arguments || "{}"),
          })),
        ],
      });
    } else if (message.role === "tool") {
      answered.add(message.toolCallId);
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: message.toolCallId,
            toolName: names.get(message.toolCallId) ?? "unknown",
            output: resultOutput(message.content),
          },
        ],
      });
    }
  }
  for (const entry of input.resume ?? [])
    if (!answered.has(entry.interruptId)) {
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: entry.interruptId,
            toolName: names.get(entry.interruptId) ?? "unknown",
            output: resultOutput(
              entry.status === "cancelled"
                ? { status: "cancelled" }
                : (entry.payload ?? { status: "resolved" }),
            ),
          },
        ],
      });
    }
  if (messages.some((message) => message.role !== "system")) {
    // 分钟级时间放在所有缓存断点之后的动态尾部，不进入稳定 system 前缀（PERF-01）。
    messages.push({
      role: "user",
      content: currentTimeContext(options?.now),
    });
  }
  return messages;
}

function configuredModel(
  config: Extract<ClassicAgentConfiguration, { model: unknown }>,
): LanguageModel {
  if (typeof config.model !== "string") return config.model;
  const slash = config.model.indexOf("/");
  const provider = config.model.slice(0, slash),
    model = config.model.slice(slash + 1);
  if (provider === "openai")
    return createOpenAI({ apiKey: config.apiKey })(model);
  if (provider === "anthropic")
    return createAnthropic({ apiKey: config.apiKey })(model);
  throw new Error(`Unsupported builtin model provider: ${provider}`);
}

/**
 * 内置内核平台 AG-UI `toolCallId`（同时作为 `context.toolCallId`、`call_key` 与前端 `item.id`/`callKey` 唯一同源字符串）：
 * `tc_<sha256(threadId + NUL + runId + NUL + seq + NUL + rawId) 前 40 hex>`，固定 43 字符，纯 `^[a-zA-Z0-9_-]+$`，
 * 远低于 Anthropic 64 字符上限与 provider 截断线；160-bit hash 跨线程/跨 run/跨调用碰撞概率可忽略，且同一输入确定性重算一致。
 */
export function buildBuiltinToolCallId(
  threadId: string,
  runId: string,
  seq: number,
  rawId: string,
): string {
  const hash = createHash("sha256")
    .update(`${threadId}\0${runId}\0${seq}\0${rawId}`)
    .digest("hex")
    .slice(0, 40);
  return `tc_${hash}`.replace(/[^a-zA-Z0-9_-]/g, "_");
}

const MAX_PARTIAL_EXCERPT_CHARS = 600;

/** AI SDK executes granted tools; this adapter only translates the stream into the shared wire contract. */
export class ClassicRuntimeAgent
  extends AbstractAgent
  implements MidTurnControlParticipant
{
  private abortController?: AbortController;
  private activeState?: {
    runId: string;
    startedAtMs: number;
    attemptStartedAtMs: number;
    lastEventAtMs: number;
    hasEmittedFirstChunkInAttempt: boolean;
    visiblePartialText: string;
    activeTools: Map<
      string,
      { name: string; effect: "read" | "write" | "yield"; startedAtMs: number }
    >;
    recentTools: ActiveToolSummary[];
    demotePending: boolean;
    demoteWorkerId?: string;
  };

  readonly [MID_TURN_CONTROL_PROTOCOL] = (): MidTurnControlCapability => ({
    kernel: "classic",
    inspectExecutionPhase: () => this.inspectExecutionPhase(),
    inspectActiveContext: () => this.inspectActiveContext(),
    demoteActiveTurn: async (input) => this.demoteActiveTurn(input),
  });

  constructor(readonly config: ClassicAgentConfiguration) {
    super();
  }

  inspectExecutionPhase(): TriageExecutionPhase {
    const state = this.activeState;
    if (!state) return "boundary";
    let hasWrite = false;
    let hasRead = false;
    for (const tool of state.activeTools.values()) {
      if (tool.effect === "write") hasWrite = true;
      else hasRead = true;
    }
    if (hasWrite) return "write_tool";
    if (hasRead) return "read_tool";
    return "model_streaming";
  }

  inspectActiveContext() {
    const state = this.activeState;
    if (!state) return null;
    const now = Date.now();
    const activeSummaries: ActiveToolSummary[] = [
      ...state.activeTools.values(),
    ].map((tool) => ({
      name: tool.name,
      effect: tool.effect,
      status: "running",
      elapsedMs: Math.max(0, now - tool.startedAtMs),
    }));
    const recentTools = [...activeSummaries, ...state.recentTools].slice(0, 5);
    return {
      runId: state.runId,
      phase: this.inspectExecutionPhase(),
      kernel: "classic" as const,
      recentTools,
      partialOutputExcerpt: state.visiblePartialText.slice(
        -MAX_PARTIAL_EXCERPT_CHARS,
      ),
      elapsedMs: Math.max(0, now - state.startedAtMs),
      msSinceLastEvent: Math.max(0, now - state.lastEventAtMs),
      msSinceAttemptStart: Math.max(0, now - state.attemptStartedAtMs),
      hasEmittedFirstChunkInAttempt: state.hasEmittedFirstChunkInAttempt,
    };
  }

  hasActiveWriteTool(): boolean {
    const state = this.activeState;
    if (!state) return false;
    for (const tool of state.activeTools.values()) {
      if (tool.effect === "write") return true;
    }
    return false;
  }

  private demoteActiveTurn(input: {
    workerId: string;
    replacedByMessageId: string;
  }) {
    const state = this.activeState;
    if (!state) {
      return { accepted: false, reason: "no_active_run" };
    }
    const partial = state.visiblePartialText.slice(-MAX_PARTIAL_EXCERPT_CHARS);
    state.demoteWorkerId = input.workerId;
    if (this.hasActiveWriteTool()) {
      // LangGraph red line: never abort an in-flight write tool; defer demotion to step boundary.
      state.demotePending = true;
      return {
        accepted: true,
        mode: "snapshot_handoff" as const,
        deferredToSafeBoundary: true,
        visiblePartialText: partial,
      };
    }
    this.abortController?.abort("chisabot/demote");
    return {
      accepted: true,
      mode: "snapshot_handoff" as const,
      deferredToSafeBoundary: false,
      visiblePartialText: partial,
    };
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((observer) => {
      const controller = new AbortController();
      this.abortController = controller;
      const now = Date.now();
      const activeState: NonNullable<ClassicRuntimeAgent["activeState"]> = {
        runId: input.runId,
        startedAtMs: now,
        attemptStartedAtMs: now,
        lastEventAtMs: now,
        hasEmittedFirstChunkInAttempt: false,
        visiblePartialText: "",
        activeTools: new Map(),
        recentTools: [],
        demotePending: false,
      };
      this.activeState = activeState;
      const emit = (event: Record<string, unknown>) => {
        activeState.lastEventAtMs = Date.now();
        if (!observer.closed) observer.next(event as BaseEvent);
      };
      let textId: string | undefined, reasoningId: string | undefined;
      /*
       * 与 DSH `toolId`（`${sessionId}:${turn}:${step}:${rawId}`）同一原则：模型提供商每轮/每步会重复
       * 原始 `call_0`，AG-UI 以 `toolCallId` 作为会话内工具调用身份——直接透传会让 `apply` 把新一轮
       * 调用折叠进旧工具行，跨步重用时还会发出无 `TOOL_CALL_START` 的 `TOOL_CALL_ARGS`。这里在
       * AG-UI 边界统一映射为 `tc_<sha256(threadId,runId,seq,rawId)前40hex>` 平台 `toolCallId`（满足 Anthropic
       * `^[a-zA-Z0-9_-]+$` 与 ≤64 长度），并同步给工具执行上下文，
       * 保证事件流、`continuation.toolCallId`、前端 `toolCall.id`/`callKey` 完全一致。
       */
      type CallState = {
        mappedId: string;
        name: string;
        parentMessageId: string;
        started: boolean;
        args: boolean;
        ended: boolean;
      };
      const callsByRaw = new Map<string, CallState[]>();
      const executeQueueByRaw = new Map<string, string[]>();
      const resultQueueByRaw = new Map<string, string[]>();
      let toolSeq = 0;
      let stepToolParentId: string | undefined;
      const openCallForRaw = (rawId: string): CallState | undefined => {
        const list = callsByRaw.get(rawId);
        for (let i = (list?.length ?? 0) - 1; i >= 0; i -= 1) {
          const item = list?.[i];
          if (item && !item.ended) return item;
        }
        return undefined;
      };
      const closeText = () => {
        if (textId) emit({ type: "TEXT_MESSAGE_END", messageId: textId });
        textId = undefined;
      };
      const closeReasoning = () => {
        if (reasoningId) {
          emit({ type: "REASONING_MESSAGE_END", messageId: reasoningId });
          emit({ type: "REASONING_END", messageId: reasoningId });
        }
        reasoningId = undefined;
      };
      const startCall = (rawId: string, name: string): CallState => {
        const existing = openCallForRaw(rawId);
        if (existing) return existing;
        const mappedId = buildBuiltinToolCallId(
          input.threadId,
          input.runId,
          ++toolSeq,
          rawId,
        );
        if (!stepToolParentId) stepToolParentId = crypto.randomUUID();
        const parentMessageId = textId ?? stepToolParentId;
        const state: CallState = {
          mappedId,
          name,
          parentMessageId,
          started: true,
          args: false,
          ended: false,
        };
        const list = callsByRaw.get(rawId) ?? [];
        list.push(state);
        callsByRaw.set(rawId, list);
        const execQueue = executeQueueByRaw.get(rawId) ?? [];
        execQueue.push(mappedId);
        executeQueueByRaw.set(rawId, execQueue);
        const resultQueue = resultQueueByRaw.get(rawId) ?? [];
        resultQueue.push(mappedId);
        resultQueueByRaw.set(rawId, resultQueue);
        emit({
          type: "TOOL_CALL_START",
          toolCallId: mappedId,
          toolCallName: name,
          parentMessageId,
        });
        return state;
      };
      const work = async () => {
        emit({
          type: "RUN_STARTED",
          threadId: input.threadId,
          runId: input.runId,
        });
        if ("factory" in this.config) {
          for await (const event of this.config.factory())
            emit(event as unknown as Record<string, unknown>);
          emit({
            type: "RUN_FINISHED",
            threadId: input.threadId,
            runId: input.runId,
          });
          return;
        }
        const tools: ToolSet = Object.fromEntries(
          input.tools.map((tool) => [
            tool.name,
            {
              description: tool.description,
              inputSchema: jsonSchema(tool.parameters),
            },
          ]),
        );
        for (const tool of this.config.tools ?? []) {
          const toolEffect = tool.effect ?? "write";
          tools[tool.name] = {
            description: tool.description,
            inputSchema: tool.parameters as never,
            execute: async (args, context) => {
              const rawCallId = context?.toolCallId;
              const execQueue = rawCallId
                ? executeQueueByRaw.get(rawCallId)
                : undefined;
              const callId =
                execQueue?.shift() ?? rawCallId ?? crypto.randomUUID();
              const toolStartedAt = Date.now();
              activeState.activeTools.set(callId, {
                name: tool.name,
                effect: toolEffect,
                startedAtMs: toolStartedAt,
              });
              activeState.lastEventAtMs = toolStartedAt;
              try {
                return await tool.execute(
                  args,
                  context
                    ? { ...context, toolCallId: callId }
                    : { toolCallId: callId },
                );
              } finally {
                activeState.activeTools.delete(callId);
                activeState.lastEventAtMs = Date.now();
                activeState.recentTools.unshift({
                  name: tool.name,
                  effect: toolEffect,
                  status: "done",
                  elapsedMs: Math.max(0, Date.now() - toolStartedAt),
                });
                if (activeState.recentTools.length > 5) {
                  activeState.recentTools.length = 5;
                }
                if (activeState.demotePending && !this.hasActiveWriteTool()) {
                  queueMicrotask(() => {
                    if (
                      this.activeState === activeState &&
                      activeState.demotePending &&
                      !this.hasActiveWriteTool()
                    ) {
                      controller.abort("chisabot/demote");
                    }
                  });
                }
              }
            },
          };
        }
        const effectiveTools = [
          ...input.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            ref: `surface/${tool.name}`,
          })),
          ...(this.config.tools ?? []).map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            ref: `builtin/${tool.name}`,
          })),
        ];
        const turnPrompt = this.config.promptWorkbench
          ? await this.config.promptWorkbench.snapshot().catch(() => null)
          : null;
        let effectivePrompt = this.config.prompt;
        let extraDynamicMessages: string[] = [];

        if (this.config.compiledPrompt) {
          effectivePrompt = this.config.compiledPrompt.systemPrompt;
          extraDynamicMessages =
            this.config.compiledPrompt.dynamicSystemMessages;
        } else if (this.config.compilePrompt) {
          const compiled = turnPrompt
            ? compileParentPromptWithWorkbench({
                turnPrompt,
                spec: {
                  targetCore: "native",
                  turnContext: {
                    kind: "conversation",
                    audience: "direct",
                    surface: "web",
                    trigger: "message",
                    conversationId: input.threadId,
                  },
                  bot: { name: "助手" },
                },
                tools: effectiveTools,
              })
            : this.config.compilePrompt(null);
          if (turnPrompt) {
            const compiledCustom = this.config.compilePrompt(
              turnPrompt.isModified("parent")
                ? turnPrompt.resolve("parent")
                : null,
            );
            effectivePrompt = compiledCustom.systemPrompt;
            extraDynamicMessages = compiledCustom.dynamicSystemMessages;
          } else {
            effectivePrompt = compiled.systemPrompt;
            extraDynamicMessages = compiled.dynamicSystemMessages;
          }
        } else if (turnPrompt && effectivePrompt !== undefined) {
          const inputSystemTexts = input.messages
            .filter((m) => m.role === "system")
            .map((m) => systemTextOf(m.content))
            .filter(Boolean);
          effectivePrompt = applyWorkbenchParentSlot({
            turnPrompt,
            assembledPrompt: effectivePrompt,
            systemMessagesText: inputSystemTexts,
            tools: effectiveTools,
          });
        }

        const messages = modelMessages(
          input,
          effectivePrompt,
          extraDynamicMessages,
        );
        const system =
          messages[0]?.role === "system"
            ? (messages.shift() as Extract<ModelMessage, { role: "system" }>)
                .content
            : undefined;
        const stream = streamText({
          model: meterLanguageModel(configuredModel(this.config), {
            ...(this.config.meter ? { meter: this.config.meter } : {}),
            ...(this.config.meterContext
              ? { context: this.config.meterContext }
              : {}),
          }),
          messages,
          system,
          tools,
          ...(this.config.repairToolCall
            ? { experimental_repairToolCall: this.config.repairToolCall }
            : {}),
          stopWhen: stepCountIs(this.config.maxSteps ?? 1),
          abortSignal: controller.signal,
        });
        for await (const part of stream.fullStream) {
          if (observer.closed) return;
          switch (part.type) {
            case "start-step":
              stepToolParentId = undefined;
              break;
            case "text-start":
              closeReasoning();
              closeText();
              textId = crypto.randomUUID();
              emit({
                type: "TEXT_MESSAGE_START",
                messageId: textId,
                role: "assistant",
              });
              break;
            case "text-delta":
              closeReasoning();
              activeState.hasEmittedFirstChunkInAttempt = true;
              if (typeof part.text === "string" && part.text.length > 0) {
                activeState.visiblePartialText = (
                  activeState.visiblePartialText + part.text
                ).slice(-MAX_PARTIAL_EXCERPT_CHARS);
              }
              if (!textId) {
                textId = crypto.randomUUID();
                emit({
                  type: "TEXT_MESSAGE_START",
                  messageId: textId,
                  role: "assistant",
                });
              }
              emit({
                type: "TEXT_MESSAGE_CONTENT",
                messageId: textId,
                delta: part.text,
              });
              break;
            case "text-end":
              closeText();
              break;
            case "reasoning-start":
              closeText();
              closeReasoning();
              reasoningId = crypto.randomUUID();
              emit({ type: "REASONING_START", messageId: reasoningId });
              emit({
                type: "REASONING_MESSAGE_START",
                messageId: reasoningId,
                role: "reasoning",
              });
              break;
            case "reasoning-delta":
              activeState.hasEmittedFirstChunkInAttempt = true;
              if (!reasoningId) {
                closeText();
                reasoningId = crypto.randomUUID();
                emit({ type: "REASONING_START", messageId: reasoningId });
                emit({
                  type: "REASONING_MESSAGE_START",
                  messageId: reasoningId,
                  role: "reasoning",
                });
              }
              emit({
                type: "REASONING_MESSAGE_CONTENT",
                messageId: reasoningId,
                delta: part.text,
              });
              break;
            case "reasoning-end":
              closeReasoning();
              break;
            case "tool-input-start":
              closeReasoning();
              startCall(part.id, part.toolName);
              break;
            case "tool-input-delta": {
              const state =
                openCallForRaw(part.id) ?? startCall(part.id, "tool");
              state.args = true;
              emit({
                type: "TOOL_CALL_ARGS",
                toolCallId: state.mappedId,
                delta: part.delta,
              });
              break;
            }
            case "tool-call": {
              const state = startCall(part.toolCallId, part.toolName);
              if (!state.args)
                emit({
                  type: "TOOL_CALL_ARGS",
                  toolCallId: state.mappedId,
                  delta: JSON.stringify(part.input),
                });
              if (!state.ended)
                emit({
                  type: "TOOL_CALL_END",
                  toolCallId: state.mappedId,
                });
              state.ended = true;
              break;
            }
            case "tool-result":
              emit({
                type: "TOOL_CALL_RESULT",
                toolCallId:
                  resultQueueByRaw.get(part.toolCallId)?.shift() ??
                  part.toolCallId,
                messageId: crypto.randomUUID(),
                role: "tool",
                content: contentResult(part.output),
              });
              break;
            case "tool-error":
              emit({
                type: "TOOL_CALL_RESULT",
                toolCallId:
                  resultQueueByRaw.get(part.toolCallId)?.shift() ??
                  part.toolCallId,
                messageId: crypto.randomUUID(),
                role: "tool",
                content: contentResult({
                  error:
                    part.error instanceof Error
                      ? part.error.message
                      : String(part.error),
                }),
              });
              break;
            case "error":
              throw part.error;
            case "abort":
              if (
                controller.signal.aborted &&
                controller.signal.reason === "chisabot/demote"
              ) {
                closeReasoning();
                closeText();
                return;
              }
              controller.signal.throwIfAborted();
              throw new Error("The model execution was interrupted.");
            case "finish":
              closeReasoning();
              closeText();
              emit({
                type: "RUN_FINISHED",
                threadId: input.threadId,
                runId: input.runId,
                metadata: {
                  finishReason: part.finishReason,
                  usage: part.totalUsage,
                  ...(part.finishReason === "length"
                    ? buildLengthTruncationContinuation({
                        model:
                          typeof this.config.model === "string"
                            ? this.config.model
                            : undefined,
                      })
                    : {}),
                },
              });
              return;
          }
        }
        controller.signal.throwIfAborted();
        throw new Error("The model stream ended without a finish event.");
      };
      void work()
        .catch((error) => {
          closeReasoning();
          closeText();
          if (
            controller.signal.aborted &&
            controller.signal.reason === "chisabot/demote"
          ) {
            return;
          }
          emit({
            type: "RUN_ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
          observer.error(error);
        })
        .finally(() => {
          if (this.abortController === controller)
            this.abortController = undefined;
          if (this.activeState === activeState) this.activeState = undefined;
          observer.complete();
        });
      return () => controller.abort();
    });
  }

  override abortRun() {
    this.abortController?.abort();
    super.abortRun();
  }
  override clone() {
    return new ClassicRuntimeAgent(this.config);
  }
}
