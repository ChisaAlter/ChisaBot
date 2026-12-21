import type { Message } from "@ag-ui/client";
import type {
  ActiveToolSummary,
  TriageExecutionPhase,
} from "../../../shared/interaction-protocol";

/**
 * Typed Symbol protocol for mid-turn runtime control & phase introspection.
 *
 * Replaces string-literal `"prop" in agent` duck-typing banned by `scripts/check-arch.ts` Rule 5,
 * mirroring `EXECUTION_SETTLEMENT_PROTOCOL` in `dsh-settlement-kernel.ts`.
 */
export const MID_TURN_CONTROL_PROTOCOL = Symbol.for(
  "chisabot.mid-turn-control-protocol",
);

export type ActiveTurnKernelKind = "dsh" | "classic" | "provider_core";

export type DemotionMode =
  | "dsh_fork"
  | "snapshot_handoff"
  | "live_write_adopt"
  | "approval_transfer"
  | "external_task_adopt";

/** Zero-DB-query runtime snapshot of the currently active main-thread turn. */
export type ActiveTurnTriageContext = {
  runId: string;
  phase: TriageExecutionPhase;
  kernel: ActiveTurnKernelKind;
  currentTaskGoal: string;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  recentTools: ActiveToolSummary[];
  partialOutputExcerpt: string;
  elapsedMs: number;
  msSinceLastEvent: number;
  msSinceAttemptStart: number;
  hasEmittedFirstChunkInAttempt: boolean;
  waitingApprovalRequestId?: string | null;
  workspaceLockKey?: string | null;
  activeWorkersCount: number;
  canDemoteCurrent: boolean;
  canDelegateNew: boolean;
  demoteBlockReason?:
    | "stalled"
    | "frontend_handoff"
    | "worker_backlog_full"
    | "handoff_in_progress"
    | "workspace_conflict";
};

export type MidTurnPushInput = {
  id: string;
  message: Message;
  mode: "steer" | "queue";
};

export type MidTurnPushResult = {
  delivered: boolean;
  action?: "cut" | "next-step" | "queued";
};

export type MidTurnQueueUpdateInput = {
  itemId: string;
  action:
    | { kind: "steer" }
    | { kind: "remove" }
    | { kind: "edit"; text: string };
};

export type MidTurnQueueUpdateResult = {
  updated: boolean;
  action?: "cut" | "next-step" | "queued";
};

export type DemoteActiveTurnInput = {
  workerId: string;
  replacedByMessageId: string;
  reason?: string;
};

export type DemoteActiveTurnResult = {
  accepted: boolean;
  mode?: DemotionMode;
  deferredToSafeBoundary?: boolean;
  adoptedDshSessionId?: string | null;
  adoptedLocalAgentTaskId?: string | null;
  adoptedToolOperationId?: string | null;
  visiblePartialText?: string;
  reason?: string;
};

export type MidTurnControlCapability = {
  readonly kernel: ActiveTurnKernelKind;
  inspectExecutionPhase(): TriageExecutionPhase;
  inspectActiveContext?(): Partial<ActiveTurnTriageContext> | null;
  pushMidTurn?(input: MidTurnPushInput): Promise<MidTurnPushResult>;
  updateMidTurnQueue?(
    input: MidTurnQueueUpdateInput,
  ): Promise<MidTurnQueueUpdateResult>;
  demoteActiveTurn?(
    input: DemoteActiveTurnInput,
  ): Promise<DemoteActiveTurnResult>;
};

export interface MidTurnControlParticipant {
  readonly [MID_TURN_CONTROL_PROTOCOL]: () => MidTurnControlCapability | null;
}

export function readMidTurnControl(
  agent: unknown,
): MidTurnControlCapability | null {
  if (agent !== null && typeof agent === "object") {
    const reader = (agent as Partial<MidTurnControlParticipant>)[
      MID_TURN_CONTROL_PROTOCOL
    ];
    if (typeof reader === "function") {
      return reader.call(agent);
    }
  }
  return null;
}
