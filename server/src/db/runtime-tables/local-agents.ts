import type { UnsafeSqlRunner } from "./types";

/**
 * Shared ALTER TABLE fragment for agent-core columns on `chisabot_local_agent_tasks`.
 * Reused by both `LOCAL_AGENT_TASKS_SCHEMA_SQL` and `AGENT_CORE_LOCAL_TASKS_ALTER_SQL`.
 */
export const LOCAL_AGENT_TASKS_CORE_COLUMNS_ALTER_SQL = `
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

/**
 * Shared idempotent migration block adding `capacity_active` on `chisabot_local_agent_tasks`
 * and backfilling currently active rows. Guards on table existence so callers that run before
 * `ensureLocalAgentTasksTable` (e.g. `local-conversations.ts`) remain safe.
 */
export const LOCAL_AGENT_TASKS_CAPACITY_ACTIVE_MIGRATION_SQL = `
DO $$ BEGIN
  IF to_regclass('public.chisabot_local_agent_tasks') IS NOT NULL THEN
    IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='chisabot_local_agent_tasks'::regclass AND attname='capacity_active' AND NOT attisdropped) THEN
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN capacity_active boolean NOT NULL DEFAULT false;
      UPDATE chisabot_local_agent_tasks SET capacity_active=true WHERE status IN ('starting','running');
    END IF;
  END IF;
END $$;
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
${LOCAL_AGENT_TASKS_CAPACITY_ACTIVE_MIGRATION_SQL}
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS instance_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS instance_name text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS environment_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS parent_task_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS depth integer NOT NULL DEFAULT 0;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS invocation_mode text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS session_id text;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS turn_count integer NOT NULL DEFAULT 1;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS pending_input jsonb;
${LOCAL_AGENT_TASKS_CORE_COLUMNS_ALTER_SQL}
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS strict_resume boolean NOT NULL DEFAULT false;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS effective_max_depth integer;
ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS dispatch_intent jsonb;
`;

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

export async function ensureLocalAgentTasksCapacityActiveColumn(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(LOCAL_AGENT_TASKS_CAPACITY_ACTIVE_MIGRATION_SQL);
}
