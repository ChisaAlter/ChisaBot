export const STEER_CUT: "chisabot/steer";
export const DEMOTE_CUT: "chisabot/demote";
export const STEER_CONTEXT_MARKER: "<chisabot_mid_turn_steer>";
export const MAX_STEER_PARTIAL_SUMMARY_CHARS: number;

export function isSteerCutTurnReason(reason: unknown): boolean;
export function isDemoteCutTurnReason(reason: unknown): boolean;
export function recordSteerInstructions(state: unknown, list: unknown): void;
export function trackAssistantStreamFrame(state: unknown, frame: unknown): void;
export function extractAttemptPlainText(attemptStream: unknown): string;
export function renderMidTurnSteerContext(state: unknown): string;
export function handleTurnEndSteerLeftovers(state: unknown, event: unknown): void;

export function handleDemoteRequest(input: {
  ctx: unknown;
  state: unknown;
  input: {
    sessionId: string;
    runId: string;
    workerId: string;
    replacedByMessageId?: string;
    mode?: "dsh_fork" | "snapshot_handoff" | "live_write_adopt";
    fork?: boolean;
    atSeq?: number;
  };
  signal?: AbortSignal;
  invokeGateway?: (
    state: unknown,
    action: string,
    body: unknown,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>;
  disposableSessions?: {
    recordBinding: (binding: Record<string, unknown>) => Promise<void>;
  };
  appendRecord?: (session: unknown, type: string, data: unknown) => void;
}): Promise<{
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
