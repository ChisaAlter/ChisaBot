import type { UnsafeSqlRunner } from "./types";

export const SKILL_BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_skill_baseline_settings (
  id text PRIMARY KEY DEFAULT 'default',
  slugs jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz,
  updated_by text
);
`;

export async function ensureSkillBaselineTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(SKILL_BASELINE_SCHEMA_SQL);
}
