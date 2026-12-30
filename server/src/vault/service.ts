import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  BlockedUrlError,
  guardedFetch,
} from "../../../shared/net/guarded-fetch";
import {
  domainAllowed,
  VAULT_DOMAIN,
  VAULT_NAME,
  type VaultRequestView,
  type VaultRequestViewV2,
  type VaultSecretView,
  vaultReserved,
} from "../../../shared/vault";
import { currentApprovalContext } from "../approvals/types";
import type { AuditInitiator } from "../audit";
import type { AppVariables } from "../auth/guards";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import { currentToolAbort, TOOL_STOPPED_ZH } from "../confirmations/context";
import {
  continuationView,
  resumePersistedContinuation,
} from "../conversations/continuation-work";
import { decryptSecret, encryptSecret } from "../credentials";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import { redactSecretValues } from "../lib/redact";
import {
  assertNotRedactedWriteback,
  RedactedWritebackError,
} from "../lib/redacted-writeback-guard";
import { toIsoString as iso } from "../lib/runtime-helpers";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import type { TurnRunner } from "../turns/types";
import { markUntrusted } from "../untrusted-content";
import { assertPublicUrl } from "../web/tools";
import {
  buildRequestPreset,
  computeToolCallKey,
  IMA_BUSINESS_TITLE,
  IMA_SERVICE,
  parseFieldsMeta,
  parseJsonObject,
  requestViewV2,
} from "./presets";

/**
 * 密钥保险箱（DESIGN.md §52）。
 *
 * 表 chisabot_vault_secrets（值用 KEY_ENCRYPTION_KEY AES-GCM 加密）/ chisabot_vault_requests（凭据请求，只存字段元数据与状态，不存值）。
 * - `vault_request_secret`：插入唯一 pending 行（绑定 `call_key`）并立即抛 `HeadlessToolSuspension` 挂起本回合；
 *   用户在安全视图提交后由 `/fill` 原子事务写密文 + 状态 + `work_items` 唤醒原回合续跑，绝无内存轮询。
 * - `api_request`：机器人用 `{{secret:名字}}` 占位，服务器替换后发请求；只发往这个密钥绑定的域名，
 *   不跟随重定向，回来的内容里把值抹成 ••••。
 */
const PLACEHOLDER = /\{\{\s*secret:([a-z0-9][a-z0-9_-]{0,38}[a-z0-9])\s*\}\}/g;
export const VAULT_REQUEST_TTL_MS = 10 * 60_000;
const MAX_RESPONSE = 400_000;

export const VAULT_REQUEST_WORK_KIND = "vault.request-resolved" as const;
export const vaultContinuationRunId = (requestId: string) =>
  `vault-request:${requestId}`;

type VaultExecutor = Pick<SQL, "unsafe">;

type SecretRow = {
  id: string;
  owner_user_id: string;
  name: string;
  label: string;
  domains: unknown;
  value: string;
  hint: string;
  created_at: Date | string;
  updated_at: Date | string;
  last_used_at: Date | string | null;
};
type RequestRow = {
  id: string;
  owner_user_id: string;
  agent_id: string;
  name: string;
  label: string;
  purpose: string | null;
  domains: unknown;
  status: VaultRequestView["status"];
  created_at: Date | string;
  service: string | null;
  fields: unknown;
  call_key: string | null;
  thread_id: string | null;
  run_id: string | null;
  continuation: unknown;
  receipt: unknown;
  submission_id: string | null;
};

export class VaultError extends Error {}
/** Bun SQL 把 jsonb 列有时按字符串返回：统一成字符串数组。 */
export function domainList(value: unknown): string[] {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  return Array.isArray(v)
    ? v.filter((d): d is string => typeof d === "string")
    : [];
}
const secretView = (row: SecretRow): VaultSecretView => ({
  id: row.id,
  name: row.name,
  label: row.label,
  domains: domainList(row.domains),
  hint: row.hint,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
  ...(vaultReserved(row.name) ? { managedBy: vaultReserved(row.name) } : {}),
});
const RESERVED_TEXT =
  "「github」由 设置 → 账号连接 → GitHub 管理，请在那里连接、更换或断开。";
const hintOf = (value: string) => (value.length >= 8 ? value.slice(-4) : "");
const nameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(VAULT_NAME, "名字只能用小写字母、数字、下划线和连字符（2–40 个字符）");
const domainsSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(VAULT_DOMAIN, "域名写成 api.example.com 或 *.example.com"),
  )
  .min(1, "至少写一个能用这个密钥的域名")
  .max(10);

const LEGACY_INVALIDATED_SUMMARY = "这次请求已随版本更新失效，未保存凭据";

export const VAULT_REQUEST_RULES =
  "先查已有钥匙（vault_list）→ 缺时用人话说明需要哪些字段、去哪里拿（ima 打开 https://ima.qq.com/agent-interface 登录后一起复制 Client ID 和 API Key，业务标题「" +
  IMA_BUSINESS_TITLE +
  "」，调 vault_request_secret 传 service:'ima'）→ 调 vault_request_secret 后系统挂起本回合，等用户在安全视图里填写或取消的回执自动唤醒续跑；禁止用 render_ui 自画收钥匙框、禁止让用户在聊天里发密钥、禁止用 shell/curl/computer_run_command/api_request 绕过索要。";

/** 网页聊天以外的回合（IM、长期任务、面板刷新、后台任务）弹不出卡片。 */
/** 每轮开头给机器人的保险箱用法（不含任何值）。 */
export const VAULT_GUIDANCE = [
  `【密钥】${VAULT_REQUEST_RULES}`,
  "已有的通用服务密钥用 vault_list 查、用 api_request 加 {{secret:名字}} 调接口；ima 知识库读写用服务端 ima 窄工具（不让模型算 COS 签名）。网站账号密码用 computer_request_sign_in 的登录卡片。用户若已经把密钥贴在聊天里，承认它已经提供，提醒他去重置；不要复述值。",
].join("");

const expiredSummary = "10 分钟没填，已超时收起（未保存）。";
const expiredToolText = (requestId: string) =>
  `⟦vault:${requestId}⟧ 这次凭据请求等了 10 分钟用户没有填写，已超时（未保存任何密钥）。请只用人话告诉用户这次没填已超时收起，让用户重新发一句需求或去 设置 → 密钥 添加后再试；不要继续跑依赖该凭据的命令。`;

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function insertWorkItemOnce(
  exec: VaultExecutor,
  requestId: string,
): Promise<void> {
  const inserted = await exec.unsafe<{ key: string }[]>(
    `INSERT INTO work_items(kind,key,payload) VALUES ($1, $2, $3::text::jsonb) ON CONFLICT DO NOTHING RETURNING key`,
    [VAULT_REQUEST_WORK_KIND, requestId, JSON.stringify({ requestId })],
  );
  if (inserted.length > 0) {
    await exec.unsafe("SELECT pg_notify('chisabot_work_offered', $1)", [
      VAULT_REQUEST_WORK_KIND,
    ]);
  }
}

/** 全局 Stop 专用：原子把本轮仍 pending 的请求置 cancelled(outcome=stopped)，绝不入队 work_items 唤醒模型。 */
export async function cancelVaultForRun(
  database: Database,
  threadId: string,
  runId?: string,
): Promise<number> {
  const receipt = {
    outcome: "stopped",
    summary: "已停止，未保存凭据。",
    resolvedAt: new Date().toISOString(),
  };
  const rows = await database.$client.unsafe<{ id: string }[]>(
    `UPDATE chisabot_vault_requests SET status='cancelled', receipt=$3::text::jsonb
     WHERE thread_id=$1 AND ($2::text IS NULL OR run_id=$2) AND status='pending' RETURNING id`,
    [threadId, runId ?? null, JSON.stringify(receipt)],
  );
  return rows.length;
}

/** 凭据请求续跑：只走公共 resumePersistedContinuation， stopped/invalidated/pending 绝不唤醒。 */
export async function resumeVaultRequest(
  database: Database,
  requestId: string,
  runTurn: TurnRunner,
  onAdmitted?: () => void,
): Promise<void> {
  await resumePersistedContinuation(database, {
    runId: vaultContinuationRunId(requestId),
    load: async () => {
      const [row] = await database.$client.unsafe<RequestRow[]>(
        "SELECT * FROM chisabot_vault_requests WHERE id=$1",
        [requestId],
      );
      if (!row?.thread_id || row.status === "pending") return null;
      const receipt = parseJsonObject(row.receipt);
      if (
        typeof receipt.toolText !== "string" ||
        receipt.outcome === "stopped" ||
        receipt.outcome === "invalidated"
      )
        return null;
      const continuationToolCallId = parseJsonObject(
        row.continuation,
      ).toolCallId;
      if (
        typeof continuationToolCallId === "string" &&
        continuationToolCallId.length > 0
      ) {
        await database.$client.unsafe(
          `UPDATE chisabot_tool_operations SET status='completed',result=$2::text::jsonb,updated_at=now()
           WHERE owner_user_id=$1 AND status='waiting_approval' AND (session_id||':'||turn_number||':'||step_number||':'||call_id)=$3`,
          [
            row.owner_user_id,
            JSON.stringify({ content: receipt.toolText }),
            continuationToolCallId,
          ],
        );
      }
      return {
        ownerUserId: row.owner_user_id,
        agentId: row.agent_id,
        threadId: row.thread_id,
        continuation: row.continuation,
        content: receipt.toolText,
      };
    },
    runTurn,
    ...(onAdmitted ? { onAdmitted } : {}),
  });
}

export function interactive(initiator: AuditInitiator | undefined) {
  if (!initiator) return true;
  // 只有网页聊天的真人回合能弹安全输入卡片：原生 App 没这张卡，IM（routine im:）和后台任务（handoff 等）也没人在看。
  return (
    initiator.kind === "person" &&
    (!initiator.surface || initiator.surface === "web")
  );
}

export function createVault(
  database: Database,
  options: { encryptionKey: string; fetch?: typeof fetch },
) {
  const sql = database.$client;
  const doFetch = options.fetch ?? fetch;

  async function ensure() {
    await database.$client.begin(async (tx) => {
      // 多副本同时启动或重复 ensure() 时用事务级 advisory lock 串行化 DDL，杜绝 catalog 锁死锁。
      await tx.unsafe("SELECT pg_advisory_xact_lock(727401, 19)");
      await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_vault_secrets (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        name text NOT NULL,
        label text NOT NULL,
        domains jsonb NOT NULL DEFAULT '[]'::jsonb,
        value text NOT NULL,
        hint text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        UNIQUE (owner_user_id, name)
      );
      CREATE TABLE IF NOT EXISTS chisabot_vault_requests (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        agent_id text NOT NULL,
        name text NOT NULL,
        label text NOT NULL,
        purpose text,
        domains jsonb NOT NULL DEFAULT '[]'::jsonb,
        status text NOT NULL DEFAULT 'pending',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS chisabot_vault_requests_owner ON chisabot_vault_requests (owner_user_id, created_at DESC);
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS service text;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS fields jsonb NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS call_key text;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS thread_id text;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS run_id text;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS continuation jsonb;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS receipt jsonb;
      ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS submission_id text;
      CREATE UNIQUE INDEX IF NOT EXISTS chisabot_vault_requests_call_key_uidx ON chisabot_vault_requests (call_key) WHERE call_key IS NOT NULL;
    `);
      // 升级前存量 pending 没有 call_key：一次性原子作废（不插 work_items、不唤醒）。
      // 新代码创建的 pending 行必有非空 call_key，因此重复执行 ensure() 永远不会误清新请求。
      await tx.unsafe(
        `UPDATE chisabot_vault_requests SET status='cancelled', receipt=$1::text::jsonb
       WHERE status='pending' AND call_key IS NULL`,
        [
          JSON.stringify({
            outcome: "invalidated",
            summary: LEGACY_INVALIDATED_SUMMARY,
          }),
        ],
      );
    });
  }

  const list = async (owner: string) =>
    (
      await sql.unsafe<SecretRow[]>(
        "SELECT * FROM chisabot_vault_secrets WHERE owner_user_id = $1 ORDER BY name",
        [owner],
      )
    ).map(secretView);
  const byNameWithExecutor = async (
    exec: VaultExecutor,
    owner: string,
    name: string,
  ) =>
    (
      await exec.unsafe<SecretRow[]>(
        "SELECT * FROM chisabot_vault_secrets WHERE owner_user_id = $1 AND name = $2",
        [owner, name],
      )
    )[0] ?? null;
  const byName = (owner: string, name: string) =>
    byNameWithExecutor(sql, owner, name);

  async function saveWithExecutor(
    exec: VaultExecutor,
    owner: string,
    input: {
      name: string;
      label: string;
      domains: string[];
      value?: string | null;
    },
    internal = false,
  ) {
    const name = nameSchema.parse(input.name);
    if (vaultReserved(name) && !internal) throw new VaultError(RESERVED_TEXT);
    const label = z.string().trim().min(1).max(60).parse(input.label);
    const domains = domainsSchema.parse(input.domains);
    const value = input.value?.trim() ? input.value.trim() : null;
    if (value && value.length > 8000) throw new VaultError("密钥太长。");
    const existing = await byNameWithExecutor(exec, owner, name);
    let sealed: string;
    let hint: string;
    if (value) {
      assertNotRedactedWriteback(
        value,
        existing?.hint ?? "",
        `密钥「${label}」的值`,
        { minLength: false },
      );
      sealed = await encryptSecret(options.encryptionKey, value);
      hint = hintOf(value);
    } else if (existing) {
      sealed = existing.value;
      hint = existing.hint;
    } else {
      throw new VaultError("要填密钥的值。");
    }
    const [row] = await exec.unsafe<SecretRow[]>(
      `INSERT INTO chisabot_vault_secrets (id, owner_user_id, name, label, domains, value, hint)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       ON CONFLICT (owner_user_id, name) DO UPDATE SET label = EXCLUDED.label, domains = EXCLUDED.domains, value = EXCLUDED.value, hint = EXCLUDED.hint, updated_at = now()
       RETURNING *`,
      [
        `vs_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
        owner,
        name,
        label,
        JSON.stringify(domains),
        sealed,
        hint,
      ],
    );
    if (!row) throw new Error("密钥保存后没有返回记录。");
    return secretView(row);
  }

  async function save(
    owner: string,
    input: {
      name: string;
      label: string;
      domains: string[];
      value?: string | null;
    },
    internal = false,
  ) {
    return saveWithExecutor(sql, owner, input, internal);
  }

  async function remove(owner: string, id: string) {
    const target = (
      await sql.unsafe<SecretRow[]>(
        "SELECT * FROM chisabot_vault_secrets WHERE owner_user_id = $1 AND id = $2",
        [owner, id],
      )
    )[0];
    if (target && vaultReserved(target.name))
      throw new VaultError(RESERVED_TEXT);
    const rows = await sql.unsafe<SecretRow[]>(
      "DELETE FROM chisabot_vault_secrets WHERE owner_user_id = $1 AND id = $2 RETURNING *",
      [owner, id],
    );
    return rows.length > 0;
  }

  const requestById = async (owner: string, id: string) =>
    (
      await sql.unsafe<RequestRow[]>(
        "SELECT * FROM chisabot_vault_requests WHERE id = $1 AND owner_user_id = $2",
        [id, owner],
      )
    )[0] ?? null;

  const toView = async (row: RequestRow): Promise<VaultRequestViewV2> => {
    let continuationState: string | null = null;
    if (row.thread_id && row.status !== "pending") {
      const view = await continuationView(database, {
        kind: VAULT_REQUEST_WORK_KIND,
        key: row.id,
        threadId: row.thread_id,
        runId: vaultContinuationRunId(row.id),
      });
      continuationState = view?.state ?? null;
    }
    return requestViewV2({
      id: row.id,
      name: row.name,
      label: row.label,
      purpose: row.purpose,
      domains: domainList(row.domains),
      status: row.status,
      agentId: row.agent_id,
      createdAt: iso(row.created_at),
      service: row.service,
      fields: row.fields,
      receipt: row.receipt,
      continuationState,
    });
  };

  /** 惰性超时：单条原子 UPDATE ... WHERE status='pending' AND created_at <= now()-interval '10 minutes' + 最多一次唤醒入队。 */
  async function expireIfStale(
    owner: string,
    id: string,
  ): Promise<RequestRow | null> {
    return database.$client.begin(async (tx) => {
      const receipt = {
        outcome: "expired",
        summary: expiredSummary,
        toolText: expiredToolText(id),
        resolvedAt: new Date().toISOString(),
      };
      const [updated] = await tx.unsafe<RequestRow[]>(
        `UPDATE chisabot_vault_requests SET status='expired', receipt=$3::text::jsonb
         WHERE id=$1 AND owner_user_id=$2 AND status='pending' AND created_at <= now() - interval '10 minutes'
         RETURNING *`,
        [id, owner, JSON.stringify(receipt)],
      );
      if (!updated) return null;
      await insertWorkItemOnce(tx, id);
      return updated;
    });
  }

  async function getFreshView(
    owner: string,
    id: string,
  ): Promise<VaultRequestViewV2 | null> {
    let row = await requestById(owner, id);
    if (!row) return null;
    if (
      row.status === "pending" &&
      Date.now() - new Date(row.created_at).getTime() >= VAULT_REQUEST_TTL_MS
    ) {
      row = (await expireIfStale(owner, id)) ?? (await requestById(owner, id));
    }
    return row ? toView(row) : null;
  }

  async function lookupByCallKey(owner: string, callKey: string) {
    const row = (
      await sql.unsafe<RequestRow[]>(
        "SELECT * FROM chisabot_vault_requests WHERE owner_user_id=$1 AND call_key=$2",
        [owner, callKey],
      )
    )[0];
    if (!row) return null;
    return getFreshView(owner, row.id);
  }

  const fillCommandSchema = z.strictObject({
    intent: z.enum(["save", "cancel"]).default("save"),
    submissionId: z.string().min(8).max(80),
    values: z.record(z.string(), z.string()).optional(),
  });

  type ResolveResult = {
    status: number;
    body: Record<string, unknown>;
  };
  const httpResult = (
    status: number,
    code: string,
    error: string,
  ): ResolveResult => ({ status, body: { error, code } });

  /**
   * 唯一提交入口与原子事务：CAS + 同事务 vault.save UPSERT + 同事务 work_items 幂等入队。
   * 非 pending 重复相同 submissionId 幂等 200 零副作用；终态绝不改回 filled。
   */
  async function resolveRequest(
    owner: string,
    id: string,
    rawCommand: unknown,
  ): Promise<ResolveResult> {
    const parsed = fillCommandSchema.safeParse(rawCommand);
    if (!parsed.success)
      return httpResult(
        400,
        "invalid_body",
        "提交参数格式不正确，请检查后重试。",
      );
    const command = parsed.data;
    const initial = await requestById(owner, id);
    if (!initial)
      return httpResult(404, "request_not_found", "找不到这个请求。");
    const fields = parseFieldsMeta(initial.fields, {
      name: initial.name,
      label: initial.label,
    });
    const domains = domainList(initial.domains);
    const values = command.values ?? {};

    if (command.intent === "cancel") {
      if (command.values && Object.keys(command.values).length > 0) {
        return httpResult(
          400,
          "unexpected_fields",
          "取消请求时不能携带密钥值。",
        );
      }
    } else {
      const expectedNames = new Set(fields.map((f) => f.name));
      if (!command.values) {
        return httpResult(
          400,
          "missing_fields",
          "请把所有密钥项填写完整后再保存。",
        );
      }
      for (const field of fields) {
        if (!Object.hasOwn(values, field.name)) {
          return httpResult(
            400,
            "missing_fields",
            `缺少密钥字段「${field.label}」，请把所有密钥项填写完整后再保存。`,
          );
        }
      }
      for (const key of Object.keys(values)) {
        if (!expectedNames.has(key)) {
          return httpResult(
            400,
            "unexpected_fields",
            "提交了这次请求不需要的字段，请刷新后重试。",
          );
        }
      }
      for (const field of fields) {
        const trimmed = values[field.name]?.trim() ?? "";
        if (trimmed.length === 0) {
          return httpResult(
            400,
            "empty_value",
            `「${field.label}」不能为空，请填写后再保存。`,
          );
        }
        if (trimmed.length > 8000) {
          return httpResult(
            400,
            "invalid_body",
            `「${field.label}」太长了（最多 8000 个字符）。`,
          );
        }
      }
    }

    type TxOutcome =
      | {
          kind: "done";
          row: RequestRow;
          duplicate: boolean;
        }
      | { kind: "reply"; result: ResolveResult };

    let outcome: TxOutcome;
    try {
      outcome = await database.$client.begin<TxOutcome>(async (tx) => {
        const [row] = await tx.unsafe<(RequestRow & { stale: boolean })[]>(
          `SELECT *, (created_at <= now() - interval '10 minutes') AS stale
           FROM chisabot_vault_requests WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`,
          [id, owner],
        );
        if (!row)
          return {
            kind: "reply",
            result: httpResult(404, "request_not_found", "找不到这个请求。"),
          };
        const existingReceipt = parseJsonObject(row.receipt);
        if (row.status !== "pending") {
          const sameSubmission =
            (typeof existingReceipt.submissionId === "string" &&
              existingReceipt.submissionId === command.submissionId) ||
            (row.submission_id !== null &&
              row.submission_id === command.submissionId);
          if (sameSubmission) {
            const priorIntent =
              typeof existingReceipt.intent === "string"
                ? existingReceipt.intent
                : command.intent;
            if (priorIntent !== command.intent) {
              return {
                kind: "reply",
                result: httpResult(
                  409,
                  "conflict_submission",
                  "这次提交标识已用于另一项操作，请刷新后重试。",
                ),
              };
            }
            return { kind: "done", row, duplicate: true };
          }
          if (row.status === "cancelled") {
            return {
              kind: "reply",
              result:
                existingReceipt.outcome === "stopped"
                  ? httpResult(
                      409,
                      "already_stopped",
                      "这次请求已随任务停止，未保存凭据。",
                    )
                  : httpResult(
                      409,
                      "already_cancelled",
                      "这次请求已取消，未保存凭据。",
                    ),
            };
          }
          if (row.status === "expired") {
            return {
              kind: "reply",
              result: httpResult(
                409,
                "already_expired",
                "这个请求已超时收起，未保存凭据，请让机器人重新请求。",
              ),
            };
          }
          return {
            kind: "reply",
            result: httpResult(
              409,
              "conflict_filled",
              "这个请求已经保存过凭据，未重复覆盖。",
            ),
          };
        }
        if (row.stale) {
          const receipt = {
            outcome: "expired",
            summary: expiredSummary,
            toolText: expiredToolText(id),
            resolvedAt: new Date().toISOString(),
          };
          await tx.unsafe<RequestRow[]>(
            "UPDATE chisabot_vault_requests SET status='expired', receipt=$2::text::jsonb WHERE id=$1 RETURNING *",
            [id, JSON.stringify(receipt)],
          );
          await insertWorkItemOnce(tx, id);
          return {
            kind: "reply",
            result: httpResult(
              409,
              "already_expired",
              "10 分钟没填，请求已超时收起，未保存凭据。请让机器人重新请求。",
            ),
          };
        }
        if (command.intent === "cancel") {
          const summary = "已取消，没有保存凭据。";
          const receipt = {
            intent: "cancel",
            submissionId: command.submissionId,
            outcome: "user_cancelled",
            labels: [] as string[],
            summary,
            toolText: `⟦vault:${id}⟧ 用户已取消本次凭据填写，未保存任何密钥。只回一句取消说明（例如「好的，已取消，没有保存。之后想存时再跟我说一声。」），绝不继续执行依赖该凭据的命令、shell、curl 或 api_request，也不要换别的方式索要密钥。`,
            resolvedAt: new Date().toISOString(),
          };
          const [updated] = await tx.unsafe<RequestRow[]>(
            "UPDATE chisabot_vault_requests SET status='cancelled', receipt=$2::text::jsonb, submission_id=$3 WHERE id=$1 AND status='pending' RETURNING *",
            [id, JSON.stringify(receipt), command.submissionId],
          );
          if (!updated) throw new Error("vault request CAS lost row lock");
          await insertWorkItemOnce(tx, id);
          return { kind: "done", row: updated, duplicate: false };
        }
        for (const field of fields) {
          await saveWithExecutor(
            tx,
            owner,
            {
              name: field.name,
              label: field.label,
              domains,
              value: values[field.name],
            },
            false,
          );
        }
        const labels = fields.map((f) => f.label);
        const names = fields.map((f) => f.name);
        const summary = `已加密保存 ${labels.join("、")}，正在继续原任务。`;
        const toolText =
          row.service === IMA_SERVICE
            ? `⟦vault:${id}⟧ 已加密保存 ima_client_id、ima_api_key 到保险箱。请继续完成用户刚才的 ima 任务：优先使用服务端 ima 窄工具（ima_import_knowledge 等）导入；不要用 shell/curl 手算 COS 签名，也不要在回复里复述密钥值。完成后用一句人话汇报存入了哪个知识库。`
            : `⟦vault:${id}⟧ 用户已把「${labels.join("、")}」加密存进保险箱（名字 ${names.join("、")}，可用于 ${domains.join("、")}）。请继续完成用户刚才的任务，用法：在 api_request 的网址 / 请求头 / 请求体里写 {{secret:${names[0]}}}；不要在回复里复述密钥值。`;
        const receipt = {
          intent: "save",
          submissionId: command.submissionId,
          outcome: "filled",
          labels,
          summary,
          toolText,
          resolvedAt: new Date().toISOString(),
        };
        const [updated] = await tx.unsafe<RequestRow[]>(
          "UPDATE chisabot_vault_requests SET status='filled', receipt=$2::text::jsonb, submission_id=$3 WHERE id=$1 AND status='pending' RETURNING *",
          [id, JSON.stringify(receipt), command.submissionId],
        );
        if (!updated) throw new Error("vault request CAS lost row lock");
        await insertWorkItemOnce(tx, id);
        return { kind: "done", row: updated, duplicate: false };
      });
    } catch (error) {
      if (
        error instanceof RedactedWritebackError ||
        error instanceof VaultError
      ) {
        return httpResult(
          400,
          "secret_looks_invalid",
          redactSecretValues(error.message) ||
            "密钥内容无效，请重新复制后再填。",
        );
      }
      if (error instanceof z.ZodError) {
        return httpResult(
          400,
          "secret_looks_invalid",
          "密钥字段格式不符合要求，请检查后再试。",
        );
      }
      throw error;
    }

    if (outcome.kind === "reply") return outcome.result;
    return {
      status: 200,
      body: {
        request: await toView(outcome.row),
        ...(outcome.duplicate ? { duplicate: true } : {}),
      },
    };
  }

  /** 发请求：替换占位、只发往绑定的域名、不跟随重定向、回来的内容抹掉密钥。 */
  async function request(
    owner: string,
    input: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: string;
    },
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const used = new Map<string, SecretRow>();
    const names = new Set<string>();
    const scan = (text: string) => {
      for (const match of text.matchAll(PLACEHOLDER)) {
        if (match[1]) names.add(match[1]);
      }
    };
    scan(input.url);
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      scan(k);
      scan(v);
    }
    if (input.body) scan(input.body);
    for (const name of names) {
      if (vaultReserved(name))
        throw new VaultError(
          "GitHub 令牌不能用在 api_request 里，请用 github_* 工具（写操作要用户确认）。",
        );
      const row = await byName(owner, name);
      if (!row)
        throw new VaultError(
          `保险箱里没有叫「${name}」的密钥。先用 vault_list 看看，或者用 vault_request_secret 请用户存一个。`,
        );
      used.set(name, row);
    }
    // 先按占位后的网址校验域名：密钥只能发往它绑定的域名。
    const target = new URL(input.url.replace(PLACEHOLDER, "x"));
    if (target.protocol !== "https:")
      throw new VaultError("带密钥的请求只能发 https。");
    for (const [name, row] of used)
      if (!domainAllowed(target.hostname, domainList(row.domains)))
        throw new VaultError(
          `密钥「${name}」只能发往 ${domainList(row.domains).join("、")}，不能发往 ${target.hostname}。如果确实要用在这个网站，请用户在 设置 → 密钥 里给它加上这个域名。`,
        );
    const values = new Map<string, string>();
    for (const [name, row] of used)
      values.set(name, await decryptSecret(options.encryptionKey, row.value));
    const fillIn = (text: string) =>
      text.replace(PLACEHOLDER, (_, name: string) => values.get(name) ?? "");
    const scrub = (s: string) => {
      let out = s;
      const representations = [...values.values()].flatMap((value) => [
        value,
        encodeURIComponent(value),
      ]);
      for (const value of [...new Set(representations)].sort(
        (a, b) => b.length - a.length,
      )) {
        if (value) out = out.split(value).join("••••");
      }
      return out;
    };
    try {
      const method = input.method.toUpperCase();
      const headerRecord: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.headers ?? {}))
        headerRecord[fillIn(k)] = fillIn(v);
      if (
        !Object.keys(headerRecord).some((k) => k.toLowerCase() === "user-agent")
      ) {
        headerRecord["user-agent"] =
          "ChisaBot/0.1 (+https://github.com/ChisaAlter/ChisaBot)";
      }
      const filledUrl = fillIn(input.url);
      const filledTarget = new URL(filledUrl);
      if (filledTarget.protocol !== "https:")
        throw new VaultError("带密钥的请求只能发 https。");
      for (const [name, row] of used) {
        if (!domainAllowed(filledTarget.hostname, domainList(row.domains))) {
          throw new VaultError(`替换后的网址不在密钥「${name}」允许的域名内。`);
        }
      }
      const abort = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000);
      abort.throwIfAborted();

      // 默认走 guardedFetch（DNS 钉死、不跟重定向）；测试注入 fetch 时仍用强 assert + 手动 redirect。
      if (!options.fetch) {
        let guarded: Awaited<ReturnType<typeof guardedFetch>>;
        try {
          guarded = await guardedFetch(filledUrl, {
            method,
            headers: headerRecord,
            ...(input.body && method !== "GET" && method !== "HEAD"
              ? { body: fillIn(input.body) }
              : {}),
            maxBytes: MAX_RESPONSE + 1,
            timeoutMs: 30_000,
            maxRedirects: 0,
            signal: abort,
          });
        } catch (error) {
          if (error instanceof BlockedUrlError)
            throw new VaultError(error.message);
          throw error;
        }
        if (used.size)
          await sql.unsafe(
            "UPDATE chisabot_vault_secrets SET last_used_at = now() WHERE owner_user_id = $1 AND name = ANY(string_to_array($2, ','))",
            [owner, [...used.keys()].join(",")],
          );
        const bodyText = new TextDecoder("utf-8", { fatal: false }).decode(
          guarded.body,
        );
        return {
          status: guarded.status,
          contentType: scrub(guarded.contentType),
          location: null,
          body: scrub(bodyText).slice(0, 20_000),
          truncated: guarded.truncated || bodyText.length > 20_000,
        };
      }

      const url = await assertPublicUrl(filledUrl);
      const headers = new Headers(headerRecord);
      const response = await doFetch(url, {
        method,
        headers,
        ...(input.body && method !== "GET" && method !== "HEAD"
          ? { body: fillIn(input.body) }
          : {}),
        redirect: "manual",
        signal: abort,
      });
      if (used.size)
        await sql.unsafe(
          "UPDATE chisabot_vault_secrets SET last_used_at = now() WHERE owner_user_id = $1 AND name = ANY(string_to_array($2, ','))",
          [owner, [...used.keys()].join(",")],
        );
      let text = "";
      const reader = response.body?.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE) {
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
      text = new TextDecoder("utf-8", { fatal: false }).decode(
        Buffer.concat(chunks),
      );
      const location = response.headers.get("location");
      return {
        status: response.status,
        contentType: scrub(response.headers.get("content-type") ?? ""),
        location: location ? scrub(location) : null,
        body: scrub(text).slice(0, 20_000),
        truncated: size > MAX_RESPONSE || text.length > 20_000,
      };
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      if (error instanceof Error)
        throw new VaultError(scrub(reasonWithoutStatement(error)));
      throw new VaultError("请求未能完成，请稍后重试。");
    }
  }

  function tools(
    owner: string,
    agentId: string,
    initiator?: AuditInitiator,
  ): GrantedTool[] {
    const tool = <T extends z.ZodType>(
      name: string,
      description: string,
      parameters: T,
      run: (
        input: z.infer<T>,
        signal?: AbortSignal,
        context?: { toolCallId?: string; signal?: AbortSignal },
      ) => Promise<string>,
      effect?: "read" | "write",
    ): GrantedTool => ({
      name,
      ref: `vault/${name}`,
      ...(effect ? { effect } : {}),
      description,
      parameters,
      async execute(args, context) {
        const signal = context?.signal ?? currentToolAbort();
        if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
        const parsed = parameters.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} ${name} 参数不对：${parsed.error.issues[0]?.message ?? ""}`;
        try {
          const result = await run(parsed.data, signal, context);
          return signal?.aborted
            ? `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`
            : result;
        } catch (error) {
          if (error instanceof HeadlessToolSuspension) throw error;
          if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
          if (error instanceof VaultError)
            return `${REFUSAL_MARKER} ${error.message}`;
          if (error instanceof RedactedWritebackError)
            return `${REFUSAL_MARKER} ${error.message}`;
          if (error instanceof z.ZodError)
            return `${REFUSAL_MARKER} ${error.issues[0]?.message ?? "参数不对。"}`;
          if (error instanceof Error && /网址|内网|http/.test(error.message))
            return `${REFUSAL_MARKER} ${error.message}`;
          throw error;
        }
      },
    });
    return [
      tool(
        "vault_list",
        "列出用户保险箱里的密钥（名字、用途、能用的域名；看不到值）。",
        z.strictObject({}),
        async () => {
          const rows = await list(owner);
          return rows.length
            ? rows
                .map(
                  (r) =>
                    `- ${r.name}：${r.label}（可用于 ${r.domains.join("、")}${r.hint ? `，末四位 ${r.hint}` : ""}）`,
                )
                .join("\n")
            : "保险箱是空的。";
        },
        "read",
      ),
      tool(
        "vault_request_secret",
        `【安全凭据唯一入口】${VAULT_REQUEST_RULES} 参数 service='ima' 时后端强制展开固定双字段（ima Client ID / ima API Key，忽略自编 label）并挂起本回合，业务标题「${IMA_BUSINESS_TITLE}」；普通单密钥传 name、label、domains（不传 service 默认 generic）。值直接 AES-GCM 加密入保险箱，你永远看不到值。登录网站用 computer_request_sign_in，不用这个。`,
        z.strictObject({
          service: z
            .string()
            .max(40)
            .optional()
            .describe('服务预设标识；ima 知识库传 "ima"，其它通用服务不传'),
          name: z
            .string()
            .max(40)
            .optional()
            .describe(
              "generic 凭据在保险箱里的名字（小写字母数字下划线连字符，如 openai_key）；service='ima' 时可省略",
            ),
          label: z
            .string()
            .min(1)
            .max(60)
            .optional()
            .describe(
              "generic 给用户看的字段名字（service='ima' 时由后端固定标签，忽略此字段）",
            ),
          purpose: z
            .string()
            .max(200)
            .optional()
            .describe("一句话说明拿来做什么（不含密钥值）"),
          domains: z
            .array(z.string())
            .max(5)
            .optional()
            .describe(
              'generic 密钥允许发往的域名（如 ["api.openai.com"]）；service="ima" 固定为 ima.qq.com',
            ),
        }),
        async (input, _signal, context) => {
          if (!interactive(initiator))
            return `${REFUSAL_MARKER} 这一轮不是在网页聊天里，弹不出安全输入视图。请用户在网页聊天里再让你请求一次，或去 设置 → 密钥 手工添加。`;
          let genericName = input.name ?? "";
          let genericDomains = input.domains ?? [];
          if (input.service !== IMA_SERVICE) {
            if (!input.name?.trim())
              return `${REFUSAL_MARKER} 请提供密钥名字 name（ima 知识库请传 service: "ima"）。`;
            genericName = nameSchema.parse(input.name);
            if (vaultReserved(genericName))
              return `${REFUSAL_MARKER} 要用 GitHub 请优先调用 github_connect 在对话里推出连接卡片，或在回复末尾附独立一行的链接卡 [连接 GitHub](/settings/connected-accounts/github)；不要用保险箱要 GitHub 令牌。`;
            if (genericDomains.length === 0)
              return `${REFUSAL_MARKER} 请用 domains 参数写明这个密钥能发往的域名（如 ["api.openai.com"]）。`;
            genericDomains = domainsSchema.parse(genericDomains);
          }
          const preset = buildRequestPreset({
            service: input.service,
            name: genericName || IMA_SERVICE,
            label: input.label,
            purpose: input.purpose,
            domains: genericDomains,
          });
          const continuation = currentApprovalContext();
          const toolCallId =
            continuation?.toolCallId ?? context?.toolCallId ?? undefined;
          const callKey = toolCallId
            ? computeToolCallKey(
                continuation?.messages ?? [],
                toolCallId,
                continuation?.args,
              )
            : null;
          const id = `vr_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
          const inserted = await sql.unsafe<RequestRow[]>(
            `INSERT INTO chisabot_vault_requests
              (id, owner_user_id, agent_id, name, label, purpose, domains, status, service, fields, call_key, thread_id, run_id, continuation)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending',$8,$9::text::jsonb,$10,$11,$12,$13::text::jsonb)
             ON CONFLICT (call_key) WHERE call_key IS NOT NULL DO NOTHING RETURNING *`,
            [
              id,
              owner,
              agentId,
              preset.name,
              preset.label,
              preset.purpose,
              JSON.stringify(preset.domains),
              preset.service,
              JSON.stringify(preset.fields),
              callKey,
              continuation?.threadId ?? null,
              continuation?.runId ?? null,
              continuation ? JSON.stringify(continuation) : null,
            ],
          );
          let row = inserted[0];
          if (!row && callKey) {
            row = (
              await sql.unsafe<RequestRow[]>(
                "SELECT * FROM chisabot_vault_requests WHERE owner_user_id=$1 AND call_key=$2",
                [owner, callKey],
              )
            )[0];
          }
          if (!row || row.owner_user_id !== owner) {
            return `${REFUSAL_MARKER} 凭据请求行未能唯一落库，请稍后用 vault_request_secret 重试一次。`;
          }
          if (
            row.thread_id !== null &&
            continuation?.threadId !== undefined &&
            row.thread_id !== continuation.threadId
          ) {
            return `${REFUSAL_MARKER} 模型生成了重复的工具行标识（${callKey}）对应到其它会话的凭据请求，请换一个 name 后重新调用 vault_request_secret。`;
          }
          if (row.status !== "pending") {
            return `⟦vault:${row.id}⟧ 这次凭据请求已经处于终态（${row.status}），不会重复创建或保存。请根据原任务上下文继续或向用户说明。`;
          }
          throw new HeadlessToolSuspension("等待你填写凭据。", {
            kind: "vault_request",
            requestId: row.id,
            service: preset.service,
            businessTitle: preset.businessTitle,
            summary: `等待填写凭据：${preset.businessTitle}`,
            continuation,
          });
        },
      ),
      tool(
        "api_request",
        "调用需要密钥的 HTTP 接口（https）。在网址、请求头或请求体里用 {{secret:名字}} 引用保险箱里的密钥，服务器替换后发出，回来的内容里密钥会被抹掉。密钥只能发往它绑定的域名；不跟随重定向。不需要密钥的公开网页用 web_fetch。",
        z.strictObject({
          method: z
            .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
            .default("GET"),
          url: z.string().max(2000),
          headers: z
            .record(z.string().max(100), z.string().max(4000))
            .optional(),
          body: z.string().max(100_000).optional(),
        }),
        async (input, signal) => {
          const result = await request(owner, input, signal);
          return `状态：${result.status}${result.contentType ? `\n类型：${result.contentType}` : ""}${result.location ? `\n重定向到：${result.location}（没有跟随）` : ""}${result.truncated ? "\n（内容过长，已截断）" : ""}\n${markUntrusted(result.body || "（空）", input.url.replace(PLACEHOLDER, "{{secret}}"))}`;
        },
      ),
    ];
  }

  function routes(requireUser: MiddlewareHandler<{ Variables: AppVariables }>) {
    const app = new Hono<{ Variables: AppVariables }>();
    const bodyLimitErrorJson = () =>
      jsonResponse(
        { error: "提交内容超过大小限制，请精简后重试。", code: "invalid_body" },
        400,
      );
    app.use(
      "*",
      requireUser,
      bodyLimit({ maxSize: 32_768, onError: bodyLimitErrorJson }),
    );
    app.onError((error, c) => {
      if (error instanceof HTTPException) return error.getResponse();
      if (error instanceof VaultError)
        return c.json(
          { error: error.message, code: "secret_looks_invalid" },
          400,
        );
      if (error instanceof RedactedWritebackError)
        return c.json(
          { error: error.message, code: "secret_looks_invalid" },
          400,
        );
      if (error instanceof z.ZodError)
        return c.json({ error: "参数格式不正确。", code: "invalid_body" }, 400);
      if (error instanceof SyntaxError)
        return c.json(
          { error: "请求体不是合法 JSON。", code: "invalid_body" },
          400,
        );
      if (error instanceof Error && error.name === "BodyLimitError")
        return c.json(
          { error: "提交内容超过大小限制。", code: "invalid_body" },
          400,
        );
      logger.error(
        JSON.stringify({
          type: "vault-error",
          error: error.name,
          route: c.req.path,
        }),
      );
      return c.json({ error: "保险箱暂时不可用，请重试。" }, 503);
    });
    const input = z.strictObject({
      name: z.string(),
      label: z.string(),
      domains: z.array(z.string()),
      value: z.string().max(8000).nullable().optional(),
    });
    app.get("/", async (c) => c.json({ secrets: await list(c.var.actor.id) }));
    app.post("/", async (c) =>
      c.json(
        { secret: await save(c.var.actor.id, input.parse(await c.req.json())) },
        201,
      ),
    );
    app.delete("/:id", async (c) =>
      (await remove(c.var.actor.id, c.req.param("id")))
        ? c.body(null, 204)
        : c.json({ error: "找不到这个密钥。" }, 404),
    );
    // 按平台 callKey 精确查本人请求：必须注册在 /requests/:id 之前避免路由冲突。
    app.get("/requests/lookup", async (c) => {
      const callKey = (c.req.query("callKey") ?? "").trim();
      if (!callKey || callKey.length > 200) {
        return jsonResponse(
          { error: "缺少有效的 callKey。", code: "request_not_found" },
          404,
        );
      }
      const view = await lookupByCallKey(c.var.actor.id, callKey);
      return view
        ? jsonResponse({ request: view }, 200)
        : jsonResponse(
            { error: "请求尚未创建或不存在", code: "request_not_found" },
            404,
          );
    });
    // 临时跨 PR 兼容桥（旧前端按 name 轮询）：G0 前端合并后由清理 PR 删除。
    app.get("/requests", async (c) => {
      const name = c.req.query("name") ?? "";
      const rows = await sql.unsafe<RequestRow[]>(
        "SELECT * FROM chisabot_vault_requests WHERE owner_user_id = $1 AND name = $2 ORDER BY created_at DESC LIMIT 1",
        [c.var.actor.id, name.toLowerCase()],
      );
      const view = rows[0]
        ? await getFreshView(c.var.actor.id, rows[0].id)
        : null;
      return jsonResponse({ request: view }, 200);
    });
    app.get("/requests/:id", async (c) => {
      const view = await getFreshView(c.var.actor.id, c.req.param("id"));
      return view
        ? jsonResponse({ request: view }, 200)
        : jsonResponse(
            { error: "找不到这个请求。", code: "request_not_found" },
            404,
          );
    });
    app.post(
      "/requests/:id/fill",
      bodyLimit({
        maxSize: 16_384,
        onError: () =>
          jsonResponse(
            {
              error: "提交内容超过 16KB 限制，请精简后重试。",
              code: "invalid_body",
            },
            400,
          ),
      }),
      async (c) => {
        const raw: unknown = await c.req.json().catch(() => null);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return jsonResponse(
            { error: "请求体不是合法 JSON 对象。", code: "invalid_body" },
            400,
          );
        }
        const record = raw as Record<string, unknown>;
        const id = c.req.param("id");
        const owner = c.var.actor.id;
        // 临时跨 PR 桥，G0 前端合并后清理 PR 删除：旧 { value } 归一化为同一 resolveRequest 命令。
        if (!("submissionId" in record) && "value" in record) {
          const legacy = z
            .strictObject({
              value: z.string().min(1).max(8000),
              label: z.string().max(60).optional(),
              domains: z.array(z.string()).optional(),
            })
            .safeParse(record);
          if (!legacy.success) {
            return jsonResponse(
              { error: "请填写密钥值后再保存。", code: "invalid_body" },
              400,
            );
          }
          const row = await requestById(owner, id);
          if (!row) {
            return jsonResponse(
              { error: "找不到这个请求。", code: "request_not_found" },
              404,
            );
          }
          const fields = parseFieldsMeta(row.fields, {
            name: row.name,
            label: row.label,
          });
          const targetField = fields[0] ?? { name: row.name, label: row.label };
          if (row.service === IMA_SERVICE || fields.length > 1) {
            return jsonResponse(
              {
                error:
                  "这个请求需要一次填齐所有字段，请刷新页面后在新卡片填写。",
                code: "invalid_body",
              },
              400,
            );
          }
          const submissionId = `legacy-${createHash("sha256")
            .update(`${id}:${legacy.data.value}`)
            .digest("hex")
            .slice(0, 32)}`;
          const result = await resolveRequest(owner, id, {
            intent: "save",
            submissionId,
            values: { [targetField.name]: legacy.data.value },
          });
          if (result.status === 200) {
            const savedRow = await byName(owner, targetField.name);
            return jsonResponse(
              {
                ...result.body,
                ...(savedRow ? { secret: secretView(savedRow) } : {}),
              },
              200,
            );
          }
          return jsonResponse(result.body, result.status);
        }
        const result = await resolveRequest(owner, id, record);
        return jsonResponse(result.body, result.status);
      },
    );
    // 临时跨 PR 桥，G0 前端合并后清理 PR 删除：旧 /cancel 薄转发到同一 resolveRequest。
    app.post("/requests/:id/cancel", async (c) => {
      const id = c.req.param("id");
      const result = await resolveRequest(c.var.actor.id, id, {
        intent: "cancel",
        submissionId: `legacy-cancel-${id}`.slice(0, 80),
      });
      const code = (result.body as { code?: string }).code;
      if (result.status === 200 || code === "already_cancelled") {
        const view = await getFreshView(c.var.actor.id, id);
        return jsonResponse(
          { ok: true, ...(view ? { request: view } : {}) },
          200,
        );
      }
      return jsonResponse(result.body, result.status);
    });
    return app;
  }

  /** 只给服务器内部（GitHub 连接）用：存 / 取 / 删保留名字的密钥。值不离开服务器。 */
  const internal = {
    save: (
      owner: string,
      input: { name: string; label: string; domains: string[]; value: string },
    ) => save(owner, input, true),
    async reveal(owner: string, name: string) {
      const row = await byName(owner, name);
      if (!row) return null;
      await sql.unsafe(
        "UPDATE chisabot_vault_secrets SET last_used_at = now() WHERE id = $1",
        [row.id],
      );
      return {
        value: await decryptSecret(options.encryptionKey, row.value),
        hint: row.hint,
        domains: domainList(row.domains),
      };
    },
    async remove(owner: string, name: string) {
      await sql.unsafe(
        "DELETE FROM chisabot_vault_secrets WHERE owner_user_id = $1 AND name = $2",
        [owner, name],
      );
    },
  };

  return {
    ensure,
    list,
    save,
    remove,
    resolveRequest,
    cancelForRun: (threadId: string, runId?: string) =>
      cancelVaultForRun(database, threadId, runId),
    expireIfStale,
    getFreshView,
    lookupByCallKey,
    request,
    tools,
    routes,
    requestById,
    internal,
  };
}
export type Vault = ReturnType<typeof createVault>;
