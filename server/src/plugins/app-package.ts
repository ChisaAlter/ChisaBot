/**
 * AI 自研微应用 / MCP 插件包：
 * - 单 JSON 包（`chisabot-app/v1`）静态结构与安全校验；
 * - 确定性 `packageDigest`（SHA-256）计算与脱敏导出；
 * - 不可变版本栈持久化（幂等表 `chisabot_app_packages` & `chisabot_app_package_revisions`）；
 * - AES-256-GCM 封存应用配置密钥与 Host 托管 OAuth 令牌；
 * - 严格 Digest 锚定：草稿只入目录不执行，升级生成新 digest 需重新审阅批准后才允许运行。
 */

import type {
  AppPackageDetail,
  AppPackageRevisionSummary,
  AppPackageStatus,
  AppPackageSummary,
  AppPackageValidationResult,
  ChisaAppPackage,
} from "../../../shared/app-packages";
import type {
  ActiveApprovedAppTurnRecord,
  AppPackageDatabase,
  AppPackageStorage,
  SealedOAuthTokens,
  StoredAppPackageRow,
  StoredAppRevisionRow,
} from "./app-package-storage-types";

export { createMemoryAppPackageStorage } from "./app-package-memory-storage";
export type {
  ActiveApprovedAppTurnRecord,
  AppPackageDatabase,
  AppPackageStorage,
  SealedOAuthTokens,
  StoredActiveApprovedAppRow,
  StoredAppPackageRow,
  StoredAppRevisionRow,
} from "./app-package-storage-types";

import {
  AppPackageError,
  buildFilePreviews,
  extractIconDataUrl,
  FORBIDDEN_HEADER_NAMES,
  HEADER_NAME_RE,
  MAX_CONFIG_VALUE_LENGTH,
  OAUTH_REFRESH_SKEW_MS,
  stripSecretsForExport,
  validateChisaAppPackage,
} from "./app-package-validation";

export {
  AppPackageError,
  buildFilePreviews,
  computePackageDigest,
  extractIconDataUrl,
  RESERVED_APP_IDS,
  stripSecretsForExport,
  validateChisaAppPackage,
  validateSafePackagePath,
} from "./app-package-validation";

import { guardedFetchResponse } from "../../../shared/net/guarded-fetch";
import { isRecordObject } from "../../../shared/record-guards";
import { type AuditStore, recordAuditEvent } from "../audit";
import { decryptSecret, encryptSecret } from "../credentials";
import type { Database } from "../db/client";
import { sha256Hex, toIsoString as toIso } from "../lib/runtime-helpers";

// ── 持久化与不可变版本栈存储 ──────────────────────────────────────────────

type PgAppRow = {
  id: string;
  status: string;
  installed: boolean;
  enabled: boolean;
  current_digest: string;
  approved_digest: string | null;
  encrypted_config: string | null;
  encrypted_oauth: string | null;
  oauth_scopes: unknown;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type PgRevisionRow = {
  app_id: string;
  digest: string;
  version: string;
  package_json: unknown;
  created_by: string;
  created_at: Date | string;
};

function parseJsonColumn<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

export function createPgAppPackageStorage(
  database: AppPackageDatabase,
): AppPackageStorage {
  const sql = database.$client;

  function mapAppRow(row: PgAppRow): StoredAppPackageRow {
    const status: AppPackageStatus =
      row.status === "installed" || row.status === "disabled"
        ? row.status
        : "draft";
    const scopes = parseJsonColumn<unknown>(row.oauth_scopes);
    return {
      id: row.id,
      status,
      installed: Boolean(row.installed),
      enabled: Boolean(row.enabled),
      currentDigest: row.current_digest,
      approvedDigest: row.approved_digest ?? null,
      encryptedConfig: row.encrypted_config ?? null,
      encryptedOAuth: row.encrypted_oauth ?? null,
      oauthScopes: Array.isArray(scopes)
        ? scopes.filter((item): item is string => typeof item === "string")
        : [],
      createdBy: row.created_by,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  function mapRevisionRow(row: PgRevisionRow): StoredAppRevisionRow {
    return {
      appId: row.app_id,
      digest: row.digest,
      version: row.version,
      packageJson: parseJsonColumn<ChisaAppPackage>(row.package_json),
      createdBy: row.created_by,
      createdAt: toIso(row.created_at),
    };
  }

  return {
    async ensure() {
      await sql.unsafe(`
        CREATE TABLE IF NOT EXISTS chisabot_app_packages (
          id text PRIMARY KEY,
          status text NOT NULL DEFAULT 'draft',
          installed boolean NOT NULL DEFAULT false,
          enabled boolean NOT NULL DEFAULT false,
          current_digest text NOT NULL,
          approved_digest text,
          encrypted_config text,
          encrypted_oauth text,
          oauth_scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
      `);
      await sql.unsafe(`
        CREATE TABLE IF NOT EXISTS chisabot_app_package_revisions (
          app_id text NOT NULL REFERENCES chisabot_app_packages(id) ON DELETE CASCADE,
          digest text NOT NULL,
          version text NOT NULL,
          package_json jsonb NOT NULL,
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (app_id, digest)
        );
      `);
    },

    async listApps() {
      const rows = await sql.unsafe<PgAppRow[]>(
        `SELECT id, status, installed, enabled, current_digest, approved_digest,
                encrypted_config, encrypted_oauth, oauth_scopes, created_by,
                created_at, updated_at
         FROM chisabot_app_packages
         ORDER BY updated_at DESC, id ASC`,
      );
      return rows.map(mapAppRow);
    },

    async getApp(id) {
      const rows = await sql.unsafe<PgAppRow[]>(
        `SELECT id, status, installed, enabled, current_digest, approved_digest,
                encrypted_config, encrypted_oauth, oauth_scopes, created_by,
                created_at, updated_at
         FROM chisabot_app_packages
         WHERE id = $1`,
        [id],
      );
      return rows[0] ? mapAppRow(rows[0]) : null;
    },

    async upsertApp(row) {
      await sql.unsafe(
        `INSERT INTO chisabot_app_packages (
           id, status, installed, enabled, current_digest, approved_digest,
           encrypted_config, encrypted_oauth, oauth_scopes, created_by,
           created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         ON CONFLICT (id) DO UPDATE SET
           status = $2,
           installed = $3,
           enabled = $4,
           current_digest = $5,
           approved_digest = $6,
           encrypted_config = $7,
           encrypted_oauth = $8,
           oauth_scopes = $9::jsonb,
           updated_at = $12`,
        [
          row.id,
          row.status,
          row.installed,
          row.enabled,
          row.currentDigest,
          row.approvedDigest,
          row.encryptedConfig,
          row.encryptedOAuth,
          JSON.stringify(row.oauthScopes),
          row.createdBy,
          row.createdAt,
          row.updatedAt,
        ],
      );
    },

    async updateOAuthOnly(id, encryptedOAuth, updatedAt) {
      await sql.unsafe(
        `UPDATE chisabot_app_packages
         SET encrypted_oauth = $2, updated_at = $3
         WHERE id = $1`,
        [id, encryptedOAuth, updatedAt],
      );
    },

    async upsertAppWithRevision(row, revision, isUpdate) {
      const execWithClient = async (
        client: Pick<Database["$client"], "unsafe">,
      ) => {
        const writeApp = () =>
          client.unsafe(
            `INSERT INTO chisabot_app_packages (
               id, status, installed, enabled, current_digest, approved_digest,
               encrypted_config, encrypted_oauth, oauth_scopes, created_by,
               created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
             ON CONFLICT (id) DO UPDATE SET
               status = $2,
               installed = $3,
               enabled = $4,
               current_digest = $5,
               approved_digest = $6,
               encrypted_config = $7,
               encrypted_oauth = $8,
               oauth_scopes = $9::jsonb,
               updated_at = $12`,
            [
              row.id,
              row.status,
              row.installed,
              row.enabled,
              row.currentDigest,
              row.approvedDigest,
              row.encryptedConfig,
              row.encryptedOAuth,
              JSON.stringify(row.oauthScopes),
              row.createdBy,
              row.createdAt,
              row.updatedAt,
            ],
          );
        const writeRevision = () =>
          client.unsafe(
            `INSERT INTO chisabot_app_package_revisions (
               app_id, digest, version, package_json, created_by, created_at
             )
             VALUES ($1, $2, $3, $4::jsonb, $5, $6)
             ON CONFLICT (app_id, digest) DO NOTHING`,
            [
              revision.appId,
              revision.digest,
              revision.version,
              JSON.stringify(revision.packageJson),
              revision.createdBy,
              revision.createdAt,
            ],
          );

        if (isUpdate) {
          await writeRevision();
          await writeApp();
        } else {
          await writeApp();
          await writeRevision();
        }
      };

      if (typeof sql.begin === "function") {
        await sql.begin(async (tx) => {
          await execWithClient(tx);
        });
      } else {
        await execWithClient(sql);
      }
    },

    async deleteApp(id) {
      const rows = await sql.unsafe<{ id: string }[]>(
        `DELETE FROM chisabot_app_packages WHERE id = $1 RETURNING id`,
        [id],
      );
      return rows.length > 0;
    },

    async listRevisions(appId) {
      const rows = await sql.unsafe<PgRevisionRow[]>(
        `SELECT app_id, digest, version, package_json, created_by, created_at
         FROM chisabot_app_package_revisions
         WHERE app_id = $1
         ORDER BY created_at DESC`,
        [appId],
      );
      return rows.map(mapRevisionRow);
    },

    async listActiveApprovedWithCurrentRevision() {
      const rows = await sql.unsafe<
        Array<{
          id: string;
          status: string;
          installed: boolean;
          enabled: boolean;
          current_digest: string;
          approved_digest: string;
          created_by: string;
          package_json: unknown;
        }>
      >(
        `SELECT
           a.id,
           a.status,
           a.installed,
           a.enabled,
           a.current_digest,
           a.approved_digest,
           a.created_by,
           r.package_json
         FROM chisabot_app_packages a
         INNER JOIN chisabot_app_package_revisions r
           ON r.app_id = a.id AND r.digest = a.current_digest
         WHERE a.installed = TRUE
           AND a.enabled = TRUE
           AND a.approved_digest IS NOT NULL
           AND a.approved_digest = a.current_digest
         ORDER BY a.updated_at DESC`,
      );
      return rows.map((row) => ({
        id: row.id,
        status:
          row.status === "installed" || row.status === "disabled"
            ? row.status
            : "draft",
        installed: Boolean(row.installed),
        enabled: Boolean(row.enabled),
        currentDigest: row.current_digest,
        approvedDigest: row.approved_digest,
        createdBy: row.created_by,
        packageJson: parseJsonColumn<ChisaAppPackage>(row.package_json),
      }));
    },

    async listCurrentRevisions() {
      const rows = await sql.unsafe<PgRevisionRow[]>(
        `SELECT r.app_id, r.digest, r.version, r.package_json, r.created_by, r.created_at
         FROM chisabot_app_packages a
         INNER JOIN chisabot_app_package_revisions r
           ON r.app_id = a.id AND r.digest = a.current_digest`,
      );
      const map = new Map<string, StoredAppRevisionRow>();
      for (const row of rows) {
        map.set(row.app_id, mapRevisionRow(row));
      }
      return map;
    },

    async listAllRevisionSummaries() {
      const rows = await sql.unsafe<
        Array<{
          app_id: string;
          digest: string;
          version: string;
          created_by: string;
          created_at: Date | string;
          runtime_kind: string | null;
          file_count: number | string | null;
        }>
      >(
        `SELECT
           app_id,
           digest,
           version,
           created_by,
           created_at,
           package_json->'runtime'->>'kind' AS runtime_kind,
           COALESCE(jsonb_array_length(package_json->'files'), 0)::int AS file_count
         FROM chisabot_app_package_revisions
         ORDER BY created_at DESC`,
      );
      const grouped = new Map<string, AppPackageRevisionSummary[]>();
      for (const row of rows) {
        const runtimeKind: AppPackageRevisionSummary["runtimeKind"] =
          row.runtime_kind === "node-stdio" ||
          row.runtime_kind === "remote-mcp" ||
          row.runtime_kind === "skills-only"
            ? row.runtime_kind
            : "skills-only";
        const list = grouped.get(row.app_id) ?? [];
        list.push({
          digest: row.digest,
          version: row.version,
          createdAt: toIso(row.created_at),
          createdBy: row.created_by,
          runtimeKind,
          fileCount: Number(row.file_count) || 0,
        });
        grouped.set(row.app_id, list);
      }
      return grouped;
    },

    async getRevision(appId, digest) {
      const rows = await sql.unsafe<PgRevisionRow[]>(
        `SELECT app_id, digest, version, package_json, created_by, created_at
         FROM chisabot_app_package_revisions
         WHERE app_id = $1 AND digest = $2`,
        [appId, digest],
      );
      return rows[0] ? mapRevisionRow(rows[0]) : null;
    },

    async insertRevisionIfAbsent(revision) {
      await sql.unsafe(
        `INSERT INTO chisabot_app_package_revisions (
           app_id, digest, version, package_json, created_by, created_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (app_id, digest) DO NOTHING`,
        [
          revision.appId,
          revision.digest,
          revision.version,
          JSON.stringify(revision.packageJson),
          revision.createdBy,
          revision.createdAt,
        ],
      );
    },
  };
}

export type AppRuntimeAuthorizationSnapshot = {
  appId: string;
  digest: string;
  pkg: ChisaAppPackage;
  config: Record<string, string>;
  nonSecretConfig: Record<string, string>;
  authHeaders: Record<string, string>;
  authFingerprint: string;
};

export type AppPackageStoreOptions = {
  storage: AppPackageStorage;
  encryptionKey: string;
  auditStore?: AuditStore;
  now?: () => number;
  /** 可选注入 OAuth2 token 刷新网络层（测试隔离）。 */
  refreshFetch?: (url: string, init: RequestInit) => Promise<Response>;
};

function computeHeadersFingerprint(
  headers: Record<string, string>,
  config: Record<string, string>,
): string {
  const payload = {
    headers: Object.keys(headers)
      .sort()
      .map((k) => [k, headers[k]]),
    config: Object.keys(config)
      .sort()
      .map((k) => [k, config[k]]),
  };
  return sha256Hex(JSON.stringify(payload));
}

function validateHeaderValue(value: string): boolean {
  return !/[\r\n\0]/.test(value) && value.length <= 8192;
}

export function createAppPackageStore(options: AppPackageStoreOptions) {
  const { storage, encryptionKey, auditStore } = options;
  const nowFn = options.now ?? Date.now;

  async function unsealConfig(
    encrypted: string | null,
  ): Promise<Record<string, string>> {
    if (!encrypted) return {};
    try {
      const plain = await decryptSecret(encryptionKey, encrypted);
      const parsed = JSON.parse(plain) as unknown;
      if (!isRecordObject(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  async function unsealOAuth(
    encrypted: string | null,
  ): Promise<SealedOAuthTokens | null> {
    if (!encrypted) return null;
    try {
      const plain = await decryptSecret(encryptionKey, encrypted);
      const parsed = JSON.parse(plain) as unknown;
      return isRecordObject(parsed) ? (parsed as SealedOAuthTokens) : null;
    } catch {
      return null;
    }
  }

  async function audit(
    action: string,
    targetId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!auditStore) return;
    await recordAuditEvent(auditStore, {
      eventType: "configuration.changed",
      targetType: "app_package",
      targetId,
      payload: { action, ...payload },
    }).catch(() => {});
  }

  async function buildSummary(
    row: StoredAppPackageRow,
    revs?: StoredAppRevisionRow[],
    preloaded?: {
      currentRevision?: StoredAppRevisionRow;
      revisionSummaries?: AppPackageRevisionSummary[];
    },
  ): Promise<AppPackageSummary> {
    let currentRevision = preloaded?.currentRevision;
    let revisionSummaries = preloaded?.revisionSummaries;
    if (!currentRevision || !revisionSummaries) {
      const allRevisions = revs ?? (await storage.listRevisions(row.id));
      currentRevision =
        currentRevision ??
        allRevisions.find((rev) => rev.digest === row.currentDigest) ??
        allRevisions[0];
      revisionSummaries =
        revisionSummaries ??
        allRevisions.map((rev) => ({
          digest: rev.digest,
          version: rev.version,
          createdAt: rev.createdAt,
          createdBy: rev.createdBy,
          runtimeKind: rev.packageJson.runtime.kind,
          fileCount: rev.packageJson.files.length,
        }));
    }
    if (!currentRevision) {
      throw new AppPackageError(
        `应用 ${row.id} 缺少对应版本快照。`,
        404,
        "revision_not_found",
      );
    }
    const pkg = currentRevision.packageJson;
    const configValues = await unsealConfig(row.encryptedConfig);
    const oauthState = await unsealOAuth(row.encryptedOAuth);

    const nonSecretValues: Record<string, string> = {};
    const configuredKeys: string[] = [];
    for (const field of pkg.configSchema) {
      const value = configValues[field.key];
      if (value && value.length > 0) {
        configuredKeys.push(field.key);
      }
      if (!field.secret) {
        nonSecretValues[field.key] = value ?? field.defaultValue ?? "";
      }
    }

    const needsReview = row.approvedDigest !== row.currentDigest;

    return {
      id: row.id,
      status: row.status,
      installed: row.installed,
      enabled: row.enabled && !needsReview,
      currentDigest: row.currentDigest,
      approvedDigest: row.approvedDigest,
      needsReview,
      version: pkg.version,
      name: pkg.name,
      description: pkg.description,
      publisher: pkg.publisher,
      license: pkg.license,
      runtime: pkg.runtime,
      permissions: pkg.permissions,
      configSchema: pkg.configSchema,
      configuredKeys,
      nonSecretValues,
      ...(pkg.oauth ? { oauth: pkg.oauth } : {}),
      oauthConnected: Boolean(
        oauthState?.accessToken || oauthState?.refreshToken,
      ),
      oauthScopes: row.oauthScopes,
      skills: pkg.skills,
      iconDataUrl: extractIconDataUrl(pkg),
      revisions: revisionSummaries,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      createdBy: row.createdBy,
    };
  }

  async function requireAppAndRevision(appId: string, digest?: string) {
    const row = await storage.getApp(appId);
    if (!row) {
      throw new AppPackageError(`应用 "${appId}" 不存在。`, 404, "not_found");
    }
    const targetDigest = digest ?? row.currentDigest;
    const rev = await storage.getRevision(appId, targetDigest);
    if (!rev) {
      throw new AppPackageError(
        `应用 "${appId}" 不存在摘要为 ${targetDigest.slice(0, 12)} 的版本。`,
        404,
        "revision_not_found",
      );
    }
    return { row, rev };
  }

  async function resolveAuthHeadersFromLoaded(
    row: StoredAppPackageRow,
    pkg: ChisaAppPackage,
    preloadedConfig?: Record<string, string>,
  ): Promise<{
    headers: Record<string, string>;
    refreshed: boolean;
  }> {
    const oauthSpec = pkg.oauth;
    if (!oauthSpec) return { headers: {}, refreshed: false };

    let tokenState = await unsealOAuth(row.encryptedOAuth);
    if (!tokenState) return { headers: {}, refreshed: false };

    let refreshed = false;
    if (
      oauthSpec.type === "oauth2" &&
      tokenState.refreshToken &&
      tokenState.expiresAt &&
      Date.parse(tokenState.expiresAt) <= nowFn() + OAUTH_REFRESH_SKEW_MS
    ) {
      const configValues =
        preloadedConfig ?? (await unsealConfig(row.encryptedConfig));
      const clientId = configValues.OAUTH_CLIENT_ID || oauthSpec.clientId || "";
      const clientSecret = configValues.OAUTH_CLIENT_SECRET || "";
      if (clientId) {
        const params = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokenState.refreshToken,
          client_id: clientId,
        });
        if (clientSecret) params.set("client_secret", clientSecret);
        const response = options.refreshFetch
          ? await options.refreshFetch(oauthSpec.tokenUrl, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
              },
              body: params.toString(),
            })
          : await guardedFetchResponse(oauthSpec.tokenUrl, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
              },
              body: params.toString(),
              manualRedirect: true,
              maxBytes: 256 * 1024,
              timeoutMs: 15_000,
            });
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as {
            access_token?: unknown;
            refresh_token?: unknown;
            expires_in?: unknown;
            token_type?: unknown;
            scope?: unknown;
          } | null;
          if (
            typeof body?.access_token === "string" &&
            body.access_token.length > 0 &&
            validateHeaderValue(body.access_token)
          ) {
            const expiresIn =
              typeof body.expires_in === "number" &&
              Number.isFinite(body.expires_in) &&
              body.expires_in > 0
                ? body.expires_in
                : 3600;
            const nextRefresh =
              typeof body.refresh_token === "string" &&
              body.refresh_token.length > 0 &&
              validateHeaderValue(body.refresh_token)
                ? body.refresh_token
                : tokenState.refreshToken;
            const nextTokenType =
              typeof body.token_type === "string" &&
              body.token_type.length > 0 &&
              validateHeaderValue(body.token_type)
                ? body.token_type
                : (tokenState.tokenType ?? "Bearer");
            const nowMs = nowFn();
            tokenState = {
              ...tokenState,
              accessToken: body.access_token,
              refreshToken: nextRefresh,
              tokenType: nextTokenType,
              expiresAt: new Date(nowMs + expiresIn * 1000).toISOString(),
              scope:
                typeof body.scope === "string" && body.scope
                  ? body.scope
                  : tokenState.scope,
              updatedAt: new Date(nowMs).toISOString(),
            };
            const encryptedOAuth = await encryptSecret(
              encryptionKey,
              JSON.stringify(tokenState),
            );
            // 仅定向更新 OAuth 密文与更新时间，绝不拿旧 row 全量 upsertApp（防止覆盖并发 disable() 或新草稿并复活已停用应用）
            await storage.updateOAuthOnly(
              row.id,
              encryptedOAuth,
              tokenState.updatedAt,
            );
            refreshed = true;
          }
        }
      }
    }

    if (
      !tokenState.accessToken ||
      !validateHeaderValue(tokenState.accessToken)
    ) {
      return { headers: {}, refreshed };
    }

    if (oauthSpec.type === "api-key") {
      const headerName = tokenState.headerName || oauthSpec.headerName;
      return {
        headers: { [headerName]: tokenState.accessToken },
        refreshed,
      };
    }
    if (oauthSpec.type === "bearer") {
      const headerName =
        tokenState.headerName || oauthSpec.headerName || "Authorization";
      const value =
        headerName.toLowerCase() === "authorization" &&
        !/^(?:bearer|basic)\s+/i.test(tokenState.accessToken)
          ? `Bearer ${tokenState.accessToken}`
          : tokenState.accessToken;
      return { headers: { [headerName]: value }, refreshed };
    }
    const scheme = tokenState.tokenType || "Bearer";
    return {
      headers: {
        Authorization: `${scheme} ${tokenState.accessToken}`,
      },
      refreshed,
    };
  }

  return {
    async ensure() {
      await storage.ensure();
    },

    validate(raw: unknown): AppPackageValidationResult {
      return validateChisaAppPackage(raw);
    },

    /**
     * 回合热路径专用读接口：单条 SQL 投影已安装、已启用且 approved_digest === current_digest 的应用，
     * 零历史版本查询、零 AES-256-GCM 凭据解密。
     */
    async listActiveApprovedForTurn(): Promise<ActiveApprovedAppTurnRecord[]> {
      if (storage.listActiveApprovedWithCurrentRevision) {
        const rows = await storage.listActiveApprovedWithCurrentRevision();
        const out: ActiveApprovedAppTurnRecord[] = [];
        for (const row of rows) {
          if (
            !row.installed ||
            !row.enabled ||
            !row.approvedDigest ||
            row.approvedDigest !== row.currentDigest
          ) {
            continue;
          }
          const pkg = row.packageJson;
          out.push({
            id: row.id,
            status: row.status,
            installed: true,
            enabled: true,
            needsReview: false,
            currentDigest: row.currentDigest,
            approvedDigest: row.approvedDigest,
            createdBy: row.createdBy,
            version: pkg.version,
            name: pkg.name,
            runtime: pkg.runtime,
            skills: pkg.skills,
            files: pkg.files,
          });
        }
        return out;
      }

      // 兼容自定义测试存储桩的回退路径（仍严格不解密 encryptedConfig / encryptedOAuth）
      const rows = await storage.listApps();
      const eligible = rows.filter(
        (row) =>
          row.installed &&
          row.enabled &&
          Boolean(row.approvedDigest) &&
          row.approvedDigest === row.currentDigest,
      );
      const loaded = await Promise.all(
        eligible.map(async (row) => {
          const rev = await storage.getRevision(row.id, row.currentDigest);
          return rev ? { row, rev } : null;
        }),
      );
      const out: ActiveApprovedAppTurnRecord[] = [];
      for (const item of loaded) {
        if (!item?.row.approvedDigest) continue;
        const pkg = item.rev.packageJson;
        out.push({
          id: item.row.id,
          status: item.row.status,
          installed: true,
          enabled: true,
          needsReview: false,
          currentDigest: item.row.currentDigest,
          approvedDigest: item.row.approvedDigest,
          createdBy: item.row.createdBy,
          version: pkg.version,
          name: pkg.name,
          runtime: pkg.runtime,
          skills: pkg.skills,
          files: pkg.files,
        });
      }
      return out;
    },

    async list(): Promise<AppPackageSummary[]> {
      if (storage.listCurrentRevisions && storage.listAllRevisionSummaries) {
        const [rows, currentMap, summaryMap] = await Promise.all([
          storage.listApps(),
          storage.listCurrentRevisions(),
          storage.listAllRevisionSummaries(),
        ]);
        return Promise.all(
          rows.map((row) =>
            buildSummary(row, undefined, {
              currentRevision: currentMap.get(row.id),
              revisionSummaries: summaryMap.get(row.id),
            }),
          ),
        );
      }
      const rows = await storage.listApps();
      return Promise.all(rows.map((row) => buildSummary(row)));
    },

    async get(appId: string): Promise<AppPackageDetail> {
      const { row, rev } = await requireAppAndRevision(appId);
      const revisions = await storage.listRevisions(appId);
      const summary = await buildSummary(row, revisions);
      const sanitizedPkg = stripSecretsForExport(rev.packageJson);
      return {
        ...summary,
        files: buildFilePreviews(sanitizedPkg),
        package: sanitizedPkg,
      };
    },

    /**
     * 提交草稿或新版到不可变版本栈：
     * - 新应用永远落为 `status: "draft"`, `installed: false`, `enabled: false`, `approvedDigest: null`；
     * - 已有应用严防跨租户覆盖停用：非管理员严禁覆盖他人应用，且严禁覆盖已由管理员安装启用的全站微应用；
     * - 已有应用提交新版绝不自动批准，保留原 `approvedDigest` 并停用待重新审阅（绝不静默执行新版代码！）。
     */
    async submitDraft(
      rawPackage: unknown,
      actorId: string,
      submitOptions?: { isAdmin?: boolean },
    ): Promise<{ summary: AppPackageSummary; isUpdate: boolean }> {
      const check = validateChisaAppPackage(rawPackage);
      if (!check.valid || !check.normalized || !check.digest) {
        throw new AppPackageError(
          check.errors[0]?.message ?? "应用包校验未通过。",
          400,
          "validation_failed",
        );
      }
      const pkg = stripSecretsForExport(check.normalized);
      const nowIso = new Date(nowFn()).toISOString();
      const existing = await storage.getApp(pkg.id);
      const isAdmin = submitOptions?.isAdmin === true;

      if (existing) {
        if (!isAdmin && existing.createdBy !== actorId) {
          throw new AppPackageError(
            `应用 "${pkg.id}" 已由其他成员创建，普通用户无权覆盖。请更换新的应用 ID 或由管理员更新。`,
            403,
            "forbidden_overwrite",
          );
        }
        if (!isAdmin && existing.installed) {
          throw new AppPackageError(
            `应用 "${pkg.id}" 已由管理员审批安装为全站可用，普通用户不能覆盖线上版本（请由管理员审阅升级或更换新的应用 ID）。`,
            403,
            "forbidden_installed_overwrite",
          );
        }

        const revs = await storage.listRevisions(pkg.id);
        const versionConflict = revs.find(
          (rev) =>
            rev.version === pkg.version && rev.digest !== pkg.packageDigest,
        );
        if (versionConflict) {
          throw new AppPackageError(
            `版本 ${pkg.version} 已存在且摘要不同（不可变版本栈禁止覆盖已有版本号，请升级版本号）。`,
            409,
            "immutable_version_conflict",
          );
        }

        const digestChanged = existing.currentDigest !== pkg.packageDigest;
        const nextRow: StoredAppPackageRow = {
          ...existing,
          currentDigest: pkg.packageDigest,
          // 升级产生新摘要时必须停用并要求用户重新审阅批准，严禁静默执行新版。
          enabled: digestChanged ? false : existing.enabled,
          status:
            digestChanged && existing.approvedDigest !== pkg.packageDigest
              ? "draft"
              : existing.status,
          updatedAt: nowIso,
        };
        await storage.upsertAppWithRevision(
          nextRow,
          {
            appId: pkg.id,
            digest: pkg.packageDigest,
            version: pkg.version,
            packageJson: pkg,
            createdBy: actorId,
            createdAt: nowIso,
          },
          true,
        );
        await audit("app_package.draft_submitted", pkg.id, {
          actor: actorId,
          version: pkg.version,
          digest: pkg.packageDigest,
          isUpdate: true,
          needsReview: nextRow.approvedDigest !== nextRow.currentDigest,
        });
        return { summary: await buildSummary(nextRow), isUpdate: true };
      }

      const created: StoredAppPackageRow = {
        id: pkg.id,
        status: "draft",
        installed: false,
        enabled: false,
        currentDigest: pkg.packageDigest,
        approvedDigest: null,
        encryptedConfig: null,
        encryptedOAuth: null,
        oauthScopes: [],
        createdBy: actorId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await storage.upsertAppWithRevision(
        created,
        {
          appId: pkg.id,
          digest: pkg.packageDigest,
          version: pkg.version,
          packageJson: pkg,
          createdBy: actorId,
          createdAt: nowIso,
        },
        false,
      );
      await audit("app_package.draft_submitted", pkg.id, {
        actor: actorId,
        version: pkg.version,
        digest: pkg.packageDigest,
        isUpdate: false,
        status: "draft",
      });
      return { summary: await buildSummary(created), isUpdate: false };
    },

    /**
     * 审阅并批准安装特定 `expectedDigest`：
     * - 强校验 `expectedDigest === currentDigest`（防 TOCTOU）；
     * - 将 `approvedDigest` 锚定到本次审阅的精确 SHA-256 摘要后才置 `installed=true, enabled=true`。
     */
    async installAndApprove(
      appId: string,
      expectedDigest: string,
      actorId: string,
    ): Promise<AppPackageSummary> {
      const { row, rev } = await requireAppAndRevision(appId);
      const cleanDigest = expectedDigest.trim().toLowerCase();
      if (!cleanDigest || cleanDigest !== row.currentDigest) {
        throw new AppPackageError(
          `摘要校验不匹配：当前待审阅版本摘要为 ${row.currentDigest.slice(0, 16)}，请刷新页面重新核对源码与权限声明后再安装。`,
          409,
          "digest_mismatch",
        );
      }

      const nowIso = new Date(nowFn()).toISOString();
      const updated: StoredAppPackageRow = {
        ...row,
        status: "installed",
        installed: true,
        enabled: true,
        approvedDigest: row.currentDigest,
        updatedAt: nowIso,
      };
      await storage.upsertApp(updated);
      await audit("app_package.approved_installed", appId, {
        actor: actorId,
        version: rev.version,
        approvedDigest: row.currentDigest,
      });
      return buildSummary(updated);
    },

    async disable(appId: string, actorId: string): Promise<AppPackageSummary> {
      const { row } = await requireAppAndRevision(appId);
      const nowIso = new Date(nowFn()).toISOString();
      const updated: StoredAppPackageRow = {
        ...row,
        status: "disabled",
        enabled: false,
        updatedAt: nowIso,
      };
      await storage.upsertApp(updated);
      await audit("app_package.disabled", appId, {
        actor: actorId,
        digest: row.currentDigest,
      });
      return buildSummary(updated);
    },

    /** 回滚到历史不可变版本；仅在显式 `approve: true` 时同步锚定 `approvedDigest`。 */
    async rollback(
      appId: string,
      targetDigest: string,
      actorId: string,
      rollbackOptions?: { approve?: boolean },
    ): Promise<AppPackageSummary> {
      const { row, rev } = await requireAppAndRevision(
        appId,
        targetDigest.trim().toLowerCase(),
      );
      const nowIso = new Date(nowFn()).toISOString();
      const approve = rollbackOptions?.approve === true;
      const nextApproved = approve ? rev.digest : row.approvedDigest;
      const matchesApproved = nextApproved === rev.digest;
      const updated: StoredAppPackageRow = {
        ...row,
        currentDigest: rev.digest,
        approvedDigest: nextApproved,
        installed: approve ? true : row.installed,
        enabled: approve ? true : row.enabled && matchesApproved,
        status: approve ? "installed" : matchesApproved ? row.status : "draft",
        updatedAt: nowIso,
      };
      await storage.upsertApp(updated);
      await audit("app_package.rolled_back", appId, {
        actor: actorId,
        fromDigest: row.currentDigest,
        toDigest: rev.digest,
        toVersion: rev.version,
        approved: approve,
      });
      return buildSummary(updated);
    },

    async listRevisions(appId: string): Promise<AppPackageRevisionSummary[]> {
      await requireAppAndRevision(appId);
      const revs = await storage.listRevisions(appId);
      return revs.map((rev) => ({
        digest: rev.digest,
        version: rev.version,
        createdAt: rev.createdAt,
        createdBy: rev.createdBy,
        runtimeKind: rev.packageJson.runtime.kind,
        fileCount: rev.packageJson.files.length,
      }));
    },

    /** 配置应用参数（AES-256-GCM 封存）；未传或空串保留已有密钥，显式 clearKeys 可清除。 */
    async configure(
      appId: string,
      values: Record<string, unknown>,
      actorId: string,
      configureOptions?: { clearKeys?: string[] },
    ): Promise<AppPackageSummary> {
      const { row, rev } = await requireAppAndRevision(appId);
      const allowedFields = new Map(
        rev.packageJson.configSchema.map((field) => [field.key, field]),
      );
      const previous = await unsealConfig(row.encryptedConfig);
      const next: Record<string, string> = { ...previous };

      for (const clearKey of configureOptions?.clearKeys ?? []) {
        if (allowedFields.has(clearKey)) {
          delete next[clearKey];
        }
      }

      for (const [key, rawVal] of Object.entries(values)) {
        const field = allowedFields.get(key);
        if (!field) {
          throw new AppPackageError(
            `未知的应用配置项：${key}`,
            400,
            "unknown_config_key",
          );
        }
        if (typeof rawVal !== "string") {
          throw new AppPackageError(
            `配置项 ${key} 必须是字符串。`,
            400,
            "invalid_config_value",
          );
        }
        if (rawVal.length > MAX_CONFIG_VALUE_LENGTH || rawVal.includes("\0")) {
          throw new AppPackageError(
            `配置项 ${key} 超长或包含非法字符。`,
            400,
            "invalid_config_value",
          );
        }
        if (field.secret && rawVal === "") {
          // 密钥字段留空表示保持原有密文，清除必须显式传 clearKeys
          continue;
        }
        if (rawVal === "") {
          delete next[key];
        } else {
          next[key] = rawVal;
        }
      }

      const encryptedConfig = await encryptSecret(
        encryptionKey,
        JSON.stringify(next),
      );
      const nowIso = new Date(nowFn()).toISOString();
      const updated: StoredAppPackageRow = {
        ...row,
        encryptedConfig,
        updatedAt: nowIso,
      };
      await storage.upsertApp(updated);
      await audit("app_package.config_updated", appId, {
        actor: actorId,
        configuredKeys: Object.keys(next),
      });
      return buildSummary(updated);
    },

    /** 写入或更新 Host 托管 OAuth / 认证令牌（AES-256-GCM 封存）。 */
    async setOAuthTokens(
      appId: string,
      input: {
        accessToken?: string;
        refreshToken?: string;
        tokenType?: string;
        expiresAt?: string | null;
        scope?: string;
        headerName?: string;
      },
      actorId: string,
    ): Promise<AppPackageSummary> {
      const { row } = await requireAppAndRevision(appId);
      const prev = await unsealOAuth(row.encryptedOAuth);
      const nowIso = new Date(nowFn()).toISOString();
      const next: SealedOAuthTokens = {
        accessToken:
          input.accessToken !== undefined
            ? input.accessToken.trim() || undefined
            : prev?.accessToken,
        refreshToken:
          input.refreshToken !== undefined
            ? input.refreshToken.trim() || undefined
            : prev?.refreshToken,
        tokenType:
          input.tokenType !== undefined
            ? input.tokenType.trim() || "Bearer"
            : (prev?.tokenType ?? "Bearer"),
        expiresAt:
          input.expiresAt !== undefined
            ? input.expiresAt
            : (prev?.expiresAt ?? null),
        scope: input.scope !== undefined ? input.scope.trim() : prev?.scope,
        headerName:
          input.headerName !== undefined
            ? input.headerName.trim() || undefined
            : prev?.headerName,
        updatedAt: nowIso,
      };

      if (next.accessToken && !validateHeaderValue(next.accessToken)) {
        throw new AppPackageError("OAuth accessToken 包含非法字符。", 400);
      }
      if (
        next.headerName &&
        (!HEADER_NAME_RE.test(next.headerName) ||
          FORBIDDEN_HEADER_NAMES.has(next.headerName.toLowerCase()))
      ) {
        throw new AppPackageError("非法的认证 Header 名称。", 400);
      }

      const encryptedOAuth = await encryptSecret(
        encryptionKey,
        JSON.stringify(next),
      );
      const scopes = next.scope
        ? next.scope
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : row.oauthScopes;

      const updated: StoredAppPackageRow = {
        ...row,
        encryptedOAuth,
        oauthScopes: scopes,
        updatedAt: nowIso,
      };
      await storage.upsertApp(updated);
      await audit("app_package.oauth_updated", appId, {
        actor: actorId,
        hasAccessToken: Boolean(next.accessToken),
        hasRefreshToken: Boolean(next.refreshToken),
      });
      return buildSummary(updated);
    },

    async clearOAuthTokens(
      appId: string,
      actorId: string,
    ): Promise<AppPackageSummary> {
      const { row } = await requireAppAndRevision(appId);
      const nowIso = new Date(nowFn()).toISOString();
      const updated: StoredAppPackageRow = {
        ...row,
        encryptedOAuth: null,
        oauthScopes: [],
        updatedAt: nowIso,
      };
      await storage.upsertApp(updated);
      await audit("app_package.oauth_cleared", appId, { actor: actorId });
      return buildSummary(updated);
    },

    /** 仅供服务端 Host 托管 OAuth2 首次换码流程读取已加密封存的 OAUTH_CLIENT_SECRET（绝不暴露给前端）。 */
    async getOAuthClientSecret(appId: string): Promise<string | undefined> {
      const row = await storage.getApp(appId);
      if (!row?.encryptedConfig) return undefined;
      const configValues = await unsealConfig(row.encryptedConfig);
      const secret = configValues.OAUTH_CLIENT_SECRET?.trim();
      return secret || undefined;
    },

    /** 解析 Host 托管的认证请求头，并在 OAuth2 令牌即将过期时自动刷新后重新 AES-256-GCM 封存。 */
    async resolveAuthHeaders(appId: string): Promise<{
      headers: Record<string, string>;
      refreshed: boolean;
    }> {
      const { row, rev } = await requireAppAndRevision(appId);
      return resolveAuthHeadersFromLoaded(row, rev.packageJson);
    },

    /**
     * 获取可执行运行态快照（强门禁 fail-closed）：
     * 仅当应用已安装、已启用、且 `approvedDigest === currentDigest` 时才放行！
     */
    async getRuntimeSnapshot(
      appId: string,
    ): Promise<AppRuntimeAuthorizationSnapshot> {
      const { row, rev } = await requireAppAndRevision(appId);
      if (!row.installed || !row.enabled) {
        throw new AppPackageError(
          `应用 "${appId}" 当前状态为 ${row.status}，尚未安装或已停用，禁止执行。`,
          403,
          "not_installed",
        );
      }
      if (!row.approvedDigest || row.approvedDigest !== row.currentDigest) {
        throw new AppPackageError(
          `应用 "${appId}" 已更新至新摘要 ${row.currentDigest.slice(0, 12)}，与已批准摘要不匹配，必须经用户重新审阅批准后方可执行。`,
          403,
          "digest_not_approved",
        );
      }
      const pkg = rev.packageJson;
      const rawConfig = await unsealConfig(row.encryptedConfig);
      const config: Record<string, string> = {};
      const nonSecretConfig: Record<string, string> = {};
      for (const field of pkg.configSchema) {
        const val =
          rawConfig[field.key] ??
          (!field.secret ? (field.defaultValue ?? "") : "");
        if (field.required && !val) {
          throw new AppPackageError(
            `应用 "${appId}" 缺少必填配置项：${field.key}`,
            400,
            "missing_required_config",
          );
        }
        if (val) {
          config[field.key] = val;
          if (!field.secret) nonSecretConfig[field.key] = val;
        }
      }
      const { headers: authHeaders } = await resolveAuthHeadersFromLoaded(
        row,
        pkg,
        rawConfig,
      );
      const authFingerprint = computeHeadersFingerprint(authHeaders, config);
      return {
        appId: row.id,
        digest: row.approvedDigest,
        pkg,
        config,
        nonSecretConfig,
        authHeaders,
        authFingerprint,
      };
    },

    async exportPackage(
      appId: string,
      digest?: string,
    ): Promise<ChisaAppPackage> {
      const { rev } = await requireAppAndRevision(appId, digest);
      return stripSecretsForExport(rev.packageJson);
    },

    async remove(appId: string, actorId: string): Promise<boolean> {
      const deleted = await storage.deleteApp(appId);
      if (deleted) {
        await audit("app_package.removed", appId, { actor: actorId });
      }
      return deleted;
    },
  };
}

export type AppPackageStore = ReturnType<typeof createAppPackageStore>;
