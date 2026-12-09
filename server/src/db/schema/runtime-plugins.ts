import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Short-transaction Postgres lease and shared encrypted access-token cache for MCP OAuth.
 *
 * Kept outside `drizzle.config.ts` (matching `voice.ts`) because its DDL is managed idempotently
 * by `ensureAllRuntimeTables` (`ensure-runtime-tables.ts`), avoiding schema drift in `db:generate`.
 */
export const mcpOAuthLeases = pgTable(
  "mcp_oauth_leases",
  {
    /** Scope key: `user-token:${serverId}:${userId}` or `oauth-client-${serverId}`. */
    scopeKey: text("scope_key").primaryKey(),
    /** Current live credential row bound to this scope, or null when unbound/cleared. */
    credentialId: uuid("credential_id"),
    /** Unique owner ID holding the active refresh/registration lease, or null when idle. */
    leaseOwner: text("lease_owner"),
    /** Bounded expiration timestamp for the active lease. */
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /** AES-GCM encrypted access token (via `encryptSecret`), or null when uncached. */
    encryptedAccessToken: text("encrypted_access_token"),
    /** Expiry timestamp for `encryptedAccessToken`, or null when uncached. */
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("mcp_oauth_leases_credential_idx").on(table.credentialId)],
);
