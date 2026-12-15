import type { ConversationCommands } from "../conversations/commands";
import type { MidTurnTriageClassifier } from "../conversations/mid-turn-triage";
import type { Database } from "../db/client";
import type { ThreadInbox } from "../thread-inbox";
import type { createThreadMessagesCache } from "../thread-messages-delta";
import type { WorkerCancelOutcome, WorkerTaskInput } from "../workers/types";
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

export type ThreadRoutesContext = {
  database: Database;
  store: ConversationStore;
  runner: PostgresAgentRunner;
  inbox: ThreadInbox;
  commands: ConversationCommands;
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
