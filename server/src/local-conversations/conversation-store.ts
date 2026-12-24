import type { BaseEvent, Message } from "@ag-ui/client";
import {
  deleteDirectSearchMessage,
  syncDirectThreadSearchMessages,
  upsertDirectSearchMessage,
} from "../channels/search-index";
import { stripInboxContext } from "../conversations/inbox-message";
import type { Database } from "../db/client";
import {
  hasOrganizationMembersTable,
  organizationScopeSql,
} from "../organizations/sql";
import { hasBranchTree, syncBranchNodesFromMessages } from "../thread-branches";
import { LocalConversationError } from "./message-preparation";

export const THREAD_META_COLUMNS =
  "id, owner_user_id, organization_id, agent_id, name, archived, run_id, lock_expires_at, created_at, updated_at, snapshot_sequence";

export type ThreadMetaRow = {
  id: string;
  owner_user_id: string;
  organization_id?: string | null;
  agent_id: string;
  name: string | null;
  archived: boolean;
  run_id: string | null;
  lock_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  snapshot_sequence?: string | number | bigint | null;
};

export type ThreadRow = ThreadMetaRow & {
  messages: Message[];
  state: Record<string, unknown>;
};
export type EventRow = { sequence: string | number | bigint; event: BaseEvent };
export type ThreadIdentity = { threadId: string; userId: string };
export type ThreadCreation = ThreadIdentity & {
  agentId: string;
  learningContainerId?: string;
};
export type ThreadLock = ThreadCreation & {
  runId: string;
  ttlSeconds?: number;
  background?: boolean;
  signal?: AbortSignal;
};
export type LeaseIdentity = { threadId: string; runId: string };

export function record(row: ThreadMetaRow) {
  return {
    id: row.id,
    name: row.name,
    agentId: row.agent_id,
    createdById: row.owner_user_id,
    organizationId: row.organization_id ?? "",
    archived: row.archived,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function ttl(seconds = 120) {
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new LocalConversationError("A positive lock TTL is required", 400);
  return Math.min(300, Math.max(1, seconds));
}

export class ConversationStore {
  constructor(readonly database: Database) {}

  async thread(threadId: string): Promise<ThreadRow> {
    const rows = await this.database.$client.unsafe<ThreadRow[]>(
      "SELECT * FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0];
  }

  async threadMeta(threadId: string): Promise<ThreadMetaRow> {
    const rows = await this.database.$client.unsafe<ThreadMetaRow[]>(
      `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE id = $1`,
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0];
  }

  async owned({ threadId, userId }: ThreadIdentity): Promise<ThreadRow> {
    const scope = organizationScopeSql({
      hasTable: await hasOrganizationMembersTable(this.database),
      userParam: "$2",
    });
    const rows = await this.database.$client.unsafe<ThreadRow[]>(
      `SELECT * FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2 ${scope}`,
      [threadId, userId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0];
  }

  async ownedMeta({
    threadId,
    userId,
  }: ThreadIdentity): Promise<ThreadMetaRow> {
    const scope = organizationScopeSql({
      hasTable: await hasOrganizationMembersTable(this.database),
      userParam: "$2",
    });
    const rows = await this.database.$client.unsafe<ThreadMetaRow[]>(
      `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2 ${scope}`,
      [threadId, userId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0];
  }

  async threadMessages(threadId: string): Promise<Message[]> {
    const rows = await this.database.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0].messages;
  }

  async threadMessagesDigest(
    threadId: string,
  ): Promise<{ digest: string; count: number }> {
    // PERF-02: 版本号由 messages 更新触发器递增，读取时不再 detoast 整份 JSONB 做 md5。
    const rows = await this.database.$client.unsafe<
      { version: string | number | bigint | null }[]
    >(
      "SELECT messages_version AS version FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return {
      digest: String(rows[0].version ?? 0),
      count: 0,
    };
  }

  /** 只投影每条消息的 `(id, role)`，供 stopped/fallbacks 元数据查询在未命中 messagesCache 时避免拉取正文与附件。 */
  async threadMessageRefs(
    threadId: string,
  ): Promise<{ id: string; role: string }[]> {
    const rows = await this.database.$client.unsafe<
      { refs: { id?: unknown; role?: unknown }[] | null }[]
    >(
      `SELECT COALESCE(
         (
           SELECT jsonb_agg(
             jsonb_build_object('id', elem->>'id', 'role', elem->>'role')
             ORDER BY ord
           )
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
           ) WITH ORDINALITY AS t(elem, ord)
           WHERE elem->>'id' IS NOT NULL AND elem->>'role' IS NOT NULL
         ),
         '[]'::jsonb
       ) AS refs
       FROM chisabot_local_threads
       WHERE id = $1`,
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    const raw = Array.isArray(rows[0].refs) ? rows[0].refs : [];
    const out: { id: string; role: string }[] = [];
    for (const item of raw) {
      if (typeof item?.id === "string" && typeof item?.role === "string") {
        out.push({ id: item.id, role: item.role });
      }
    }
    return out;
  }

  async ownedMessages({
    threadId,
    userId,
  }: ThreadIdentity): Promise<Message[]> {
    const scope = organizationScopeSql({
      hasTable: await hasOrganizationMembersTable(this.database),
      userParam: "$2",
    });
    const rows = await this.database.$client.unsafe<
      { owner_user_id: string; messages: Message[] }[]
    >(
      `SELECT owner_user_id, messages FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2 ${scope}`,
      [threadId, userId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0].messages;
  }

  async threadState(threadId: string): Promise<Record<string, unknown>> {
    const rows = await this.database.$client.unsafe<
      { state: Record<string, unknown> }[]
    >("SELECT state FROM chisabot_local_threads WHERE id = $1", [threadId]);
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0].state;
  }

  async events(threadId: string): Promise<EventRow[]> {
    const rows = await this.database.$client.unsafe<EventRow[]>(
      "SELECT sequence, event FROM chisabot_local_events WHERE thread_id = $1 ORDER BY sequence",
      [threadId],
    );
    return rows;
  }

  /** 只要最大序号，接入时不必把整段事件日志读进内存（长对话可达数千条 / 上 MB）。 */
  async lastEventSequence(threadId: string): Promise<bigint> {
    const rows = await this.database.$client.unsafe<
      { sequence: string | number | bigint | null }[]
    >(
      "SELECT max(sequence) AS sequence FROM chisabot_local_events WHERE thread_id = $1",
      [threadId],
    );
    const value = rows[0]?.sequence;
    return value == null ? 0n : BigInt(value);
  }

  async snapshot(
    threadId: string,
    runId: string,
    messages: readonly Message[],
    state: unknown,
    sequence: bigint,
    options?: { syncSearchIndex?: boolean },
  ) {
    const runInTx = async (tx: {
      unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
    }) => {
      const rows = (await tx.unsafe(
        `UPDATE chisabot_local_threads SET messages = $3::text::jsonb, state = $4::text::jsonb,
         snapshot_sequence=$5::bigint, updated_at = now()
         WHERE id = $1 AND run_id = $2 AND lock_expires_at > now()
         RETURNING id, owner_user_id, agent_id, updated_at`,
        [
          threadId,
          runId,
          JSON.stringify(messages),
          JSON.stringify(state ?? {}),
          String(sequence),
        ],
      )) as {
        id: string;
        owner_user_id: string;
        agent_id: string | null;
        updated_at: Date | string;
      }[];
      const updated = rows[0];
      if (!updated)
        throw new LocalConversationError(
          "Thread run no longer owns its lock",
          409,
        );
      if (options?.syncSearchIndex !== false) {
        await syncDirectThreadSearchMessages(tx, {
          threadId,
          ownerUserId: updated.owner_user_id,
          agentId: updated.agent_id,
          messages,
          fallbackTimestamp: updated.updated_at,
          cacheKey: this.database.$client,
        });
      }
      if (await hasBranchTree(tx, threadId)) {
        await syncBranchNodesFromMessages(tx, threadId, messages, {
          runId,
          eventSeqEnd: sequence,
        });
      }
    };
    const client = this.database.$client;
    if (typeof client.begin === "function") {
      await client.begin((tx) => runInTx(tx));
    } else {
      await runInTx(client);
    }
  }

  /** 只推进快照覆盖序号，不重写未变化的 messages（PERF-02 检查点去重）。 */
  async touchSnapshot(
    threadId: string,
    runId: string,
    sequence: bigint,
  ): Promise<void> {
    const rows = await this.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET snapshot_sequence=$3::bigint, updated_at=now()
       WHERE id = $1 AND run_id = $2 AND lock_expires_at > now()
       RETURNING id`,
      [threadId, runId, String(sequence)],
    );
    if (!rows.length)
      throw new LocalConversationError(
        "Thread run no longer owns its lock",
        409,
      );
  }

  /** 将直插用户消息以正式对话消息持久化到线程历史（按 id 幂等去重，严禁携带服务端私有 chisabotInbox 上下文）。 */
  async appendUserMessageInTx(
    sql: Database["$client"],
    threadId: string,
    message: Message,
  ): Promise<void> {
    const clean = stripInboxContext(message);
    const rows = await sql.unsafe<{ ord: number | null }[]>(
      `UPDATE chisabot_local_threads
       SET messages = CASE
         WHEN EXISTS (
           SELECT 1
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
           ) AS elem
           WHERE elem->>'id' = $2
         ) THEN messages
         ELSE (CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END) || jsonb_build_array($3::text::jsonb)
       END,
       updated_at = now()
       WHERE id = $1
       RETURNING (
         SELECT (e.idx - 1)::int
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
         ) WITH ORDINALITY AS e(elem, idx)
         WHERE e.elem->>'id' = $2
         ORDER BY e.idx ASC
         LIMIT 1
       ) AS ord`,
      [threadId, clean.id, JSON.stringify(clean)],
    );
    if (rows[0]) {
      const ord = rows[0].ord;
      await upsertDirectSearchMessage(sql, {
        threadId,
        message: clean,
        ...(typeof ord === "number" && Number.isFinite(ord)
          ? { messageOrd: ord }
          : {}),
        cacheKey: this.database.$client,
      });
    }
  }

  /** 更新尚未被主回合消费的已持久化用户消息内容（PATCH edit 同步正式历史）。 */
  async updatePersistedUserMessage(
    threadId: string,
    message: Message,
  ): Promise<void> {
    const clean = stripInboxContext(message);
    const runInTx = async (tx: {
      unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
    }) => {
      await tx.unsafe(
        `UPDATE chisabot_local_threads
         SET messages = COALESCE(
           (SELECT jsonb_agg(
             CASE WHEN elem->>'id' = $2 THEN $3::text::jsonb ELSE elem END
           )
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
           ) AS elem),
           '[]'::jsonb
         ),
         updated_at = now()
         WHERE id = $1`,
        [threadId, clean.id, JSON.stringify(clean)],
      );
      await upsertDirectSearchMessage(tx, {
        threadId,
        message: clean,
        cacheKey: this.database.$client,
      });
    };
    const client = this.database.$client;
    if (typeof client.begin === "function") {
      await client.begin((tx) => runInTx(tx));
    } else {
      await runInTx(client);
    }
  }

  /** 撤回尚未被消费的已持久化直插消息（remove/DELETE 同步正式历史）。 */
  async removePersistedUserMessage(
    threadId: string,
    messageId: string,
  ): Promise<void> {
    const runInTx = async (tx: {
      unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
    }) => {
      await tx.unsafe(
        `UPDATE chisabot_local_threads
         SET messages = COALESCE(
           (SELECT jsonb_agg(elem)
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
            ) AS elem
            WHERE elem->>'id' IS DISTINCT FROM $2),
           '[]'::jsonb
         ),
         updated_at = now()
         WHERE id = $1`,
        [threadId, messageId],
      );
      await deleteDirectSearchMessage(
        tx,
        threadId,
        messageId,
        this.database.$client,
      );
    };
    const client = this.database.$client;
    if (typeof client.begin === "function") {
      await client.begin((tx) => runInTx(tx));
    } else {
      await runInTx(client);
    }
  }

  async append(
    threadId: string,
    runId: string,
    event: BaseEvent,
  ): Promise<bigint> {
    const rows = await this.database.$client.unsafe<
      { sequence: string | number | bigint }[]
    >(
      `INSERT INTO chisabot_local_events (thread_id, run_id, event)
       SELECT id, $2, $3::text::jsonb FROM chisabot_local_threads
       WHERE id = $1 AND run_id = $2 AND lock_expires_at > now() RETURNING sequence`,
      [threadId, runId, JSON.stringify(event)],
    );
    if (!rows[0])
      throw new LocalConversationError(
        "Thread run no longer owns its lock",
        409,
      );
    return BigInt(rows[0].sequence);
  }
}

/**
 * 服务重启（多半是更新部署）时还在跑的那一轮（DESIGN.md §89，2026-10-16「模型老断」）。
 *
 * 以前只把它标成 interrupted、放掉锁：存下的事件停在半截（最后一条常常是 TOOL_CALL_END，没有结果、没有
 * RUN_ERROR），重新打开对话时那张「正在操作你的设备」卡永远在转，报错条要么没有，要么说成「连不上模型服务」。
 * 现在按正常收尾的同一套规则（finalizeRunEvents）把它补完：没结果的工具调用补一条
 * 「被打断」的结果，最后补一条说清原因的 RUN_ERROR；对话记录里也给这些调用补上同样的结果。
 * 只追加，不改不删已有的事件和消息。
 */
