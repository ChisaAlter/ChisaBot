import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import type { DshEvent } from "../../../runtime/dsh/src/client.mjs";
import { getLoadedDshClientModule } from "./dsh-module-loader";

type ExpandedActiveAttempt = {
  attemptId: string;
  turn: number;
  step: number;
  startedAfterSeq: number;
  nextIndex: number;
  chunks: Record<string, unknown>[];
};

/**
 * 同步展开 DSH 重连基线里的紧凑 assistantStream（零 `@deepseek-ai/dsh-llm` 静态依赖）：
 * - 若动态加载器已加载 `client.mjs`，优先复用其原生 `expandActiveAttempt`；
 * - 未加载时（如纯单测或尚未拉起 DSH）按相同协议展开 `chunk` / `text-chunks` / `reasoning-chunks` / `tool-call-chunks`。
 */
function expandActiveAttemptCompat(
  baseline: unknown,
): ExpandedActiveAttempt | undefined {
  const loaded = getLoadedDshClientModule();
  if (loaded) {
    return loaded.expandActiveAttempt(baseline) as
      | ExpandedActiveAttempt
      | undefined;
  }
  if (!baseline || typeof baseline !== "object") return undefined;
  const active = (baseline as { activeAttempt?: unknown }).activeAttempt;
  if (!active || typeof active !== "object") return undefined;
  const record = active as Record<string, unknown> & {
    attemptId?: unknown;
    turn?: unknown;
    step?: unknown;
    startedAfterSeq?: unknown;
    nextIndex?: unknown;
    stream?: unknown;
  };
  if (
    typeof record.attemptId !== "string" ||
    typeof record.turn !== "number" ||
    typeof record.step !== "number" ||
    typeof record.nextIndex !== "number" ||
    !Array.isArray(record.stream)
  ) {
    return undefined;
  }
  const chunks: Record<string, unknown>[] = [];
  for (const entry of record.stream) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (item.type === "chunk" && item.chunk && typeof item.chunk === "object") {
      chunks.push(item.chunk as Record<string, unknown>);
      continue;
    }
    if (item.type === "text-chunks" && Array.isArray(item.texts)) {
      for (const text of item.texts) {
        chunks.push({ type: "text-delta", index: item.index, text });
      }
      continue;
    }
    if (item.type === "reasoning-chunks" && Array.isArray(item.texts)) {
      for (const text of item.texts) {
        chunks.push({ type: "reasoning-delta", index: item.index, text });
      }
      continue;
    }
    if (item.type === "tool-call-chunks" && Array.isArray(item.args)) {
      for (const argumentsDelta of item.args) {
        chunks.push({
          type: "tool-call-delta",
          index: item.index,
          id: item.id,
          ...(Object.hasOwn(item, "name") ? { name: item.name } : {}),
          argumentsDelta,
        });
      }
    }
  }
  return {
    ...record,
    attemptId: record.attemptId,
    turn: record.turn,
    step: record.step,
    startedAfterSeq:
      typeof record.startedAfterSeq === "number" ? record.startedAfterSeq : -1,
    nextIndex: record.nextIndex,
    chunks,
  };
}

export const COMPACTION_EVENT_NAME = "chisabot.compaction";

export type CompactionNotice = {
  id: string;
  seq: number;
  at: string;
  beforeTokens?: number;
  afterTokens?: number;
  savedTokens?: number;
  removedMessages?: number;
};

function readPositiveInt(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0
    ) {
      return Math.round(value);
    }
  }
  return undefined;
}

function readTimestampIso(event: DshEvent): string {
  const rawEvent = event as unknown as Record<string, unknown>;
  const data =
    event.data && typeof event.data === "object"
      ? (event.data as Record<string, unknown>)
      : undefined;
  const surfaceOp =
    event.surfaceOp && typeof event.surfaceOp === "object"
      ? (event.surfaceOp as Record<string, unknown>)
      : undefined;
  const candidates = [
    rawEvent.createdAt,
    rawEvent.timestamp,
    data?.at,
    data?.timestamp,
    surfaceOp?.at,
    surfaceOp?.timestamp,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    }
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return new Date(candidate).toISOString();
    }
  }
  return new Date().toISOString();
}

function extractCompactionNotice(
  sessionId: string,
  event: DshEvent,
): CompactionNotice {
  const data =
    event.data && typeof event.data === "object"
      ? (event.data as Record<string, unknown>)
      : undefined;
  const surfaceOp =
    event.surfaceOp && typeof event.surfaceOp === "object"
      ? (event.surfaceOp as Record<string, unknown>)
      : undefined;
  const stats =
    data?.stats && typeof data.stats === "object"
      ? (data.stats as Record<string, unknown>)
      : surfaceOp?.stats && typeof surfaceOp.stats === "object"
        ? (surfaceOp.stats as Record<string, unknown>)
        : undefined;
  const pick = (keys: readonly string[]) =>
    readPositiveInt(stats, keys) ??
    readPositiveInt(data, keys) ??
    readPositiveInt(surfaceOp, keys);

  const beforeTokens = pick([
    "beforeTokens",
    "tokensBefore",
    "inputTokensBefore",
    "originalTokens",
  ]);
  const afterTokens = pick([
    "afterTokens",
    "tokensAfter",
    "inputTokensAfter",
    "compactedTokens",
  ]);
  const explicitSaved = pick([
    "savedTokens",
    "tokensSaved",
    "reducedTokens",
    "freedTokens",
  ]);
  const savedTokens =
    explicitSaved ??
    (beforeTokens !== undefined && afterTokens !== undefined
      ? Math.max(0, beforeTokens - afterTokens)
      : undefined);
  const removedMessages = pick([
    "removedMessages",
    "compactedMessages",
    "droppedMessages",
    "summarizedMessages",
  ]);
  return {
    id: `${sessionId}:compaction:${event.seq}`,
    seq: event.seq,
    at: readTimestampIso(event),
    ...(beforeTokens !== undefined ? { beforeTokens } : {}),
    ...(afterTokens !== undefined ? { afterTokens } : {}),
    ...(savedTokens !== undefined ? { savedTokens } : {}),
    ...(removedMessages !== undefined ? { removedMessages } : {}),
  };
}

/** Content blocks of a settled assistant message, as far as this projection reads them. */
type TextBlock = { type: "text" | "reasoning"; text: string };
type ToolCallBlock = {
  type: "tool-call";
  id: string;
  name: string;
  arguments: string;
};
/** Any other block DSH may add (images, signatures…): kept on the wire, ignored here. */
type OtherBlock = { type: "other" };
type ContentBlock = TextBlock | ToolCallBlock | OtherBlock;

/** One process-local stream chunk of an assistant attempt. */
type StreamChunk =
  | { type: "text-delta" | "reasoning-delta"; text: string }
  | {
      type: "tool-call-delta";
      id: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "block-end"; block?: ContentBlock }
  | { type: "other" };

/** A live assistant-stream frame from the Host follow socket. */
export type DshLiveFrame =
  | {
      type: "start";
      attemptId: string;
      turn: number;
      step: number;
      startedAfterSeq: number;
    }
  | { type: "end"; attemptId: string; index: number }
  | { type: "chunk"; attemptId: string; index: number; chunk: StreamChunk };

/** Why a DSH turn ended (`turn/end`). */
export type DshTurnReason = {
  kind?: string;
  reason?: string | { kind?: string; reason?: string };
  cause?: { kind?: string; reason?: string };
  error?: { message?: string; code?: string };
};

export function isSteerCutReason(reason: DshTurnReason | undefined): boolean {
  if (reason?.kind !== "aborted") return false;
  const nested =
    typeof reason.reason === "object" && reason.reason !== null
      ? reason.reason.reason
      : reason.reason;
  return (
    nested === "chisabot/steer" || reason.cause?.reason === "chisabot/steer"
  );
}

/** The durable event fields this projection reads; DSH validates the shapes it commits. */
type DurableData = {
  turn: number;
  step: number;
  callId: string;
  provider: string;
  model: string;
  candidate: number;
  message: {
    content: ContentBlock[];
    toolCallId: string;
  };
  usage?: Record<string, unknown>;
  reason?: DshTurnReason;
  /** `plugin:chisabot/loop-stop`: the person-facing account of a stopped tool loop. */
  text?: string;
};

/** Upper bound for a runtime-authored conclusion; the runtime writes a short sentence. */
const LOOP_STOP_TEXT_MAX = 2000;

type Attempt = {
  id: string;
  turn: number;
  step: number;
  text: string;
  reasoning: string;
  reasoningStarted: boolean;
  reasoningEnded: boolean;
  nextIndex: number;
  started: boolean;
  ended: boolean;
  tools: Map<string, { name: string; args: string; ended: boolean }>;
};

/** The AG-UI compatibility edge; DSH remains the execution owner. */
export class DshEventProjection {
  private sourceSeq = -1;
  private readonly settlements = new Map<string, number[]>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly presentations = new Map<string, Attempt>();
  private readonly settled = new Set<string>();
  private readonly waitingCalls = new Set<string>();
  /** A stopped tool loop's conclusion, shown as the turn's last message when the turn ends. */
  private loopStop: { id: string; text: string } | undefined;
  lastReason: DshTurnReason | undefined;
  model: { provider: string; model: string; candidate: number } | undefined;
  usage: Record<string, unknown> | undefined;
  private readonly messages: Map<string, Message>;
  private readonly calls = new Map<
    string,
    { function: { arguments: string } }
  >();

  private readonly ignoredUserRpcIds: ReadonlySet<string>;
  private readonly emittedCompactions = new Set<string>();

  constructor(
    private readonly sessionId: string,
    private readonly emit: (event: BaseEvent) => void,
    initialMessages: readonly Message[] = [],
    ignoredUserRpcIds: ReadonlySet<string> = new Set(),
  ) {
    this.messages = new Map(
      initialMessages
        .filter((message) => message.role !== "system")
        .map((message) => [message.id, structuredClone(message)]),
    );
    for (const message of initialMessages) {
      if (
        message.role === "activity" &&
        "activityType" in message &&
        message.activityType === COMPACTION_EVENT_NAME
      ) {
        this.emittedCompactions.add(message.id);
      }
    }
    this.ignoredUserRpcIds = ignoredUserRpcIds;
  }

  baseline(records: { event: DshEvent }[], cursor: number) {
    for (const { event } of records) {
      if (event.surfaceOp && typeof event.surfaceOp === "object") {
        const notice = extractCompactionNotice(this.sessionId, event);
        this.emittedCompactions.add(notice.id);
        if (!this.messages.has(notice.id)) {
          this.messages.set(notice.id, {
            id: notice.id,
            role: "activity",
            activityType: COMPACTION_EVENT_NAME,
            content: notice,
          });
        }
        continue;
      }
      if (
        event.type === "assistant/message" ||
        event.type === "assistant/attempt"
      ) {
        const key = `${event.data.turn}:${event.data.step}`;
        const settled = this.settlements.get(key) ?? [];
        settled.push(event.seq);
        this.settlements.set(key, settled);
        this.settled.add(
          `${this.sessionId}:assistant:${key}:${settled.length}`,
        );
      }
    }
    this.sourceSeq = cursor;
  }

  private send(value: Record<string, unknown>) {
    const id = String(value.messageId ?? value.parentMessageId ?? "");
    if (value.type === EventType.TEXT_MESSAGE_START && !this.messages.has(id))
      this.messages.set(id, { id, role: "assistant", content: "" });
    if (
      value.type === EventType.REASONING_MESSAGE_START &&
      !this.messages.has(id)
    )
      this.messages.set(id, { id, role: "reasoning", content: "" });
    if (
      value.type === EventType.TEXT_MESSAGE_CONTENT ||
      value.type === EventType.REASONING_MESSAGE_CONTENT
    ) {
      const message = this.messages.get(id);
      if (message?.role === "assistant" || message?.role === "reasoning")
        message.content = `${message.content ?? ""}${value.delta}`;
    }
    if (value.type === EventType.TOOL_CALL_START) {
      const message = this.messages.get(id);
      if (message?.role === "assistant") {
        const call = {
          id: String(value.toolCallId),
          type: "function" as const,
          function: { name: String(value.toolCallName), arguments: "" },
        };
        message.toolCalls ??= [];
        message.toolCalls.push(call);
        this.calls.set(call.id, call);
      }
    }
    if (value.type === EventType.TOOL_CALL_ARGS) {
      const call = this.calls.get(String(value.toolCallId));
      if (call) call.function.arguments += String(value.delta);
    }
    if (value.type === EventType.TOOL_CALL_RESULT)
      this.messages.set(id, {
        id,
        role: "tool",
        toolCallId: String(value.toolCallId),
        content: String(value.content),
      });
    if (value.type === EventType.ACTIVITY_SNAPSHOT && id)
      this.messages.set(id, {
        id,
        role: "activity",
        activityType: String(value.activityType ?? ""),
        content: (value.content as Record<string, unknown>) ?? {},
      });
    this.emit(value as unknown as BaseEvent);
  }
  private replace() {
    this.send({
      type: EventType.MESSAGES_SNAPSHOT,
      messages: structuredClone([...this.messages.values()]),
    });
  }
  private toolId(attempt: Pick<Attempt, "turn" | "step">, id: string) {
    return `${this.sessionId}:${attempt.turn}:${attempt.step}:${id}`;
  }
  private create(turn: number, step: number, ordinal: number) {
    const key = `${turn}:${step}`;
    const id = `${this.sessionId}:assistant:${key}:${ordinal}`;
    const existing = this.presentations.get(id);
    if (existing) return existing;
    const attempt: Attempt = {
      id,
      turn,
      step,
      text: "",
      reasoning: "",
      reasoningStarted: false,
      reasoningEnded: false,
      nextIndex: 0,
      started: false,
      ended: false,
      tools: new Map(),
    };
    this.presentations.set(id, attempt);
    return attempt;
  }
  private liveAttempt(frame: {
    attemptId: string;
    turn: number;
    step: number;
    startedAfterSeq?: number;
  }) {
    const existing = this.attempts.get(frame.attemptId);
    if (existing) return existing;
    // DSH's wire start anchors a process-local attempt to the durable prefix that preceded it.
    // Reads may overtake that frame; count only earlier settlements to recover its same ordinal.
    // A real retry starts after its predecessor's settlement and therefore gets the next ordinal.
    const after = frame.startedAfterSeq;
    if (
      after === undefined ||
      !Number.isInteger(after) ||
      after > this.sourceSeq
    )
      throw new Error("DSH stream opening has a source baseline gap.");
    const prior = this.settlements.get(`${frame.turn}:${frame.step}`) ?? [];
    const ordinal = prior.filter((seq) => seq <= after).length + 1;
    const attempt = this.create(frame.turn, frame.step, ordinal);
    this.attempts.set(frame.attemptId, attempt);
    return attempt;
  }
  private start(attempt: Attempt) {
    if (attempt.started) return;
    attempt.started = true;
    this.send({
      type: EventType.TEXT_MESSAGE_START,
      messageId: attempt.id,
      role: "assistant",
    });
  }
  private startReasoning(attempt: Attempt) {
    if (attempt.reasoningStarted) return;
    attempt.reasoningStarted = true;
    const messageId = `${attempt.id}:reasoning`;
    this.send({ type: EventType.REASONING_START, messageId });
    this.send({
      type: EventType.REASONING_MESSAGE_START,
      messageId,
      role: "reasoning",
    });
  }
  private endReasoning(attempt: Attempt) {
    if (!attempt.reasoningStarted || attempt.reasoningEnded) return;
    attempt.reasoningEnded = true;
    const messageId = `${attempt.id}:reasoning`;
    this.send({
      type: EventType.REASONING_MESSAGE_END,
      messageId,
    });
    this.send({
      type: EventType.REASONING_END,
      messageId,
    });
  }
  private end(attempt: Attempt) {
    if (attempt.ended) return;
    for (const [id, tool] of attempt.tools) {
      if (!tool.ended) {
        this.send({
          type: EventType.TOOL_CALL_END,
          toolCallId: this.toolId(attempt, id),
        });
        tool.ended = true;
      }
    }
    if (attempt.started)
      this.send({ type: EventType.TEXT_MESSAGE_END, messageId: attempt.id });
    this.endReasoning(attempt);
    attempt.ended = true;
  }

  live(frame: DshLiveFrame) {
    if (frame.type === "start") {
      this.liveAttempt(frame);
      return;
    }
    const attempt = this.attempts.get(frame.attemptId);
    if (!attempt)
      throw new Error(
        "A DSH stream chunk arrived without its opening attempt.",
      );
    if (this.settled.has(attempt.id)) return;
    if (frame.type === "end") {
      if (frame.index !== attempt.nextIndex)
        throw new Error("DSH stream settlement has a missing chunk.");
      this.end(attempt);
      return;
    }
    if (frame.type === "chunk") {
      if (frame.index < attempt.nextIndex) return;
      if (frame.index !== attempt.nextIndex)
        throw new Error("DSH stream chunk gap.");
      attempt.nextIndex++;
      this.chunk(attempt, frame.chunk);
    }
  }

  restoreLive(baseline: unknown) {
    const active = expandActiveAttemptCompat(baseline);
    if (!active) return;
    const attempt = this.liveAttempt(active);
    if (this.settled.has(attempt.id)) return;
    if (active.chunks.length !== active.nextIndex)
      throw new Error("DSH reconnect baseline has an incomplete stream.");
    for (let index = attempt.nextIndex; index < active.nextIndex; index++) {
      const chunk = active.chunks[index];
      if (!chunk)
        throw new Error("DSH reconnect baseline has an incomplete stream.");
      this.chunk(attempt, chunk as StreamChunk);
    }
    attempt.nextIndex = active.nextIndex;
  }

  private chunk(attempt: Attempt, chunk: StreamChunk) {
    if (chunk.type === "text-delta") {
      this.endReasoning(attempt);
      this.start(attempt);
      attempt.text += chunk.text;
      this.send({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: attempt.id,
        delta: chunk.text,
      });
    } else if (chunk.type === "reasoning-delta") {
      if (attempt.reasoningEnded) return;
      this.startReasoning(attempt);
      attempt.reasoning += chunk.text;
      this.send({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: `${attempt.id}:reasoning`,
        delta: chunk.text,
      });
    } else if (chunk.type === "tool-call-delta") {
      this.endReasoning(attempt);
      this.start(attempt);
      let tool = attempt.tools.get(chunk.id);
      if (!tool) {
        if (!chunk.name)
          throw new Error("DSH tool arguments arrived before the tool name.");
        tool = { name: chunk.name, args: "", ended: false };
        attempt.tools.set(chunk.id, tool);
        this.send({
          type: EventType.TOOL_CALL_START,
          toolCallId: this.toolId(attempt, chunk.id),
          toolCallName: chunk.name,
          parentMessageId: attempt.id,
        });
      }
      if (chunk.argumentsDelta) {
        tool.args += chunk.argumentsDelta;
        this.send({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: this.toolId(attempt, chunk.id),
          delta: chunk.argumentsDelta,
        });
      }
    } else if (
      chunk.type === "block-end" &&
      chunk.block?.type === "reasoning"
    ) {
      if (
        !attempt.reasoningEnded &&
        typeof chunk.block.text === "string" &&
        chunk.block.text.length > attempt.reasoning.length &&
        chunk.block.text.startsWith(attempt.reasoning)
      ) {
        this.chunk(attempt, {
          type: "reasoning-delta",
          text: chunk.block.text.slice(attempt.reasoning.length),
        });
      }
      this.endReasoning(attempt);
    } else if (
      chunk.type === "block-end" &&
      chunk.block?.type === "tool-call"
    ) {
      const block = chunk.block;
      if (!attempt.tools.has(block.id))
        this.chunk(attempt, {
          type: "tool-call-delta",
          id: block.id,
          name: block.name,
          argumentsDelta: block.arguments,
        });
      const tool = attempt.tools.get(block.id);
      if (!tool) throw new Error("DSH tool call ended without its start.");
      if (tool.args !== block.arguments) {
        if (block.arguments.startsWith(tool.args))
          this.chunk(attempt, {
            type: "tool-call-delta",
            id: block.id,
            argumentsDelta: block.arguments.slice(tool.args.length),
          });
        else {
          tool.args = block.arguments;
          const message = this.messages.get(attempt.id);
          const call =
            message?.role === "assistant"
              ? message.toolCalls?.find(
                  (call) => call.id === this.toolId(attempt, block.id),
                )
              : undefined;
          if (call) {
            call.function.arguments = block.arguments;
            this.replace();
          }
        }
      }
      if (!tool.ended) {
        this.send({
          type: EventType.TOOL_CALL_END,
          toolCallId: this.toolId(attempt, block.id),
        });
        tool.ended = true;
      }
    }
  }

  durable(event: DshEvent) {
    if (event.seq <= this.sourceSeq) return;
    if (event.seq !== this.sourceSeq + 1)
      throw new Error(`DSH event gap after ${this.sourceSeq}.`);
    this.sourceSeq = event.seq;
    const data = event.data as DurableData;
    // Compaction replaces the model's context surface; the person's transcript stays complete
    // while surfacing a lightweight notice pill (CUSTOM + persisted activity snapshot).
    if (event.surfaceOp && typeof event.surfaceOp === "object") {
      const notice = extractCompactionNotice(this.sessionId, event);
      this.send({
        type: EventType.CUSTOM,
        name: COMPACTION_EVENT_NAME,
        value: notice,
      });
      if (!this.emittedCompactions.has(notice.id)) {
        this.emittedCompactions.add(notice.id);
        this.send({
          type: EventType.ACTIVITY_SNAPSHOT,
          messageId: notice.id,
          activityType: COMPACTION_EVENT_NAME,
          content: notice,
          replace: true,
        });
      }
      return;
    }
    if (event.type === "plugin:chisabot/waiting") {
      this.waitingCalls.add(this.toolId(data, data.callId));
    } else if (event.type === "plugin:chisabot/loop-stop") {
      const text =
        typeof data.text === "string"
          ? data.text.trim().slice(0, LOOP_STOP_TEXT_MAX)
          : "";
      if (text)
        this.loopStop = {
          id: `${this.sessionId}:loop-stop:${event.seq}`,
          text,
        };
    } else if (event.type === "plugin:chisabot/model-route") {
      this.model = {
        provider: data.provider,
        model: data.model,
        candidate: data.candidate,
      };
    } else if (
      event.type === "assistant/message" ||
      event.type === "assistant/attempt"
    ) {
      const key = `${data.turn}:${data.step}`;
      const settlements = this.settlements.get(key) ?? [];
      const attempt = this.create(data.turn, data.step, settlements.length + 1);
      settlements.push(event.seq);
      this.settlements.set(key, settlements);
      if (event.type === "assistant/message") {
        const content = data.message.content;
        let replaced = false;
        const kinds = new Set<string>();
        const reconcileText = (kind: "text" | "reasoning") => {
          const value = content
            .filter((block): block is TextBlock => block.type === kind)
            .map((block) => block.text)
            .join("");
          const previous = attempt[kind];
          if (value === previous) return;
          const streamOpen =
            !attempt.ended && (kind !== "reasoning" || !attempt.reasoningEnded);
          if (streamOpen && value.startsWith(previous))
            this.chunk(attempt, {
              type: `${kind}-delta`,
              text: value.slice(previous.length),
            });
          else {
            // A durable settlement may correct a stream after its END. Replace that same
            // message instead of appending a CONTENT event to a closed protocol lifecycle.
            const id = kind === "text" ? attempt.id : `${attempt.id}:reasoning`;
            if (streamOpen)
              kind === "text"
                ? this.start(attempt)
                : this.startReasoning(attempt);
            const message = this.messages.get(id);
            if (message?.role === "assistant" || message?.role === "reasoning")
              message.content = value;
            else if (value)
              this.messages.set(id, {
                id,
                role: kind === "text" ? "assistant" : "reasoning",
                content: value,
              });
            attempt[kind] = value;
            replaced = true;
          }
        };
        // Preserve the source ordering during durable-only replay too, so reasoning does not
        // move below the answer after an API restart or a snapshot rebuild.
        for (const block of content) {
          if (
            (block.type === "text" || block.type === "reasoning") &&
            !kinds.has(block.type)
          ) {
            kinds.add(block.type);
            reconcileText(block.type);
          } else if (block.type === "tool-call") {
            if (!attempt.ended)
              this.chunk(attempt, { type: "block-end", block });
            else {
              const id = this.toolId(attempt, block.id);
              let message = this.messages.get(attempt.id);
              if (!message) {
                message = {
                  id: attempt.id,
                  role: "assistant",
                  content: attempt.text,
                };
                this.messages.set(attempt.id, message);
              }
              if (message.role !== "assistant")
                throw new Error(
                  "DSH assistant identity conflicts with a saved message.",
                );
              const call = message.toolCalls?.find((call) => call.id === id);
              if (call) {
                if (
                  call.function.arguments !== block.arguments ||
                  call.function.name !== block.name
                ) {
                  call.function = {
                    name: block.name,
                    arguments: block.arguments,
                  };
                  replaced = true;
                }
              } else {
                const next = {
                  id,
                  type: "function" as const,
                  function: { name: block.name, arguments: block.arguments },
                };
                message.toolCalls ??= [];
                message.toolCalls.push(next);
                this.calls.set(id, next);
                replaced = true;
              }
              attempt.tools.set(block.id, {
                name: block.name,
                args: block.arguments,
                ended: true,
              });
            }
          }
        }
        if (!kinds.has("text") && attempt.text) reconcileText("text");
        if (!kinds.has("reasoning") && attempt.reasoning)
          reconcileText("reasoning");
        if (replaced) this.replace();
        this.usage = data.usage;
      } else
        for (const [id] of attempt.tools)
          this.send({
            type: EventType.TOOL_CALL_RESULT,
            toolCallId: this.toolId(attempt, id),
            messageId: `${attempt.id}:unexecuted:${id}`,
            role: "tool",
            content: "模型请求未完成，这次工具调用未执行。",
          });
      this.end(attempt);
      this.settled.add(attempt.id);
    } else if (event.type === "tool/result") {
      const message = data.message;
      if (this.waitingCalls.has(this.toolId(data, message.toolCallId))) return;
      this.send({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: this.toolId(data, message.toolCallId),
        messageId: `${this.sessionId}:tool-result:${event.seq}`,
        role: "tool",
        content: message.content
          .filter((block): block is TextBlock => block.type === "text")
          .map((block) => block.text)
          .join("\n"),
      });
    } else if (event.type === "user/message") {
      const userData = event.data as
        | {
            id?: string;
            content?: unknown;
            source?: { kind?: string; rpcId?: string };
          }
        | undefined;
      const rpcId =
        typeof userData?.source?.rpcId === "string"
          ? userData.source.rpcId
          : undefined;
      if (
        userData?.source?.kind === "user" &&
        rpcId &&
        rpcId.length > 0 &&
        !rpcId.includes(":resume:") &&
        !this.ignoredUserRpcIds.has(rpcId) &&
        !this.messages.has(rpcId)
      ) {
        const blocks = Array.isArray(userData.content) ? userData.content : [];
        const text = blocks
          .filter(
            (block): block is TextBlock =>
              Boolean(block) &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string",
          )
          .map((block) => block.text)
          .join("");
        const hasNonText = blocks.some(
          (block) =>
            Boolean(block) &&
            typeof block === "object" &&
            (block as { type?: unknown }).type !== "text",
        );
        const projected =
          typeof userData.content === "string"
            ? userData.content
            : text || (hasNonText ? "[附件]" : "");
        if (projected) {
          this.messages.set(rpcId, {
            id: rpcId,
            role: "user",
            content: projected,
          } as Message);
          this.replace();
        }
      }
    } else if (event.type === "turn/end") {
      // Close every open attempt / presentation on any turn/end (retry, nudge, abort, or STEER_CUT)
      // so no reasoning or text lifecycle can stay dangling on the wire.
      for (const attempt of this.attempts.values()) this.end(attempt);
      for (const attempt of this.presentations.values()) this.end(attempt);
      // The runtime ended a runaway tool loop: its plain account is this turn's answer, after
      // every tool result, so the person never waits on a turn that has nothing more to say.
      const stop = this.loopStop;
      this.loopStop = undefined;
      if (stop && !this.messages.has(stop.id)) {
        this.send({
          type: EventType.TEXT_MESSAGE_START,
          messageId: stop.id,
          role: "assistant",
        });
        this.send({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: stop.id,
          delta: stop.text,
        });
        this.send({ type: EventType.TEXT_MESSAGE_END, messageId: stop.id });
      }
      this.lastReason = data.reason;
    }
  }

  get cursor() {
    return this.sourceSeq;
  }
  snapshot(): Message[] {
    return structuredClone([...this.messages.values()]);
  }
}
