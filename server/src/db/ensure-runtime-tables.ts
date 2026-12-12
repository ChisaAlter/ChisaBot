/**
 * Unified runtime table DDL bootstrap for tables not yet frozen into a numbered Drizzle SQL migration.
 *
 * Single source of truth executed by:
 * - `server/scripts/migrate.ts` (PostgreSQL deployments)
 * - `server/src/db/pglite-client.ts` (embedded PGlite desktop-local & test runtimes)
 * - Idempotent store-level `ensure()` entrypoints (delegated here rather than scattering inline DDL)
 */

import { DEFAULT_DSH_SUBAGENT_DESCRIPTION } from "../../../shared/agent-core";

export const VOICE_TURNS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_voice_turns (
  turn_id text PRIMARY KEY,
  call_id text NOT NULL,
  user_id text NOT NULL,
  bot_id text NOT NULL,
  channel_id text NOT NULL,
  user_text text NOT NULL,
  spoken_text text NOT NULL DEFAULT '',
  draft_text text,
  interrupted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

export const DSH_PENDING_DISPOSALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_dsh_pending_disposals (
  target_id text NOT NULL,
  session_id text NOT NULL,
  target_json jsonb NOT NULL,
  actor_id text NOT NULL,
  run_id text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 12,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (target_id, session_id)
);
CREATE INDEX IF NOT EXISTS chisabot_dsh_pending_disposals_retry_idx
  ON chisabot_dsh_pending_disposals (attempts, updated_at);
`;

export const AGENT_CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_agent_core_settings (
  id text PRIMARY KEY,
  deployment_default_core text,
  dsh_subagent_enabled boolean NOT NULL DEFAULT false,
  dsh_subagent_expose_tool boolean NOT NULL DEFAULT true,
  dsh_subagent_description text NOT NULL DEFAULT '${DEFAULT_DSH_SUBAGENT_DESCRIPTION}',
  dsh_subagent_max_depth integer NOT NULL DEFAULT 2,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chisabot_user_agent_core_prefs (
  owner_user_id text PRIMARY KEY,
  default_core_target text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chisabot_user_bot_core_overrides (
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  core_target text NOT NULL,
  workspace_root text,
  profile_override text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, bot_id)
);

CREATE INDEX IF NOT EXISTS chisabot_user_bot_core_overrides_target
  ON chisabot_user_bot_core_overrides (owner_user_id, core_target);

CREATE TABLE IF NOT EXISTS chisabot_run_core_bindings (
  run_id text PRIMARY KEY,
  thread_id text NOT NULL,
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  canonical_target text NOT NULL,
  instance_id text,
  config_fingerprint text NOT NULL,
  config_snapshot jsonb,
  attempt integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'admitted',
  task_id text,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chisabot_run_core_bindings_thread
  ON chisabot_run_core_bindings (thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chisabot_thread_core_sessions (
  thread_id text NOT NULL,
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  canonical_target text NOT NULL,
  external_session_id text,
  dsh_revision integer,
  canonical_message_count integer NOT NULL DEFAULT 0,
  canonical_last_message_id text,
  canonical_prefix_sha256 text NOT NULL,
  truncation_count integer NOT NULL DEFAULT 0,
  config_fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'ready',
  claimed_by_run_id text,
  claimed_by_attempt integer,
  candidate_session_id text,
  candidate_run_id text,
  candidate_attempt integer,
  candidate_dsh_revision integer,
  row_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, owner_user_id, bot_id, canonical_target)
);

CREATE TABLE IF NOT EXISTS chisabot_run_commit_witnesses (
  thread_id text NOT NULL,
  run_id text NOT NULL,
  attempt integer NOT NULL,
  canonical_target text NOT NULL,
  config_fingerprint text NOT NULL,
  external_session_id text,
  dsh_revision integer,
  canonical_message_count integer NOT NULL,
  canonical_last_message_id text,
  canonical_prefix_sha256 text NOT NULL,
  truncation_count integer NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, run_id, attempt)
);
`;

export const AGENT_CORE_MIGRATION_SQL = `
ALTER TABLE chisabot_agent_core_settings
  ALTER COLUMN deployment_default_core DROP NOT NULL;
ALTER TABLE chisabot_agent_core_settings
  ALTER COLUMN deployment_default_core DROP DEFAULT;
ALTER TABLE chisabot_run_core_bindings
  ADD COLUMN IF NOT EXISTS config_snapshot jsonb;
ALTER TABLE chisabot_thread_core_sessions
  ADD COLUMN IF NOT EXISTS candidate_session_id text;
ALTER TABLE chisabot_thread_core_sessions
  ADD COLUMN IF NOT EXISTS candidate_run_id text;
ALTER TABLE chisabot_thread_core_sessions
  ADD COLUMN IF NOT EXISTS candidate_attempt integer;
ALTER TABLE chisabot_thread_core_sessions
  ADD COLUMN IF NOT EXISTS candidate_dsh_revision integer;
ALTER TABLE chisabot_thread_core_sessions
  ADD COLUMN IF NOT EXISTS row_version integer NOT NULL DEFAULT 1;
`;

export const AGENT_CORE_LOCAL_TASKS_ALTER_SQL = `
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS execution_role text NOT NULL DEFAULT 'subagent';
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS parent_run_id text;
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS core_attempt integer;
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS ancestor_targets jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS pending_input_request_id text;
`;

export const LOCAL_AGENT_INSTANCES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_agent_instances (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  environment_id text NOT NULL,
  slug text NOT NULL,
  driver text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  allow_as_core boolean NOT NULL DEFAULT false,
  allow_as_subagent boolean NOT NULL DEFAULT true,
  expose_as_tool boolean NOT NULL DEFAULT true,
  is_default_seed boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  env_vars jsonb NOT NULL DEFAULT '[]'::jsonb,
  probe jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id, environment_id, slug)
);
ALTER TABLE chisabot_agent_instances
  ADD COLUMN IF NOT EXISTS allow_as_core boolean NOT NULL DEFAULT false;
ALTER TABLE chisabot_agent_instances
  ADD COLUMN IF NOT EXISTS allow_as_subagent boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS chisabot_agent_instances_owner_env
  ON chisabot_agent_instances (owner_user_id, environment_id, sort_order, created_at);

CREATE TABLE IF NOT EXISTS chisabot_bot_agent_grants (
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  mode text NOT NULL DEFAULT 'all',
  instance_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  expose_named_tools boolean NOT NULL DEFAULT true,
  allow_nested_subagents boolean NOT NULL DEFAULT true,
  max_depth integer NOT NULL DEFAULT 3,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, bot_id)
);
`;

export const LOCAL_AGENT_DEVICE_SETTINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_device_agent_settings (
  device_id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  profile text NOT NULL DEFAULT 'workspace',
  workspace_roots jsonb NOT NULL DEFAULT '[]'::jsonb,
  network boolean NOT NULL DEFAULT true,
  isolation text NOT NULL DEFAULT 'worktree',
  default_agent text NOT NULL DEFAULT 'builtin',
  builtin_model jsonb,
  container_image text,
  detected jsonb,
  member_access boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE chisabot_device_agent_settings
  ADD COLUMN IF NOT EXISTS member_access boolean NOT NULL DEFAULT false;
`;

export const LOCAL_AGENT_TASKS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_local_agent_tasks (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  device_id text NOT NULL,
  device_name text NOT NULL DEFAULT '',
  agent_id text NOT NULL,
  bot_name text,
  thread_id text,
  agent text NOT NULL,
  title text NOT NULL,
  task text NOT NULL,
  profile text NOT NULL,
  isolation text NOT NULL,
  network boolean NOT NULL DEFAULT true,
  cwd text,
  status text NOT NULL,
  step text,
  transcript jsonb NOT NULL DEFAULT '[]'::jsonb,
  line_count integer NOT NULL DEFAULT 0,
  summary text,
  diff jsonb,
  error text,
  llm_calls integer NOT NULL DEFAULT 0,
  result_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chisabot_local_agent_tasks_thread
  ON chisabot_local_agent_tasks (thread_id, created_at);
CREATE INDEX IF NOT EXISTS chisabot_local_agent_tasks_device
  ON chisabot_local_agent_tasks (device_id, created_at);
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='chisabot_local_agent_tasks'::regclass AND attname='capacity_active' AND NOT attisdropped) THEN
    ALTER TABLE chisabot_local_agent_tasks ADD COLUMN capacity_active boolean NOT NULL DEFAULT false;
    UPDATE chisabot_local_agent_tasks SET capacity_active=true WHERE status IN ('starting','running');
  END IF;
END $$;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS instance_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS instance_name text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS environment_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS parent_task_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS depth integer NOT NULL DEFAULT 0;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS invocation_mode text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS session_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS turn_count integer NOT NULL DEFAULT 1;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS pending_input jsonb;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS execution_role text NOT NULL DEFAULT 'subagent';
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS parent_run_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS core_attempt integer;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS ancestor_targets jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS pending_input_request_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS strict_resume boolean NOT NULL DEFAULT false;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS effective_max_depth integer;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS dispatch_intent jsonb;
`;

export const CHANNEL_SHARES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_channel_shares (
  id text PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  owner_user_id text NOT NULL,
  channel_id text NOT NULL,
  title text NOT NULL,
  bot_name text,
  message_count integer NOT NULL DEFAULT 0,
  snapshot_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS chisabot_channel_shares_owner_channel
  ON chisabot_channel_shares (owner_user_id, channel_id, created_at DESC);
`;

export const PROMPT_TEMPLATES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_prompt_templates (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  slug text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  content text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  UNIQUE (owner_user_id, slug)
);
CREATE INDEX IF NOT EXISTS chisabot_prompt_templates_owner_idx
  ON chisabot_prompt_templates (owner_user_id, position);
`;

export const MCP_OAUTH_LEASES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mcp_oauth_leases (
  scope_key text PRIMARY KEY,
  credential_id uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  encrypted_access_token text,
  access_token_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_oauth_leases_credential_idx
  ON mcp_oauth_leases (credential_id);
`;

export const CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS channel_search_messages (
  owner_user_id text NOT NULL,
  channel_id text NOT NULL,
  thread_id text NOT NULL DEFAULT '',
  message_id text NOT NULL,
  source_kind text NOT NULL,
  role text NOT NULL,
  agent_id text,
  message_ord integer NOT NULL DEFAULT 0,
  message_created_at timestamptz NOT NULL DEFAULT now(),
  body_text text NOT NULL,
  search_grams text[] NOT NULL DEFAULT '{}'::text[],
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_kind, channel_id, thread_id, message_id),
  CONSTRAINT channel_search_messages_source_kind_check CHECK (source_kind IN ('direct', 'group')),
  CONSTRAINT channel_search_messages_role_check CHECK (role IN ('user', 'assistant'))
);
CREATE INDEX IF NOT EXISTS channel_search_messages_grams_gin_idx
  ON channel_search_messages USING gin (search_grams) WITH (fastupdate = off);
CREATE INDEX IF NOT EXISTS channel_search_messages_owner_channel_recency_idx
  ON channel_search_messages USING btree (owner_user_id, channel_id, message_created_at DESC, message_ord DESC);
CREATE INDEX IF NOT EXISTS channel_search_messages_thread_idx
  ON channel_search_messages USING btree (source_kind, thread_id);
CREATE INDEX IF NOT EXISTS channel_search_messages_channel_recency_idx
  ON channel_search_messages USING btree (channel_id, message_created_at DESC, message_ord DESC);
CREATE TABLE IF NOT EXISTS channel_search_index_state (
  key text PRIMARY KEY,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

export const THREAD_BRANCHES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_thread_branch_nodes (
  thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
  message_id text NOT NULL,
  parent_message_id text,
  sibling_order integer NOT NULL DEFAULT 0,
  role text NOT NULL,
  message jsonb NOT NULL,
  run_id text,
  event_seq_start bigint,
  event_seq_end bigint,
  active_child_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, message_id)
);
CREATE INDEX IF NOT EXISTS chisabot_thread_branch_nodes_parent
  ON chisabot_thread_branch_nodes (thread_id, parent_message_id, sibling_order);
CREATE TABLE IF NOT EXISTS chisabot_thread_branch_state (
  thread_id text PRIMARY KEY REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
  active_root_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

export const CONFIRMATIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_confirm_prefs (
  owner_user_id text NOT NULL, category text NOT NULL, mode text NOT NULL,
  note text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, category)
);
CREATE TABLE IF NOT EXISTS chisabot_confirm_rules (
  id text PRIMARY KEY, owner_user_id text NOT NULL, text text NOT NULL, category text NOT NULL,
  mode text NOT NULL, keywords jsonb NOT NULL DEFAULT '[]'::jsonb, source text NOT NULL DEFAULT 'user',
  agent_id text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chisabot_confirm_rules_owner ON chisabot_confirm_rules(owner_user_id, created_at);
CREATE TABLE IF NOT EXISTS chisabot_confirm_requests (
  id text PRIMARY KEY, owner_user_id text NOT NULL, agent_id text NOT NULL,
  thread_id text, tool_call_id text, category text NOT NULL, tool text NOT NULL,
  title text NOT NULL, target text, details jsonb NOT NULL DEFAULT '[]'::jsonb, digest text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending', decided_via text, external text, consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), decided_at timestamptz,
  expires_at timestamptz NOT NULL
);
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS continuation jsonb;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS origin_task_id text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS origin_task_title text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS reply_to_message_id text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS reply_to_excerpt text;
CREATE INDEX IF NOT EXISTS chisabot_confirm_requests_thread ON chisabot_confirm_requests(owner_user_id, thread_id, created_at);
CREATE INDEX IF NOT EXISTS chisabot_confirm_requests_owner ON chisabot_confirm_requests(owner_user_id, created_at);
CREATE INDEX IF NOT EXISTS chisabot_confirm_requests_external ON chisabot_confirm_requests(external) WHERE external IS NOT NULL;
CREATE TABLE IF NOT EXISTS chisabot_bot_permissions (
  owner_user_id text NOT NULL, agent_id text NOT NULL, mode text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by text,
  PRIMARY KEY (owner_user_id, agent_id)
);
`;

export const RUNTIME_TABLES_SCHEMA_SQL = [
  CONFIRMATIONS_SCHEMA_SQL,
  VOICE_TURNS_SCHEMA_SQL,
  DSH_PENDING_DISPOSALS_SCHEMA_SQL,
  AGENT_CORE_SCHEMA_SQL,
  AGENT_CORE_MIGRATION_SQL,
  LOCAL_AGENT_INSTANCES_SCHEMA_SQL,
  LOCAL_AGENT_DEVICE_SETTINGS_SCHEMA_SQL,
  LOCAL_AGENT_TASKS_SCHEMA_SQL,
  CHANNEL_SHARES_SCHEMA_SQL,
  PROMPT_TEMPLATES_SCHEMA_SQL,
  MCP_OAUTH_LEASES_SCHEMA_SQL,
  CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL,
  THREAD_BRANCHES_SCHEMA_SQL,
].join("\n");

export type UnsafeSqlRunner = {
  unsafe(sqlText: string, params?: unknown[]): Promise<unknown>;
};

export async function ensureConfirmationTables(client: UnsafeSqlRunner): Promise<void> {
  await client.unsafe(CONFIRMATIONS_SCHEMA_SQL);
}

export async function ensureChannelSharesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(CHANNEL_SHARES_SCHEMA_SQL);
}

export async function ensureChannelSearchMessagesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL);
}

export async function ensureVoiceTurnsTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(VOICE_TURNS_SCHEMA_SQL);
}

export async function ensureAgentCoreTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(AGENT_CORE_SCHEMA_SQL);
  await client.unsafe(AGENT_CORE_MIGRATION_SQL);
  const rows = (await client.unsafe(
    "SELECT to_regclass('public.chisabot_local_agent_tasks')::text AS tbl",
  )) as { tbl: string | null }[];
  if (rows[0]?.tbl) {
    await client.unsafe(AGENT_CORE_LOCAL_TASKS_ALTER_SQL);
  }
}

export async function ensureLocalAgentInstancesTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(LOCAL_AGENT_INSTANCES_SCHEMA_SQL);
}

export async function ensureLocalAgentSettingsTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(LOCAL_AGENT_DEVICE_SETTINGS_SCHEMA_SQL);
}

export async function ensureLocalAgentTasksTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(LOCAL_AGENT_TASKS_SCHEMA_SQL);
}

export async function ensurePromptTemplatesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(PROMPT_TEMPLATES_SCHEMA_SQL);
}

export async function ensureMcpOAuthLeasesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(MCP_OAUTH_LEASES_SCHEMA_SQL);
}

export async function ensureThreadBranchesTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  const rows = (await client.unsafe(
    "SELECT to_regclass('public.chisabot_local_threads')::text AS tbl",
  )) as { tbl: string | null }[];
  if (rows[0]?.tbl) {
    await client.unsafe(THREAD_BRANCHES_SCHEMA_SQL);
  }
}

export async function ensureAllRuntimeTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(VOICE_TURNS_SCHEMA_SQL);
  await client.unsafe(DSH_PENDING_DISPOSALS_SCHEMA_SQL);
  await ensureLocalAgentInstancesTables(client);
  await ensureLocalAgentSettingsTable(client);
  await ensureLocalAgentTasksTable(client);
  await ensureAgentCoreTables(client);
  await ensureConfirmationTables(client);
  await ensureChannelSharesTable(client);
  await ensurePromptTemplatesTable(client);
  await ensureMcpOAuthLeasesTable(client);
  await ensureChannelSearchMessagesTable(client);
  await ensureThreadBranchesTables(client);
}
