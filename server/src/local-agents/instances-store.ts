/**
 * 智能体提供方实例存储、敏感环境变量加解密与 Bot 子代理授权管理。
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  type CoreFailureCode,
  isReservedInstanceId,
  isReservedInstanceSlug,
} from "../../../shared/agent-core";
import {
  AGENT_DRIVER_SPECS,
  type AgentDriverConfig,
  type AgentDriverKind,
  type AgentEnvVarInput,
  type AgentEnvVarView,
  type AgentInstanceView,
  type AgentProbeState,
  agentToolName,
  BOT_AGENT_GRANT_MODES,
  type BotAgentGrant,
  type BotAgentGrantMode,
  defaultBotAgentGrant,
  isAgentDriverKind,
  normalizeInstanceSlug,
  type RuntimeInstanceSpec,
} from "../../../shared/agent-providers";
import type { DetectedAgent } from "../../../shared/local-agents";
import { decryptSecret, encryptSecret } from "../credentials";
import type { Database } from "../db/client";

export class AgentInstanceValidationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 400,
    readonly code?: CoreFailureCode,
  ) {
    super(message);
    this.name = "AgentInstanceValidationError";
  }
}

export class AgentInstanceConfigCorruptError extends Error {
  readonly status = 409 as const;
  readonly code: CoreFailureCode = "core_config_corrupt";

  constructor(
    message = "该智能体实例的环境变量配置无法解密或已损坏，请重新保存环境变量配置。",
  ) {
    super(message);
    this.name = "AgentInstanceConfigCorruptError";
  }
}

type StoredEnvVar = {
  name: string;
  sensitive: boolean;
  /** 历史遗留明文字段；新写入一律加密存入 `encryptedValue`，读取时按需幂等迁移。 */
  plainValue?: string;
  encryptedValue?: string;
};

export type InstanceRow = {
  id: string;
  owner_user_id: string;
  environment_id: string;
  slug: string;
  driver: string;
  name: string;
  description: string;
  enabled: boolean;
  allow_as_core?: boolean;
  allow_as_subagent?: boolean;
  expose_as_tool: boolean;
  is_default_seed: boolean;
  sort_order: number;
  config: AgentDriverConfig | null;
  env_vars: StoredEnvVar[] | null;
  probe: AgentProbeState | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type GrantRow = {
  owner_user_id: string;
  bot_id: string;
  mode: string;
  instance_ids: string[] | null;
  expose_named_tools: boolean;
  allow_nested_subagents: boolean;
  max_depth: number;
  updated_at: Date | string | null;
};

function isTestProcess(): boolean {
  return process.argv.some((arg) => arg.toLowerCase().includes("test"));
}

function resolveStoreEncryptionKey(explicitKey: string | undefined): string {
  const trimmed = explicitKey?.trim();
  if (trimmed) return trimmed;
  if (isTestProcess()) {
    return randomBytes(32).toString("base64");
  }
  throw new Error(
    "Agent instances store requires an explicit encryptionKey outside test runtime.",
  );
}

const iso = (val: Date | string | null | undefined) =>
  val ? new Date(val).toISOString() : null;

/**
 * 仅投影 Bot 核心摘要所需的轻量实例 DTO：
 * SQL 查询显式排除 `env_vars` 列，绝不触发环境变量解密或历史明文迁移写入。
 */
export type AgentInstanceCoreSummary = Pick<
  AgentInstanceView,
  | "id"
  | "environmentId"
  | "environmentName"
  | "environmentOnline"
  | "driver"
  | "name"
  | "slug"
  | "enabled"
  | "allowAsCore"
  | "allowAsSubagent"
  | "config"
  | "probe"
>;

type InstanceSummaryRow = {
  id: string;
  owner_user_id: string;
  environment_id: string;
  driver: string;
  name: string;
  slug: string;
  enabled: boolean;
  allow_as_core: boolean | null;
  allow_as_subagent: boolean | null;
  config: AgentDriverConfig | null;
  probe: AgentProbeState | null;
};

type SqlUnsafeExecutor = Pick<Database["$client"], "unsafe">;

export type EnvironmentMetaResolver = (
  ownerUserId: string,
  environmentId: string,
) => Promise<{ name: string; online: boolean }>;

export function createAgentInstancesStore(options: {
  database: Database;
  encryptionKey?: string;
  resolveEnvMeta: EnvironmentMetaResolver;
}) {
  const sql = options.database.$client;
  const key = resolveStoreEncryptionKey(options.encryptionKey);

  async function ensure() {
    await sql.unsafe(`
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
    `);
  }

  async function migrateLegacyPlainEnvRow(
    row: InstanceRow,
    attempt = 0,
  ): Promise<StoredEnvVar[]> {
    const stored = Array.isArray(row.env_vars) ? row.env_vars : [];
    let dirty = false;
    const migrated: StoredEnvVar[] = [];
    for (const item of stored) {
      if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
      if (item.encryptedValue) {
        if (item.plainValue !== undefined) dirty = true;
        migrated.push({
          name: item.name,
          sensitive: Boolean(item.sensitive),
          encryptedValue: item.encryptedValue,
        });
        continue;
      }
      if (item.plainValue !== undefined) {
        dirty = true;
        if (item.plainValue.length === 0) {
          migrated.push({
            name: item.name,
            sensitive: Boolean(item.sensitive),
          });
        } else {
          migrated.push({
            name: item.name,
            sensitive: Boolean(item.sensitive),
            encryptedValue: await encryptSecret(key, item.plainValue),
          });
        }
        continue;
      }
      migrated.push({
        name: item.name,
        sensitive: Boolean(item.sensitive),
      });
    }
    if (!dirty) {
      return migrated;
    }

    const expectedJson = JSON.stringify(stored);
    const nextJson = JSON.stringify(migrated);
    let updatedRows: { env_vars: StoredEnvVar[] | null }[];
    try {
      // 基于原 JSONB 做条件 CAS 更新，防止并发 PATCH/PUT 写入的新值被旧读触发的迁移覆盖。
      updatedRows = await sql.unsafe<{ env_vars: StoredEnvVar[] | null }[]>(
        `UPDATE chisabot_agent_instances
         SET env_vars = $3::text::jsonb, updated_at = now()
         WHERE id = $1
           AND owner_user_id = $2
           AND env_vars = $4::text::jsonb
         RETURNING env_vars`,
        [row.id, row.owner_user_id, nextJson, expectedJson],
      );
    } catch {
      throw new AgentInstanceConfigCorruptError(
        "该智能体实例的环境变量加密迁移失败，请稍后重试或重新保存环境变量配置。",
      );
    }

    if (updatedRows.length > 0) {
      const committed = Array.isArray(updatedRows[0]?.env_vars)
        ? updatedRows[0].env_vars
        : migrated;
      row.env_vars = committed;
      return committed;
    }

    // 发生并发更新冲突：重读最新行，绝不以旧迁移结果覆盖新值。
    const fresh = await getRow(row.owner_user_id, row.id);
    if (!fresh) {
      throw new AgentInstanceConfigCorruptError(
        "该智能体实例已不存在或配置冲突，请刷新后重试。",
      );
    }
    row.env_vars = fresh.env_vars;
    const stillLegacy = (fresh.env_vars ?? []).some(
      (item) => item && item.plainValue !== undefined,
    );
    if (stillLegacy && attempt < 1) {
      return migrateLegacyPlainEnvRow(fresh, attempt + 1);
    }
    if (stillLegacy) {
      throw new AgentInstanceConfigCorruptError(
        "该智能体实例环境变量并发更新冲突，请重新保存配置。",
      );
    }
    return Array.isArray(fresh.env_vars) ? fresh.env_vars : [];
  }

  async function toEnvVarViews(
    stored: StoredEnvVar[] | null | undefined,
  ): Promise<AgentEnvVarView[]> {
    if (!Array.isArray(stored)) return [];
    const views: AgentEnvVarView[] = [];
    for (const item of stored) {
      if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
      if (item.sensitive) {
        views.push({
          name: item.name,
          value: "",
          sensitive: true,
          hasValue: Boolean(item.encryptedValue || item.plainValue),
        });
        continue;
      }
      if (item.encryptedValue) {
        try {
          const plain = await decryptSecret(key, item.encryptedValue);
          views.push({
            name: item.name,
            value: plain,
            sensitive: false,
            hasValue: plain.length > 0,
          });
        } catch {
          // 列表/详情视图保持可读以便用户进入设置修复；真正执行与探活仍 fail-closed 抛 core_config_corrupt。
          views.push({
            name: item.name,
            value: "",
            sensitive: false,
            hasValue: true,
          });
        }
        continue;
      }
      const fallbackPlain = String(item.plainValue ?? "");
      views.push({
        name: item.name,
        value: fallbackPlain,
        sensitive: false,
        hasValue: fallbackPlain.length > 0,
      });
    }
    return views;
  }

  async function encodeEnvVars(
    inputs: readonly AgentEnvVarInput[] | undefined,
    existing: readonly StoredEnvVar[] = [],
  ): Promise<StoredEnvVar[]> {
    if (!inputs) return [...existing];
    const prevByName = new Map(existing.map((e) => [e.name, e]));
    const result: StoredEnvVar[] = [];
    const seen = new Set<string>();

    for (const item of inputs) {
      const name = item.name.trim();
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || seen.has(name)) {
        continue;
      }
      seen.add(name);
      const prev = prevByName.get(name);
      const sensitive = item.sensitive === true;
      if (item.keepExisting && prev) {
        if (prev.encryptedValue) {
          result.push({
            name,
            sensitive,
            encryptedValue: prev.encryptedValue,
          });
          continue;
        }
        if (prev.plainValue !== undefined) {
          result.push(
            prev.plainValue.length > 0
              ? {
                  name,
                  sensitive,
                  encryptedValue: await encryptSecret(key, prev.plainValue),
                }
              : { name, sensitive },
          );
          continue;
        }
      }
      const rawVal = String(item.value ?? "");
      if (!rawVal) {
        result.push({ name, sensitive });
      } else {
        result.push({
          name,
          sensitive,
          encryptedValue: await encryptSecret(key, rawVal),
        });
      }
    }
    return result;
  }

  async function decryptEnvMap(
    row: InstanceRow,
  ): Promise<Record<string, string>> {
    const stored = await migrateLegacyPlainEnvRow(row);
    const out: Record<string, string> = {};
    for (const item of stored) {
      if (!item?.name) continue;
      if (item.encryptedValue) {
        try {
          out[item.name] = await decryptSecret(key, item.encryptedValue);
        } catch {
          // 严禁静默丢弃损坏或密钥失配的环境变量，明确以脱敏错误码阻断执行。
          throw new AgentInstanceConfigCorruptError();
        }
      } else if (item.plainValue !== undefined) {
        out[item.name] = item.plainValue;
      }
    }
    return out;
  }

  async function verifyEnvDecryptable(row: InstanceRow): Promise<boolean> {
    try {
      await decryptEnvMap(row);
      return true;
    } catch (error) {
      if (error instanceof AgentInstanceConfigCorruptError) return false;
      throw error;
    }
  }

  async function toView(
    row: InstanceRow,
    envMetaCache?: Map<string, { name: string; online: boolean }>,
  ): Promise<AgentInstanceView> {
    const storedEnv = await migrateLegacyPlainEnvRow(row);
    let meta = envMetaCache?.get(row.environment_id);
    if (!meta) {
      meta = await options.resolveEnvMeta(
        row.owner_user_id,
        row.environment_id,
      );
      envMetaCache?.set(row.environment_id, meta);
    }
    const driver = isAgentDriverKind(row.driver) ? row.driver : "custom";
    return {
      id: row.id,
      slug: row.slug,
      environmentId: row.environment_id,
      environmentName: meta.name,
      environmentOnline: meta.online,
      driver,
      name: row.name,
      description: row.description || "",
      enabled: row.enabled,
      allowAsCore: row.allow_as_core === true,
      allowAsSubagent: row.allow_as_subagent !== false,
      exposeAsTool: row.expose_as_tool,
      toolName: agentToolName(row.slug),
      isDefaultSeed: row.is_default_seed,
      sortOrder: row.sort_order,
      config: row.config ?? {},
      envVars: await toEnvVarViews(storedEnv),
      probe: row.probe ?? null,
      createdAt: iso(row.created_at) ?? new Date().toISOString(),
      updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
    };
  }

  async function toRuntimeSpec(row: InstanceRow): Promise<RuntimeInstanceSpec> {
    const driver = isAgentDriverKind(row.driver) ? row.driver : "custom";
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      driver,
      config: row.config ?? {},
      env: await decryptEnvMap(row),
    };
  }

  async function uniqueSlug(
    ownerUserId: string,
    environmentId: string,
    desired: string,
    excludeId?: string,
  ): Promise<string> {
    const rawBase = normalizeInstanceSlug(desired);
    const base = isReservedInstanceSlug(rawBase)
      ? `${rawBase.slice(0, 40)}-custom`
      : rawBase;
    const rows = await sql.unsafe<{ id: string; slug: string }[]>(
      "SELECT id, slug FROM chisabot_agent_instances WHERE owner_user_id = $1 AND environment_id = $2",
      [ownerUserId, environmentId],
    );
    const taken = new Set(
      rows.filter((r) => r.id !== excludeId).map((r) => r.slug),
    );
    if (!taken.has(base) && !isReservedInstanceSlug(base)) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base.slice(0, 44)}-${i}`;
      if (!taken.has(candidate) && !isReservedInstanceSlug(candidate)) {
        return candidate;
      }
    }
    return `${base.slice(0, 40)}-${randomUUID().slice(0, 6)}`;
  }

  async function listRows(
    ownerUserId: string,
    environmentId?: string,
  ): Promise<InstanceRow[]> {
    if (environmentId) {
      return sql.unsafe<InstanceRow[]>(
        "SELECT * FROM chisabot_agent_instances WHERE owner_user_id = $1 AND environment_id = $2 ORDER BY sort_order ASC, created_at ASC",
        [ownerUserId, environmentId],
      );
    }
    return sql.unsafe<InstanceRow[]>(
      "SELECT * FROM chisabot_agent_instances WHERE owner_user_id = $1 ORDER BY environment_id ASC, sort_order ASC, created_at ASC",
      [ownerUserId],
    );
  }

  async function listInstances(
    ownerUserId: string,
    environmentId?: string,
  ): Promise<AgentInstanceView[]> {
    const rows = await listRows(ownerUserId, environmentId);
    const cache = new Map<string, { name: string; online: boolean }>();
    const views: AgentInstanceView[] = [];
    for (const row of rows) {
      views.push(await toView(row, cache));
    }
    return views;
  }

  async function getRow(
    ownerUserId: string,
    id: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<InstanceRow | null> {
    const rows = await executor.unsafe<InstanceRow[]>(
      "SELECT * FROM chisabot_agent_instances WHERE id = $1 AND owner_user_id = $2",
      [id, ownerUserId],
    );
    return rows[0] ?? null;
  }

  async function getRowsByIds(
    ownerUserId: string,
    ids: readonly string[],
    executor: SqlUnsafeExecutor = sql,
  ): Promise<InstanceRow[]> {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    return executor.unsafe<InstanceRow[]>(
      "SELECT * FROM chisabot_agent_instances WHERE owner_user_id = $1 AND id = ANY(string_to_array($2, ','))",
      [ownerUserId, unique.join(",")],
    );
  }

  /**
   * 按 ID 批量投影核心摘要专用列（显式不查 `env_vars`、不调 `toView`、零解密、零迁移写入）。
   */
  async function getSummariesByIds(
    ownerUserId: string,
    ids: readonly string[],
    executor: SqlUnsafeExecutor = sql,
  ): Promise<AgentInstanceCoreSummary[]> {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const rows = await executor.unsafe<InstanceSummaryRow[]>(
      `SELECT id, owner_user_id, environment_id, driver, name, slug,
              enabled, allow_as_core, allow_as_subagent, config, probe
       FROM chisabot_agent_instances
       WHERE owner_user_id = $1 AND id = ANY(string_to_array($2, ','))`,
      [ownerUserId, unique.join(",")],
    );
    const envCache = new Map<string, { name: string; online: boolean }>();
    const result: AgentInstanceCoreSummary[] = [];
    for (const row of rows) {
      let envMeta = envCache.get(row.environment_id);
      if (!envMeta) {
        envMeta = await options.resolveEnvMeta(
          row.owner_user_id,
          row.environment_id,
        );
        envCache.set(row.environment_id, envMeta);
      }
      result.push({
        id: row.id,
        environmentId: row.environment_id,
        environmentName: envMeta.name,
        environmentOnline: envMeta.online,
        driver: row.driver as AgentDriverKind,
        name: row.name,
        slug: row.slug,
        enabled: Boolean(row.enabled),
        allowAsCore: row.allow_as_core === true,
        allowAsSubagent: row.allow_as_subagent !== false,
        config: row.config ?? {},
        probe: row.probe ?? null,
      });
    }
    return result;
  }

  async function getInstance(
    ownerUserId: string,
    id: string,
  ): Promise<AgentInstanceView | null> {
    const row = await getRow(ownerUserId, id);
    return row ? toView(row) : null;
  }

  /**
   * 根据 id、slug 或 `envId:slug` 解析目标实例（优先选择已启用且宿主在线的实例）。
   */
  async function resolveInstanceRow(
    ownerUserId: string,
    ref: string,
    preferredEnvironmentId?: string,
  ): Promise<InstanceRow | null> {
    const needle = ref.trim();
    if (!needle) return null;
    const all = await listRows(ownerUserId);
    const byId = all.find((r) => r.id === needle);
    if (byId) return byId;

    if (needle.includes(":")) {
      const [envPart = "", slugPart = ""] = needle.split(":", 2);
      const exact = all.find(
        (r) =>
          r.environment_id === envPart &&
          (r.slug === slugPart.toLowerCase() || r.id === slugPart),
      );
      if (exact) return exact;
    }

    const normalized = normalizeInstanceSlug(needle, "");
    const matches = all.filter(
      (r) =>
        r.slug === normalized ||
        r.name.toLowerCase() === needle.toLowerCase() ||
        r.driver === needle.toLowerCase(),
    );
    if (!matches.length) return null;
    if (preferredEnvironmentId) {
      const inEnv = matches.find(
        (r) => r.environment_id === preferredEnvironmentId && r.enabled,
      );
      if (inEnv) return inEnv;
    }
    const enabledRows = matches.filter((r) => r.enabled);
    const candidates = enabledRows.length ? enabledRows : matches;
    for (const cand of candidates) {
      const meta = await options.resolveEnvMeta(
        ownerUserId,
        cand.environment_id,
      );
      if (meta.online) return cand;
    }
    return candidates[0] ?? null;
  }

  function assertAllowedSlugAndId(slugInput: string, rawId?: string) {
    if (rawId && isReservedInstanceId(rawId)) {
      throw new AgentInstanceValidationError(
        `标识「${rawId}」属于系统保留命名空间，不能作为用户实例标识。`,
        400,
      );
    }
    const trimmed = slugInput.trim();
    if (
      trimmed &&
      (isReservedInstanceSlug(trimmed) ||
        isReservedInstanceSlug(normalizeInstanceSlug(trimmed)))
    ) {
      throw new AgentInstanceValidationError(
        `标识「${trimmed}」属于系统保留名称（builtin / dsh / classic / builtin:*），请更换其他标识。`,
        400,
      );
    }
  }

  async function createInstance(input: {
    ownerUserId: string;
    environmentId: string;
    driver: AgentDriverKind;
    name: string;
    slug?: string;
    description?: string;
    enabled?: boolean;
    allowAsCore?: boolean;
    allowAsSubagent?: boolean;
    exposeAsTool?: boolean;
    isDefaultSeed?: boolean;
    config?: AgentDriverConfig;
    envVars?: AgentEnvVarInput[];
    probe?: AgentProbeState | null;
  }): Promise<AgentInstanceView> {
    if (input.slug?.trim()) {
      assertAllowedSlugAndId(input.slug);
    }
    const id = `agi_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const spec = AGENT_DRIVER_SPECS[input.driver];
    const name = input.name.trim().slice(0, 80) || spec.label;
    const rawSlugSeed = input.slug || name || input.driver;
    const safeSeed = isReservedInstanceSlug(normalizeInstanceSlug(rawSlugSeed))
      ? `${normalizeInstanceSlug(rawSlugSeed)}-custom`
      : rawSlugSeed;
    const slug = await uniqueSlug(
      input.ownerUserId,
      input.environmentId,
      safeSeed,
    );
    const encodedEnv = await encodeEnvVars(input.envVars ?? [], []);
    const countRes = await sql.unsafe<{ n: number }[]>(
      "SELECT count(*)::int AS n FROM chisabot_agent_instances WHERE owner_user_id = $1 AND environment_id = $2",
      [input.ownerUserId, input.environmentId],
    );
    const sortOrder = countRes[0]?.n ?? 0;

    const rows = await sql.unsafe<InstanceRow[]>(
      `INSERT INTO chisabot_agent_instances (
         id, owner_user_id, environment_id, slug, driver, name, description,
         enabled, expose_as_tool, is_default_seed, sort_order, config, env_vars, probe,
         allow_as_core, allow_as_subagent
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12::text::jsonb, $13::text::jsonb, $14::text::jsonb,
         $15, $16
       ) RETURNING *`,
      [
        id,
        input.ownerUserId,
        input.environmentId,
        slug,
        input.driver,
        name,
        (input.description ?? "").trim().slice(0, 1000),
        input.enabled !== false,
        input.exposeAsTool !== false,
        input.isDefaultSeed === true,
        sortOrder,
        JSON.stringify(input.config ?? {}),
        JSON.stringify(encodedEnv),
        input.probe ? JSON.stringify(input.probe) : null,
        input.allowAsCore === true,
        input.allowAsSubagent !== false,
      ],
    );
    const created = rows[0];
    if (!created) throw new Error("Failed to insert agent instance");
    return toView(created);
  }

  async function updateInstance(
    ownerUserId: string,
    id: string,
    patch: {
      name?: string;
      slug?: string;
      description?: string;
      enabled?: boolean;
      allowAsCore?: boolean;
      allowAsSubagent?: boolean;
      exposeAsTool?: boolean;
      environmentId?: string;
      sortOrder?: number;
      config?: AgentDriverConfig;
      envVars?: AgentEnvVarInput[];
    },
  ): Promise<AgentInstanceView | null> {
    assertAllowedSlugAndId(patch.slug ?? "", id);
    const current = await getRow(ownerUserId, id);
    if (!current) return null;
    const nextEnvironmentId = patch.environmentId?.trim()
      ? patch.environmentId.trim()
      : current.environment_id;
    const nextName =
      patch.name !== undefined
        ? patch.name.trim().slice(0, 80) || current.name
        : current.name;
    const nextSlug =
      (patch.slug !== undefined && patch.slug.trim() !== current.slug) ||
      nextEnvironmentId !== current.environment_id
        ? await uniqueSlug(
            ownerUserId,
            nextEnvironmentId,
            patch.slug ?? current.slug,
            current.id,
          )
        : current.slug;
    const nextDescription =
      patch.description !== undefined
        ? patch.description.trim().slice(0, 1000)
        : current.description;
    const nextEnabled =
      patch.enabled !== undefined ? patch.enabled : current.enabled;
    const nextAllowAsCore =
      patch.allowAsCore !== undefined
        ? patch.allowAsCore
        : current.allow_as_core === true;
    const nextAllowAsSubagent =
      patch.allowAsSubagent !== undefined
        ? patch.allowAsSubagent
        : current.allow_as_subagent !== false;
    const nextExpose =
      patch.exposeAsTool !== undefined
        ? patch.exposeAsTool
        : current.expose_as_tool;
    const nextSort =
      patch.sortOrder !== undefined ? patch.sortOrder : current.sort_order;
    const nextConfig =
      patch.config !== undefined
        ? { ...(current.config ?? {}), ...patch.config }
        : (current.config ?? {});
    const nextEnv =
      patch.envVars !== undefined
        ? await encodeEnvVars(patch.envVars, current.env_vars ?? [])
        : (current.env_vars ?? []);

    const rows = await sql.unsafe<InstanceRow[]>(
      `UPDATE chisabot_agent_instances
       SET slug = $3, name = $4, description = $5, enabled = $6, expose_as_tool = $7,
           sort_order = $8, config = $9::text::jsonb, env_vars = $10::text::jsonb,
           allow_as_core = $11, allow_as_subagent = $12, environment_id = $13, updated_at = now()
       WHERE id = $1 AND owner_user_id = $2
       RETURNING *`,
      [
        id,
        ownerUserId,
        nextSlug,
        nextName,
        nextDescription,
        nextEnabled,
        nextExpose,
        nextSort,
        JSON.stringify(nextConfig),
        JSON.stringify(nextEnv),
        nextAllowAsCore,
        nextAllowAsSubagent,
        nextEnvironmentId,
      ],
    );
    return rows[0] ? toView(rows[0]) : null;
  }

  async function deleteInstance(
    ownerUserId: string,
    id: string,
  ): Promise<boolean> {
    const rows = await sql.unsafe<{ id: string }[]>(
      "DELETE FROM chisabot_agent_instances WHERE id = $1 AND owner_user_id = $2 RETURNING id",
      [id, ownerUserId],
    );
    return rows.length > 0;
  }

  async function saveProbe(
    ownerUserId: string,
    id: string,
    probe: AgentProbeState,
  ): Promise<AgentInstanceView | null> {
    const rows = await sql.unsafe<InstanceRow[]>(
      "UPDATE chisabot_agent_instances SET probe = $3::text::jsonb, updated_at = now() WHERE id = $1 AND owner_user_id = $2 RETURNING *",
      [id, ownerUserId, JSON.stringify(probe)],
    );
    return rows[0] ? toView(rows[0]) : null;
  }

  /**
   * 当宿主完成自动检测时，只刷新用户已经拥有的同驱动默认种子实例的版本与路径快照。
   *
   * 检测本身不是配置：这里绝不新建实例。新的提供方实例必须由用户在
   * 「设置 → 智能体提供方」显式添加（可从检测结果一键添加），否则它不能启用、
   * 不能暴露为 Bot 工具，也不会出现在子代理列表里。
   */
  async function syncDetectedAgents(
    ownerUserId: string,
    environmentId: string,
    detected: readonly DetectedAgent[],
  ): Promise<void> {
    const existing = await listRows(ownerUserId, environmentId);
    if (existing.length === 0) return;
    const nowIso = new Date().toISOString();
    const byKind = new Map(detected.map((d) => [d.kind, d]));
    for (const row of existing) {
      if (!row.is_default_seed) continue;
      const found = byKind.get(row.driver as DetectedAgent["kind"]);
      if (found) {
        await saveProbe(ownerUserId, row.id, {
          status: "available",
          version: found.version,
          resolvedPath: found.path,
          authenticated: row.probe?.authenticated ?? null,
          authLabel: row.probe?.authLabel ?? "可用",
          message: "可用",
          checkedAt: nowIso,
        }).catch(() => {});
      }
    }
  }

  async function forgetEnvironment(
    ownerUserId: string,
    environmentId: string,
  ): Promise<void> {
    await sql.unsafe(
      "DELETE FROM chisabot_agent_instances WHERE owner_user_id = $1 AND environment_id = $2",
      [ownerUserId, environmentId],
    );
  }

  // ── Bot 子代理授权 ──────────────────────────────────────────────────────

  async function getBotGrant(
    ownerUserId: string,
    botId: string,
  ): Promise<BotAgentGrant> {
    const rows = await sql.unsafe<GrantRow[]>(
      "SELECT * FROM chisabot_bot_agent_grants WHERE owner_user_id = $1 AND bot_id = $2",
      [ownerUserId, botId],
    );
    const row = rows[0];
    if (!row) return defaultBotAgentGrant(botId);
    const mode: BotAgentGrantMode = (
      BOT_AGENT_GRANT_MODES as readonly string[]
    ).includes(row.mode)
      ? (row.mode as BotAgentGrantMode)
      : "all";
    return {
      botId,
      mode,
      instanceIds: Array.isArray(row.instance_ids)
        ? row.instance_ids.filter((id): id is string => typeof id === "string")
        : [],
      exposeNamedTools: row.expose_named_tools !== false,
      allowNestedSubagents: row.allow_nested_subagents !== false,
      maxDepth: Math.min(5, Math.max(1, Number(row.max_depth) || 3)),
      updatedAt: iso(row.updated_at),
    };
  }

  async function saveBotGrant(
    ownerUserId: string,
    botId: string,
    patch: {
      mode?: BotAgentGrantMode;
      instanceIds?: string[];
      exposeNamedTools?: boolean;
      allowNestedSubagents?: boolean;
      maxDepth?: number;
    },
  ): Promise<BotAgentGrant> {
    const current = await getBotGrant(ownerUserId, botId);
    const next: BotAgentGrant = {
      botId,
      mode: patch.mode ?? current.mode,
      instanceIds:
        patch.instanceIds !== undefined
          ? [...new Set(patch.instanceIds.map((s) => s.trim()).filter(Boolean))]
          : current.instanceIds,
      exposeNamedTools:
        patch.exposeNamedTools !== undefined
          ? patch.exposeNamedTools
          : current.exposeNamedTools,
      allowNestedSubagents:
        patch.allowNestedSubagents !== undefined
          ? patch.allowNestedSubagents
          : current.allowNestedSubagents,
      maxDepth:
        patch.maxDepth !== undefined
          ? Math.min(5, Math.max(1, Math.floor(patch.maxDepth)))
          : current.maxDepth,
      updatedAt: new Date().toISOString(),
    };

    await sql.unsafe(
      `INSERT INTO chisabot_bot_agent_grants (
         owner_user_id, bot_id, mode, instance_ids, expose_named_tools, allow_nested_subagents, max_depth, updated_at
       ) VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, now())
       ON CONFLICT (owner_user_id, bot_id) DO UPDATE SET
         mode = EXCLUDED.mode,
         instance_ids = EXCLUDED.instance_ids,
         expose_named_tools = EXCLUDED.expose_named_tools,
         allow_nested_subagents = EXCLUDED.allow_nested_subagents,
         max_depth = EXCLUDED.max_depth,
         updated_at = now()`,
      [
        ownerUserId,
        botId,
        next.mode,
        JSON.stringify(next.instanceIds),
        next.exposeNamedTools,
        next.allowNestedSubagents,
        next.maxDepth,
      ],
    );
    return getBotGrant(ownerUserId, botId);
  }

  async function listGrantedInstances(
    ownerUserId: string,
    botId: string,
    options?: { onlineOnly?: boolean },
  ): Promise<{ grant: BotAgentGrant; instances: AgentInstanceView[] }> {
    const [grant, all] = await Promise.all([
      getBotGrant(ownerUserId, botId),
      listInstances(ownerUserId),
    ]);
    if (grant.mode === "none") {
      return { grant, instances: [] };
    }
    const allowedSet =
      grant.mode === "selected" ? new Set(grant.instanceIds) : null;
    const filtered = all.filter((inst) => {
      if (!inst.enabled) return false;
      if (inst.allowAsSubagent === false) return false;
      if (options?.onlineOnly && !inst.environmentOnline) return false;
      if (allowedSet && !allowedSet.has(inst.id)) return false;
      return true;
    });
    return { grant, instances: filtered };
  }

  return {
    ensure,
    listRows,
    listInstances,
    getRow,
    getRowsByIds,
    getSummariesByIds,
    getInstance,
    resolveInstanceRow,
    toRuntimeSpec,
    verifyEnvDecryptable,
    toView,
    createInstance,
    updateInstance,
    deleteInstance,
    saveProbe,
    syncDetectedAgents,
    forgetEnvironment,
    getBotGrant,
    saveBotGrant,
    listGrantedInstances,
  };
}
