import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { createDatabase, type Database } from "../src/db/client";
import { createVault, type Vault } from "../src/vault/service";
import {
  type IsolatedPg,
  provisionIsolatedPg,
  requireTool,
  TEST_ENCRYPTION_KEY,
} from "./vault-test-harness";

const KEY_1 = `ima_test_canary_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const KEY_2 = `ima_test_canary_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 12)}`;

let pg: IsolatedPg;
let db: Database;
let vault: Vault;
let http: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const DEFAULT_OWNER = "vault-pg-owner-main";

const requireTestUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  c,
  next,
) => {
  const id = c.req.header("x-test-user-id") || DEFAULT_OWNER;
  c.set("actor", {
    id,
    email: `${id}@vault-test.invalid`,
    role: "admin",
  });
  await next();
};

async function ensureThread(id: string, owner: string, agentId: string) {
  await db.$client.unsafe(
    "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
    [id, owner, agentId],
  );
}

async function createPendingToolRow(
  owner: string,
  input: Record<string, unknown>,
  options: {
    threadId?: string;
    runId?: string;
    toolCallId?: string;
  } = {},
) {
  const threadId = options.threadId ?? `thread-${randomUUID().slice(0, 8)}`;
  const runId = options.runId ?? `run-${randomUUID().slice(0, 8)}`;
  const toolCallId =
    options.toolCallId ?? `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  await ensureThread(threadId, owner, "bot-vault-pg");
  const messages: ApprovalContinuation["messages"] = [];
  messages.push({
    id: `m-cur-${randomUUID().slice(0, 8)}`,
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: toolCallId,
        type: "function",
        function: {
          name: "vault_request_secret",
          arguments: JSON.stringify(input),
        },
      },
    ],
  } as ApprovalContinuation["messages"][number]);
  const continuation: ApprovalContinuation = {
    runId,
    threadId,
    toolCallId,
    toolName: "vault_request_secret",
    args: input,
    messages,
    state: {},
    context: [],
    forwardedProps: {},
    initiator: {
      kind: "person",
      surface: "web",
    } as ApprovalContinuation["initiator"],
  };
  const tools = vault.tools(owner, "bot-vault-pg", {
    kind: "person",
    surface: "web",
  } as ApprovalContinuation["initiator"]);
  const tool = requireTool(tools, "vault_request_secret");
  let suspension: HeadlessToolSuspension | null = null;
  let returned: string | undefined;
  try {
    returned = (await withApprovalContext(continuation, () =>
      tool.execute(input, { signal: new AbortController().signal }),
    )) as string;
  } catch (error) {
    if (error instanceof HeadlessToolSuspension) suspension = error;
    else throw error;
  }
  if (!suspension) {
    throw new Error(`Expected HeadlessToolSuspension, got return: ${returned}`);
  }
  const requestId = String(suspension.waiting.requestId);
  return {
    requestId,
    callKey: toolCallId,
    threadId,
    runId,
    toolCallId,
    continuation,
    suspension,
  };
}

async function fillHttp(owner: string, requestId: string, body: unknown) {
  const res = await fetch(
    `${baseUrl}/api/vault/requests/${encodeURIComponent(requestId)}/fill`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user-id": owner },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  );
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { rawText: text };
  }
  return { status: res.status, body: json };
}

async function countWorkItems(requestId: string): Promise<number> {
  const [row] = await db.$client.unsafe<{ n: string }[]>(
    "SELECT count(*)::text AS n FROM work_items WHERE kind='vault.request-resolved' AND key=$1",
    [requestId],
  );
  return Number(row?.n ?? "0");
}

async function secretsCountForOwner(owner: string): Promise<number> {
  const [row] = await db.$client.unsafe<{ n: string }[]>(
    "SELECT count(*)::text AS n FROM chisabot_vault_secrets WHERE owner_user_id=$1",
    [owner],
  );
  return Number(row?.n ?? "0");
}

async function countOwnerSecrets(owner: string): Promise<number> {
  const [row] = await db.$client.unsafe<{ n: string }[]>(
    "SELECT count(*)::text AS n FROM chisabot_vault_secrets WHERE owner_user_id=$1",
    [owner],
  );
  return Number(row?.n ?? "0");
}

async function statusOf(requestId: string): Promise<string> {
  const [row] = await db.$client.unsafe<{ status: string }[]>(
    "SELECT status FROM chisabot_vault_requests WHERE id=$1",
    [requestId],
  );
  return row?.status ?? "missing";
}

beforeAll(async () => {
  pg = await provisionIsolatedPg("caspg");
  db = createDatabase(pg.url, { max: 32, lockTimeoutMs: 15_000 });
  vault = createVault(db, { encryptionKey: TEST_ENCRYPTION_KEY });
  await vault.ensure();

  const app = new Hono<{ Variables: AppVariables }>();
  app.route("/api/vault", vault.routes(requireTestUser));
  http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch: app.fetch,
  });
  baseUrl = `http://127.0.0.1:${http.port}`;
}, 300_000);

afterAll(async () => {
  try {
    http?.stop(true);
  } finally {
    await (db?.$client as unknown as { end?: () => Promise<void> })?.end?.();
    await pg?.cleanup();
  }
});

describe("vault PG16 migration, ensure idempotency and request view contract", () => {
  test("非空旧表升级 ensure()：存量 pending 一次性作废且不唤醒，重跑不误伤新版 pending", async () => {
    await db.$client.unsafe("DROP TABLE IF EXISTS chisabot_vault_requests");
    await db.$client.unsafe(`
      CREATE TABLE chisabot_vault_requests (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        agent_id text NOT NULL,
        name text NOT NULL,
        label text NOT NULL,
        purpose text,
        domains jsonb NOT NULL DEFAULT '[]'::jsonb,
        status text NOT NULL DEFAULT 'pending',
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await db.$client.unsafe(
      `INSERT INTO chisabot_vault_requests (id, owner_user_id, agent_id, name, label, domains, status)
       VALUES
         ('vr_legacy_pending_1', $1, 'bot1', 'ima_api_key', 'ima API Key', '["ima.qq.com"]'::jsonb, 'pending'),
         ('vr_legacy_pending_2', $1, 'bot1', 'openai_key', 'OpenAI Key', '["api.openai.com"]'::jsonb, 'pending'),
         ('vr_legacy_filled_1', $1, 'bot1', 'old_filled', '已存旧钥匙', '["api.openai.com"]'::jsonb, 'filled')`,
      [DEFAULT_OWNER],
    );
    await vault.ensure();
    const legacyRows = await db.$client.unsafe<
      { id: string; status: string; receipt: unknown }[]
    >(
      "SELECT id, status, receipt FROM chisabot_vault_requests WHERE id IN ('vr_legacy_pending_1','vr_legacy_pending_2','vr_legacy_filled_1')",
    );
    const byId = new Map(legacyRows.map((r) => [r.id, r]));
    const row1 = byId.get("vr_legacy_pending_1");
    const row2 = byId.get("vr_legacy_pending_2");
    const row3 = byId.get("vr_legacy_filled_1");
    expect(row1?.status).toBe("cancelled");
    expect(row2?.status).toBe("cancelled");
    expect(row3?.status).toBe("filled");
    const r1 =
      typeof row1?.receipt === "string"
        ? JSON.parse(row1.receipt)
        : row1?.receipt;
    expect(r1.outcome).toBe("invalidated");
    expect(r1.summary).toBe("这次请求已随版本更新失效，未保存凭据");
    expect(await countWorkItems("vr_legacy_pending_1")).toBe(0);
    expect(await countWorkItems("vr_legacy_pending_2")).toBe(0);

    const p = await createPendingToolRow(DEFAULT_OWNER, {
      service: "ima",
      name: "wrong_name",
      label: "模型自编的 label 不应生效",
      domains: ["evil.example"],
    });
    await Promise.all([vault.ensure(), vault.ensure(), vault.ensure()]);
    expect(await statusOf(p.requestId)).toBe("pending");
    await vault.ensure();
    expect(await statusOf(p.requestId)).toBe("pending");
  });

  test("ima 预设强制字段与业务标题、callKey 精确对齐与 lookup 路由顺序、跨 owner 隔离", async () => {
    const owner = "owner-ima-preset";
    const rawId = `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const p = await createPendingToolRow(
      owner,
      {
        service: "ima",
        name: "nope",
        label: "错标签",
        domains: ["bad.example"],
      },
      { toolCallId: rawId },
    );
    expect(p.suspension.waiting.kind).toBe("vault_request");
    expect(p.suspension.waiting.businessTitle).toBe("配置 ima 知识库访问");
    expect(p.callKey).toBe(rawId);
    expect(p.requestId).toMatch(/^vr_[0-9a-f]{20}$/);

    const lookup = await fetch(
      `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(p.callKey)}`,
      { headers: { "x-test-user-id": owner } },
    );
    expect(lookup.status).toBe(200);
    const body = (await lookup.json()) as { request: Record<string, unknown> };
    expect(body.request.id).toBe(p.requestId);
    expect(body.request.service).toBe("ima");
    expect(body.request.label).toBe("配置 ima 知识库访问");
    expect(body.request.domains).toEqual(["ima.qq.com"]);
    expect(body.request.fields).toEqual([
      { name: "ima_client_id", label: "ima Client ID" },
      { name: "ima_api_key", label: "ima API Key" },
    ]);
    expect(body.request.status).toBe("pending");
    expect(body.request.outcome).toBeNull();
    expect(body.request).not.toHaveProperty("toolText");
    expect(body.request).not.toHaveProperty("continuation");
    expect(JSON.stringify(body)).not.toContain("toolText");

    const byId = await fetch(`${baseUrl}/api/vault/requests/${p.requestId}`, {
      headers: { "x-test-user-id": owner },
    });
    expect(byId.status).toBe(200);
    const byIdBody = (await byId.json()) as {
      request: Record<string, unknown>;
    };
    expect(byIdBody.request.id).toBe(p.requestId);

    const crossLookup = await fetch(
      `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(p.callKey)}`,
      { headers: { "x-test-user-id": "other-user" } },
    );
    expect(crossLookup.status).toBe(404);
    expect(((await crossLookup.json()) as { code: string }).code).toBe(
      "request_not_found",
    );

    const crossGet = await fetch(
      `${baseUrl}/api/vault/requests/${p.requestId}`,
      {
        headers: { "x-test-user-id": "other-user" },
      },
    );
    expect(crossGet.status).toBe(404);
    expect(((await crossGet.json()) as { code: string }).code).toBe(
      "request_not_found",
    );

    const missingLookup = await fetch(
      `${baseUrl}/api/vault/requests/lookup?callKey=nonexistent_key_xyz`,
      { headers: { "x-test-user-id": owner } },
    );
    expect(missingLookup.status).toBe(404);
    const missingBody = (await missingLookup.json()) as {
      error: string;
      code: string;
    };
    expect(missingBody.error).toBe("请求尚未创建或不存在");
    expect(missingBody.code).toBe("request_not_found");
  });

  test("跨两个不同 owner 持有完全相同的 call_key='call_0'：唯一约束允许共存且 lookup 只回各自 actor 的行", async () => {
    const ownerA = "owner-dup-ck-a";
    const ownerB = "owner-dup-ck-b";
    const pa = await createPendingToolRow(
      ownerA,
      { service: "ima" },
      { toolCallId: "call_0" },
    );
    const pb = await createPendingToolRow(
      ownerB,
      { service: "ima" },
      { toolCallId: "call_0" },
    );
    expect(pa.callKey).toBe("call_0");
    expect(pb.callKey).toBe("call_0");
    expect(pa.requestId).not.toBe(pb.requestId);
    expect(pa.threadId).not.toBe(pb.threadId);

    const la = await fetch(
      `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent("call_0")}`,
      { headers: { "x-test-user-id": ownerA } },
    );
    const lb = await fetch(
      `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent("call_0")}`,
      { headers: { "x-test-user-id": ownerB } },
    );
    expect(la.status).toBe(200);
    expect(lb.status).toBe(200);
    expect(((await la.json()) as { request: { id: string } }).request.id).toBe(
      pa.requestId,
    );
    expect(((await lb.json()) as { request: { id: string } }).request.id).toBe(
      pb.requestId,
    );

    // 同一 run 内同一 call_key 的重复 pending 调用幂等复用自身 pending 行；不同 run（不同工具调用）则新建独立 pending。
    const paRetry = await createPendingToolRow(
      ownerA,
      { service: "ima" },
      { threadId: pa.threadId, runId: pa.runId, toolCallId: "call_0" },
    );
    expect(paRetry.requestId).toBe(pa.requestId);

    const pc = await createPendingToolRow(
      "owner-dup-ck-c",
      { service: "ima" },
      { toolCallId: "call_0" },
    );
    expect(pc.requestId).not.toBe(pa.requestId);
    expect(pc.callKey).toBe("call_0");
  });

  test("generic 单字段走同一模板逻辑与字段元数据", async () => {
    const owner = "owner-generic-one";
    const rawId = `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const p = await createPendingToolRow(
      owner,
      {
        name: "openai_key",
        label: "OpenAI 密钥",
        purpose: "调用 OpenAI",
        domains: ["api.openai.com"],
      },
      { toolCallId: rawId },
    );
    expect(p.callKey).toBe(rawId);
    const view = await vault.getFreshView(owner, p.requestId);
    expect(view?.service).toBe("generic");
    expect(view?.fields).toEqual([
      { name: "openai_key", label: "OpenAI 密钥" },
    ]);
  });
});

describe("fill 输入校验矩阵（不发 CAS、不写库、不唤醒）", () => {
  test("缺字段、多字段、空值、超长、非法 body、strict 多余键、cancel 带 values、跨 owner 全部 fail-closed", async () => {
    const owner = "owner-validation";
    const cases: Array<{
      body: unknown;
      expectedStatus: number;
      expectedCode: string;
    }> = [
      {
        body: {
          submissionId: "sub-12345678",
          values: { ima_client_id: KEY_1 },
        },
        expectedStatus: 400,
        expectedCode: "missing_fields",
      },
      {
        body: {
          submissionId: "sub-12345679",
          values: { ima_client_id: KEY_1, ima_api_key: KEY_2, extra: "x" },
        },
        expectedStatus: 400,
        expectedCode: "unexpected_fields",
      },
      {
        body: {
          submissionId: "sub-12345680",
          values: { ima_client_id: "   ", ima_api_key: KEY_2 },
        },
        expectedStatus: 400,
        expectedCode: "empty_value",
      },
      {
        body: {
          submissionId: "sub-12345681",
          values: { ima_client_id: KEY_1, ima_api_key: "x".repeat(8001) },
        },
        expectedStatus: 400,
        expectedCode: "invalid_body",
      },
      {
        body: {
          submissionId: "short",
          values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
        },
        expectedStatus: 400,
        expectedCode: "invalid_body",
      },
      {
        body: {
          intent: "cancel",
          submissionId: "sub-12345682",
          values: { ima_client_id: KEY_1 },
        },
        expectedStatus: 400,
        expectedCode: "unexpected_fields",
      },
      {
        body: { intent: "cancel", submissionId: "sub-12345683", bogus: 1 },
        expectedStatus: 400,
        expectedCode: "invalid_body",
      },
      {
        body: { submissionId: 123456789, values: {} },
        expectedStatus: 400,
        expectedCode: "invalid_body",
      },
    ];
    for (const tc of cases) {
      const p = await createPendingToolRow(owner, { service: "ima" });
      const res = await fillHttp(owner, p.requestId, tc.body);
      expect(res.status).toBe(tc.expectedStatus);
      expect(res.body.code).toBe(tc.expectedCode);
      expect(String(res.body.error).length).toBeGreaterThan(0);
      expect(JSON.stringify(res.body)).not.toContain(KEY_1);
      expect(await statusOf(p.requestId)).toBe("pending");
      expect(await countWorkItems(p.requestId)).toBe(0);
      expect(await secretsCountForOwner(owner)).toBe(0);
    }
    const fresh = await createPendingToolRow(owner, { service: "ima" });
    const bigBody = JSON.stringify({
      submissionId: "sub-big-body-123",
      values: { ima_client_id: "a".repeat(17_000), ima_api_key: KEY_2 },
    });
    const bigRes = await fetch(
      `${baseUrl}/api/vault/requests/${fresh.requestId}/fill`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user-id": owner,
        },
        body: bigBody,
      },
    );
    expect(bigRes.status).toBe(400);
    expect(await statusOf(fresh.requestId)).toBe("pending");

    const crossOwnerFill = await fillHttp("attacker-owner", fresh.requestId, {
      submissionId: "sub-cross-owner-1",
      values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
    });
    expect(crossOwnerFill.status).toBe(404);
    expect(crossOwnerFill.body.code).toBe("request_not_found");
    expect(await secretsCountForOwner("attacker-owner")).toBe(0);
  });
});

function freshOwner(i: number) {
  return `owner-race-${i}-${randomUUID().slice(0, 8)}`;
}

describe("真实 HTTP 并发竞态与幂等状态机", () => {
  test("取消与保存并发对撞 60 轮：取消成功 0 密钥落库且永不回 filled，恰好一胜一 409", async () => {
    let cancelWins = 0;
    let saveWins = 0;
    for (let round = 0; round < 60; round++) {
      const owner = freshOwner(round);
      const p = await createPendingToolRow(owner, { service: "ima" });
      const savePromise = fillHttp(owner, p.requestId, {
        intent: "save",
        submissionId: `save-sub-${randomUUID()}`,
        values: {
          ima_client_id: `save_cid_${randomUUID().replace(/-/g, "")}`,
          ima_api_key: `save_key_${randomUUID().replace(/-/g, "")}`,
        },
      });
      const cancelPromise = fillHttp(owner, p.requestId, {
        intent: "cancel",
        submissionId: `cancel-sub-${randomUUID()}`,
      });
      const [saveRes, cancelRes] = await Promise.all([
        savePromise,
        cancelPromise,
      ]);

      if (cancelRes.status === 200) {
        cancelWins += 1;
        expect(saveRes.status).toBe(409);
        expect(saveRes.body.code).toBe("already_cancelled");
        expect(await statusOf(p.requestId)).toBe("cancelled");
        expect(await secretsCountForOwner(owner)).toBe(0);
        // 迟到与再次并发提交都不能把 cancelled 改回 filled
        const late = await fillHttp(owner, p.requestId, {
          intent: "save",
          submissionId: `late-sub-${randomUUID()}`,
          values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
        });
        expect(late.status).toBe(409);
        expect(late.body.code).toBe("already_cancelled");
        expect(await statusOf(p.requestId)).toBe("cancelled");
        expect(await secretsCountForOwner(owner)).toBe(0);
      } else {
        expect(saveRes.status).toBe(200);
        expect(cancelRes.status).toBe(409);
        expect(["conflict_filled", "already_cancelled"]).toContain(
          String(cancelRes.body.code),
        );
        saveWins += 1;
        expect(await statusOf(p.requestId)).toBe("filled");
        expect(await secretsCountForOwner(owner)).toBe(2);
      }
      expect(await countWorkItems(p.requestId)).toBe(1);
    }
    expect(cancelWins + saveWins).toBe(60);
    expect(cancelWins).toBeGreaterThan(0);
    expect(saveWins).toBeGreaterThan(0);
  }, 240_000);

  test("不同 submissionId 并发双提交恰 1 个 200、其余 409 且不覆盖先写密钥", async () => {
    const owner = "owner-concurrent-distinct-sub";
    const p = await createPendingToolRow(owner, { service: "ima" });
    const values = Array.from({ length: 12 }, (_, i) => ({
      submissionId: `distinct-sub-${i}-${randomUUID()}`,
      values: {
        ima_client_id: `client_${i}_${randomUUID().replace(/-/g, "")}`,
        ima_api_key: `apikey_${i}_${randomUUID().replace(/-/g, "")}`,
      },
    }));
    const results = await Promise.all(
      values.map((v) => fillHttp(owner, p.requestId, { intent: "save", ...v })),
    );
    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(11);
    for (const l of losers) expect(l.body.code).toBe("conflict_filled");

    const winnerFirst = winners[0];
    if (!winnerFirst) throw new Error("missing winner");
    const winnerBody = winnerFirst.body as { request: { summary: string } };
    expect(winnerBody.request.summary).not.toContain(
      values[0]?.values.ima_api_key,
    );
    const revealedKey = await vault.internal.reveal(owner, "ima_api_key");
    const winnerIdx = values.findIndex(
      (v) => v.values.ima_api_key === revealedKey?.value,
    );
    expect(winnerIdx).toBeGreaterThanOrEqual(0);
    // 找到实际赢家的 HTTP 结果与值一致
    const winnerSub = results.indexOf(winnerFirst);
    expect(
      Boolean(revealedKey) &&
        values[winnerSub]?.values.ima_api_key === revealedKey?.value,
    ).toBe(true);
    expect(winnerSub).toBe(winnerIdx);
    expect(await countWorkItems(p.requestId)).toBe(1);
  });

  test("相同 submissionId 并发重放 20 次：全部 200、19 次 duplicate、密钥只写一次、work_items 一条", async () => {
    const owner = "owner-idempotent-20";
    const p = await createPendingToolRow(owner, { service: "ima" });
    const subId = `idem-sub-${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        fillHttp(owner, p.requestId, {
          intent: "save",
          submissionId: subId,
          values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
        }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const duplicates = results.filter((r) => r.body.duplicate === true);
    expect(duplicates).toHaveLength(19);
    expect(results.filter((r) => r.body.duplicate !== true)).toHaveLength(1);

    // 再顺序重放 5 次仍幂等且不插 work_items
    for (let i = 0; i < 5; i++) {
      const again = await fillHttp(owner, p.requestId, {
        intent: "save",
        submissionId: subId,
        values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
      });
      expect(again.status).toBe(200);
      expect(again.body.duplicate).toBe(true);
    }
    expect(await countWorkItems(p.requestId)).toBe(1);
    const [row] = await db.$client.unsafe<{ n: string }[]>(
      "SELECT count(*)::text AS n FROM chisabot_vault_secrets WHERE owner_user_id=$1",
      [owner],
    );
    expect(Number(row?.n)).toBe(2);
    // 同 submissionId 但换 intent -> 409 conflict_submission
    const conflict = await fillHttp(owner, p.requestId, {
      intent: "cancel",
      submissionId: subId,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("conflict_submission");
    expect(await statusOf(p.requestId)).toBe("filled");
  });

  test("已 filled 不同 submissionId 409 conflict_filled，不覆盖原值", async () => {
    const owner = "owner-filled-overwrite";
    const p = await createPendingToolRow(owner, { service: "ima" });
    const first = await fillHttp(owner, p.requestId, {
      intent: "save",
      submissionId: "first-save-0001",
      values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
    });
    expect(first.status).toBe(200);
    const second = await fillHttp(owner, p.requestId, {
      intent: "save",
      submissionId: "second-save-0002",
      values: {
        ima_client_id: "other_client_abcdef123456",
        ima_api_key: "other_key_abcdef1234567890",
      },
    });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("conflict_filled");
    const revealed = await vault.internal.reveal(owner, "ima_api_key");
    expect(revealed?.value).toBe(KEY_2);
    expect(await countWorkItems(p.requestId)).toBe(1);
  });
});

describe("超时过期、全局 Stop、事务回滚与密钥零泄露", () => {
  test("SQL 回拨 11 分钟：原子惰性过期 + 最多一次唤醒，迟到提交 409 already_expired", async () => {
    const owner = "owner-expiry-late";
    const p = await createPendingToolRow(owner, { service: "ima" });
    await db.$client.unsafe(
      "UPDATE chisabot_vault_requests SET created_at = now() - interval '11 minutes' WHERE id=$1",
      [p.requestId],
    );
    const late = await fillHttp(owner, p.requestId, {
      intent: "save",
      submissionId: "late-submission-0001",
      values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
    });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("already_expired");
    expect(await statusOf(p.requestId)).toBe("expired");
    expect(await countWorkItems(p.requestId)).toBe(1);
    expect(await secretsCountForOwner(owner)).toBe(0);

    for (let i = 0; i < 3; i++) {
      const again = await fillHttp(owner, p.requestId, {
        intent: "save",
        submissionId: `late-submission-more-${i}`,
        values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
      });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("already_expired");
    }
    expect(await countWorkItems(p.requestId)).toBe(1);

    // 并发 GET 触发惰性过期也只产生一条 work_items
    const p2 = await createPendingToolRow(owner, { service: "ima" });
    await db.$client.unsafe(
      "UPDATE chisabot_vault_requests SET created_at = now() - interval '12 minutes' WHERE id=$1",
      [p2.requestId],
    );
    const [g1, g2] = await Promise.all([
      fetch(`${baseUrl}/api/vault/requests/${p2.requestId}`, {
        headers: { "x-test-user-id": owner },
      }).then((r) => r.json()) as Promise<{ request: Record<string, unknown> }>,
      fetch(`${baseUrl}/api/vault/requests/${p2.requestId}`, {
        headers: { "x-test-user-id": owner },
      }).then((r) => r.json()) as Promise<{ request: Record<string, unknown> }>,
    ]);
    expect(g1.request.status).toBe("expired");
    expect(g2.request.status).toBe("expired");
    expect(g1.request.outcome).toBe("expired");
    expect(typeof g1.request.summary).toBe("string");
    expect(await countWorkItems(p2.requestId)).toBe(1);
  });

  test("cancelForRun 模拟全局 Stop：原子置 cancelled(outcome=stopped)、不插 work_items、迟到提交 409 already_stopped", async () => {
    const owner = "owner-global-stop";
    const threadId = `thread-stop-${randomUUID().slice(0, 8)}`;
    const runId = "run-stop-target";
    const p1 = await createPendingToolRow(
      owner,
      { service: "ima" },
      { threadId, runId },
    );
    const p2 = await createPendingToolRow(
      owner,
      { service: "ima" },
      { threadId, runId },
    );
    const other = await createPendingToolRow(
      owner,
      { service: "ima" },
      { threadId, runId: "run-other" },
    );

    const cancelledCount = await vault.cancelForRun(threadId, runId);
    expect(cancelledCount).toBe(2);
    expect(await statusOf(p1.requestId)).toBe("cancelled");
    expect(await statusOf(p2.requestId)).toBe("cancelled");
    expect(await statusOf(other.requestId)).toBe("pending");

    for (const id of [p1.requestId, p2.requestId]) {
      expect(await countWorkItems(id)).toBe(0);
      const view = await vault.getFreshView(owner, id);
      expect(view?.outcome).toBe("stopped");
      expect(view?.summary).toBe("已停止，未保存凭据。");
      const late = await fillHttp(owner, id, {
        intent: "save",
        submissionId: `stop-late-${randomUUID()}`,
        values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
      });
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("already_stopped");
    }
    expect(await secretsCountForOwner(owner)).toBe(0);

    // runId 省略时取消该 thread 全部 pending
    expect(await vault.cancelForRun(threadId)).toBe(1);
    expect(await statusOf(other.requestId)).toBe("cancelled");
    expect(await countWorkItems(other.requestId)).toBe(0);
  });

  test("事务原子性：第二把 ima key DB 触发器抛错 -> 整体回滚、第一把 key 不落库、仍 pending、0 work_items，撤掉触发器后可重试成功", async () => {
    const owner = "owner-tx-atomic";
    const p = await createPendingToolRow(owner, { service: "ima" });
    await db.$client.unsafe(`
      CREATE OR REPLACE FUNCTION vault_test_fail_second_key() RETURNS trigger AS $$
      BEGIN
        IF NEW.name = 'ima_api_key' THEN
          RAISE EXCEPTION 'injected second key failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.$client.unsafe(`
      CREATE TRIGGER vault_test_fail_second_key_trg
      BEFORE INSERT OR UPDATE ON chisabot_vault_secrets
      FOR EACH ROW EXECUTE FUNCTION vault_test_fail_second_key();
    `);
    try {
      const res = await fillHttp(owner, p.requestId, {
        intent: "save",
        submissionId: `atomic-sub-${randomUUID()}`,
        values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
      });
      expect(res.status).not.toBe(200);
      expect(res.status).toBe(503);
      expect(await secretsCountForOwner(owner)).toBe(0);
      expect(await statusOf(p.requestId)).toBe("pending");
      expect(await countWorkItems(p.requestId)).toBe(0);
    } finally {
      await db.$client.unsafe(
        "DROP TRIGGER IF EXISTS vault_test_fail_second_key_trg ON chisabot_vault_secrets",
      );
      await db.$client.unsafe(
        "DROP FUNCTION IF EXISTS vault_test_fail_second_key()",
      );
    }
    const retry = await fillHttp(owner, p.requestId, {
      intent: "save",
      submissionId: `atomic-sub-${randomUUID()}`,
      values: { ima_client_id: KEY_1, ima_api_key: KEY_2 },
    });
    expect(retry.status).toBe(200);
    expect(await secretsCountForOwner(owner)).toBe(2);
    expect(await countWorkItems(p.requestId)).toBe(1);
  });

  test("密钥零泄露：ciphertext/fields/receipt/work_items/interactions 全文搜索 canary 命中 0，密文可解回原值且 hint 正确", async () => {
    const owner = "owner-zero-leak";
    const canary1 = `ima_test_canary_${randomUUID().replace(/-/g, "")}XYZ123987`;
    const canary2 = `ima_test_canary_${randomUUID().replace(/-/g, "")}ABC456654`;
    const p = await createPendingToolRow(owner, { service: "ima" });
    const res = await fillHttp(owner, p.requestId, {
      intent: "save",
      submissionId: `canary-sub-${randomUUID()}`,
      values: { ima_client_id: canary1, ima_api_key: canary2 },
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(canary1);
    expect(JSON.stringify(res.body)).not.toContain(canary2);
    expect(JSON.stringify(res.body)).not.toContain("toolText");

    const [reqCols] = await db.$client.unsafe<{ all_text: string }[]>(
      `SELECT concat_ws(' ', id, owner_user_id, name, label, coalesce(purpose,''), domains::text, status,
        coalesce(service,''), fields::text, coalesce(call_key,''), coalesce(thread_id,''), coalesce(run_id,''),
        coalesce(continuation::text,''), coalesce(receipt::text,''), coalesce(submission_id,'')) AS all_text
       FROM chisabot_vault_requests WHERE id=$1`,
      [p.requestId],
    );
    expect(reqCols?.all_text).not.toContain(canary1);
    expect(reqCols?.all_text).not.toContain(canary2);

    const secretCipher = await db.$client.unsafe<
      { name: string; value: string; hint: string }[]
    >(
      "SELECT name, value, hint FROM chisabot_vault_secrets WHERE owner_user_id=$1 ORDER BY name",
      [owner],
    );
    expect(secretCipher).toHaveLength(2);
    for (const s of secretCipher) {
      expect(s.value).not.toContain(canary1);
      expect(s.value).not.toContain(canary2);
    }
    expect(secretCipher.find((s) => s.name === "ima_client_id")?.hint).toBe(
      canary1.slice(-4),
    );
    expect(secretCipher.find((s) => s.name === "ima_api_key")?.hint).toBe(
      canary2.slice(-4),
    );
    expect((await vault.internal.reveal(owner, "ima_api_key"))?.value).toBe(
      canary2,
    );

    const [workText] = await db.$client.unsafe<{ t: string }[]>(
      "SELECT coalesce(payload::text,'') || coalesce(last_error,'') AS t FROM work_items WHERE kind='vault.request-resolved' AND key=$1",
      [p.requestId],
    );
    expect(workText?.t ?? "").not.toContain(canary1);
    expect(workText?.t ?? "").not.toContain(canary2);

    const [interactionsLeak] = await db.$client.unsafe<{ n: string }[]>(
      `SELECT count(*)::text AS n FROM chisabot_conversation_interactions
       WHERE coalesce(answer::text,'') ILIKE $1 OR coalesce(answer_input::text,'') ILIKE $1`,
      [`%${canary1.slice(0, 40)}%`],
    );
    expect(Number(interactionsLeak?.n ?? "0")).toBe(0);

    // 失败提交的 canary 也绝不能写进任何非密文列
    const bad = await fillHttp(
      owner,
      (await createPendingToolRow(owner, { service: "ima" })).requestId,
      {
        intent: "save",
        submissionId: "short",
        values: { ima_client_id: canary1, ima_api_key: canary2 },
      },
    );
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain(canary1);
    expect(JSON.stringify(bad.body)).not.toContain(canary2);
  });

  test("legacy 收口负向：旧 { value } body 一律 400 invalid_body 且零密钥写入/零状态变更/零唤醒", async () => {
    const owner = "owner-legacy-body-neg";
    const g = await createPendingToolRow(owner, {
      name: "cleanup_openai_key",
      label: "Cleanup OpenAI",
      domains: ["api.openai.com"],
    });
    const legacyVal = `sk-legacybridge${randomUUID().replace(/-/g, "")}`;
    for (const badBody of [
      { value: legacyVal },
      { value: legacyVal, label: "OpenAI", domains: ["api.openai.com"] },
      { value: legacyVal, submissionId: randomUUID() },
    ]) {
      const r = await fillHttp(owner, g.requestId, badBody);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("invalid_body");
      expect(JSON.stringify(r.body)).not.toContain(legacyVal);
    }
    expect(await statusOf(g.requestId)).toBe("pending");
    expect(await countWorkItems(g.requestId)).toBe(0);
    expect(await countOwnerSecrets(owner)).toBe(0);

    const im = await createPendingToolRow(owner, { service: "ima" });
    const imLegacy = await fillHttp(owner, im.requestId, { value: KEY_1 });
    expect(imLegacy.status).toBe(400);
    expect(imLegacy.body.code).toBe("invalid_body");
    expect(JSON.stringify(imLegacy.body)).not.toContain(KEY_1);
    expect(await statusOf(im.requestId)).toBe("pending");
    expect(await countWorkItems(im.requestId)).toBe(0);
    expect(await countOwnerSecrets(owner)).toBe(0);
  });

  test("单一契约 fill 入口：intent 缺省默认 save、同 submissionId 幂等 duplicate=true 且只唤醒一次", async () => {
    const owner = "owner-contract-default-save";
    const g = await createPendingToolRow(owner, {
      name: "cleanup_openai_key",
      label: "Cleanup OpenAI",
      domains: ["api.openai.com"],
    });
    const detailRes = await fetch(
      `${baseUrl}/api/vault/requests/${g.requestId}`,
      { headers: { "x-test-user-id": owner } },
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      request: {
        id: string;
        status: string;
        fields: Array<{ name: string; label: string }>;
      };
    };
    expect(detail.request.id).toBe(g.requestId);
    const fieldName = detail.request.fields[0]?.name;
    expect(fieldName).toBeTruthy();

    const secretValue = `sk-contractsave${randomUUID().replace(/-/g, "")}`;
    const submissionId = randomUUID();
    const first = await fillHttp(owner, g.requestId, {
      submissionId,
      values: { [String(fieldName)]: secretValue },
    });
    expect(first.status).toBe(200);
    expect((first.body.request as { status: string }).status).toBe("filled");
    expect("secret" in first.body).toBe(false);
    expect(JSON.stringify(first.body)).not.toContain(secretValue);

    const second = await fillHttp(owner, g.requestId, {
      submissionId,
      values: { [String(fieldName)]: secretValue },
    });
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(await countWorkItems(g.requestId)).toBe(1);
    expect(await countOwnerSecrets(owner)).toBe(1);
  });

  test("legacy 旧路由删除负向：/cancel 与 /requests?name= 返回 404 且零变更，契约 cancel/lookup/getById 正常", async () => {
    const owner = "owner-legacy-route-neg";
    const g2 = await createPendingToolRow(owner, {
      name: "cleanup_cancel_target",
      label: "Cleanup Cancel Target",
      domains: ["api.example.com"],
    });

    const cancelInits: RequestInit[] = [
      { method: "POST", headers: { "x-test-user-id": owner } },
      {
        method: "POST",
        headers: {
          "x-test-user-id": owner,
          "content-type": "application/json",
        },
        body: JSON.stringify({ intent: "cancel" }),
      },
    ];
    for (const init of cancelInits) {
      const cRes = await fetch(
        `${baseUrl}/api/vault/requests/${g2.requestId}/cancel`,
        init,
      );
      const text = await cRes.text();
      expect(cRes.status).toBe(404);
      expect(text).toBe("404 Not Found");
      expect(text).not.toContain(g2.requestId);
    }

    for (const url of [
      `${baseUrl}/api/vault/requests?name=cleanup_cancel_target`,
      `${baseUrl}/api/vault/requests`,
    ]) {
      const byName = await fetch(url, {
        headers: { "x-test-user-id": owner },
      });
      const text = await byName.text();
      expect(byName.status).toBe(404);
      expect(text).toBe("404 Not Found");
      expect(text).not.toContain(g2.requestId);
    }

    expect(await statusOf(g2.requestId)).toBe("pending");
    expect(await countWorkItems(g2.requestId)).toBe(0);

    const byId = await fetch(`${baseUrl}/api/vault/requests/${g2.requestId}`, {
      headers: { "x-test-user-id": owner },
    });
    expect(byId.status).toBe(200);
    expect(
      ((await byId.json()) as { request: { id: string } }).request.id,
    ).toBe(g2.requestId);
    const byKey = await fetch(
      `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(g2.callKey)}`,
      { headers: { "x-test-user-id": owner } },
    );
    expect(byKey.status).toBe(200);
    expect(
      ((await byKey.json()) as { request: { id: string } }).request.id,
    ).toBe(g2.requestId);

    const cancelViaFill = await fillHttp(owner, g2.requestId, {
      intent: "cancel",
      submissionId: randomUUID(),
    });
    expect(cancelViaFill.status).toBe(200);
    expect(
      (cancelViaFill.body.request as { id: string; status: string }).id,
    ).toBe(g2.requestId);
    expect((cancelViaFill.body.request as { status: string }).status).toBe(
      "cancelled",
    );
    expect(await countWorkItems(g2.requestId)).toBe(1);
    expect(await countOwnerSecrets(owner)).toBe(0);

    const lateLegacy = await fillHttp(owner, g2.requestId, {
      value: `sk-latelegacy${randomUUID().replace(/-/g, "")}`,
    });
    expect(lateLegacy.status).toBe(400);
    expect(lateLegacy.body.code).toBe("invalid_body");
    expect(await statusOf(g2.requestId)).toBe("cancelled");
    expect(await countWorkItems(g2.requestId)).toBe(1);
  });
});
