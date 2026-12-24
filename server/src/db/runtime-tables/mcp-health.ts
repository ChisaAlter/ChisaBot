import type { UnsafeSqlRunner } from "./types";

export const MCP_HEALTH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_mcp_health (
  server_id text PRIMARY KEY,
  status text NOT NULL DEFAULT 'healthy',
  consecutive_failures integer NOT NULL DEFAULT 0,
  consecutive_timeouts integer NOT NULL DEFAULT 0,
  last_check_at timestamptz,
  last_ok_at timestamptz,
  last_error text,
  next_check_at timestamptz,
  removed_at timestamptz,
  alert_sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chisabot_mcp_health_next_check
  ON chisabot_mcp_health (next_check_at);
`;

export async function ensureMcpHealthTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(MCP_HEALTH_SCHEMA_SQL);
}
