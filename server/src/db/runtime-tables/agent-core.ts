import { DEFAULT_DSH_SUBAGENT_DESCRIPTION } from "../../../../shared/agent-core";
import { LOCAL_AGENT_TASKS_CORE_COLUMNS_ALTER_SQL } from "./local-agents";
import type { UnsafeSqlRunner } from "./types";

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

export const AGENT_CORE_LOCAL_TASKS_ALTER_SQL =
  LOCAL_AGENT_TASKS_CORE_COLUMNS_ALTER_SQL;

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
