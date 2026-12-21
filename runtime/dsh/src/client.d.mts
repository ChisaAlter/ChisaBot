export type DshEvent = {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
  surfaceOp?: unknown;
};
export type DshFrame =
  | {
      type: "snapshot";
      cursor: number;
      records: { type: "event"; event: DshEvent }[];
      hasMore: boolean;
      assistantStream?: unknown;
    }
  | { type: "event"; event: DshEvent }
  | { type: "assistant-stream"; frame: unknown };
export type DshBindingInput = {
  sessionId: string;
  runId: string;
  threadId: string;
  botId: string;
  actorId: string;
  revision: number;
  prompt: string;
  initialContext?: string;
  toolCapability?: string;
  steering?: boolean;
  /** 标记为一次性子代理会话（允许 `dispose` 持久化销毁，并写入持久归属记录）。 */
  disposable?: boolean;
  connection?: {
    api: string;
    baseURL: string;
    apiKey?: string;
    modelProxy?: boolean;
    target?: { provider: string; baseUrl: string };
    models: Record<string, unknown>[];
    /** HTTP deadline; omitted or 0 waits until completion, failure, or user stop. */
    timeoutMs?: number;
  };
  model: {
    primary: DshModelChoice;
    fallbacks?: DshModelChoice[];
    /** Optional caller deadline; omitted or 0 does not time out silent models. */
    firstOutputMs?: number;
    contextWindow?: number;
  };
  tools: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }[];
};
export type DshModelChoice = {
  provider: string;
  model: string;
  maxTokens?: number;
  reasoningEffort?: string;
};
export class DshHostClient {
  static connect(
    endpoint: string,
    options?: { signal?: AbortSignal },
  ): Promise<DshHostClient>;
  health(signal?: AbortSignal): Promise<{
    ok: boolean;
    protocol: number;
    version: string;
    generation: string;
    ownerUserId: string;
    sessions: {
      sessionId: string;
      runId: string;
      state: string;
      stopped: boolean;
      waiting?: Record<string, unknown>;
    }[];
  }>;
  bind(
    binding: DshBindingInput,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; generation: string; revision: number }>;
  reattach(
    binding: {
      sessionId: string;
      runId: string;
      actorId: string;
      revision: number;
      generation: string;
      toolCapability: string;
      steering: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ attached: true; generation: string }>;
  lastHealth?: {
    ok: true;
    protocol: number;
    version: string;
    generation: string;
    ownerUserId: string;
    sessions: {
      sessionId: string;
      runId: string;
      state: string;
      phase?: string;
      inFlightTools?: number;
      stopped: boolean;
      waiting?: Record<string, unknown>;
    }[];
  };
  receipt(
    sessionId: string,
    runId: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<{ accepted: boolean }>;
  steer(
    request: {
      sessionId: string;
      runId: string;
      requestId: string;
      content: (
        | { type: "text"; text: string }
        | { type: "image"; mediaType: string; data: string; name?: string }
      )[];
      instructions?: string[];
    },
    signal?: AbortSignal,
  ): Promise<{
    accepted: boolean;
    action: "cut" | "next-step" | "queued";
    phase?: string;
    inFlightTools?: string[];
  }>;
  demote(
    request: {
      sessionId: string;
      runId: string;
      workerId: string;
      replacedByMessageId?: string;
      mode?: "dsh_fork" | "snapshot_handoff" | "live_write_adopt";
      fork?: boolean;
      atSeq?: number;
    },
    signal?: AbortSignal,
  ): Promise<{
    accepted: boolean;
    mode:
      | "dsh_fork"
      | "snapshot_handoff"
      | "live_write_adopt"
      | "approval_transfer";
    phase?: string;
    forkedSessionId: string | null;
    partialText: string;
    lastCompletedSeq: number | null;
    inFlightTools?: string[];
    adoptedToolOperationId?: string | null;
    adoptedToolOperationIds?: string[];
    deferredToSafeBoundary?: boolean;
    waiting?: Record<string, unknown>;
  }>;
  stop(
    sessionId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<{ accepted: boolean }>;
  release(
    sessionId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<{ released: true }>;
  dispose(
    sessionId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<{ disposed: true; released: true; removedDisk: boolean }>;
  checkpoint(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ generation: string; cursor: number }>;
  prompt(
    request: {
      sessionId: string;
      requestId: string;
      mode: "queue" | "steer";
      content: (
        | { type: "text"; text: string }
        | { type: "image"; mediaType: string; data: string; name?: string }
      )[];
    },
    signal?: AbortSignal,
  ): Promise<{ accepted: true }>;
  updateQueue(
    request: {
      sessionId: string;
      itemId: string;
      action:
        | { kind: "steer" }
        | { kind: "remove" }
        | { kind: "edit"; content: readonly { type: "text"; text: string }[] };
    },
    signal?: AbortSignal,
  ): Promise<{ accepted: true }>;
  updateQueuedItem(
    request: {
      sessionId: string;
      runId: string;
      itemId: string;
      action:
        | { kind: "steer" }
        | { kind: "remove" }
        | { kind: "edit"; content: readonly { type: "text"; text: string }[] };
    },
    signal?: AbortSignal,
  ): Promise<{
    accepted: boolean;
    action?: "cut" | "next-step" | "queued";
    phase?: string;
  }>;
  state(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ active: boolean; running: boolean; cursor: number }>;
  wait(
    sessionId: string,
    options?: { timeoutMs?: number; afterSeq?: number },
    signal?: AbortSignal,
  ): Promise<{
    reason: "idle" | "timeout" | "input-required";
    state: { running: boolean; cursor: number };
    output: unknown;
  }>;
  events(
    sessionId: string,
    options?: {
      throughSeq?: number;
      beforeSeq?: number;
      maxMessages?: number;
      turnWindow?: { minMessages: number; minTurns: number };
    },
    signal?: AbortSignal,
  ): Promise<{
    records: { type: "event"; event: DshEvent }[];
    hasMore: boolean;
    cursor: number;
  }>;
  eventsAfter(
    sessionId: string,
    afterSeq?: number,
    throughSeq?: number,
    signal?: AbortSignal,
  ): Promise<{ records: { type: "event"; event: DshEvent }[]; cursor: number }>;
  follow(sessionId: string, signal?: AbortSignal): AsyncIterable<DshFrame>;
  readonly isConnected: boolean;
  close(): Promise<void>;
}
export function expandActiveAttempt(baseline: unknown):
  | {
      attemptId: string;
      turn: number;
      step: number;
      nextIndex: number;
      chunks: Record<string, unknown>[];
    }
  | undefined;
