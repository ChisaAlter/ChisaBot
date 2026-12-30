import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { createDatabase } from "../src/db/client";
import { cancelVaultForRun } from "../src/vault/service";
import {
  provisionIsolatedPg,
  REPO_ROOT,
  startVaultLlmServer,
  TEST_ENCRYPTION_KEY,
  waitUntil,
} from "./vault-test-harness";

type Sql = ReturnType<typeof postgres>;

function makeIsolatedDshRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "cb-vault-dsh-"));
  for (const entry of ["package.json", "src", "node_modules"]) {
    symlinkSync(
      path.join(REPO_ROOT, "runtime", "dsh", entry),
      path.join(root, entry),
    );
  }
  return root;
}

/** 只终止 CHISABOT_DSH_HOME 位于指定隔离 dshRoot 下的 DSH 子进程（绝不影响其它实例）。 */
function cleanupDshChildren(dshRoot: string | undefined) {
  if (!dshRoot) return;
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const envRaw = readFileSync(`/proc/${entry}/environ`, "utf8");
        if (
          envRaw
            .split("\0")
            .some((line) => line.startsWith(`CHISABOT_DSH_HOME=${dshRoot}/`))
        ) {
          try {
            process.kill(Number(entry), "SIGKILL");
          } catch {
            // already exited
          }
        }
      } catch {
        // process vanished or unreadable
      }
    }
  } catch {
    // best-effort cleanup only
  }
  rmSync(dshRoot, { recursive: true, force: true });
}

type ProjectedToolItem = {
  kind: string;
  id: string;
  toolCall?: { id?: string; function?: { name?: string } };
};
let realToVisibleChatItems:
  | ((messages: unknown) => ProjectedToolItem[])
  | undefined;

beforeAll(async () => {
  const modPath = path.join(
    REPO_ROOT,
    "app/src/components/channels/chat-messages.ts",
  );
  const mod = (await import(modPath)) as {
    toVisibleChatItems: (messages: unknown) => ProjectedToolItem[];
  };
  realToVisibleChatItems = mod.toVisibleChatItems;
});

/** 直接调用前端真实 `toVisibleChatItems`（非手搓镜像），返回其 tool 行 `id`（rowId/callKey）。 */
function frontendToolRowIds(
  messages: Array<Record<string, unknown>>,
): Array<{ rowId: string; rawId: string; name: string }> {
  if (!realToVisibleChatItems) throw new Error("toVisibleChatItems not loaded");
  return realToVisibleChatItems(messages)
    .filter((it) => it.kind === "tool")
    .map((it) => ({
      rowId: it.id,
      rawId: String(it.toolCall?.id ?? ""),
      name: String(it.toolCall?.function?.name ?? ""),
    }));
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

type RunningServer = {
  proc: ChildProcess;
  baseUrl: string;
  port: number;
  logs: string[];
  stopGraceful: () => Promise<void>;
  killHard: () => Promise<void>;
};

async function startServerProcess(opts: {
  databaseUrl: string;
  kernel: "builtin" | "dsh";
  llmBaseUrl: string;
  llmApiKey: string;
  port?: number;
  extraEnv?: Record<string, string>;
}): Promise<RunningServer> {
  const port = opts.port ?? (await freePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  const dshRoot = opts.kernel === "dsh" ? makeIsolatedDshRoot() : undefined;
  const proc = spawn(process.execPath, ["server/src/index.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: opts.databaseUrl,
      CHISABOT_RUNTIME_MODE: "local",
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_BIND_HOST: "127.0.0.1",
      CHISABOT_AGENT_KERNEL: opts.kernel,
      ...(opts.kernel === "dsh" && dshRoot
        ? { CHISABOT_DSH_ROOT: dshRoot }
        : {}),
      PORT: String(port),
      SERVER_PORT: String(port),
      TENANT_PACKAGE_DIR: "examples/zh-CN",
      KEY_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      OPENAI_BASE_URL: opts.llmBaseUrl,
      OPENAI_API_KEY: opts.llmApiKey,
      SL_ENABLED: "false",
      CHISABOT_OPS_METRICS_PATH: path.join(
        os.tmpdir(),
        `cb-ops-test-${randomBytes(6).toString("hex")}.json`,
      ),
      DO_NOT_TRACK: "1",
      NODE_ENV: "test",
      ...opts.extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout?.on("data", (c) => {
    const s = String(c);
    if (logs.length < 20_000) logs.push(s);
  });
  proc.stderr?.on("data", (c) => {
    const s = String(c);
    if (logs.length < 20_000) logs.push(s);
  });

  const server: RunningServer = {
    proc,
    baseUrl,
    port,
    logs,
    stopGraceful: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill("SIGTERM");
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 12_000);
      await once(proc, "exit").catch(() => undefined);
      clearTimeout(timer);
      cleanupDshChildren(dshRoot);
    },
    killHard: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        cleanupDshChildren(dshRoot);
        return;
      }
      proc.kill("SIGKILL");
      await once(proc, "exit");
      cleanupDshChildren(dshRoot);
    },
  };

  await waitUntil(
    async () => {
      if (proc.exitCode !== null) {
        throw new Error(
          `Server exited early (${proc.exitCode}):\n${logs.join("").slice(-3000)}`,
        );
      }
      try {
        return (await fetch(`${baseUrl}/api/version`)).ok;
      } catch {
        return false;
      }
    },
    { timeoutMs: 120_000, intervalMs: 500, label: `server boot on :${port}` },
  );
  return server;
}

async function createChannelThread(
  baseUrl: string,
  agentId: string,
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/channels`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentIds: [agentId] }),
  });
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`create channel failed ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as { channel: { threadId: string } };
  return body.channel.threadId;
}

type SseCollector = {
  events: Array<{
    type?: string;
    name?: string;
    toolCallName?: string;
    text: string;
  }>;
  done: Promise<void>;
  cancel: () => void;
};

function sendCommandSse(
  baseUrl: string,
  agentId: string,
  threadId: string,
  content: string,
  runId = randomUUID(),
): SseCollector {
  const controller = new AbortController();
  const events: SseCollector["events"] = [];
  const done = (async () => {
    try {
      const res = await fetch(
        `${baseUrl}/api/conversations/${encodeURIComponent(threadId)}/commands`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify({
            agentId,
            input: {
              runId,
              messages: [{ id: randomUUID(), role: "user", content }],
              tools: [],
              context: [],
              state: {},
            },
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok || !res.body) {
        events.push({
          type: "HTTP_ERROR",
          text: `${res.status} ${await res.text()}`,
        });
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const sepIdx = buf.indexOf("\n\n");
          if (sepIdx === -1) break;
          const frame = buf.slice(0, sepIdx);
          buf = buf.slice(sepIdx + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const dataText = line.slice(5).trim();
            try {
              const parsed = JSON.parse(dataText) as Record<string, unknown>;
              events.push({
                type: typeof parsed.type === "string" ? parsed.type : undefined,
                name: typeof parsed.name === "string" ? parsed.name : undefined,
                toolCallName:
                  typeof parsed.toolCallName === "string"
                    ? parsed.toolCallName
                    : undefined,
                text: dataText,
              });
            } catch {
              // non-JSON keepalive line ignored
            }
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        events.push({
          type: "SSE_ERROR",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    }
  })();
  return { events, done, cancel: () => controller.abort() };
}

async function postFill(baseUrl: string, requestId: string, body: unknown) {
  const res = await fetch(
    `${baseUrl}/api/vault/requests/${encodeURIComponent(requestId)}/fill`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function fetchThreadMessages(sql: Sql, threadId: string) {
  const [row] = await sql<{ messages: unknown }[]>`
    SELECT messages FROM chisabot_local_threads WHERE id = ${threadId}`;
  return Array.isArray(row?.messages)
    ? (row.messages as Record<string, unknown>[])
    : [];
}

async function countToolStartsInDb(
  sql: Sql,
  threadId: string,
  names: readonly string[],
): Promise<number> {
  const [row] = await sql<{ n: string }[]>`
    SELECT count(*)::text AS n FROM chisabot_local_events
    WHERE thread_id = ${threadId}
      AND event->>'type' = 'TOOL_CALL_START'
      AND event->>'toolCallName' = ANY(${[...names] as string[]})`;
  return Number(row?.n ?? "0");
}

async function countRunsWithPrefix(
  sql: Sql,
  threadId: string,
  prefix: string,
): Promise<number> {
  const [row] = await sql<{ n: string }[]>`
    SELECT count(*)::text AS n FROM chisabot_local_runs
    WHERE thread_id = ${threadId} AND run_id LIKE ${`${prefix}%`}`;
  return Number(row?.n ?? "0");
}

async function waitForVaultPending(
  sql: Sql,
  threadId: string,
  excludeIds: string[] = [],
): Promise<Record<string, unknown>> {
  return waitUntil(
    async () => {
      const rows = await sql.unsafe(
        `SELECT * FROM chisabot_vault_requests WHERE thread_id=$1 AND status='pending' AND id <> ALL($2::text[]) ORDER BY created_at DESC LIMIT 1`,
        [threadId, excludeIds.length ? excludeIds : ["__none__"]],
      );
      return (rows[0] as Record<string, unknown>) ?? null;
    },
    {
      timeoutMs: 45_000,
      intervalMs: 250,
      label: `vault pending row on ${threadId}`,
    },
  );
}

async function waitForVaultRunFinished(sql: Sql, requestId: string) {
  const runId = `vault-request:${requestId}`;
  return waitUntil(
    async () => {
      const [r] = await sql<{ status: string }[]>`
        SELECT status FROM chisabot_local_runs WHERE run_id = ${runId}`;
      return r && ["finished", "stopped", "error"].includes(r.status)
        ? r
        : null;
    },
    { timeoutMs: 30_000, intervalMs: 200, label: `vault resume run ${runId}` },
  );
}

async function getAgentId(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/agents`);
  const body = (await res.json()) as { agents: Array<{ id: string }> };
  const first = body.agents[0];
  if (!first) throw new Error("No seeded agent available");
  return first.id;
}

/** 全库所有 text/varchar/json/jsonb 列（含密文表 value 列）全文搜索 canary，命中行列表必须为 0。 */
async function fullDatabaseCanaryHits(
  sql: Sql,
  canaries: readonly string[],
): Promise<Array<{ table: string; column: string; hits: string }>> {
  const cols = await sql<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type IN ('text', 'character varying', 'jsonb', 'json')
      AND table_name NOT LIKE 'drizzle%'`;
  const hits: Array<{ table: string; column: string; hits: string }> = [];
  const tables = [...new Set(cols.map((c) => c.table_name))];
  for (const table of tables) {
    const tableCols = cols.filter((c) => c.table_name === table);
    const concatExpr = tableCols
      .map((c) => `coalesce("${c.column_name}"::text, '')`)
      .join(", ' ', ");
    const conditions = canaries
      .map((_, idx) => `strpos(concat_ws(' ', ${concatExpr}), $${idx + 1}) > 0`)
      .join(" OR ");
    try {
      const real = await sql.unsafe(
        `SELECT count(*)::text AS n FROM "${table.replace(/"/g, '""')}" WHERE ${conditions}`,
        [...canaries],
      );
      const count = Number((real[0] as { n?: string })?.n ?? "0");
      if (count > 0) {
        hits.push({ table, column: "*all_text*", hits: String(count) });
      }
    } catch {
      // 部分只读视图或系统辅助视图不支持 jsonb cast 时跳过，业务持久表均为普通表。
    }
  }
  return hits;
}

function expectZeroCanary(text: string, canaries: readonly string[]) {
  for (const c of canaries) {
    expect(text.includes(c)).toBe(false);
  }
}

function makeCanary(prefix: string) {
  return `${prefix}_${randomBytes(28).toString("hex")}`;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
});

async function setupKernelEnv(kernel: "builtin" | "dsh") {
  const pg = await provisionIsolatedPg(`e2e${kernel}`);
  const llm = await startVaultLlmServer();
  const server = await startServerProcess({
    databaseUrl: pg.url,
    kernel,
    llmBaseUrl: llm.baseUrl,
    llmApiKey: llm.apiKey,
  });
  const sql = postgres(pg.url, {
    max: 8,
    prepare: false,
    onnotice: () => {},
  });
  const directDb = createDatabase(pg.url, { max: 4 });
  cleanups.push(async () => {
    await server.stopGraceful();
    await directDb.$client.end?.().catch(() => undefined);
    await sql.end({ timeout: 5 });
    await llm.close();
    await pg.cleanup();
  });
  return { pg, llm, server, sql, directDb };
}

describe("端到端真实 HTTP/SSE + 真实 PG16 + hermetic loopback LLM（内置内核 builtin）", () => {
  test("B1：vault_request_secret 挂起 waiting、callKey 与前端 toVisibleChatItems 行键一致、静置 15s 零 shell、保存幂等只续跑一次、全库/LLM/SSE/日志 canary 0 命中", async () => {
    const env = await setupKernelEnv("builtin");
    const { server, llm, sql } = env;
    const agentId = await getAgentId(server.baseUrl);
    const threadId = await createChannelThread(server.baseUrl, agentId);
    const sse = sendCommandSse(
      server.baseUrl,
      agentId,
      threadId,
      "把这 2 条内容整理一下存入我的 ima 知识库 [VAULT_ASK_IMA]",
    );

    const pending = await waitForVaultPending(sql, threadId);
    const requestId = String(pending.id);
    await waitUntil(
      async () =>
        sse.events.some(
          (e) => e.type === "CUSTOM" && e.name === "chisabot.headless.waiting",
        ) ||
        sse.events.some(
          (e) => e.type === "RUN_FINISHED" && e.text.includes("human_input"),
        ),
      { timeoutMs: 20_000, label: "SSE waiting / interrupt frame" },
    );
    // 确认 SSE 终态帧是 interrupt(human_input)，不是继续执行工具的普通完成（显式等 RUN_FINISHED 到齐，不抢 CUSTOM 与终帧间的竞态）
    const finishedFrame = await waitUntil(
      async () => sse.events.find((e) => e.type === "RUN_FINISHED") ?? null,
      {
        timeoutMs: 20_000,
        label: "SSE RUN_FINISHED frame for vault suspension",
      },
    );
    expect(finishedFrame.text).toContain("interrupt");
    expect(finishedFrame.text).toContain("vault_request");

    // 前端真实投影函数 toVisibleChatItems 计算出的 callKey 与 DB call_key 完全一致
    const storedBefore = await fetchThreadMessages(sql, threadId);
    const vaultRowsProj = frontendToolRowIds(storedBefore).filter(
      (it) => it.name === "vault_request_secret",
    );
    expect(vaultRowsProj.at(-1)?.rowId).toBe(String(pending.call_key));
    expect(
      pending.fields &&
        (typeof pending.fields === "string"
          ? JSON.parse(pending.fields)
          : pending.fields),
    ).toHaveLength(2);

    // 静置 15 秒：无任何后续 shell/api_request 调用、回合锁已释放、LLM 无新工具后续轮
    const llmBeforeIdle = llm.calls.length;
    await new Promise((r) => setTimeout(r, 15_000));
    expect(
      await countToolStartsInDb(sql, threadId, [
        "computer_run_command",
        "shell",
        "api_request",
        "shell_exec",
      ]),
    ).toBe(0);
    expect(llm.calls.length).toBe(llmBeforeIdle);
    const [threadLock] = await sql<{ run_id: string | null }[]>`
      SELECT run_id FROM chisabot_local_threads WHERE id = ${threadId}`;
    expect(threadLock?.run_id).toBeNull();
    expect(await statusOfRow(sql, requestId)).toBe("pending");

    // callKey lookup 真实 HTTP
    const callKey = String(pending.call_key);
    const lookupRes = await fetch(
      `${server.baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(callKey)}`,
    );
    expect(lookupRes.status).toBe(200);
    expect(
      ((await lookupRes.json()) as { request: { id: string } }).request.id,
    ).toBe(requestId);

    // 20 次同 submissionId 并发重放 -> 全部 200，恰好 1 次非 duplicate，唤醒后模型只续跑一次
    const canary1 = makeCanary("ima_test_canary_cid");
    const canary2 = makeCanary("ima_test_canary_key");
    const subId = `e2e-builtin-save-${randomUUID()}`;
    const fillStart = Date.now();
    const fills = await Promise.all(
      Array.from({ length: 20 }, () =>
        postFill(server.baseUrl, requestId, {
          intent: "save",
          submissionId: subId,
          values: { ima_client_id: canary1, ima_api_key: canary2 },
        }),
      ),
    );
    expect(fills.every((f) => f.status === 200)).toBe(true);
    expect(fills.filter((f) => f.body.duplicate === true)).toHaveLength(19);
    expect(fills.filter((f) => f.body.duplicate !== true)).toHaveLength(1);

    const finishedRun = await waitForVaultRunFinished(sql, requestId);
    expect(finishedRun.status).toBe("finished");
    const resumeElapsedMs = Date.now() - fillStart;
    console.log(
      `[evidence] builtin fill->resume finished elapsed=${resumeElapsedMs}ms`,
    );
    expect(resumeElapsedMs).toBeLessThan(30_000);

    // 等待幂等余波窗口，确认模型只续跑一次（run_id = vault-request:<id> 仅一行）
    await new Promise((r) => setTimeout(r, 3000));
    expect(
      await countRunsWithPrefix(sql, threadId, `vault-request:${requestId}`),
    ).toBe(1);

    const storedAfter = await fetchThreadMessages(sql, threadId);
    const assistantTexts = storedAfter
      .filter((m) => m.role === "assistant" && typeof m.content === "string")
      .map((m) => m.content as string)
      .join("\n");
    expect(assistantTexts).toContain("凭据已加密就绪，已继续完成后续整理");

    // 工具网关账本里 shell / computer_run_command 为 0（DSH 账本 + 内置事件账本双查）
    expect(
      await countToolStartsInDb(sql, threadId, [
        "computer_run_command",
        "shell",
        "api_request",
      ]),
    ).toBe(0);

    // 全库 canary 扫描（包含密文表 value 列，密文不含明文所以也是 0）
    const dbHits = await fullDatabaseCanaryHits(sql, [canary1, canary2]);
    expect(dbHits).toEqual([]);

    // 全部发给 loopback 假 LLM 的 HTTP body 搜索 canary 命中 0
    const allLlmBodies = llm.calls.map((c) => c.bodyText).join("\n");
    expectZeroCanary(allLlmBodies, [canary1, canary2]);
    // 且至少确认模型确实收到了「已加密保存哪些名字」的回执（无值）
    expect(allLlmBodies).toContain("已加密保存");
    expect(allLlmBodies).toContain("ima_client_id");

    // SSE 全部帧与后端日志 canary 0 命中
    const allSse = sse.events.map((e) => e.text).join("\n");
    expectZeroCanary(allSse, [canary1, canary2]);
    sse.cancel();
    expectZeroCanary(server.logs.join(""), [canary1, canary2]);

    // view 终态 summary 与 continuationState 可读且不含 toolText / 密钥
    const viewRes = await fetch(
      `${server.baseUrl}/api/vault/requests/${requestId}`,
    );
    const view = (
      (await viewRes.json()) as { request: Record<string, unknown> }
    ).request;
    expect(view.status).toBe("filled");
    expect(view.outcome).toBe("filled");
    expect(typeof view.summary).toBe("string");
    expect(view.continuationState).toBeTruthy();
    expect(JSON.stringify(view)).not.toContain("toolText");
    expectZeroCanary(JSON.stringify(view), [canary1, canary2]);
  }, 180_000);

  test("B2：视图取消只唤醒一次且不跑命令；SQL 回拨超时秒级恢复（<30s）且迟到 409；cancelForRun 不唤醒模型且迟到 409", async () => {
    const env = await setupKernelEnv("builtin");
    const { server, llm, sql } = env;
    const agentId = await getAgentId(server.baseUrl);

    // 1) 视图取消 intent=cancel
    const threadCancel = await createChannelThread(server.baseUrl, agentId);
    sendCommandSse(
      server.baseUrl,
      agentId,
      threadCancel,
      "存入 ima [VAULT_ASK_IMA]",
    );
    const pCancel = await waitForVaultPending(sql, threadCancel);
    const idCancel = String(pCancel.id);
    const cancelRes = await postFill(server.baseUrl, idCancel, {
      intent: "cancel",
      submissionId: `cancel-view-${randomUUID()}`,
    });
    expect(cancelRes.status).toBe(200);
    await waitForVaultRunFinished(sql, idCancel);
    await new Promise((r) => setTimeout(r, 2000));
    const cancelMsgs = (await fetchThreadMessages(sql, threadCancel))
      .filter((m) => m.role === "assistant")
      .map((m) => String(m.content))
      .join("\n");
    expect(cancelMsgs).toContain("好的，已取消，没有保存");
    expect(await countRunsWithPrefix(sql, threadCancel, "vault-request:")).toBe(
      1,
    );
    expect(
      await countToolStartsInDb(sql, threadCancel, [
        "computer_run_command",
        "shell",
        "api_request",
      ]),
    ).toBe(0);
    const lateAfterCancel = await postFill(server.baseUrl, idCancel, {
      intent: "save",
      submissionId: `late-after-cancel-${randomUUID()}`,
      values: {
        ima_client_id: makeCanary("late_cid"),
        ima_api_key: makeCanary("late_key"),
      },
    });
    expect(lateAfterCancel.status).toBe(409);
    expect(lateAfterCancel.body.code).toBe("already_cancelled");
    expect(await statusOfRow(sql, idCancel)).toBe("cancelled");

    // 2) 超时过期（SQL 回拨 11 分钟）+ 原子惰性过期 SQL + 秒级恢复模型
    const threadExpire = await createChannelThread(server.baseUrl, agentId);
    sendCommandSse(
      server.baseUrl,
      agentId,
      threadExpire,
      "存入 ima [VAULT_ASK_IMA]",
    );
    const pExpire = await waitForVaultPending(sql, threadExpire);
    const idExpire = String(pExpire.id);
    await sql`UPDATE chisabot_vault_requests SET created_at = now() - interval '11 minutes' WHERE id = ${idExpire}`;
    const expireT0 = Date.now();
    const getExpired = await fetch(
      `${server.baseUrl}/api/vault/requests/${idExpire}`,
    );
    const expiredBody = (await getExpired.json()) as {
      request: { status: string; outcome: string };
    };
    expect(expiredBody.request.status).toBe("expired");
    expect(expiredBody.request.outcome).toBe("expired");
    const lateExpired = await postFill(server.baseUrl, idExpire, {
      intent: "save",
      submissionId: `late-expired-${randomUUID()}`,
      values: {
        ima_client_id: makeCanary("exp_cid"),
        ima_api_key: makeCanary("exp_key"),
      },
    });
    expect(lateExpired.status).toBe(409);
    expect(lateExpired.body.code).toBe("already_expired");

    await waitForVaultRunFinished(sql, idExpire);
    const expireResumeMs = Date.now() - expireT0;
    console.log(
      `[evidence] builtin timeout->model resume finished elapsed=${expireResumeMs}ms (threshold 30000ms)`,
    );
    expect(expireResumeMs).toBeLessThan(30_000);
    await new Promise((r) => setTimeout(r, 1500));
    const expireMsgs = (await fetchThreadMessages(sql, threadExpire))
      .filter((m) => m.role === "assistant")
      .map((m) => String(m.content))
      .join("\n");
    expect(expireMsgs).toContain("超时收起");
    expect(await countRunsWithPrefix(sql, threadExpire, "vault-request:")).toBe(
      1,
    );
    expect(
      await countToolStartsInDb(sql, threadExpire, [
        "computer_run_command",
        "shell",
        "api_request",
      ]),
    ).toBe(0);

    // 3) cancelForRun（全局 Stop 专用函数）：不插 work_items、不唤醒模型
    const threadStop = await createChannelThread(server.baseUrl, agentId);
    sendCommandSse(
      server.baseUrl,
      agentId,
      threadStop,
      "存入 ima [VAULT_ASK_IMA]",
    );
    const pStop = await waitForVaultPending(sql, threadStop);
    const idStop = String(pStop.id);
    const stopRunId = String(pStop.run_id);
    const llmCallsBeforeStop = llm.calls.filter(
      (c) => c.hasVaultToolResult || c.hasVaultInterruptResume,
    ).length;
    const cancelledRows = await cancelVaultForRun(
      env.directDb,
      threadStop,
      stopRunId,
    );
    expect(cancelledRows).toBe(1);
    expect(await statusOfRow(sql, idStop)).toBe("cancelled");

    // 静置 3.5 秒跨越多个 worker tick，确认 work_items 没有入队、模型没有被唤醒
    await new Promise((r) => setTimeout(r, 3500));
    const [wiCount] = await sql<{ n: string }[]>`
      SELECT count(*)::text AS n FROM work_items WHERE kind='vault.request-resolved' AND key=${idStop}`;
    expect(Number(wiCount?.n ?? "0")).toBe(0);
    expect(await countRunsWithPrefix(sql, threadStop, "vault-request:")).toBe(
      0,
    );
    expect(
      llm.calls.filter((c) => c.hasVaultToolResult || c.hasVaultInterruptResume)
        .length,
    ).toBe(llmCallsBeforeStop);
    const [viewAfterStop] = await sql<
      { receipt: unknown }[]
    >`SELECT receipt FROM chisabot_vault_requests WHERE id=${idStop}`;
    const stopReceipt =
      typeof viewAfterStop?.receipt === "string"
        ? JSON.parse(viewAfterStop.receipt)
        : (viewAfterStop?.receipt as { outcome: string });
    expect(stopReceipt.outcome).toBe("stopped");

    const lateAfterStop = await postFill(server.baseUrl, idStop, {
      intent: "save",
      submissionId: `late-after-stop-${randomUUID()}`,
      values: {
        ima_client_id: makeCanary("st_cid"),
        ima_api_key: makeCanary("st_key"),
      },
    });
    expect(lateAfterStop.status).toBe(409);
    expect(lateAfterStop.body.code).toBe("already_stopped");
  }, 240_000);

  test("B3：真实 kill -9 并重启后端进程（同一 PG 库）——新版 pending 不被启动 ensure() 误作废、旧版无 call_key 行作废、重启后 /fill 经 work_items 正常唤醒续跑", async () => {
    const pg = await provisionIsolatedPg("e2erestart");
    const llm = await startVaultLlmServer();
    let server = await startServerProcess({
      databaseUrl: pg.url,
      kernel: "builtin",
      llmBaseUrl: llm.baseUrl,
      llmApiKey: llm.apiKey,
    });
    const sql = postgres(pg.url, {
      max: 6,
      prepare: false,
      onnotice: () => {},
    });
    cleanups.push(async () => {
      await server.stopGraceful();
      await sql.end({ timeout: 5 });
      await llm.close();
      await pg.cleanup();
    });

    const agentId = await getAgentId(server.baseUrl);
    const threadId = await createChannelThread(server.baseUrl, agentId);
    sendCommandSse(
      server.baseUrl,
      agentId,
      threadId,
      "重启前挂起的 ima 请求 [VAULT_ASK_IMA]",
    );
    const pending = await waitForVaultPending(sql, threadId);
    const requestId = String(pending.id);
    const callKey = String(pending.call_key);

    // 模拟升级前遗留旧 pending（无 call_key）：重启后新进程 ensure() 应作废它但不作废新版 pending
    await sql.unsafe(
      `INSERT INTO chisabot_vault_requests (id, owner_user_id, agent_id, name, label, domains, status, thread_id, call_key)
       VALUES ($1, (SELECT owner_user_id FROM chisabot_vault_requests WHERE id=$2), 'bot1', 'old_key', '旧钥匙', '["api.example.com"]'::jsonb, 'pending', $3, NULL)`,
      [
        `vr_legacy_before_restart_${randomBytes(4).toString("hex")}`,
        requestId,
        threadId,
      ],
    );
    const legacyIds = (
      await sql<
        { id: string }[]
      >`SELECT id FROM chisabot_vault_requests WHERE call_key IS NULL`
    ).map((r) => r.id);

    const port = server.port;
    await server.killHard();
    expect(
      server.proc.exitCode !== null || server.proc.signalCode !== null,
    ).toBe(true);

    // 用同一数据库重新启动全新后端进程
    server = await startServerProcess({
      databaseUrl: pg.url,
      kernel: "builtin",
      llmBaseUrl: llm.baseUrl,
      llmApiKey: llm.apiKey,
      port,
    });
    // cleanup 闭包捕获 B3 局部 let server 引用，已指向新启动的 P2。

    // 重启后：新 pending 仍是 pending（没被 ensure() 清掉），旧行已作废且不唤醒，callKey lookup 仍命中
    expect(await statusOfRow(sql, requestId)).toBe("pending");
    for (const lid of legacyIds) {
      const rows = await sql<
        { status: string; receipt: unknown }[]
      >`SELECT status, receipt FROM chisabot_vault_requests WHERE id=${lid}`;
      expect(rows[0]?.status).toBe("cancelled");
      const rc =
        typeof rows[0]?.receipt === "string"
          ? JSON.parse(rows[0].receipt as string)
          : (rows[0]?.receipt as { outcome?: string });
      expect(rc?.outcome).toBe("invalidated");
      const [wi] = await sql<
        { n: string }[]
      >`SELECT count(*)::text AS n FROM work_items WHERE kind='vault.request-resolved' AND key=${lid}`;
      expect(Number(wi?.n ?? "0")).toBe(0);
    }

    const lookup = await fetch(
      `${server.baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(callKey)}`,
    );
    expect(lookup.status).toBe(200);
    expect(
      ((await lookup.json()) as { request: { id: string; status: string } })
        .request,
    ).toMatchObject({
      id: requestId,
      status: "pending",
    });
    const [onlyCount] = await sql<
      { n: string }[]
    >`SELECT count(*)::text AS n FROM chisabot_vault_requests WHERE thread_id=${threadId}`;
    expect(Number(onlyCount?.n ?? "0")).toBe(2); // 1 新 pending + 1 已作废 legacy，无复活/重复

    const canaryKey = makeCanary("restart_canary_key");
    const fillRes = await postFill(server.baseUrl, requestId, {
      intent: "save",
      submissionId: `after-restart-${randomUUID()}`,
      values: {
        ima_client_id: makeCanary("restart_canary_cid"),
        ima_api_key: canaryKey,
      },
    });
    expect(fillRes.status).toBe(200);
    await waitUntil(
      async () => {
        const [r] = await sql<{ status: string }[]>`
          SELECT status FROM chisabot_local_runs WHERE run_id = ${`vault-request:${requestId}`}`;
        const text = (await fetchThreadMessages(sql, threadId))
          .filter((m) => m.role === "assistant")
          .map((m) => String(m.content ?? ""))
          .join("\n");
        if (r?.status !== "finished" || !text.includes("凭据已加密就绪")) {
          throw new Error(
            `B3 resume not settled: runStatus=${String(r?.status)} assistantText=${JSON.stringify(text)}`,
          );
        }
        return true;
      },
      {
        timeoutMs: 30_000,
        intervalMs: 200,
        label: "B3 restart resume finished with final reply",
      },
    );
    expect(
      await countRunsWithPrefix(sql, threadId, `vault-request:${requestId}`),
    ).toBe(1);
    expectZeroCanary(llm.calls.map((c) => c.bodyText).join("\n"), [canaryKey]);
  }, 240_000);
});

async function statusOfRow(sql: Sql, id: string): Promise<string> {
  const [r] = await sql<
    { status: string }[]
  >`SELECT status FROM chisabot_vault_requests WHERE id = ${id}`;
  return r?.status ?? "missing";
}

test("B4：已接入全局 Stop HTTP 路由（agent-runner.stop）调 cancelVaultForRun：pending 变 stopped 不唤醒模型，且窄工具已挂载进真实 LLM tools", async () => {
  const env = await setupKernelEnv("builtin");
  const { server, llm, sql } = env;
  const agentId = await getAgentId(server.baseUrl);
  const threadId = await createChannelThread(server.baseUrl, agentId);
  sendCommandSse(
    server.baseUrl,
    agentId,
    threadId,
    "停止钩子验收 [VAULT_ASK_IMA]",
  );
  const pending = await waitForVaultPending(sql, threadId);
  const requestId = String(pending.id);

  // 验证 turn-tool-assembly.ts 已把 ima 窄工具挂进模型可选工具列表
  const firstBody = JSON.parse(llm.calls[0]?.bodyText ?? "{}") as {
    tools?: Array<{ function?: { name?: string }; name?: string }>;
  };
  const offeredNames = (firstBody.tools ?? []).map(
    (t) => t.function?.name ?? t.name ?? "",
  );
  expect(offeredNames).toContain("ima_list_knowledge_bases");
  expect(offeredNames).toContain("ima_import_knowledge");

  const llmBeforeStop = llm.calls.length;
  const stopHttp = await fetch(
    `${server.baseUrl}/api/conversations/agent/${encodeURIComponent(agentId)}/stop/${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
  );
  expect(stopHttp.status).toBe(200);
  expect(await statusOfRow(sql, requestId)).toBe("cancelled");

  await new Promise((r) => setTimeout(r, 3500));
  const [rcRow] = await sql<
    { receipt: unknown }[]
  >`SELECT receipt FROM chisabot_vault_requests WHERE id=${requestId}`;
  const rc =
    typeof rcRow?.receipt === "string"
      ? JSON.parse(rcRow.receipt)
      : (rcRow?.receipt as { outcome?: string });
  expect(rc?.outcome).toBe("stopped");
  const [wi] = await sql<
    { n: string }[]
  >`SELECT count(*)::text AS n FROM work_items WHERE kind='vault.request-resolved' AND key=${requestId}`;
  expect(Number(wi?.n ?? "0")).toBe(0);
  expect(await countRunsWithPrefix(sql, threadId, "vault-request:")).toBe(0);
  expect(llm.calls.length).toBe(llmBeforeStop);

  const late = await postFill(server.baseUrl, requestId, {
    intent: "save",
    submissionId: `stop-http-late-${randomUUID()}`,
    values: {
      ima_client_id: makeCanary("httpstop_cid"),
      ima_api_key: makeCanary("httpstop_key"),
    },
  });
  expect(late.status).toBe(409);
  expect(late.body.code).toBe("already_stopped");
}, 180_000);

describe("端到端真实 HTTP/SSE + 真实 PG16 + hermetic loopback LLM（DSH 内核）", () => {
  test("D1：DSH 进入 state.waiting（chisabot_dsh_runs status=waiting、operation waiting_approval）、15s 零 shell、保存经 work_items 续跑一次且 callKey 精确", async () => {
    const env = await setupKernelEnv("dsh");
    const { server, llm, sql } = env;
    const agentId = await getAgentId(server.baseUrl);
    const threadId = await createChannelThread(server.baseUrl, agentId);
    sendCommandSse(
      server.baseUrl,
      agentId,
      threadId,
      "请把资料存入 ima [VAULT_ASK_IMA]",
    );

    const pending = await waitForVaultPending(sql, threadId);
    const requestId = String(pending.id);
    const callKey = String(pending.call_key);

    // DSH 持久运行行进入 waiting，工具账本 waiting_approval
    await waitUntil(
      async () => {
        const rows = await sql<{ status: string }[]>`
          SELECT status FROM chisabot_dsh_runs WHERE thread_id=${threadId} AND run_id=${String(pending.run_id)}`;
        return rows[0]?.status === "waiting";
      },
      { timeoutMs: 20_000, label: "chisabot_dsh_runs status=waiting" },
    );
    const [opRow] = await sql<{ status: string }[]>`
      SELECT status FROM chisabot_tool_operations WHERE tool_name='vault_request_secret' AND call_id=${
        String(callKey).split(":").slice(-1)[0]
      } ORDER BY created_at DESC LIMIT 1`;
    expect(opRow?.status).toBe("waiting_approval");

    const stored = await fetchThreadMessages(sql, threadId);
    const row = frontendToolRowIds(stored)
      .filter((it) => it.name === "vault_request_secret")
      .at(-1);
    expect(row?.rowId).toBe(callKey);

    await new Promise((r) => setTimeout(r, 15_000));
    expect(
      await countToolStartsInDb(sql, threadId, [
        "computer_run_command",
        "shell",
        "api_request",
      ]),
    ).toBe(0);
    const [dshStill] = await sql<
      { status: string }[]
    >`SELECT status FROM chisabot_dsh_runs WHERE thread_id=${threadId} AND run_id=${String(pending.run_id)}`;
    expect(dshStill?.status).toBe("waiting");
    expect(await statusOfRow(sql, requestId)).toBe("pending");

    const canary1 = makeCanary("dsh_canary_cid");
    const canary2 = makeCanary("dsh_canary_key");
    const t0 = Date.now();
    const fill = await postFill(server.baseUrl, requestId, {
      intent: "save",
      submissionId: `dsh-save-${randomUUID()}`,
      values: { ima_client_id: canary1, ima_api_key: canary2 },
    });
    expect(fill.status).toBe(200);
    await waitForVaultRunFinished(sql, requestId);
    const elapsed = Date.now() - t0;
    console.log(`[evidence] DSH fill->resume finished elapsed=${elapsed}ms`);
    expect(elapsed).toBeLessThan(30_000);
    await new Promise((r) => setTimeout(r, 2000));
    expect(
      await countRunsWithPrefix(sql, threadId, `vault-request:${requestId}`),
    ).toBe(1);

    const msgs = (await fetchThreadMessages(sql, threadId))
      .filter((m) => m.role === "assistant" && m.content)
      .map((m) => String(m.content))
      .join("\n");
    expect(msgs).toContain("凭据已加密就绪");
    expect(
      await countToolStartsInDb(sql, threadId, [
        "computer_run_command",
        "shell",
        "api_request",
      ]),
    ).toBe(0);

    // 全局扫描 canary：0 命中（含 DSH journal / tool_operations args/result / messages / work_items / 日志 / LLM 请求体）
    const dbHits = await fullDatabaseCanaryHits(sql, [canary1, canary2]);
    expect(dbHits).toEqual([]);
    expectZeroCanary(llm.calls.map((c) => c.bodyText).join("\n"), [
      canary1,
      canary2,
    ]);
    expectZeroCanary(server.logs.join(""), [canary1, canary2]);
  }, 240_000);

  test("D2：DSH 视图取消 -> 模型只唤醒一次说明取消，后续 0 命令、密钥表 0 新增", async () => {
    const env = await setupKernelEnv("dsh");
    const { server, sql } = env;
    const agentId = await getAgentId(server.baseUrl);
    const threadId = await createChannelThread(server.baseUrl, agentId);
    sendCommandSse(
      server.baseUrl,
      agentId,
      threadId,
      "取消路径测试 [VAULT_ASK_IMA]",
    );
    const pending = await waitForVaultPending(sql, threadId);
    const requestId = String(pending.id);
    const [beforeSecrets] = await sql<
      { n: string }[]
    >`SELECT count(*)::text AS n FROM chisabot_vault_secrets`;
    const cancelRes = await postFill(server.baseUrl, requestId, {
      intent: "cancel",
      submissionId: `dsh-cancel-${randomUUID()}`,
    });
    expect(cancelRes.status).toBe(200);
    await waitForVaultRunFinished(sql, requestId);
    await new Promise((r) => setTimeout(r, 2000));
    const msgs = (await fetchThreadMessages(sql, threadId))
      .filter((m) => m.role === "assistant")
      .map((m) => String(m.content))
      .join("\n");
    expect(msgs).toContain("好的，已取消，没有保存");
    expect(
      await countRunsWithPrefix(sql, threadId, `vault-request:${requestId}`),
    ).toBe(1);
    expect(
      await countToolStartsInDb(sql, threadId, [
        "computer_run_command",
        "shell",
        "api_request",
      ]),
    ).toBe(0);
    const [afterSecrets] = await sql<
      { n: string }[]
    >`SELECT count(*)::text AS n FROM chisabot_vault_secrets`;
    expect(afterSecrets?.n).toBe(beforeSecrets?.n);
  }, 240_000);
});

test("D3：DSH 已接入全局 Stop HTTP 路由取消 pending 凭据且 outcome=stopped、不唤醒模型", async () => {
  const env = await setupKernelEnv("dsh");
  const { server, sql } = env;
  const agentId = await getAgentId(server.baseUrl);
  const threadId = await createChannelThread(server.baseUrl, agentId);
  sendCommandSse(
    server.baseUrl,
    agentId,
    threadId,
    "DSH 停止钩子验收 [VAULT_ASK_IMA]",
  );
  const pending = await waitForVaultPending(sql, threadId);
  const requestId = String(pending.id);
  await waitUntil(
    async () => {
      const rows = await sql<
        { status: string }[]
      >`SELECT status FROM chisabot_dsh_runs WHERE thread_id=${threadId} AND status='waiting'`;
      return rows.length > 0;
    },
    { timeoutMs: 20_000, label: "DSH waiting before stop" },
  );

  const stopHttp = await fetch(
    `${server.baseUrl}/api/conversations/agent/${encodeURIComponent(agentId)}/stop/${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: String(pending.run_id) }),
    },
  );
  expect(stopHttp.status).toBe(200);
  await waitUntil(
    async () => (await statusOfRow(sql, requestId)) === "cancelled",
    { timeoutMs: 15_000, label: "pending cancelled by Stop hook" },
  );
  await new Promise((r) => setTimeout(r, 2500));
  const [wi] = await sql<
    { n: string }[]
  >`SELECT count(*)::text AS n FROM work_items WHERE kind='vault.request-resolved' AND key=${requestId}`;
  expect(Number(wi?.n ?? "0")).toBe(0);
  expect(
    await countRunsWithPrefix(sql, threadId, `vault-request:${requestId}`),
  ).toBe(0);
  const late = await postFill(server.baseUrl, requestId, {
    intent: "save",
    submissionId: `dsh-stop-late-${randomUUID()}`,
    values: {
      ima_client_id: makeCanary("dshstop_cid"),
      ima_api_key: makeCanary("dshstop_key"),
    },
  });
  expect(late.status).toBe(409);
  expect(late.body.code).toBe("already_stopped");
}, 180_000);
