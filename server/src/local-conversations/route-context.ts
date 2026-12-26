import type { Message } from "@ag-ui/client";
import type { BusySendMode } from "../../../shared/user-preferences";
import type { ConversationCommands } from "../conversations/commands";
import type {
  DemoteSnapshotCache,
  MidTurnTriageClassifier,
} from "../conversations/mid-turn-triage";
import type { RuntimeResourceLockRegistry } from "../conversations/runtime-resource-locks";
import type { Database } from "../db/client";
import type { UnsafeSqlRunner } from "../db/runtime-tables/types";
import type { ThreadInbox } from "../thread-inbox";
import type { createThreadMessagesCache } from "../thread-messages-delta";
import type {
  CreateStagingDemotedWorkerInput,
  StagingWorkerRecord,
  UpdateStagingDemotedWorkerPatch,
  WorkerCancelOutcome,
  WorkerStatusEventPayload,
  WorkerTaskInput,
} from "../workers/types";
import type { PostgresAgentRunner } from "./agent-runner";
import type { ConversationStore, ThreadMetaRow } from "./conversation-store";

export type ThreadRouteWorkers = {
  list(threadId: string, actorId: string): Promise<unknown[]>;
  start?(input: {
    ownerUserId: string;
    agentId: string;
    parentThreadId: string;
    title: string;
    task: string;
    plan?: string[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
    dispatchKey?: string | null;
    taskInput?: WorkerTaskInput | null;
  }): Promise<{ id: string; title: string; status: string }>;
  createStagingDemotedWorker?(
    input: CreateStagingDemotedWorkerInput,
  ): Promise<StagingWorkerRecord>;
  updateStagingDemotedWorker?(
    workerId: string,
    patch: UpdateStagingDemotedWorkerPatch,
  ): Promise<StagingWorkerRecord | null>;
  activateStagingWorkerInTx?(
    tx: UnsafeSqlRunner,
    workerId: string,
    options?: { targetStatus?: "queued" | "waiting" | "running" },
  ): Promise<unknown>;
  discardStagingWorker?(workerId: string, reason?: string): Promise<unknown>;
  attachExternalTask?(
    workerId: string,
    taskId: string,
    options?: { fromRunId?: string; workspaceLockKey?: string | null },
  ): Promise<void>;
  setOnStatusEvent?(fn: (event: WorkerStatusEventPayload) => void): void;
  pump?(): void | Promise<void>;
  steer(
    threadId: string,
    workerId: string,
    actorId: string,
    text: string,
  ): Promise<void>;
  cancel(
    threadId: string,
    workerId: string,
    actorId: string,
    options?: { quiet?: boolean; strict?: boolean },
  ): Promise<WorkerCancelOutcome | undefined>;
};

export type StartedThreadRouteWorkers = ThreadRouteWorkers & {
  start: NonNullable<ThreadRouteWorkers["start"]>;
};

export type ServerQueuedTurnDispatchInput = {
  threadId: string;
  actorId: string;
  agentId: string;
  runId: string;
  commandId: string;
  message: Message;
  forwardedProps?: Record<string, unknown>;
};

export type ThreadRoutesContext = {
  database: Database;
  store: ConversationStore;
  runner: PostgresAgentRunner;
  inbox: ThreadInbox;
  commands: ConversationCommands;
  resourceLocks: RuntimeResourceLockRegistry;
  demoteSnapshots: DemoteSnapshotCache;
  messagesCache: ReturnType<typeof createThreadMessagesCache>;
  contextReading(
    threadId: string,
    loadMessages: () => Promise<readonly unknown[]>,
  ): Promise<unknown>;
  loadMessageRefs(
    threadId: string,
  ): Promise<readonly { id: string; role: string }[]>;
  stoppedTurns(
    threadId: string,
    loadRefs: () => Promise<readonly { id: string; role: string }[]>,
  ): Promise<unknown>;
  fallbackTurns(
    threadId: string,
    loadRefs: () => Promise<readonly { id: string; role: string }[]>,
  ): Promise<unknown>;
  lastSentAt(threadId: string): Promise<unknown>;
  getWorkers(): ThreadRouteWorkers | undefined;
  getTriageClassifier(): MidTurnTriageClassifier | undefined;
  getBusySendMode?(actorId: string): Promise<BusySendMode>;
  publishInboxChanged?(actorId: string): void;
  dispatchServerTurn?(input: ServerQueuedTurnDispatchInput): Promise<void>;
  /**
   * 删除线程时穿透清理执行内核侧会话副本（OpenBot #42007 借鉴）：对删行之前收集到的
   * DSH session 引用走控制面 dispose + 冷路径目录删除。未接线时删除行为与以前一致
   * （只删库内行）；实现必须 best-effort，绝不阻断删除本身。
   */
  cascadeDeleteThreadSessions?(input: {
    threadId: string;
    ownerUserId: string;
    refs: readonly { sessionId: string; runtimeId: string | null }[];
  }): Promise<unknown>;
};

export type ThreadRouteInput = {
  request: Request;
  actorId: string;
  url: URL;
  threadId: string;
  operation: string | undefined;
  subOperation: string | undefined;
  row: ThreadMetaRow;
};
