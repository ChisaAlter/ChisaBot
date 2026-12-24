import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  EXTERNAL_API_TOKEN_PREFIX,
  type ExternalApiScope,
  type ExternalApiTokenStatus,
  type ExternalApiTokenView,
  parseExternalApiScopes,
} from "../../../shared/external-api";
import type { Database } from "../db/client";
import { ensureExternalApiTables } from "../db/runtime-tables/external-api";

export type ApiTokenRecord = {
  id: string;
  user_id: string;
  name: string;
  token_prefix: string;
  token_hash: string;
  scopes: ExternalApiScope[];
  created_at: Date | string;
  expires_at: Date | string | null;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
};

type RawApiTokenRow = Omit<ApiTokenRecord, "scopes"> & { scopes: unknown };

const TOKEN_PATTERN = /^cbt_[0-9a-f]{8}_[A-Za-z0-9_-]{20,}$/;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

export function hashApiToken(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function generateApiToken(): {
  secret: string;
  prefix: string;
  hash: string;
} {
  const prefix = `${EXTERNAL_API_TOKEN_PREFIX}${randomBytes(4).toString("hex")}`;
  const secret = `${prefix}_${randomBytes(32).toString("base64url")}`;
  return { secret, prefix, hash: hashApiToken(secret) };
}

export function isApiTokenFormat(secret: string): boolean {
  return TOKEN_PATTERN.test(secret);
}

export function apiTokenPrefixOf(secret: string): string | null {
  const match = /^(cbt_[0-9a-f]{8})_/.exec(secret);
  return match?.[1] ?? null;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseScopes(raw: unknown): ExternalApiScope[] {
  if (Array.isArray(raw)) return parseExternalApiScopes(raw) ?? [];
  if (typeof raw === "string") {
    try {
      return parseExternalApiScopes(JSON.parse(raw)) ?? [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeRow(row: RawApiTokenRow): ApiTokenRecord {
  return {
    ...row,
    scopes: parseScopes(row.scopes),
  };
}

export function apiTokenStatus(
  record: Pick<ApiTokenRecord, "revoked_at" | "expires_at">,
  nowMs = Date.now(),
): ExternalApiTokenStatus {
  if (record.revoked_at !== null) return "revoked";
  if (record.expires_at !== null) {
    const expires = new Date(record.expires_at).getTime();
    if (Number.isFinite(expires) && expires <= nowMs) return "expired";
  }
  return "active";
}

export function toApiTokenView(
  record: ApiTokenRecord,
  nowMs = Date.now(),
): ExternalApiTokenView {
  return {
    id: record.id,
    name: record.name,
    prefix: record.token_prefix,
    scopes: record.scopes,
    status: apiTokenStatus(record, nowMs),
    createdAt: toIso(record.created_at) ?? new Date(0).toISOString(),
    expiresAt: toIso(record.expires_at),
    lastUsedAt: toIso(record.last_used_at),
    revokedAt: toIso(record.revoked_at),
  };
}

export function createApiTokenStore(database: Database) {
  const sql = database.$client;
  return {
    async ensure(): Promise<void> {
      await ensureExternalApiTables(sql);
    },

    async create(input: {
      userId: string;
      name: string;
      scopes: readonly ExternalApiScope[];
      expiresAt: Date | null;
    }): Promise<{ record: ApiTokenRecord; secret: string }> {
      const { secret, prefix, hash } = generateApiToken();
      const id = randomUUID();
      const rows = await sql.unsafe<RawApiTokenRow[]>(
        `INSERT INTO chisabot_api_tokens
           (id, user_id, name, token_prefix, token_hash, scopes, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7)
         RETURNING *`,
        [
          id,
          input.userId,
          input.name,
          prefix,
          hash,
          JSON.stringify(input.scopes),
          input.expiresAt,
        ],
      );
      const row = rows[0];
      if (!row) throw new Error("API token insert returned no row.");
      return { record: normalizeRow(row), secret };
    },

    async listForUser(userId: string): Promise<ApiTokenRecord[]> {
      const rows = await sql.unsafe<RawApiTokenRow[]>(
        `SELECT * FROM chisabot_api_tokens
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC`,
        [userId],
      );
      return rows.map(normalizeRow);
    },

    async revoke(userId: string, id: string): Promise<ApiTokenRecord | null> {
      const rows = await sql.unsafe<RawApiTokenRow[]>(
        `UPDATE chisabot_api_tokens
         SET revoked_at = now()
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         RETURNING *`,
        [id, userId],
      );
      return rows[0] ? normalizeRow(rows[0]) : null;
    },

    async findByHash(hash: string): Promise<ApiTokenRecord | null> {
      const rows = await sql.unsafe<RawApiTokenRow[]>(
        "SELECT * FROM chisabot_api_tokens WHERE token_hash = $1 LIMIT 1",
        [hash],
      );
      return rows[0] ? normalizeRow(rows[0]) : null;
    },

    async touchLastUsed(id: string, at: Date): Promise<void> {
      const threshold = new Date(at.getTime() - LAST_USED_TOUCH_INTERVAL_MS);
      await sql.unsafe(
        `UPDATE chisabot_api_tokens
         SET last_used_at = $2
         WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < $3)`,
        [id, at, threshold],
      );
    },
  };
}

export type ApiTokenStore = ReturnType<typeof createApiTokenStore>;
