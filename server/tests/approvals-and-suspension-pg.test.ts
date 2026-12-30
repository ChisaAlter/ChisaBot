/**
 * 真实 PostgreSQL 16 集成验收（fail-closed，无 CHISABOT_TEST_PG_URL 直接失败，不跳过）：
 * 1. intoWorkspace 在工具上下文触发真实审批挂起（ApprovalService.gate → store.open 建真实 pending 行 →
 *    抛 HeadlessToolSuspension）时必须原样 rethrow，不能吞掉异常留下无人唤醒的孤儿 pending 审批。
 * 2. 非对话 HTTP 上传遇 ApprovalRefusedError（无 runId/threadId/toolCallId 上下文）仍保持降级：
 *    workspacePath=null、文件字节完整入库、不新建审批行。
 * 3. F-APR-03：POST /api/approvals/:id/decision 重复决定走唯一 409 冲突路径（code=APPROVAL_ALREADY_DECIDED，
 *    error 为中文），原决定与 decided_at 不被覆盖；非本人决定 404；决定后各列表查询在 PG16 上均 200。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { createApprovalRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import type {
  AppVariables,
  AuthenticatedActor,
} from "../src/auth/guards";
import { createChatFiles } from "../src/chat-files/service";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { createDatabase } from "../src/db/client";

function requirePgUrl(): string {
  const url = process.env.CHISABOT_TEST_PG_URL;
  if (!url) {
    throw new Error(
      "CHISABOT_TEST_PG_URL is required for PG16 approval/suspension tests (run via bun run test:server).",
    );
  }
  return url;
}

const url = requirePgUrl();
const db = createDatabase(url, { max: 6 });
const sql = db.$client;
const store = createApprovalStore(db);
const approvalService = createApprovalService(store);
const policy = store.policy;
if (!policy) throw new Error("Approval policy store is required.");
const requirePolicy = () => policy;

const tokenByUser = new Map<string, string>();
const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  const token = context.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  let matchedOwner: string | undefined;
  for (const [ownerId, expectedToken] of tokenByUser) {
    if (token && token === expectedToken) {
      matchedOwner = ownerId;
      break;
    }
  }
  if (!matchedOwner) return context.json({ error: "未授权访问。" }, 401);
  const actor: AuthenticatedActor = {
    id: matchedOwner,
    email: `${matchedOwner}@example.invalid`,
    role: "user",
  };
  context.set("actor", actor);
  await next();
};

const app = new Hono<{ Variables: AppVariables }>().route(
  "/api/approvals",
  createApprovalRoutes(approvalService, requireUser),
);
const httpServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) => app.fetch(req),
});
const baseUrl = `http://127.0.0.1:${httpServer.port}`;

async function makeUser(tag: string): Promise<string> {
  const id = `u-c-susp-${tag}-${randomUUID().slice(0, 10)}`;
  await sql.unsafe("INSERT INTO users (id, email) VALUES ($1, $2)", [
    id,
    `${id}@example.invalid`,
  ]);
  tokenByUser.set(id, `tok-${randomUUID()}`);
  return id;
}

function authHeaders(owner: string): Record<string, string> {
  return {
    authorization: `Bearer ${tokenByUser.get(owner)}`,
    "content-type": "application/json",
  };
}

function makeContinuation(
  threadId: string,
  runId: string,
  toolCallId: string,
): ApprovalContinuation {
  return {
    runId,
    threadId,
    toolCallId,
    toolName: "computer_write_file",
    args: { path: "uploads/probe.txt" },
    messages: [{ id: `um-${toolCallId}`, role: "user", content: "写入工作区文件" }],
    state: {},
    context: [],
    forwardedProps: {},
  };
}

afterAll(async () => {
  httpServer.stop(true);
  await sql.close();
});

describe("PG16: intoWorkspace approval suspension & refusal degradation", () => {
  test("tool-context HeadlessToolSuspension after store.open is rethrown (not swallowed into an orphan pending row)", async () => {
    const owner = await makeUser("susp");
    const agentId = `bot-susp-${randomUUID().slice(0, 8)}`;
    await store.setEnabled(owner, true);
    await requirePolicy().createRule(owner, {
      botId: agentId,
      toolRef: "computer/write_file",
      effect: "write",
      scope: "uploads",
      behaviour: "ask",
    });

    const threadId = `th-susp-${randomUUID().slice(0, 8)}`;
    const runId = `run-susp-${randomUUID().slice(0, 8)}`;
    const toolCallId = `tc-${randomUUID().slice(0, 8)}`;

    const files = createChatFiles(db, {
      encryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      ownsBot: async () => true,
      workspace: {
        write: async (_owner, _bot, path, bytes) => {
          const continuation = makeContinuation(threadId, runId, toolCallId);
          return withApprovalContext(continuation, async () => {
            const permit = await approvalService.gate({
              actorId: _owner,
              botId: _bot,
              toolRef: "computer/write_file",
              effect: "write",
              scope: "uploads",
              args: { path, size: bytes.length },
              target: path,
            });
            return Boolean(permit === undefined || permit);
          });
        },
        read: async () => {
          throw new Error("not needed in this test");
        },
      },
    });
    await files.ensure();

    const payload = Buffer.from("真实审批挂起集成测试内容", "utf8");
    let caught: unknown;
    try {
      await files.upload(owner, agentId, { name: "note.txt", bytes: payload });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HeadlessToolSuspension);
    const suspension = caught as HeadlessToolSuspension;
    expect(suspension.waiting.kind).toBe("approval");

    const rows = await sql.unsafe<{ id: string; status: string }[]>(
      "SELECT id, status FROM approval_requests WHERE owner_user_id = $1",
      [owner],
    );
    // 只有一条 pending 行，且它的 id 正好是被抛出的 suspension 携带的 approvalId —— 回合据此挂起并等待，不是孤儿卡死。
    expect(rows.length).toBe(1);
    expect(rows[0]?.status).toBe("pending");
    expect(suspension.waiting.approvalId).toBe(rows[0]?.id);

    // 挂起抛出发生在 intoWorkspace 内，upload 未继续 store()，因此没有残留半完成的聊天文件行。
    const fileRows = await sql.unsafe<{ n: number }[]>(
      "SELECT count(*)::int AS n FROM chisabot_chat_files WHERE owner_user_id = $1",
      [owner],
    );
    expect(fileRows[0]?.n).toBe(0);

    // 该真实审批行可以正常被决定收尾（不锁死）。
    const pendingId = rows[0]?.id ?? "";
    expect(pendingId).not.toBe("");
    const decided = await fetch(`${baseUrl}/api/approvals/${pendingId}/decision`, {
      method: "POST",
      headers: authHeaders(owner),
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decided.status).toBe(200);
  });

  test("non-conversation HTTP upload ApprovalRefusedError still degrades to workspacePath=null with bytes stored", async () => {
    const owner = await makeUser("refuse");
    const agentId = `bot-refuse-${randomUUID().slice(0, 8)}`;
    await store.setEnabled(owner, true);
    await requirePolicy().createRule(owner, {
      botId: agentId,
      toolRef: "computer/write_file",
      effect: "write",
      scope: "uploads",
      behaviour: "ask",
    });

    const files = createChatFiles(db, {
      encryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      ownsBot: async () => true,
      workspace: {
        write: async (_owner, _bot, path, bytes) => {
          // 故意不提供 withApprovalContext：与 HTTP 上传无对话 runId/threadId/toolCallId 完全一致，
          // approvalService.gate 内部 approvalAction 在 store.open 之前抛真实 ApprovalRefusedError。
          await approvalService.gate({
            actorId: _owner,
            botId: _bot,
            toolRef: "computer/write_file",
            effect: "write",
            scope: "uploads",
            args: { path, size: bytes.length },
            target: path,
          });
          return true;
        },
        read: async () => {
          throw new Error("not needed in this test");
        },
      },
    });
    await files.ensure();

    const bytes = Buffer.from("HTTP 上传降级字节仍在库", "utf8");
    const view = await files.upload(owner, agentId, {
      name: "upload-fallback.txt",
      bytes,
    });
    expect(view.workspacePath).toBeNull();

    const rows = await sql.unsafe<{ size_bytes: number; workspace_path: string | null; blob_len: number }[]>(
      "SELECT size_bytes, workspace_path, octet_length(bytes)::int AS blob_len FROM chisabot_chat_files WHERE owner_user_id = $1",
      [owner],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]?.workspace_path).toBeNull();
    expect(Number(rows[0]?.size_bytes)).toBe(bytes.length);
    expect(Number(rows[0]?.blob_len)).toBeGreaterThan(0);

    const approvals = await sql.unsafe<{ n: number }[]>(
      "SELECT count(*)::int AS n FROM approval_requests WHERE owner_user_id = $1",
      [owner],
    );
    expect(approvals[0]?.n).toBe(0);
  });
});

describe("PG16: F-APR-03 repeated decision single 409 conflict contract over real HTTP", () => {
  test("first decision 200, identical or different repeat decision uniform 409 with Chinese message, original state untouched, lists 200", async () => {
    const owner = await makeUser("apr");
    const other = await makeUser("other");
    const agentId = `bot-apr-${randomUUID().slice(0, 8)}`;
    await store.setEnabled(owner, true);
    await requirePolicy().createRule(owner, {
      botId: agentId,
      toolRef: "computer/write_file",
      effect: "write",
      scope: "uploads",
      behaviour: "ask",
    });

    const continuation = makeContinuation(
      `th-apr-${randomUUID().slice(0, 6)}`,
      `run-apr-${randomUUID().slice(0, 6)}`,
      `tc-${randomUUID().slice(0, 6)}`,
    );
    let apprId = "";
    try {
      await withApprovalContext(continuation, () =>
        approvalService.gate({
          actorId: owner,
          botId: agentId,
          toolRef: "computer/write_file",
          effect: "write",
          scope: "uploads",
          args: { path: "uploads/idem.txt", size: 12 },
          target: "uploads/idem.txt",
        }),
      );
    } catch (error) {
      if (error instanceof HeadlessToolSuspension && typeof error.waiting.approvalId === "string") {
        apprId = error.waiting.approvalId;
      }
    }
    expect(apprId).not.toBe("");

    const d1 = await fetch(`${baseUrl}/api/approvals/${apprId}/decision`, {
      method: "POST",
      headers: authHeaders(owner),
      body: JSON.stringify({ decision: "allow_once" }),
    });
    expect(d1.status).toBe(200);
    expect((await d1.json()).status).toBe("approved");

    const [before] = await sql.unsafe<{ status: string; decision: string; decided_at: string }[]>(
      "SELECT status, decision, decided_at::text AS decided_at FROM approval_requests WHERE owner_user_id=$1 AND id=$2",
      [owner, apprId],
    );

    const repeatDiff = await fetch(`${baseUrl}/api/approvals/${apprId}/decision`, {
      method: "POST",
      headers: authHeaders(owner),
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(repeatDiff.status).toBe(409);
    const bodyDiff = (await repeatDiff.json()) as { error?: string; code?: string };
    expect(bodyDiff.code).toBe("APPROVAL_ALREADY_DECIDED");
    expect(bodyDiff.error).toContain("审批");
    expect(/[\u4e00-\u9fff]/.test(bodyDiff.error ?? "")).toBe(true);

    const repeatSame = await fetch(`${baseUrl}/api/approvals/${apprId}/decision`, {
      method: "POST",
      headers: authHeaders(owner),
      body: JSON.stringify({ decision: "allow_once" }),
    });
    expect(repeatSame.status).toBe(409);
    expect(((await repeatSame.json()) as { code?: string }).code).toBe("APPROVAL_ALREADY_DECIDED");

    // 非本人重复决定：404（归属隔离不受冲突码改动影响）。
    const otherTry = await fetch(`${baseUrl}/api/approvals/${apprId}/decision`, {
      method: "POST",
      headers: authHeaders(other),
      body: JSON.stringify({ decision: "allow_once" }),
    });
    expect(otherTry.status).toBe(404);

    const [after] = await sql.unsafe<{ status: string; decision: string; decided_at: string }[]>(
      "SELECT status, decision, decided_at::text AS decided_at FROM approval_requests WHERE owner_user_id=$1 AND id=$2",
      [owner, apprId],
    );
    expect(after?.status).toBe("approved");
    expect(after?.decision).toBe("allow_once");
    expect(after?.decided_at).toBe(before?.decided_at);

    for (const path of [
      "/api/approvals",
      "/api/approvals?view=pending&limit=100",
      "/api/approvals?view=history&limit=100",
    ]) {
      const r = await fetch(`${baseUrl}${path}`, { headers: authHeaders(owner) });
      expect(r.status).toBe(200);
      await r.json();
    }
  });
});
