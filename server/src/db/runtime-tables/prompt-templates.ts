import type { UnsafeSqlRunner } from "./types";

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

export async function ensurePromptTemplatesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(PROMPT_TEMPLATES_SCHEMA_SQL);
}
