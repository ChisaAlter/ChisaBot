import type { Database } from "./client";

export const DEFAULT_USAGE_EVENT_RETENTION_DAYS = 90;
export const DEFAULT_CONVERSATION_ARTIFACT_RETENTION_DAYS = 30;
export const DEFAULT_CHAT_FILE_RETENTION_DAYS = 90;

const BATCH = 2_000;
const MAX_BATCHES = 50;

export type CoreRetentionOptions = {
  usageEventRetentionDays?: number | null;
  conversationArtifactRetentionDays?: number | null;
  chatFileRetentionDays?: number | null;
  now?: () => number;
  batchSize?: number;
  maxBatches?: number;
};

export type CoreRetentionResult = {
  usageEvents: number;
  commands: number;
  dshRuns: number;
  toolOperations: number;
  interactions: number;
  truncationPayloads: number;
  chatFiles: number;
  attachments: number;
};

type Sql = Pick<Database["$client"], "unsafe">;

async function tableExists(sql: Sql, table: string): Promise<boolean> {
  const rows = await sql.unsafe<{ present: boolean }[]>(
    "SELECT to_regclass($1) IS NOT NULL AS present",
    [`public.${table}`],
  );
  return Boolean(rows[0]?.present);
}

async function deleteBatched(
  sql: Sql,
  table: string,
  where: string,
  params: unknown[],
  batchSize: number,
  maxBatches: number,
): Promise<number> {
  if (!(await tableExists(sql, table))) return 0;
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await sql.unsafe<{ id?: string }[]>(
      `DELETE FROM ${table} WHERE ctid IN (
         SELECT ctid FROM ${table} WHERE ${where} LIMIT $${params.length + 1}
       ) RETURNING 1 AS id`,
      [...params, batchSize],
    );
    const count = rows.length;
    deleted += count;
    if (count < batchSize) break;
  }
  return deleted;
}

/**
 * PERF-03: 核心表保留清理。
 *
 * 只删已终态/过期的行，不碰活跃 run、未结算命令、pending 交互与 inflight 工具操作。
 * 默认：原始用量事件 90 天、会话执行产物 30 天、聊天文件/已发送附件 90 天；传 null/undefined 关闭对应项。
 */
export async function sweepCoreRetention(
  database: Database,
  options: CoreRetentionOptions = {},
): Promise<CoreRetentionResult> {
  const sql = database.$client;
  const nowFn = options.now ?? Date.now;
  const batchSize =
    options.batchSize && options.batchSize > 0
      ? Math.floor(options.batchSize)
      : BATCH;
  const maxBatches =
    options.maxBatches && options.maxBatches > 0
      ? Math.floor(options.maxBatches)
      : MAX_BATCHES;
  const cutoff = (days: number) =>
    new Date(nowFn() - days * 86_400_000).toISOString();
  const result: CoreRetentionResult = {
    usageEvents: 0,
    commands: 0,
    dshRuns: 0,
    toolOperations: 0,
    interactions: 0,
    truncationPayloads: 0,
    chatFiles: 0,
    attachments: 0,
  };

  const usageDays = options.usageEventRetentionDays;
  if (typeof usageDays === "number" && usageDays >= 1) {
    result.usageEvents = await deleteBatched(
      sql,
      "chisabot_usage_events",
      "created_at < $1::timestamptz",
      [cutoff(usageDays)],
      batchSize,
      maxBatches,
    );
  }

  const artifactDays = options.conversationArtifactRetentionDays;
  if (typeof artifactDays === "number" && artifactDays >= 1) {
    const artifactCutoff = cutoff(artifactDays);
    result.commands = await deleteBatched(
      sql,
      "chisabot_conversation_commands",
      "status IN ('settled','failed','stopped') AND updated_at < $1::timestamptz",
      [artifactCutoff],
      batchSize,
      maxBatches,
    );
    result.dshRuns = await deleteBatched(
      sql,
      "chisabot_dsh_runs",
      "status IN ('settled','interrupted') AND updated_at < $1::timestamptz",
      [artifactCutoff],
      batchSize,
      maxBatches,
    );
    result.toolOperations = await deleteBatched(
      sql,
      "chisabot_tool_operations",
      "status NOT IN ('dispatching','outcome_unknown') AND updated_at < $1::timestamptz",
      [artifactCutoff],
      batchSize,
      maxBatches,
    );
    result.interactions = await deleteBatched(
      sql,
      "chisabot_conversation_interactions",
      "status <> 'pending' AND created_at < $1::timestamptz",
      [artifactCutoff],
      batchSize,
      maxBatches,
    );
    if (await tableExists(sql, "chisabot_thread_truncations")) {
      const rows = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_truncations SET previous_messages = NULL
         WHERE ctid IN (
           SELECT ctid FROM chisabot_thread_truncations
           WHERE previous_messages IS NOT NULL AND created_at < $1::timestamptz
           LIMIT $2
         ) RETURNING 1 AS id`,
        [artifactCutoff, batchSize],
      );
      result.truncationPayloads = rows.length;
    }
  }

  const fileDays = options.chatFileRetentionDays;
  if (typeof fileDays === "number" && fileDays >= 1) {
    const fileCutoff = cutoff(fileDays);
    if (await tableExists(sql, "chisabot_chat_files")) {
      if (await tableExists(sql, "chisabot_chat_file_chunks")) {
        await sql.unsafe(
          `DELETE FROM chisabot_chat_file_chunks
           WHERE file_id IN (
             SELECT id FROM chisabot_chat_files
             WHERE created_at < $1::timestamptz LIMIT $2
           )`,
          [fileCutoff, batchSize],
        );
      }
      result.chatFiles = await deleteBatched(
        sql,
        "chisabot_chat_files",
        "created_at < $1::timestamptz",
        [fileCutoff],
        batchSize,
        maxBatches,
      );
    }
    result.attachments = await deleteBatched(
      sql,
      "attachments",
      "attached_at IS NOT NULL AND attached_at < $1::timestamptz",
      [fileCutoff],
      batchSize,
      maxBatches,
    );
  }

  return result;
}
