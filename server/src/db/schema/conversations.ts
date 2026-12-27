import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./core";

/** Product transcript and execution leases; DSH keeps its model history in its own Session log. */
export const localThreads = pgTable(
  "chisabot_local_threads",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull(),
    organizationId: text("organization_id"),
    agentId: text("agent_id").notNull(),
    name: text("name"),
    archived: boolean("archived").notNull().default(false),
    messages: jsonb("messages").notNull().default([]),
    state: jsonb("state").notNull().default({}),
    runId: text("run_id"),
    lockExpiresAt: timestamp("lock_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    snapshotSequence: bigint("snapshot_sequence", { mode: "bigint" }),
    threadKind: text("thread_kind").notNull().default("primary"),
    parentThreadId: text("parent_thread_id"),
    anchorMessageId: text("anchor_message_id"),
  },
  (table) => [
    index("chisabot_local_threads_owner_updated").on(
      table.ownerUserId,
      table.updatedAt.desc().nullsFirst(),
    ),
    index("chisabot_local_threads_parent_idx").on(
      table.ownerUserId,
      table.parentThreadId,
    ),
    index("chisabot_local_threads_owner_agent_updated_idx").on(
      table.ownerUserId,
      table.agentId,
      table.updatedAt.desc().nullsFirst(),
    ),
    index("chisabot_local_threads_org_owner_updated_idx").on(
      table.organizationId,
      table.ownerUserId,
      table.updatedAt.desc().nullsFirst(),
    ),
    index("chisabot_local_threads_locked_idx")
      .on(table.lockExpiresAt)
      .where(sql`${table.runId} IS NOT NULL`),
  ],
);

export const localRuns = pgTable(
  "chisabot_local_runs",
  {
    threadId: text("thread_id").notNull(),
    runId: text("run_id").notNull(),
    status: text("status").notNull(),
    execution: jsonb("execution"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      name: "chisabot_local_runs_pkey",
      columns: [table.threadId, table.runId],
    }),
    foreignKey({
      name: "chisabot_local_runs_thread_id_fkey",
      columns: [table.threadId],
      foreignColumns: [localThreads.id],
    }).onDelete("cascade"),
    index("chisabot_local_runs_thread_created_idx").on(
      table.threadId,
      table.createdAt.desc().nullsFirst(),
      table.runId.desc().nullsFirst(),
    ),
    index("chisabot_local_runs_active_idx")
      .on(table.threadId, table.runId, table.createdAt)
      .where(sql`${table.status} IN ('running', 'reserved', 'capacity_wait')`),
  ],
);

export const localEvents = pgTable(
  "chisabot_local_events",
  {
    sequence: bigserial("sequence", { mode: "bigint" }).primaryKey(),
    threadId: text("thread_id").notNull(),
    runId: text("run_id").notNull(),
    event: jsonb("event").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "chisabot_local_events_thread_id_fkey",
      columns: [table.threadId],
      foreignColumns: [localThreads.id],
    }).onDelete("cascade"),
    index("chisabot_local_events_thread_sequence").on(
      table.threadId,
      table.sequence,
    ),
    index("chisabot_local_events_thread_type_seq_idx").on(
      table.threadId,
      sql`(${table.event}->>'type')`,
      table.sequence,
    ),
    index("chisabot_local_events_run_error_idx")
      .on(table.threadId, table.runId, table.sequence)
      .where(sql`(${table.event}->>'type') = 'RUN_ERROR'`),
    index("chisabot_local_events_thread_run_seq_idx").on(
      table.threadId,
      table.runId,
      table.sequence,
    ),
    index("chisabot_local_events_thread_run_lifecycle_idx")
      .on(table.threadId, table.sequence.desc().nullsFirst())
      .where(
        sql`(${table.event}->>'type') IN ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')`,
      ),
    index("chisabot_local_events_prunable_created_idx")
      .on(table.createdAt, table.threadId)
      .where(
        sql`coalesce(${table.event}->>'type', '') NOT IN ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')`,
      ),
  ],
);

export const runtimeBindings = pgTable(
  "chisabot_runtime_bindings",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id").notNull(),
    revision: integer("revision").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    botId: text("bot_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    sessionId: text("session_id").notNull(),
    kernel: text("kernel").notNull().default("dsh"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("chisabot_runtime_bindings_thread_id_revision_key").on(
      table.threadId,
      table.revision,
    ),
    unique("chisabot_runtime_bindings_runtime_id_session_id_key").on(
      table.runtimeId,
      table.sessionId,
    ),
    uniqueIndex("chisabot_runtime_binding_active")
      .on(table.threadId)
      .where(sql`${table.active}`),
  ],
);

export const conversationCommands = pgTable(
  "chisabot_conversation_commands",
  {
    threadId: text("thread_id").notNull(),
    commandId: text("command_id").notNull(),
    runId: text("run_id").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    botId: text("bot_id").notNull(),
    payload: jsonb("payload").notNull(),
    input: jsonb("input").notNull(),
    status: text("status").notNull().default("accepted"),
    executionRunId: text("execution_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "chisabot_conversation_commands_pkey",
      columns: [table.threadId, table.commandId],
    }),
    unique("chisabot_conversation_commands_thread_id_run_id_key").on(
      table.threadId,
      table.runId,
    ),
    index("chisabot_conversation_commands_active_created_idx")
      .on(table.createdAt)
      .where(sql`${table.status} IN ('accepted', 'queued', 'dispatched')`),
  ],
);

export const dshRuns = pgTable(
  "chisabot_dsh_runs",
  {
    threadId: text("thread_id").notNull(),
    runId: text("run_id").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    botId: text("bot_id").notNull(),
    sessionId: text("session_id").notNull(),
    bindingRevision: integer("binding_revision").notNull(),
    generation: text("generation").notNull(),
    baseline: integer("baseline").notNull(),
    input: jsonb("input").notNull(),
    status: text("status").notNull(),
    stopRequested: boolean("stop_requested").notNull().default(false),
    initiator: jsonb("initiator").notNull().default({ kind: "person" }),
    requestId: text("request_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "chisabot_dsh_runs_pkey",
      columns: [table.threadId, table.runId],
    }),
    index("chisabot_dsh_runs_active_owner_idx")
      .on(table.ownerUserId, table.threadId, table.runId)
      .where(sql`${table.status} IN ('admitting', 'observing', 'projecting')`),
    index("chisabot_dsh_runs_owner_thread_created_idx").on(
      table.ownerUserId,
      table.threadId,
      table.createdAt.desc(),
    ),
    index("chisabot_dsh_runs_schedule_run_idx")
      .on(
        table.ownerUserId,
        sql`(${table.input}->'forwardedProps'->'chisabotSchedule'->>'runId')`,
        table.createdAt.desc(),
      )
      .where(
        sql`(${table.input}->'forwardedProps'->'chisabotSchedule'->>'runId') IS NOT NULL`,
      ),
  ],
);

export const toolOperations = pgTable(
  "chisabot_tool_operations",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull(),
    bindingId: text("binding_id").notNull(),
    sessionId: text("session_id").notNull(),
    runId: text("run_id").notNull(),
    callId: text("call_id").notNull(),
    turnNumber: integer("turn_number").notNull(),
    stepNumber: integer("step_number").notNull(),
    toolName: text("tool_name").notNull(),
    args: jsonb("args").notNull(),
    status: text("status").notNull(),
    result: jsonb("result"),
    confirmationId: text("confirmation_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique(
      "chisabot_tool_operations_binding_id_session_id_turn_number__key",
    ).on(
      table.bindingId,
      table.sessionId,
      table.turnNumber,
      table.stepNumber,
      table.callId,
    ),
    index("chisabot_tool_operations_owner_confirmation_idx").on(
      table.ownerUserId,
      table.confirmationId,
    ),
    index("chisabot_tool_operations_inflight_run_idx")
      .on(table.runId)
      .where(sql`${table.status} IN ('dispatching', 'outcome_unknown')`),
    index("chisabot_tool_operations_run_created_idx").on(
      table.runId,
      table.createdAt,
    ),
  ],
);

export const conversationInteractions = pgTable(
  "chisabot_conversation_interactions",
  {
    callId: text("call_id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull(),
    threadId: text("thread_id").notNull(),
    runId: text("run_id").notNull(),
    toolName: text("tool_name").notNull(),
    args: jsonb("args").notNull(),
    continuation: jsonb("continuation").notNull(),
    status: text("status").notNull().default("pending"),
    answer: jsonb("answer"),
    answerInput: jsonb("answer_input"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (table) => [
    index("chisabot_conversation_interactions_pending_thread_idx")
      .on(table.threadId)
      .where(sql`${table.status} = 'pending'`),
  ],
);

/** Existing confirmation cards retain their identifiers and gain a durable continuation. */
export const confirmRequests = pgTable(
  "chisabot_confirm_requests",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull(),
    organizationId: text("organization_id"),
    agentId: text("agent_id").notNull(),
    threadId: text("thread_id"),
    toolCallId: text("tool_call_id"),
    category: text("category").notNull(),
    tool: text("tool").notNull(),
    title: text("title").notNull(),
    target: text("target"),
    details: jsonb("details").notNull().default([]),
    digest: text("digest").notNull().default(""),
    status: text("status").notNull().default("pending"),
    decidedVia: text("decided_via"),
    external: text("external"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    continuation: jsonb("continuation"),
  },
  (table) => [
    index("chisabot_confirm_requests_thread").on(
      table.ownerUserId,
      table.threadId,
      table.createdAt,
    ),
    index("chisabot_confirm_requests_owner").on(
      table.ownerUserId,
      table.createdAt,
    ),
    index("chisabot_confirm_requests_external")
      .on(table.external)
      .where(sql`${table.external} IS NOT NULL`),
  ],
);

/**
 * 全端同步的「当前对话」指针（DESIGN.md §42）：每个用户每个机器人一行，只存指针 ID。
 *
 * - `owner_user_id` 级联引用 `users(id) ON DELETE CASCADE`：删用户时自动清理其指针行。
 * - 严禁给 `thread_id` 加指向 `chisabot_local_threads(id)` 的硬外键：按 DESIGN.md §42.1，
 *   刚新建未首发的空对话在 `chisabot_local_threads` 尚无行，仍可作为当前对话指针。
 * - `agent_id` 不加硬外键（部署包机器人软删保留 `agents` 行，由 `agent_profiles.deleted_at`
 *   判定墓碑），由 `agents/purge.ts` 与 `bot-threads.ts` 开机扫除闭环清理。
 */
export const botThreads = pgTable(
  "chisabot_bot_threads",
  {
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    threadId: text("thread_id").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "chisabot_bot_threads_pkey",
      columns: [table.ownerUserId, table.agentId],
    }),
  ],
);

/**
 * Normalized full-text search index for direct (1:1) and group channel messages.
 * Uses built-in PostgreSQL `text[]` GIN indexing with lowercase unigrams and bigrams
 * so PostgreSQL and embedded PGlite behave identically without `pg_trgm` or extra extensions.
 */
export const channelSearchMessages = pgTable(
  "channel_search_messages",
  {
    ownerUserId: text("owner_user_id").notNull(),
    channelId: text("channel_id").notNull(),
    threadId: text("thread_id").notNull().default(""),
    messageId: text("message_id").notNull(),
    sourceKind: text("source_kind").$type<"direct" | "group">().notNull(),
    role: text("role").$type<"user" | "assistant">().notNull(),
    agentId: text("agent_id"),
    messageOrd: integer("message_ord").notNull().default(0),
    messageCreatedAt: timestamp("message_created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    bodyText: text("body_text").notNull(),
    searchGrams: text("search_grams").array().notNull().default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "channel_search_messages_pkey",
      columns: [
        table.sourceKind,
        table.channelId,
        table.threadId,
        table.messageId,
      ],
    }),
    index("channel_search_messages_grams_gin_idx")
      .using("gin", table.searchGrams)
      .with({ fastupdate: false }),
    index("channel_search_messages_owner_channel_recency_idx").on(
      table.ownerUserId,
      table.channelId,
      table.messageCreatedAt.desc(),
      table.messageOrd.desc(),
    ),
    index("channel_search_messages_thread_idx").on(
      table.sourceKind,
      table.threadId,
    ),
    index("channel_search_messages_channel_recency_idx").on(
      table.channelId,
      table.messageCreatedAt.desc(),
      table.messageOrd.desc(),
    ),
    check(
      "channel_search_messages_source_kind_check",
      sql`${table.sourceKind} IN ('direct', 'group')`,
    ),
    check(
      "channel_search_messages_role_check",
      sql`${table.role} IN ('user', 'assistant')`,
    ),
  ],
);
