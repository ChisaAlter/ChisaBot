/**
 * Unified runtime table DDL bootstrap for tables not yet frozen into a numbered Drizzle SQL migration.
 *
 * Single source of truth executed by:
 * - `server/scripts/migrate.ts` (PostgreSQL deployments)
 * - `server/src/db/pglite-client.ts` (embedded PGlite desktop-local & test runtimes)
 * - Idempotent store-level `ensure()` entrypoints (delegated here rather than scattering inline DDL)
 */

import {
  AGENT_CORE_MIGRATION_SQL,
  AGENT_CORE_SCHEMA_SQL,
  ensureAgentCoreTables,
} from "./agent-core";
import {
  BUSY_HANDOFF_SCHEMA_SQL,
  ensureBusyHandoffTables,
} from "./busy-handoff";
import {
  CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL,
  ensureChannelSearchMessagesTable,
} from "./channel-search";
import {
  CHANNEL_SHARES_SCHEMA_SQL,
  ensureChannelSharesTable,
} from "./channel-shares";
import {
  CONFIRMATIONS_SCHEMA_SQL,
  ensureConfirmationTables,
} from "./confirmations";
import {
  CONTINUATION_GUARD_SCHEMA_SQL,
  ensureContinuationGuardTable,
} from "./continuation-guard";
import { DATA_FORMAT_SCHEMA_SQL, ensureDataFormatTable } from "./data-format";
import {
  DSH_PENDING_DISPOSALS_SCHEMA_SQL,
  ensureDshPendingDisposalsTable,
} from "./dsh-disposals";
import {
  EXTERNAL_API_SCHEMA_SQL,
  ensureExternalApiTables,
} from "./external-api";
import { ensureGroupMessageIndexes } from "./group-messages";
import { ensureGroupTodosTable, GROUP_TODOS_SCHEMA_SQL } from "./group-todo";
import {
  JSONB_DOUBLE_ENCODING_WHITELIST,
  repairDoubleEncodedJsonbColumns,
} from "./jsonb-serialization-repair";
import {
  ensureLocalAgentInstancesTables,
  ensureLocalAgentSettingsTable,
  ensureLocalAgentTasksTable,
  LOCAL_AGENT_DEVICE_SETTINGS_SCHEMA_SQL,
  LOCAL_AGENT_INSTANCES_SCHEMA_SQL,
  LOCAL_AGENT_TASKS_SCHEMA_SQL,
} from "./local-agents";
import { ensureMcpHealthTable, MCP_HEALTH_SCHEMA_SQL } from "./mcp-health";
import {
  ensureMcpOAuthLeasesTable,
  MCP_OAUTH_LEASES_SCHEMA_SQL,
} from "./mcp-oauth-leases";
import {
  ensureMemoryForgetBackupTable,
  MEMORY_FORGET_BACKUP_SCHEMA_SQL,
} from "./memory-forget";
import {
  ensureMemoryReviewTables,
  MEMORY_REVIEW_SCHEMA_SQL,
} from "./memory-review";
import {
  ensurePromptTemplatesTable,
  PROMPT_TEMPLATES_SCHEMA_SQL,
} from "./prompt-templates";
import {
  ensureSkillBaselineTable,
  SKILL_BASELINE_SCHEMA_SQL,
} from "./skill-baseline";
import {
  ensureThreadBranchesTables,
  THREAD_BRANCHES_SCHEMA_SQL,
} from "./thread-branches";
import type { UnsafeSqlRunner } from "./types";
import {
  ensureUsageEventsTable,
  USAGE_EVENTS_SCHEMA_SQL,
} from "./usage-events";
import { ensureVaultTables } from "./vault";
import { ensureVoiceTurnsTable, VOICE_TURNS_SCHEMA_SQL } from "./voice";

// Bootstrap before any plugin reads. Concurrent CREATE TABLE IF NOT EXISTS on
// PostgreSQL can still race while registering the table's composite type.
const MCP_GLOBAL_GRANTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_mcp_global_grants (
  server_id text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE chisabot_mcp_global_grants ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false;
`;

export {
  AGENT_CORE_LOCAL_TASKS_ALTER_SQL,
  AGENT_CORE_MIGRATION_SQL,
  AGENT_CORE_SCHEMA_SQL,
  ensureAgentCoreTables,
} from "./agent-core";
export {
  BUSY_HANDOFF_SCHEMA_SQL,
  ensureBusyHandoffTables,
  ensureLocalRunsHandoffColumns,
  ensureThreadInboxHandoffColumns,
  ensureToolOperationsHandoffColumns,
  ensureWorkersHandoffColumns,
  LOCAL_RUNS_HANDOFF_DDL_SQL,
  THREAD_INBOX_HANDOFF_DDL_SQL,
  TOOL_OPERATIONS_HANDOFF_DDL_SQL,
  WORKERS_HANDOFF_DDL_SQL,
} from "./busy-handoff";
export {
  CHANNEL_SEARCH_INDEX_STATE_SCHEMA_SQL,
  CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL,
  ensureChannelSearchIndexStateTable,
  ensureChannelSearchMessagesTable,
} from "./channel-search";
export {
  CHANNEL_SHARES_SCHEMA_SQL,
  ensureChannelSharesTable,
} from "./channel-shares";
export {
  CONFIRMATIONS_SCHEMA_SQL,
  ensureConfirmationTables,
} from "./confirmations";
export {
  CONTINUATION_GUARD_SCHEMA_SQL,
  ensureContinuationGuardTable,
} from "./continuation-guard";
export {
  DATA_FORMAT_SCHEMA_SQL,
  ensureDataFormatTable,
} from "./data-format";
export {
  DSH_PENDING_DISPOSALS_SCHEMA_SQL,
  ensureDshPendingDisposalsTable,
} from "./dsh-disposals";
export {
  EXTERNAL_API_SCHEMA_SQL,
  ensureExternalApiTables,
} from "./external-api";
export {
  ensureGroupMessageIndexes,
  GROUP_MESSAGES_INDEXES_SQL,
} from "./group-messages";
export {
  ensureGroupTodosTable,
  GROUP_TODOS_SCHEMA_SQL,
} from "./group-todo";
export type {
  JsonbRepairColumnStat,
  JsonbRepairReport,
} from "./jsonb-serialization-repair";
export {
  ensureLocalAgentInstancesTables,
  ensureLocalAgentSettingsTable,
  ensureLocalAgentTasksCapacityActiveColumn,
  ensureLocalAgentTasksTable,
  LOCAL_AGENT_DEVICE_SETTINGS_SCHEMA_SQL,
  LOCAL_AGENT_INSTANCES_SCHEMA_SQL,
  LOCAL_AGENT_TASKS_CAPACITY_ACTIVE_MIGRATION_SQL,
  LOCAL_AGENT_TASKS_CORE_COLUMNS_ALTER_SQL,
  LOCAL_AGENT_TASKS_SCHEMA_SQL,
} from "./local-agents";
export {
  ensureMcpHealthTable,
  MCP_HEALTH_SCHEMA_SQL,
} from "./mcp-health";
export {
  ensureMcpOAuthLeasesTable,
  MCP_OAUTH_LEASES_SCHEMA_SQL,
} from "./mcp-oauth-leases";
export {
  ensureMemoryForgetBackupTable,
  MEMORY_FORGET_BACKUP_SCHEMA_SQL,
} from "./memory-forget";
export {
  ensureMemoryReviewTables,
  MEMORY_REVIEW_SCHEMA_SQL,
} from "./memory-review";
export {
  ensurePromptTemplatesTable,
  PROMPT_TEMPLATES_SCHEMA_SQL,
} from "./prompt-templates";
export {
  ensureSkillBaselineTable,
  SKILL_BASELINE_SCHEMA_SQL,
} from "./skill-baseline";
export {
  ensureThreadBranchesTables,
  THREAD_BRANCHES_SCHEMA_SQL,
} from "./thread-branches";
export type { UnsafeSqlRunner } from "./types";
export {
  ensureUsageEventsTable,
  USAGE_EVENTS_CACHE_TIMING_MIGRATION_SQL,
  USAGE_EVENTS_SCHEMA_SQL,
} from "./usage-events";
export { ensureVaultTables, VAULT_SCHEMA_SQL } from "./vault";
export { ensureVoiceTurnsTable, VOICE_TURNS_SCHEMA_SQL } from "./voice";
export { JSONB_DOUBLE_ENCODING_WHITELIST, repairDoubleEncodedJsonbColumns };

export const RUNTIME_TABLES_SCHEMA_SQL = [
  DATA_FORMAT_SCHEMA_SQL,
  CONFIRMATIONS_SCHEMA_SQL,
  VOICE_TURNS_SCHEMA_SQL,
  DSH_PENDING_DISPOSALS_SCHEMA_SQL,
  AGENT_CORE_SCHEMA_SQL,
  AGENT_CORE_MIGRATION_SQL,
  LOCAL_AGENT_INSTANCES_SCHEMA_SQL,
  LOCAL_AGENT_DEVICE_SETTINGS_SCHEMA_SQL,
  LOCAL_AGENT_TASKS_SCHEMA_SQL,
  CHANNEL_SHARES_SCHEMA_SQL,
  CONTINUATION_GUARD_SCHEMA_SQL,
  GROUP_TODOS_SCHEMA_SQL,
  EXTERNAL_API_SCHEMA_SQL,
  PROMPT_TEMPLATES_SCHEMA_SQL,
  MCP_GLOBAL_GRANTS_SCHEMA_SQL,
  MCP_HEALTH_SCHEMA_SQL,
  MEMORY_REVIEW_SCHEMA_SQL,
  MEMORY_FORGET_BACKUP_SCHEMA_SQL,
  SKILL_BASELINE_SCHEMA_SQL,
  MCP_OAUTH_LEASES_SCHEMA_SQL,
  CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL,
  THREAD_BRANCHES_SCHEMA_SQL,
  USAGE_EVENTS_SCHEMA_SQL,
  BUSY_HANDOFF_SCHEMA_SQL,
].join("\n");

export async function ensureAllRuntimeTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await ensureDataFormatTable(client);
  await ensureVoiceTurnsTable(client);
  await ensureDshPendingDisposalsTable(client);
  await ensureLocalAgentInstancesTables(client);
  await ensureLocalAgentSettingsTable(client);
  await ensureLocalAgentTasksTable(client);
  await ensureAgentCoreTables(client);
  await ensureConfirmationTables(client);
  await ensureChannelSharesTable(client);
  await ensureContinuationGuardTable(client);
  await ensureGroupTodosTable(client);
  await ensureGroupMessageIndexes(client);
  await ensureExternalApiTables(client);
  await ensurePromptTemplatesTable(client);
  await client.unsafe(MCP_GLOBAL_GRANTS_SCHEMA_SQL);
  await ensureMcpHealthTable(client);
  await ensureMemoryReviewTables(client);
  await ensureMemoryForgetBackupTable(client);
  await ensureSkillBaselineTable(client);
  await ensureMcpOAuthLeasesTable(client);
  await ensureChannelSearchMessagesTable(client);
  await ensureThreadBranchesTables(client);
  await ensureUsageEventsTable(client);
  await ensureBusyHandoffTables(client);
  await ensureVaultTables(client);
  await repairDoubleEncodedJsonbColumns(client);
}
