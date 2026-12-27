import { randomUUID } from "node:crypto";
import type { BaseEvent, Message } from "@ag-ui/client";
import {
  type BusySendMode,
  DEFAULT_BUSY_SEND_MODE,
} from "../../shared/user-preferences";
import { fallbackNotice } from "./agents/model-fallback";
import { deleteDirectUserSearchMessages } from "./channels/search-index";
import { readReleaseLocksOnStart } from "./config";
import {
  aggregateSessionSpend,
  estimateTokens,
  readingFromRunFinished,
  type ThreadContextReading,
} from "./context-usage";
import { createExecutionCapacity } from "./conversations/capacity";
import {
  type ConversationCommands,
  createConversationCommands,
} from "./conversations/commands";
import { createConversationInteractions } from "./conversations/interactions";
import {
  DemoteSnapshotCache,
  type MidTurnTriageClassifier,
} from "./conversations/mid-turn-triage";
import { createDshRunJournal } from "./conversations/run-journal";
import type {
  AgentRunnerStopRequest,
  ConversationRunner,
} from "./conversations/runner";
import {
  createRuntimeResourceLockRegistry,
  type RuntimeResourceLockRegistry,
} from "./conversations/runtime-resource-locks";
import { deleteThreadCoreSessionCopies } from "./conversations/thread-session-refs";
import type { Database } from "./db/client";
import { ensureLocalRunsHandoffColumns } from "./db/ensure-runtime-tables";
import { ensureLocalAgentTasksCapacityActiveColumn } from "./db/runtime-tables/local-agents";
import { logger } from "./lib/logger";
import { PostgresAgentRunner } from "./local-conversations/agent-runner";
import { LocalConversationClient } from "./local-conversations/conversation-client";
import {
  ConversationStore,
  type LeaseIdentity,
  record,
  THREAD_META_COLUMNS,
  type ThreadLock,
  type ThreadMetaRow,
} from "./local-conversations/conversation-store";
import {
  handleInboxDeleteRoute,
  handleInboxPatchRoute,
  handleInboxPostRoute,
} from "./local-conversations/inbox-routes";
import {
  LocalConversationError,
  userMessageIdForStoppedRun,
} from "./local-conversations/message-preparation";
import type {
  ServerQueuedTurnDispatchInput,
  ThreadRoutesContext,
  ThreadRouteWorkers,
} from "./local-conversations/route-context";
import { EMPTY_THREAD_READS } from "./local-conversations/run-support";
import {
  handleThreadBranchSelectRoute,
  handleThreadDeleteRoute,
  handleThreadFrontendFinishedRoute,
  handleThreadGetRoutes,
  handleThreadPatchRoute,
  handleThreadTruncateRoute,
  handleThreadUnlockRoute,
  handleThreadWorkersPostRoute,
} from "./local-conversations/thread-routes";
import {
  hasOrganizationMembersTable,
  organizationScopeSql,
} from "./organizations/sql";
import { publicErrorMessage } from "./public-error";
import {
  cascadeDeleteThreadSessions,
  readManagedDshEndpoint,
} from "./runtime/thread-deletion-cascade";
import { cancelSchedulesForDeletedThreads } from "./schedules/service";
import { isWorkerResult, ThreadInbox } from "./thread-inbox";
import { createThreadMessagesCache } from "./thread-messages-delta";
import { ensureTruncationTable } from "./thread-truncate";
import type { WorkerCancelOutcome, WorkerTaskInput } from "./workers/types";

export { LocalConversationClient } from "./local-conversations/conversation-client";
export { ConversationStore } from "./local-conversations/conversation-store";
export {
  type AssistantDeliveryOriginItem,
  type AssistantOriginMetadata,
  applyAssistantOriginMetadata,
  createDeliveryOriginLedger,
  extractDeliveryOriginMetadata,
  extractDeliveryOrigins,
} from "./local-conversations/delivery-origins";
export {
  closeInterruptedRun,
  RESTART_INTERRUPTED_MESSAGE,
} from "./local-conversations/interrupted-runs";
export {
  applyAssistantTimestamps,
  LocalConversationError,
  type LocalHistoryMessage,
  mergeConversationMessages,
  prepareConversationMessages,
  slimReplay,
  stampTurnInputMessages,
  toLocalHistoryMessage,
  userMessageIdForStoppedRun,
} from "./local-conversations/message-preparation";
export {
  afterStopGrace,
  type CapturedEventHint,
  createIncrementalMessageCapture,
  SNAPSHOT_CHECKPOINT_MS,
  STOP_GRACE_MS,
  withRunStartedAck,
} from "./local-conversations/run-support";

import type { WorkerWaitingNotice } from "./local-conversations/agent-runner";

export type { WorkerWaitingNotice } from "./local-conversations/agent-runner";

/** 后台任务（workers/service.ts）挂到对话接口上的那部分：列出、启动、补充说明、停止。 */
export type ThreadWorkerRoutes = {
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
  /** `quiet`：机器人自己用工具停的（它这一轮里自己会说）；不给 = 用户在卡片上点的，停完往对话里补一条「已停止」。 */
  cancel(
    threadId: string,
    workerId: string,
    actorId: string,
    options?: { quiet?: boolean; strict?: boolean },
  ): Promise<WorkerCancelOutcome | undefined>;
};

/** 进程内能直接问运行器的事（后台任务用）。 */
export type LocalRunControl = {
  isActive(threadId: string): boolean;
  activeRunId?(threadId: string): string | undefined;
  observe(threadId: string, listener: (event: BaseEvent) => void): () => void;
  stop(request: AgentRunnerStopRequest): Promise<boolean>;
  steerActive?(
    threadId: string,
    message: Message,
  ): Promise<{ action: "cut" | "next-step" | "segment-cut" | "queued" }>;
  notifyWorkerWaiting?(parentThreadId: string, info: WorkerWaitingNotice): void;
};

export type LocalConversationBackend = {
  commands: ConversationCommands;
  capacity: ReturnType<typeof createExecutionCapacity>;
  client: LocalConversationClient;
  runner: ConversationRunner;
  control: LocalRunControl;
  inbox: ThreadInbox;
  resourceLocks: RuntimeResourceLockRegistry;
  leases: {
    acquire(identity: ThreadLock): Promise<{ threadId: string; runId: string }>;
    renew(
      identity: LeaseIdentity & { ttlSeconds: number },
    ): Promise<{ threadId: string; runId: string }>;
    release(identity: LeaseIdentity): Promise<void>;
  };
  /** 后台任务服务建好以后挂上来（index.ts）。 */
  setWorkers(routes: ThreadWorkerRoutes): void;
  /** 写工具/审批阻塞期的预算旁路轻分类器（≤300ms 超时降级）。 */
  setTriageClassifier(classifier: MidTurnTriageClassifier | undefined): void;
  /** 读取用户的默认忙碌发送模式（smart / queue）。 */
  setBusySendModeReader(
    reader: ((actorId: string) => Promise<BusySendMode>) | undefined,
  ): void;
  /** 广播账号级 inboxChanged 实时信号供多标签页同步 QueueDock。 */
  setPublishInboxChanged(
    publisher: ((actorId: string) => void) | undefined,
  ): void;
  /** 注册服务端驱动的回合派发器（用于 Queue Mode 排空、转后台后启动 Run B 及空闲态 promote_now/resume_queue）。 */
  setServerTurnDispatcher(
    dispatcher:
      | ((input: ServerQueuedTurnDispatchInput) => Promise<void>)
      | undefined,
  ): void;
  /** 注册 canonical run 提交完成（finished + 租约释放）后的有序多订阅回调（数值越小越先执行）。 */
  addRunCommittedListener(
    listener: (event: { threadId: string; runId: string }) => void,
    options?: { priority?: number },
  ): () => void;
  /** 注册 canonical run 提交完成（finished + 租约释放）后的非阻塞通知钩子（兼容旧单槽接口）。 */
  setRunCommittedListener(
    listener:
      | ((event: { threadId: string; runId: string }) => void)
      | undefined,
  ): void;
  handle(request: Request, actorId: string): Promise<Response | undefined>;
};

export async function createLocalConversations(
  database: Database,
  options?: {
    triageClassifier?: MidTurnTriageClassifier;
    releaseLocksOnStart?: boolean;
    /** OpenBot #42007 借鉴：删除线程时穿透清理 DSH 会话副本所需的部署信息。 */
    deletionCascade?: {
      dshRoot?: string | null;
    };
  },
): Promise<LocalConversationBackend> {
  const commands = createConversationCommands(database);
  await commands.ensure();
  await createDshRunJournal(database).ensure();
  await createConversationInteractions(database).ensure();
  // Independent tables avoid any dependency on a hosted migration service.
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_threads (
    id text PRIMARY KEY, owner_user_id text NOT NULL, organization_id text, agent_id text NOT NULL,
    name text, archived boolean NOT NULL DEFAULT false,
    messages jsonb NOT NULL DEFAULT '[]'::jsonb, state jsonb NOT NULL DEFAULT '{}'::jsonb,
    run_id text, lock_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_runs (
    thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
    run_id text NOT NULL, status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
    PRIMARY KEY (thread_id, run_id)
  )`);
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_events (
    sequence bigserial PRIMARY KEY,
    thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
    run_id text NOT NULL, event jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await database.$client.unsafe(
    "CREATE INDEX IF NOT EXISTS chisabot_local_events_thread_sequence ON chisabot_local_events(thread_id, sequence)",
  );
  await database.$client.unsafe(
    "ALTER TABLE chisabot_local_threads ADD COLUMN IF NOT EXISTS snapshot_sequence bigint",
  );
  await database.$client.unsafe(
    "ALTER TABLE chisabot_local_threads ADD COLUMN IF NOT EXISTS organization_id text",
  );
  await database.$client.unsafe(
    "ALTER TABLE chisabot_local_threads ADD COLUMN IF NOT EXISTS messages_version bigint NOT NULL DEFAULT 0",
  );
  await database.$client.unsafe(`
    CREATE OR REPLACE FUNCTION chisabot_bump_messages_version() RETURNS trigger AS $$
    BEGIN
      IF NEW.messages IS DISTINCT FROM OLD.messages THEN
        NEW.messages_version := OLD.messages_version + 1;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS chisabot_local_threads_messages_version ON chisabot_local_threads;
    CREATE TRIGGER chisabot_local_threads_messages_version
      BEFORE UPDATE OF messages ON chisabot_local_threads
      FOR EACH ROW EXECUTE FUNCTION chisabot_bump_messages_version();
  `);
  await database.$client.unsafe(
    "ALTER TABLE chisabot_local_runs ADD COLUMN IF NOT EXISTS execution jsonb",
  );
  await ensureLocalRunsHandoffColumns(database.$client);
  await ensureLocalAgentTasksCapacityActiveColumn(database.$client);
  await database.$client.unsafe(
    "UPDATE chisabot_local_threads t SET snapshot_sequence=(SELECT coalesce(max(sequence),0) FROM chisabot_local_events e WHERE e.thread_id=t.id) WHERE snapshot_sequence IS NULL",
  );
  await database.$client.unsafe(
    "CREATE INDEX IF NOT EXISTS chisabot_local_threads_owner_updated ON chisabot_local_threads(owner_user_id, updated_at DESC)",
  );
  await database.$client.unsafe(
    "CREATE INDEX IF NOT EXISTS chisabot_local_threads_owner_updated_id ON chisabot_local_threads(owner_user_id, updated_at DESC, id DESC)",
  );
  await ensureTruncationTable(database);
  const store = new ConversationStore(database);
  const client = new LocalConversationClient(store);
  const inbox = new ThreadInbox(database);
  await inbox.ensure();
  try {
    const journal = createDshRunJournal(database);
    const healed = await journal.reconcileCorruptedCompletedRuns();
    if (healed.repaired > 0) {
      logger.info(
        JSON.stringify({
          type: "dsh-corrupted-completed-runs-repaired",
          ...healed,
        }),
      );
    }
    const reconciled = await journal.reconcileSettled();
    if (reconciled.settled > 0) {
      logger.info(
        JSON.stringify({
          type: "dsh-settled-runs-reconciled",
          ...reconciled,
        }),
      );
    }
  } catch (error) {
    logger.warn(
      "reconciling settled/corrupted DSH runs on start failed",
      publicErrorMessage(error),
    );
  }
  if (options?.releaseLocksOnStart ?? readReleaseLocksOnStart()) {
    try {
      const dshJournal = createDshRunJournal(database);
      const retained = await dshJournal.pending();
      const owed = await inbox.releaseInterrupted(
        retained.map((run) => run.thread_id),
      );
      if (owed)
        logger.info(
          JSON.stringify({
            type: "thread-inbox-owed-after-restart",
            count: owed,
          }),
        );
    } catch (error) {
      logger.warn(
        "releasing interrupted inbox items failed",
        publicErrorMessage(error),
      );
    }
    try {
      const released = await client.releaseOrphanedLocks();
      if (released.threads || released.runs)
        logger.info(
          JSON.stringify({ type: "conversation-locks-released", ...released }),
        );
    } catch (error) {
      logger.warn(
        "releasing orphaned conversation locks failed",
        publicErrorMessage(error),
      );
    }
  }
  /*
   * 输入框「上下文」读数（DESIGN.md §25）：最近一次带用量的 RUN_FINISHED；一条都没有就按消息文字粗估。
   * 只读一行（按 thread_id + sequence 索引倒序），不扫整张事件表；99% 场景无需拉取 messages JSONB。
   */
  const contextReading = async (
    threadId: string,
    loadMessages: () => Promise<readonly unknown[]>,
  ): Promise<ThreadContextReading | null> => {
    const rows = await database.$client.unsafe<
      { event: Record<string, unknown>; created_at: Date }[]
    >(
      `SELECT event, created_at FROM chisabot_local_events
       WHERE thread_id = $1 AND event->>'type' = 'RUN_FINISHED'
       AND (event ? 'usage' OR event->'metadata' ? 'contextUsage')
       ORDER BY sequence DESC LIMIT 200`,
      [threadId],
    );
    const session = aggregateSessionSpend(rows);
    for (const row of rows) {
      const measured = readingFromRunFinished(row);
      if (measured) {
        return session ? { ...measured, session } : measured;
      }
    }
    const messages = await loadMessages();
    if (!messages.length) return null;
    return {
      tokens: estimateTokens(messages),
      source: "estimate",
      ...(session ? { session } : {}),
    };
  };

  const runner = new PostgresAgentRunner(store, client, inbox);
  const messagesCache = createThreadMessagesCache();
  let workers: ThreadWorkerRoutes | undefined;
  let triageClassifier: MidTurnTriageClassifier | undefined =
    options?.triageClassifier;

  /** 若 messagesCache 命中且 `${digest}:${count}` 内容键一致，直接复用内存消息列表，免去数据库读取与 JSONB 展开。 */
  const loadCachedRawMessages = async (
    threadId: string,
  ): Promise<readonly { id?: unknown; role?: unknown }[] | null> => {
    const cached = messagesCache.get(threadId);
    if (!cached) return null;
    const { digest, count } = await store.threadMessagesDigest(threadId);
    if (cached.digest !== `${digest}:${count}`) {
      return null;
    }
    return cached.rawMessages as readonly { id?: unknown; role?: unknown }[];
  };

  /** 优先复用新鲜 messagesCache 提取 `(id, role)`，未命中时走 SQL 轻量投影，绝不拉取完整 messages JSONB。 */
  const loadMessageRefs = async (
    threadId: string,
  ): Promise<readonly { id: string; role: string }[]> => {
    const cached = await loadCachedRawMessages(threadId);
    if (cached) {
      const refs: { id: string; role: string }[] = [];
      for (const message of cached) {
        if (
          typeof message?.id === "string" &&
          typeof message?.role === "string"
        ) {
          refs.push({ id: message.id, role: message.role });
        }
      }
      return refs;
    }
    return store.threadMessageRefs(threadId);
  };

  /**
   * 「已停止」标记（2026-10-13 第四轮）：用户按停止的那些轮次，用开启那一轮的用户消息 id 表示。
   * 一轮里用到浏览器时会拆成好几次运行（前端工具要回到浏览器执行），被停的那次运行输入里可能只有工具
   * 结果，所以往回找它前面最近的一条用户消息。只读，不改历史；标记本身不进对话（不会发给模型）。
   * 在 SQL 内仅投影 input.messages 的 id 列表；无 stopped run 时直接返回空数组，不拉取 messages JSONB。
   */
  const stoppedTurns = async (
    threadId: string,
    loadRefs: () => Promise<readonly { id: string; role: string }[]>,
  ): Promise<string[]> => {
    const started = await database.$client.unsafe<
      {
        input_ids: unknown[] | null;
        command_user_id: string | null;
        other_reply_id: string | null;
      }[]
    >(
      `SELECT COALESCE(
         (
           SELECT jsonb_agg(m->>'id' ORDER BY ord)
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(e.event->'input'->'messages') = 'array'
                  THEN e.event->'input'->'messages'
                  ELSE '[]'::jsonb END
           ) WITH ORDINALITY AS t(m, ord)
           WHERE m->>'id' IS NOT NULL AND m->>'id' <> ''
         ),
         '[]'::jsonb
       ) AS input_ids,
       c.payload->'message'->>'id' AS command_user_id,
       CASE WHEN child.role <> 'user' AND child.run_id IS DISTINCT FROM e.run_id
                 AND (c.command_id LIKE 'regenerate:%' OR reply.created_at > r.created_at)
            THEN child.message_id END AS other_reply_id
       FROM chisabot_local_events e
       JOIN chisabot_local_runs r ON r.thread_id = e.thread_id AND r.run_id = e.run_id
       LEFT JOIN chisabot_conversation_commands c ON c.thread_id = e.thread_id AND c.run_id = e.run_id
       LEFT JOIN chisabot_thread_branch_nodes parent ON parent.thread_id = e.thread_id
         AND parent.message_id = c.payload->'message'->>'id'
       LEFT JOIN chisabot_thread_branch_nodes child ON child.thread_id = e.thread_id
         AND child.message_id = parent.active_child_id AND child.parent_message_id = parent.message_id
       LEFT JOIN chisabot_local_runs reply ON reply.thread_id = e.thread_id AND reply.run_id = child.run_id
       WHERE e.thread_id = $1 AND r.status = 'stopped' AND e.event->>'type' = 'RUN_STARTED'
       ORDER BY e.sequence DESC LIMIT 50`,
      [threadId],
    );
    if (!started.length) return [];
    const messages = await loadRefs();
    const visible = new Set(messages.map((message) => message.id));
    const ids = new Set<string>();
    for (const row of started) {
      // A regenerated answer shares the parent with its stopped sibling. During
      // truncation the old child pointer can outlive the visible answer.
      if (row.other_reply_id && visible.has(row.other_reply_id)) continue;
      const inputIds = Array.isArray(row.input_ids)
        ? row.input_ids.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : [];
      // Regeneration reuses the parent, so RUN_STARTED can have no fresh inputs.
      if (!inputIds.length && row.command_user_id)
        inputIds.push(row.command_user_id);
      const userId = userMessageIdForStoppedRun(inputIds, messages);
      if (userId) ids.add(userId);
    }
    return [...ids];
  };
  /**
   * 「主模型额度用完，已改用 X」（DESIGN.md §61）：换过备用模型的那些轮次（RUN_FINISHED 的
   * metadata.modelFallback），同「已停止」一样用开启那一轮的用户消息 id 表示。只读，不进对话。
   * 在 SQL 内仅投影 modelFallback 与 RUN_STARTED 的输入消息 id 列表；无记录时直接返回空数组。
   */
  const fallbackTurns = async (
    threadId: string,
    loadRefs: () => Promise<readonly { id: string; role: string }[]>,
  ) => {
    const rows = await database.$client.unsafe<
      {
        fallback: { from?: unknown; to?: unknown; reason?: unknown };
        input_ids: unknown[] | null;
      }[]
    >(
      `SELECT f.event->'metadata'->'modelFallback' AS fallback,
              (
                SELECT COALESCE(
                  (
                    SELECT jsonb_agg(m->>'id' ORDER BY ord)
                    FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(s.event->'input'->'messages') = 'array'
                           THEN s.event->'input'->'messages'
                           ELSE '[]'::jsonb END
                    ) WITH ORDINALITY AS t(m, ord)
                    WHERE m->>'id' IS NOT NULL AND m->>'id' <> ''
                  ),
                  '[]'::jsonb
                )
                FROM chisabot_local_events s
                WHERE s.thread_id = f.thread_id AND s.run_id = f.run_id AND s.event->>'type' = 'RUN_STARTED'
                ORDER BY s.sequence ASC LIMIT 1
              ) AS input_ids
       FROM chisabot_local_events f
       WHERE f.thread_id = $1 AND f.event->>'type' = 'RUN_FINISHED' AND f.event->'metadata' ? 'modelFallback'
       ORDER BY f.sequence DESC LIMIT 50`,
      [threadId],
    );
    if (!rows.length) return [];
    const messages = await loadRefs();
    const position = new Map(
      messages.map((message, index) => [message.id, index]),
    );
    const turns = new Map<
      string,
      {
        userMessageId: string;
        from: string;
        to: string;
        reason: string;
        notice: string;
      }
    >();
    for (const { fallback, input_ids } of rows) {
      if (typeof fallback?.to !== "string" || typeof fallback.from !== "string")
        continue;
      const inputIds = Array.isArray(input_ids) ? input_ids : [];
      const indexes = inputIds
        .map((id) => position.get(String(id)))
        .filter((index): index is number => index !== undefined);
      if (!indexes.length) continue;
      // 输入里最后一条用户消息开启的这一轮（一轮拆成几次运行时，同一条用户消息只记一次）。
      for (let at = Math.max(...indexes); at >= 0; at--) {
        const message = messages[at];
        if (message?.role !== "user") continue;
        const reason =
          fallback.reason === "unavailable"
            ? "unavailable"
            : fallback.reason === "rejected"
              ? "rejected"
              : fallback.reason === "refused"
                ? "refused"
                : "quota";
        if (!turns.has(message.id))
          turns.set(message.id, {
            userMessageId: message.id,
            from: fallback.from,
            to: fallback.to,
            reason,
            notice: fallbackNotice({ to: fallback.to, reason }),
          });
        break;
      }
    }
    return [...turns.values()];
  };
  /**
   * 最新一条用户消息什么时候发的（DESIGN.md §94：5 分钟内连续发消息不翻页）：它第一次出现在某次运行的
   * RUN_STARTED 输入里的那一刻。优先复用新鲜 messagesCache 查找最新用户消息 id，并将 id 匹配下推到
   * PostgreSQL（只看最近 40 次运行，仅返回 created_at，不跨库传输 event JSONB）。只读。
   */
  const lastSentAt = async (threadId: string) => {
    const now = new Date().toISOString();
    let newestId: string | null | undefined;
    const cached = await loadCachedRawMessages(threadId);
    if (cached) {
      newestId = null;
      for (let i = cached.length - 1; i >= 0; i -= 1) {
        const message = cached[i];
        if (message?.role === "user" && typeof message.id === "string") {
          newestId = message.id;
          break;
        }
      }
    } else {
      const newestRows = await database.$client.unsafe<{ id: string | null }[]>(
        `SELECT elem->>'id' AS id
         FROM chisabot_local_threads,
              jsonb_array_elements(
                CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
              ) WITH ORDINALITY AS t(elem, ord)
         WHERE id = $1 AND elem->>'role' = 'user'
         ORDER BY ord DESC LIMIT 1`,
        [threadId],
      );
      newestId = newestRows[0]?.id;
    }
    if (newestId === undefined || newestId === null)
      return { userMessageId: null, at: null, now };
    const rows = await database.$client.unsafe<{ created_at: Date }[]>(
      `SELECT recent.created_at
       FROM (
         SELECT sequence, created_at, event->'input'->'messages' AS input_messages
         FROM chisabot_local_events
         WHERE thread_id = $1 AND event->>'type' = 'RUN_STARTED'
         ORDER BY sequence DESC LIMIT 40
       ) AS recent
       WHERE EXISTS (
         SELECT 1
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(recent.input_messages) = 'array'
                THEN recent.input_messages
                ELSE '[]'::jsonb END
         ) AS t(m)
         WHERE m->>'id' = $2
       )
       ORDER BY recent.sequence ASC
       LIMIT 1`,
      [threadId, newestId],
    );
    const at = rows[0]?.created_at ?? null;
    return {
      userMessageId: newestId,
      at: at ? new Date(at).toISOString() : null,
      now,
    };
  };

  const resourceLocks = createRuntimeResourceLockRegistry();
  const demoteSnapshots = new DemoteSnapshotCache();
  let busySendModeReader:
    | ((actorId: string) => Promise<BusySendMode>)
    | undefined;
  let publishInboxChanged: ((actorId: string) => void) | undefined;
  let serverTurnDispatcher:
    | ((input: ServerQueuedTurnDispatchInput) => Promise<void>)
    | undefined;

  const runHasStarted = async (threadId: string, runId: string) => {
    const rows = await database.$client.unsafe(
      `SELECT 1 FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2
       UNION ALL
       SELECT 1 FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND event->>'type'='RUN_STARTED'
       LIMIT 1`,
      [threadId, runId],
    );
    return rows.length > 0;
  };

  const rollbackQueuedDispatch = async (
    threadId: string,
    itemId: string,
    runId: string,
    status: "queued" | "held" | "paused",
  ) => {
    if (await runHasStarted(threadId, runId)) return;
    await inbox
      .restoreClaimed(threadId, itemId, runId, status)
      .catch(() => null);
    await commands.status(threadId, runId, "failed").catch(() => {});
    runner.resolvePendingHandoff(threadId, runId);
  };

  const prepareQueuedDrain = async (threadId: string, ownerUserId: string) => {
    if (!serverTurnDispatcher) return null;
    if (await inbox.isPaused(threadId)) return null;
    const nextItem = await inbox.peekNextQueued(threadId);
    if (!nextItem) return null;
    const nextRunId = randomUUID();
    const commandId = nextItem.id;
    const meta = await store.threadMeta(threadId).catch(() => null);
    if (!meta) return null;
    try {
      await commands.accept(
        ownerUserId || meta.owner_user_id,
        meta.agent_id,
        {
          threadId,
          runId: nextRunId,
          messages: [nextItem.message],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
        { runId: nextRunId },
      );
    } catch {
      return null;
    }
    runner.registerPendingHandoff(threadId, nextRunId);
    return {
      itemId: nextItem.id,
      nextRunId,
      commandId,
      message: nextItem.message,
    };
  };

  runner.setQueueDrainHooks({
    prepareQueuedDrain,
    hasQueueDrainer: () => Boolean(serverTurnDispatcher),
  });

  runner.setDemoteStagingHooks({
    activateStagingWorkerInTx: async (tx, workerId, mode) => {
      const targetStatus =
        mode === "approval_transfer"
          ? "waiting"
          : mode === "external_task_adopt"
            ? "running"
            : "queued";
      const routeWorkers = workers as ThreadRouteWorkers | undefined;
      if (routeWorkers?.activateStagingWorkerInTx) {
        await routeWorkers.activateStagingWorkerInTx(tx, workerId, {
          targetStatus,
        });
        return;
      }
      await tx.unsafe(
        "UPDATE chisabot_workers SET status = $2, updated_at = now() WHERE id = $1 AND status = 'staging'",
        [workerId, targetStatus],
      );
    },
    discardStagingWorker: async (workerId, reason) => {
      const routeWorkers = workers as ThreadRouteWorkers | undefined;
      if (routeWorkers?.discardStagingWorker) {
        await routeWorkers.discardStagingWorker(workerId, reason);
        return;
      }
      await database.$client.unsafe(
        "UPDATE chisabot_workers SET status = 'cancelled', error = $2, finished_at = now(), updated_at = now() WHERE id = $1 AND status = 'staging'",
        [workerId, reason],
      );
    },
  });

  // Priority 10: strictly runs AFTER coreSessionLedger (Priority 0) promotes session cache!
  runner.addRunCommittedListener(
    ({ threadId, pendingQueuedDrain }) => {
      const dispatcher = serverTurnDispatcher;
      if (!dispatcher) return;
      void (async () => {
        let claimedId: string | undefined;
        let claimedRunId: string | undefined;
        try {
          if (runner.isActive(threadId)) return;
          if (await inbox.isPaused(threadId)) {
            await inbox.holdQueuedSteer(threadId, "user_stop").catch(() => 0);
            if (pendingQueuedDrain) {
              await commands
                .status(threadId, pendingQueuedDrain.nextRunId, "failed")
                .catch(() => {});
              runner.resolvePendingHandoff(
                threadId,
                pendingQueuedDrain.nextRunId,
              );
            }
            return;
          }
          const stopGenerationBefore = await inbox.stopGeneration(threadId);
          const nextRunId = pendingQueuedDrain?.nextRunId ?? randomUUID();
          const claimed = await inbox.claimNextQueued(
            threadId,
            nextRunId,
            pendingQueuedDrain?.itemId,
          );
          if (!claimed) {
            if (pendingQueuedDrain) {
              await commands
                .status(threadId, nextRunId, "failed")
                .catch(() => {});
            }
            runner.resolvePendingHandoff(threadId, nextRunId);
            return;
          }
          if (
            (await inbox.isPaused(threadId)) ||
            (await inbox.stopGeneration(threadId)) !== stopGenerationBefore
          ) {
            await inbox
              .restoreClaimed(
                threadId,
                claimed.id,
                nextRunId,
                "held",
                "user_stop",
              )
              .catch(() => null);
            await commands
              .status(threadId, nextRunId, "failed")
              .catch(() => {});
            runner.resolvePendingHandoff(threadId, nextRunId);
            return;
          }
          claimedId = claimed.id;
          claimedRunId = nextRunId;
          const meta = await store.threadMeta(threadId);
          if (!pendingQueuedDrain) {
            runner.registerPendingHandoff(threadId, nextRunId);
          }
          publishInboxChanged?.(meta.owner_user_id);
          await dispatcher({
            threadId,
            actorId: meta.owner_user_id,
            agentId: meta.agent_id,
            runId: nextRunId,
            commandId: claimed.id,
            message: claimed.message,
            forwardedProps: isWorkerResult(claimed.message)
              ? {
                  chisabotWorkerDelivery: {
                    deliveryId: claimed.id,
                  },
                }
              : {
                  chisabotQueueDrain: { itemId: claimed.id },
                },
          });
        } catch (error) {
          if (claimedId && claimedRunId) {
            await rollbackQueuedDispatch(
              threadId,
              claimedId,
              claimedRunId,
              "queued",
            ).catch(() => {});
          } else if (pendingQueuedDrain) {
            await commands
              .status(threadId, pendingQueuedDrain.nextRunId, "failed")
              .catch(() => {});
            runner.resolvePendingHandoff(
              threadId,
              pendingQueuedDrain.nextRunId,
            );
          }
          logger.warn(
            JSON.stringify({
              type: "queue-drain-dispatch-failed",
              threadId,
              error: publicErrorMessage(error, "unknown"),
            }),
          );
        }
      })();
    },
    { priority: 10 },
  );

  // Post-demote handoff: pump newly activated Worker A + immediately launch Run B on main thread!
  runner.addPostDemoteListener(({ threadId, demoteTarget }) => {
    const routeWorkers = workers as ThreadRouteWorkers | undefined;
    void Promise.resolve(routeWorkers?.pump?.()).catch(() => {});
    const dispatcher = serverTurnDispatcher;
    if (!dispatcher || !demoteTarget.nextRunId) return;
    void (async () => {
      const nextRunId = demoteTarget.nextRunId as string;
      let claimedId: string | undefined;
      try {
        const meta = await store.threadMeta(threadId);
        const itemB = await inbox.get(
          threadId,
          demoteTarget.replacedByMessageId,
        );
        if (
          !itemB ||
          !["queued", "held", "paused", "owed", "stopped"].includes(
            itemB.status,
          )
        ) {
          await commands.status(threadId, nextRunId, "failed").catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
          return;
        }
        const stopGenerationBefore = await inbox.stopGeneration(threadId);
        if (await inbox.isPaused(threadId)) {
          await commands.status(threadId, nextRunId, "failed").catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
          return;
        }
        const claimed = await inbox
          .claimItemById(threadId, itemB.id, meta.owner_user_id, nextRunId)
          .catch(() => null);
        if (!claimed) {
          await commands.status(threadId, nextRunId, "failed").catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
          return;
        }
        if (
          (await inbox.isPaused(threadId)) ||
          (await inbox.stopGeneration(threadId)) !== stopGenerationBefore
        ) {
          await inbox
            .restoreClaimed(
              threadId,
              claimed.id,
              nextRunId,
              "held",
              "user_stop",
            )
            .catch(() => null);
          await commands.status(threadId, nextRunId, "failed").catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
          return;
        }
        claimedId = claimed.id;
        publishInboxChanged?.(meta.owner_user_id);
        await dispatcher({
          threadId,
          actorId: meta.owner_user_id,
          agentId: meta.agent_id,
          runId: nextRunId,
          commandId: demoteTarget.commandId ?? itemB.id,
          message: itemB.message,
          forwardedProps: {
            chisabotDemoteHandoff: {
              demotedWorkerId: demoteTarget.workerId,
              demotedTaskTitle: demoteTarget.title ?? null,
            },
          },
        });
      } catch (error) {
        if (claimedId) {
          await rollbackQueuedDispatch(
            threadId,
            claimedId,
            nextRunId,
            "held",
          ).catch(() => {});
        } else {
          await commands.status(threadId, nextRunId, "failed").catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
        }
        logger.warn(
          JSON.stringify({
            type: "post-demote-launch-b-failed",
            threadId,
            workerId: demoteTarget.workerId,
            error: publicErrorMessage(error, "unknown"),
          }),
        );
      }
    })();
  });

  const routeContext: ThreadRoutesContext = {
    database,
    store,
    runner,
    inbox,
    commands,
    resourceLocks,
    demoteSnapshots,
    messagesCache,
    contextReading,
    loadMessageRefs,
    stoppedTurns,
    fallbackTurns,
    lastSentAt,
    getWorkers: () => workers as ThreadRouteWorkers | undefined,
    getTriageClassifier: () => triageClassifier,
    getBusySendMode: async (actorId) => {
      if (!busySendModeReader) return DEFAULT_BUSY_SEND_MODE;
      return busySendModeReader(actorId).catch(() => DEFAULT_BUSY_SEND_MODE);
    },
    publishInboxChanged: (actorId) => {
      publishInboxChanged?.(actorId);
    },
    dispatchServerTurn: async (input) => {
      if (!serverTurnDispatcher) {
        throw new LocalConversationError(
          "Server turn dispatcher is not configured",
          503,
        );
      }
      await serverTurnDispatcher(input);
    },
    ...(options?.deletionCascade?.dshRoot
      ? {
          cascadeDeleteThreadSessions: async (input: {
            threadId: string;
            ownerUserId: string;
            refs: readonly {
              sessionId: string;
              runtimeId: string | null;
            }[];
          }) => {
            const dshRoot = options.deletionCascade?.dshRoot;
            if (!dshRoot) return;
            const endpoint = await readManagedDshEndpoint(
              dshRoot,
              input.ownerUserId,
            );
            await cascadeDeleteThreadSessions({
              refs: input.refs,
              threadId: input.threadId,
              ownerUserId: input.ownerUserId,
              dshRoot,
              connectionEndpoint: endpoint,
            });
          },
        }
      : {}),
  };

  /**
   * Inbox reads and writes carry queued and paused message bodies: never cached by the browser or a
   * proxy (QA508 P3), whichever branch — empty, error or full — answers.
   */
  const handle = async (
    request: Request,
    actorId: string,
  ): Promise<Response | undefined> => {
    const response = await handleThreads(request, actorId);
    if (
      response &&
      /\/inbox(?:\/[^/]*)?\/?$/.test(new URL(request.url).pathname)
    )
      response.headers.set("cache-control", "no-store");
    return response;
  };
  const handleThreads = async (
    request: Request,
    actorId: string,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const matched = /^\/api\/conversations\/threads(?:\/(.*))?\/?$/.exec(
      url.pathname,
    );
    if (!matched) return undefined;
    try {
      if (!actorId)
        throw new LocalConversationError("A verified user is required", 401);
      const suffix = matched[1] ?? "";
      if (!suffix && request.method === "GET") {
        const limitParam = Number.parseInt(
          url.searchParams.get("limit") ?? "100",
          10,
        );
        const limit = Number.isFinite(limitParam)
          ? Math.min(200, Math.max(1, limitParam))
          : 100;
        const cursorParam = url.searchParams.get("cursor");
        let cursor: { updatedAt: string; id: string } | null = null;
        if (cursorParam) {
          try {
            const parsed = JSON.parse(
              Buffer.from(cursorParam, "base64url").toString("utf8"),
            ) as { updatedAt?: unknown; id?: unknown };
            if (
              typeof parsed.updatedAt !== "string" ||
              Number.isNaN(Date.parse(parsed.updatedAt)) ||
              typeof parsed.id !== "string" ||
              !parsed.id
            ) {
              throw new Error("invalid cursor");
            }
            cursor = { updatedAt: parsed.updatedAt, id: parsed.id };
          } catch {
            throw new LocalConversationError("Invalid cursor", 400);
          }
        }
        const scope = organizationScopeSql({
          hasTable: await hasOrganizationMembersTable(database),
          userParam: "$1",
        });
        const rows = await database.$client.unsafe<ThreadMetaRow[]>(
          `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE owner_user_id = $1
           ${scope}
           AND ($2::text IS NULL OR agent_id = $2) AND ($3::boolean OR NOT archived)
           AND ($4::timestamptz IS NULL OR (updated_at, id) < ($4::timestamptz, $5::text))
           ORDER BY updated_at DESC, id DESC LIMIT $6`,
          [
            actorId,
            url.searchParams.get("agentId"),
            url.searchParams.get("includeArchived") === "true",
            cursor?.updatedAt ?? null,
            cursor?.id ?? null,
            limit + 1,
          ],
        );
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const last = page.at(-1);
        const nextCursor =
          hasMore && last
            ? Buffer.from(
                JSON.stringify({
                  updatedAt: new Date(last.updated_at).toISOString(),
                  id: last.id,
                }),
                "utf8",
              ).toString("base64url")
            : null;
        return Response.json({
          threads: page.map(record),
          nextCursor,
        });
      }
      if (suffix === "clear" && request.method === "POST") {
        await database.$client.begin(async (transaction) => {
          const rows = await transaction.unsafe<
            {
              id: string;
              run_id: string | null;
              lock_expires_at: Date | null;
            }[]
          >(
            "SELECT id, run_id, lock_expires_at FROM chisabot_local_threads WHERE owner_user_id = $1 FOR UPDATE",
            [actorId],
          );
          if (
            rows.some(
              (row) =>
                row.run_id &&
                row.lock_expires_at &&
                new Date(row.lock_expires_at).getTime() > Date.now(),
            )
          )
            throw new LocalConversationError(
              "Stop running threads before clearing history",
              409,
            );
          await transaction.unsafe(
            "DELETE FROM chisabot_thread_inbox_control WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await transaction.unsafe(
            "DELETE FROM chisabot_thread_inbox WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          const deleteIfPresent = async (
            table: string,
            statement: string,
            params: unknown[],
          ) => {
            const [present] = await transaction.unsafe<{ ok: boolean }[]>(
              "SELECT to_regclass($1) IS NOT NULL AS ok",
              [`public.${table}`],
            );
            if (present?.ok) await transaction.unsafe(statement, params);
          };
          await deleteIfPresent(
            "chisabot_tool_operations",
            `DELETE FROM chisabot_tool_operations WHERE run_id IN (
               SELECT run_id FROM chisabot_dsh_runs
               WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)
               UNION
               SELECT run_id FROM chisabot_local_runs
               WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)
             )`,
            [actorId],
          );
          await deleteIfPresent(
            "chisabot_conversation_commands",
            "DELETE FROM chisabot_conversation_commands WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await deleteIfPresent(
            "chisabot_dsh_runs",
            "DELETE FROM chisabot_dsh_runs WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await deleteIfPresent(
            "chisabot_conversation_interactions",
            "DELETE FROM chisabot_conversation_interactions WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await deleteIfPresent(
            "chisabot_confirm_requests",
            "DELETE FROM chisabot_confirm_requests WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await deleteIfPresent(
            "chisabot_runtime_bindings",
            "DELETE FROM chisabot_runtime_bindings WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await deleteIfPresent(
            "chisabot_thread_truncations",
            "DELETE FROM chisabot_thread_truncations WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          const clearedThreads = await transaction.unsafe<{ id: string }[]>(
            "SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1",
            [actorId],
          );
          await deleteThreadCoreSessionCopies(
            transaction,
            clearedThreads.map((row) => row.id),
          );
          await transaction.unsafe(
            "DELETE FROM chisabot_local_threads WHERE owner_user_id = $1",
            [actorId],
          );
          await deleteDirectUserSearchMessages(
            transaction,
            actorId,
            database.$client,
          );
        });
        await cancelSchedulesForDeletedThreads(database.$client, actorId, null);
        return Response.json({ success: true });
      }
      const [encodedId, operation, subOperation] = suffix.split("/");
      if (!encodedId)
        throw new LocalConversationError("Thread is required", 400);
      const threadId = decodeURIComponent(encodedId);
      // 单次轻量元数据查询完成鉴权与空读分流，避免重复查主键以及拉取多 MB 的 messages/state JSONB。
      // 新对话第一次打开时还没有这一行（第一条消息才建）：输入框读数、停止标记、收件箱、任务卡片这几个
      // 只读接口回空结果（200），不报 404；别人的对话也走这里，回同样空结果，看不出它存不存在。
      const isEmptyThreadRead =
        request.method === "GET" &&
        Boolean(operation) &&
        Object.hasOwn(EMPTY_THREAD_READS, operation);
      const hasOrgTable = await hasOrganizationMembersTable(database);
      const scope = organizationScopeSql({
        hasTable: hasOrgTable,
        userParam: "$2",
      });
      const metaRows = await database.$client.unsafe<ThreadMetaRow[]>(
        `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE id = $1 ${scope}`,
        hasOrgTable ? [threadId, actorId] : [threadId],
      );
      const row = metaRows[0];
      if (!row || row.owner_user_id !== actorId) {
        if (isEmptyThreadRead && operation) {
          return Response.json(EMPTY_THREAD_READS[operation]);
        }
        throw new LocalConversationError("Thread not found", 404);
      }
      const requestedAgent = url.searchParams.get("agentId");
      if (requestedAgent && requestedAgent !== row.agent_id)
        throw new LocalConversationError("Thread not found", 404);
      const routeInput = {
        request,
        actorId,
        url,
        threadId,
        operation,
        subOperation,
        row,
      };
      const getResponse = await handleThreadGetRoutes(routeInput, routeContext);
      if (getResponse) return getResponse;
      const truncateResponse = await handleThreadTruncateRoute(
        routeInput,
        routeContext,
      );
      if (truncateResponse) return truncateResponse;
      const branchResponse = await handleThreadBranchSelectRoute(
        routeInput,
        routeContext,
      );
      if (branchResponse) return branchResponse;
      const frontendResponse = await handleThreadFrontendFinishedRoute(
        routeInput,
        routeContext,
      );
      if (frontendResponse) return frontendResponse;
      const inboxPostResponse = await handleInboxPostRoute(
        routeInput,
        routeContext,
      );
      if (inboxPostResponse) return inboxPostResponse;
      const inboxPatchResponse = await handleInboxPatchRoute(
        routeInput,
        routeContext,
      );
      if (inboxPatchResponse) return inboxPatchResponse;
      const inboxDeleteResponse = await handleInboxDeleteRoute(
        routeInput,
        routeContext,
      );
      if (inboxDeleteResponse) return inboxDeleteResponse;
      const workersResponse = await handleThreadWorkersPostRoute(
        routeInput,
        routeContext,
      );
      if (workersResponse) return workersResponse;
      const deleteResponse = await handleThreadDeleteRoute(
        routeInput,
        routeContext,
      );
      if (deleteResponse) return deleteResponse;
      const patchResponse = await handleThreadPatchRoute(
        routeInput,
        routeContext,
      );
      if (patchResponse) return patchResponse;
      const unlockResponse = await handleThreadUnlockRoute(
        routeInput,
        routeContext,
      );
      if (unlockResponse) return unlockResponse;
      throw new LocalConversationError(
        "Local thread operation is unsupported",
        405,
      );
    } catch (error) {
      if (error instanceof LocalConversationError)
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      if (error instanceof SyntaxError || error instanceof URIError)
        return Response.json(
          { error: "Invalid thread request" },
          { status: 400 },
        );
      throw error;
    }
  };
  const control: LocalRunControl = {
    isActive: (threadId) => runner.isActive(threadId),
    activeRunId: (threadId) => runner.activeRunId(threadId),
    observe: (threadId, listener) => runner.observe(threadId, listener),
    stop: (request) => runner.stop(request),
    steerActive: (threadId, message) => runner.steerActive(threadId, message),
    notifyWorkerWaiting: (parentThreadId, info) =>
      runner.notifyWorkerWaiting(parentThreadId, info),
  };
  return {
    commands,
    capacity: createExecutionCapacity(database),
    client,
    runner,
    control,
    inbox,
    resourceLocks,
    leases: {
      acquire: (identity) => client.acquireThreadLease(identity),
      renew: (identity) => client.renewThreadLease(identity),
      release: (identity) => client.releaseThreadLease(identity),
    },
    setWorkers: (routes) => {
      workers = routes;
      const routeWorkers = routes as ThreadRouteWorkers | undefined;
      routeWorkers?.setOnStatusEvent?.((event) => {
        runner.emitWorkerStatus(event.threadId, event);
      });
    },
    setTriageClassifier: (classifier) => {
      triageClassifier = classifier;
    },
    setBusySendModeReader: (reader) => {
      busySendModeReader = reader;
    },
    setPublishInboxChanged: (publisher) => {
      publishInboxChanged = publisher;
    },
    setServerTurnDispatcher: (dispatcher) => {
      serverTurnDispatcher = dispatcher;
    },
    addRunCommittedListener: (
      listener: (event: { threadId: string; runId: string }) => void,
      options?: { priority?: number },
    ) => runner.addRunCommittedListener(listener, options),
    setRunCommittedListener: (
      listener:
        | ((event: { threadId: string; runId: string }) => void)
        | undefined,
    ) => {
      runner.setRunCommittedListener(listener);
    },
    handle,
  };
}

/** Pure read-only lookup of the owning agent for a local conversation thread. */
export async function getLocalThreadAgentId(
  database: Database,
  threadId: string,
): Promise<string | null> {
  const rows = await database.$client.unsafe<{ agent_id: string }[]>(
    "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
    [threadId],
  );
  return rows[0]?.agent_id ?? null;
}

/** Read-only snapshot of a detached `chisabot_local_agent_tasks` row for worker demotion recovery. */
export async function getLocalAgentTaskSnapshot(
  database: Database,
  taskId: string,
): Promise<{
  status: "starting" | "running" | "completed" | "failed" | "cancelled";
  result: string | null;
  error: string | null;
} | null> {
  const [row] = await database.$client.unsafe<
    { status: string; summary: string | null; error: string | null }[]
  >(
    "SELECT status, summary, error FROM chisabot_local_agent_tasks WHERE id = $1 LIMIT 1",
    [taskId],
  );
  if (!row) return null;
  const status =
    row.status === "done"
      ? "completed"
      : row.status === "failed"
        ? "failed"
        : row.status === "cancelled" || row.status === "stopped"
          ? "cancelled"
          : row.status === "starting" || row.status === "queued"
            ? "starting"
            : "running";
  return { status, result: row.summary, error: row.error };
}
