import type { UnsafeSqlRunner } from "./types";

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

export async function ensureMcpOAuthLeasesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(MCP_OAUTH_LEASES_SCHEMA_SQL);
}
