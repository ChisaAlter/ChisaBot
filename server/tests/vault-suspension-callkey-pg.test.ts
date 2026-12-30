import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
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
import {
  type LlmScriptDecision,
  provisionIsolatedPg,
  startVaultLlmServer,
  TEST_ENCRYPTION_KEY,
  waitUntil,
} from "./vault-test-harness";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

type Sql = ReturnType<typeof postgres>;

type VisibleItem = {
  kind: string;
  id: string;
  toolCall?: { id?: string; function?: { name?: string } };
  result?: unknown;
};

let projectWithRealFrontend: ((messages: unknown) => VisibleItem[]) | undefined;

beforeAll(async () => {
  const chatMessagesPath = path.join(
    REPO_ROOT,
    "app/src/components/channels/chat-messages.ts",
  );
  const scheduleFiredPath = path.join(
    REPO_ROOT,
    "app/src/lib/schedule-fired.ts",
  );
  // 非字面量动态 import：Bun 运行时解析 app 侧 @/ 别名，tsc 不做跨 tsconfig 静态解析。
  const chatMod = (await import(chatMessagesPath)) as {
    toVisibleChatItems: (messages: unknown) => VisibleItem[];
  };
  const schedMod = (await import(scheduleFiredPath)) as {
    collapseScheduleRuns: (messages: unknown) => unknown;
  };
  projectWithRealFrontend = (messages) =>
    chatMod.toVisibleChatItems(schedMod.collapseScheduleRuns(messages));
});

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("\n");
  }
  return "";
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
}

type RunningServer = {
  proc: ChildProcess;
  baseUrl: string;
  port: number;
  logs: string[];
  homeDir: string;
  dshRoot?: string;
  stop: () => Promise<void>;
};

const spawnedServers = new Set<RunningServer>();

async function startRealServer(opts: {
  databaseUrl: string;
  kernel: "builtin" | "dsh";
  llmBaseUrl: string;
  llmApiKey: string;
  computerUrl?: string;
  port?: number;
  extraEnv?: Record<string, string>;
}): Promise<RunningServer> {
  const port = opts.port ?? (await freePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "cb-vault-fix-home-"));
  const logs: string[] = [];
  let dshRoot: string | undefined;
  if (opts.kernel === "dsh") {
    dshRoot = mkdtempSync(path.join(os.tmpdir(), "cb-vault-fix-dsh-"));
    for (const entry of ["package.json", "src", "node_modules"]) {
      symlinkSync(
        path.join(REPO_ROOT, "runtime", "dsh", entry),
        path.join(dshRoot, entry),
      );
    }
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    CHISABOT_SINGLE_USER: "true",
    HOME: homeDir,
    DATABASE_URL: opts.databaseUrl,
    CHISABOT_RUNTIME_MODE: "local",
    CHISABOT_BIND_HOST: "127.0.0.1",
    CHISABOT_AGENT_KERNEL: opts.kernel,
    PORT: String(port),
    SERVER_PORT: String(port),
    TENANT_PACKAGE_DIR: "examples/zh-CN",
    KEY_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    OPENAI_BASE_URL: opts.llmBaseUrl,
    OPENAI_API_KEY: opts.llmApiKey,
    SL_ENABLED: "false",
    CHISABOT_OPS_METRICS_PATH: path.join(homeDir, "ops-metrics.json"),
    DO_NOT_TRACK: "1",
    NODE_ENV: "test",
    ...opts.extraEnv,
  };
  if (opts.computerUrl) {
    env.AGENT_COMPUTER_URL = opts.computerUrl;
    env.AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS = "true";
    env.COMPUTER_TOKEN = "vault-fix-computer-token";
  }
  if (dshRoot) env.CHISABOT_DSH_ROOT = dshRoot;
  for (const k of Object.keys(opts.extraEnv ?? {})) {
    if (opts.extraEnv?.[k] === undefined) delete env[k];
  }

  const proc = spawn(process.execPath, ["server/src/index.ts"], {
    cwd: REPO_ROOT,
    env: env as Record<string, string>,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout?.on("data", (c) => {
    if (logs.length < 20_000) logs.push(String(c));
  });
  proc.stderr?.on("data", (c) => {
    if (logs.length < 20_000) logs.push(String(c));
  });

  const srv: RunningServer = {
    proc,
    baseUrl,
    port,
    logs,
    homeDir,
    ...(dshRoot ? { dshRoot } : {}),
    stop: async () => {
      if (!spawnedServers.has(srv)) return;
      spawnedServers.delete(srv);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // already exited
          }
        }, 10_000);
        await once(proc, "exit").catch(() => undefined);
        clearTimeout(timer);
      }
      cleanupDshChildren(dshRoot);
      if (dshRoot) rmSync(dshRoot, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    },
  };
  spawnedServers.add(srv);

  try {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (proc.exitCode !== null) {
        throw new Error(
          `server exited early (${proc.exitCode}): ${logs.join("").slice(-2500)}`,
        );
      }
      try {
        if ((await fetch(`${baseUrl}/api/version`)).ok) break;
      } catch {
        // not ready yet
      }
      if (Date.now() > deadline) {
        throw new Error(`server boot timeout: ${logs.join("").slice(-2500)}`);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  } catch (error) {
    await srv.stop();
    throw error;
  }
  return srv;
}

async function getAgentId(baseUrl: string, cookie?: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/agents`, {
    headers: cookie ? { cookie } : {},
  });
  const body = (await res.json()) as
    | Array<{ id: string }>
    | { agents?: Array<{ id: string }> };
  const list = Array.isArray(body) ? body : (body.agents ?? []);
  const first = list[0];
  if (!first) throw new Error("no agents returned");
  return first.id;
}

async function createChannelThread(
  baseUrl: string,
  agentId: string,
  cookie?: string,
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/channels`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie, origin: baseUrl } : {}),
    },
    body: JSON.stringify({ agentIds: [agentId] }),
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`create channel failed ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as { channel: { threadId: string } };
  return body.channel.threadId;
}

type SseCollector = {
  events: Array<Record<string, unknown>>;
  done: Promise<void>;
  cancel: () => void;
};

function sendCommand(
  baseUrl: string,
  agentId: string,
  threadId: string,
  content: string,
  opts?: { cookie?: string; forwardedProps?: Record<string, unknown> },
): SseCollector {
  const controller = new AbortController();
  const events: Array<Record<string, unknown>> = [];
  const done = (async () => {
    try {
      const res = await fetch(
        `${baseUrl}/api/conversations/${encodeURIComponent(threadId)}/commands`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(opts?.cookie ? { cookie: opts.cookie, origin: baseUrl } : {}),
          },
          body: JSON.stringify({
            agentId,
            input: {
              runId: randomUUID(),
              messages: [{ id: randomUUID(), role: "user", content }],
              tools: [],
              context: [],
              state: {},
              ...(opts?.forwardedProps
                ? { forwardedProps: opts.forwardedProps }
                : {}),
            },
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok || !res.body) {
        events.push({
          type: "HTTP_ERROR",
          status: res.status,
          text: await res.text(),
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
          const sep = buf.indexOf("\n\n");
          if (sep === -1) break;
          const frame = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              events.push(
                JSON.parse(line.slice(5).trim()) as Record<string, unknown>,
              );
            } catch {
              // keepalive frame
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

type VaultRow = {
  id: string;
  owner_user_id: string;
  thread_id: string | null;
  status: string;
  call_key: string | null;
  name: string;
  service: string | null;
};

async function vaultRowsByThread(
  sql: Sql,
  threadId: string,
): Promise<VaultRow[]> {
  return sql<VaultRow[]>`
    SELECT id, owner_user_id, thread_id, status, call_key, name, service
    FROM chisabot_vault_requests
    WHERE thread_id = ${threadId}
    ORDER BY created_at ASC, id ASC`;
}

async function fetchThreadMessages(
  sql: Sql,
  threadId: string,
): Promise<Array<Record<string, unknown>>> {
  const [row] = await sql<{ messages: Array<Record<string, unknown>> }[]>`
    SELECT messages FROM chisabot_local_threads WHERE id = ${threadId}`;
  return row?.messages ?? [];
}

async function projectedVaultRows(
  sql: Sql,
  threadId: string,
): Promise<VisibleItem[]> {
  if (!projectWithRealFrontend) {
    throw new Error("frontend toVisibleChatItems not loaded");
  }
  const messages = await fetchThreadMessages(sql, threadId);
  return projectWithRealFrontend(messages).filter(
    (it) =>
      it.kind === "tool" &&
      it.toolCall?.function?.name === "vault_request_secret",
  );
}

async function assertTripleAlignment(input: {
  sql: Sql;
  baseUrl: string;
  threadId: string;
  row: VaultRow;
  cookie?: string;
}) {
  const callKey = String(input.row.call_key ?? "");
  expect(callKey.length).toBeGreaterThan(0);
  expect(callKey.length).toBeLessThanOrEqual(200);
  await waitUntil(
    async () => {
      const projected = await projectedVaultRows(input.sql, input.threadId);
      const matches = projected.filter((it) => it.id === callKey);
      if (matches.length !== 1) {
        throw new Error(
          `expected 1 projected tool row for call_key=${callKey} rowId=${input.row.id} status=${input.row.status}, got ${matches.length}; all vault projected=${JSON.stringify(projected.map((it) => ({ id: it.id, name: it.toolCall?.function?.name })))}`,
        );
      }
      const projectedToolId = matches[0]?.toolCall?.id;
      if (projectedToolId !== callKey) {
        throw new Error(
          `projected toolCall.id mismatch for call_key=${callKey} rowId=${input.row.id}: got ${String(projectedToolId)}`,
        );
      }
      const [dbRow] = await input.sql<{ status: string; call_key: string }[]>`
        SELECT status, call_key FROM chisabot_vault_requests WHERE id = ${input.row.id}`;
      if (!dbRow || dbRow.call_key !== callKey) {
        throw new Error(
          `vault row ${input.row.id} missing or call_key changed: ${JSON.stringify(dbRow ?? null)}`,
        );
      }
      const res = await fetch(
        `${input.baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(callKey)}`,
        { headers: input.cookie ? { cookie: input.cookie } : {} },
      );
      if (res.status !== 200) {
        throw new Error(
          `lookup ${callKey} returned status ${res.status}, expected 200`,
        );
      }
      const body = (await res.json()) as {
        request: { id: string; status: string };
      };
      if (
        body.request.id !== input.row.id ||
        body.request.status !== dbRow.status
      ) {
        throw new Error(
          `lookup mismatch for call_key=${callKey}: got id=${body.request.id} status=${body.request.status}, expected id=${input.row.id} status=${dbRow.status}`,
        );
      }
      return true;
    },
    {
      timeoutMs: 20_000,
      intervalMs: 200,
      label: `triple alignment callKey=${callKey} rowId=${input.row.id}`,
    },
  );
}

async function waitThreadUnlocked(sql: Sql, threadId: string) {
  await waitUntil(
    async () => {
      const [r] = await sql<{ run_id: string | null }[]>`
        SELECT run_id FROM chisabot_local_threads WHERE id = ${threadId}`;
      return Boolean(r && r.run_id === null);
    },
    { timeoutMs: 20_000, intervalMs: 100, label: `thread ${threadId} lock` },
  );
}

async function waitVaultResumeFinished(sql: Sql, requestId: string) {
  try {
    return await waitUntil(
      async () => {
        const rows = await sql<{ status: string }[]>`
          SELECT status FROM chisabot_local_runs WHERE run_id = ${`vault-request:${requestId}`}`;
        const st = rows[0]?.status;
        return st === "finished" || st === "stopped" || st === "error"
          ? rows[0]
          : null;
      },
      { timeoutMs: 30_000, intervalMs: 150, label: `resume ${requestId}` },
    );
  } catch (err) {
    const wi = await sql<
      Array<Record<string, unknown>>
    >`SELECT key, attempts, last_error, finished_at, claimed_by, lease_until, run_at FROM work_items WHERE kind = 'vault.request-resolved' AND key = ${requestId}`;
    const runs = await sql<
      Array<Record<string, unknown>>
    >`SELECT run_id, status, thread_id FROM chisabot_local_runs WHERE run_id = ${`vault-request:${requestId}`}`;
    throw new Error(
      `${err instanceof Error ? err.message : String(err)} | work_items=${JSON.stringify(wi)} | local_runs=${JSON.stringify(runs)}`,
    );
  }
}

async function postFill(
  baseUrl: string,
  requestId: string,
  body: Record<string, unknown>,
  cookie?: string,
) {
  const res = await fetch(
    `${baseUrl}/api/vault/requests/${encodeURIComponent(requestId)}/fill`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    },
  );
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body: json };
}

function hasReceiptAfterTail(tail: Array<Record<string, unknown>>): boolean {
  return tail.some(
    (m) =>
      (m.role === "tool" || m.role === "user") &&
      messageText(m.content).includes("⟦vault:"),
  );
}

describe("凭据 callKey 与挂起副作用隔离：真实 server 子进程 + 真 PG16 + 真前端 toVisibleChatItems 对账", () => {
  let pg: { url: string; cleanup: () => Promise<void> };
  let sql: Sql;

  let builtinLlm: Awaited<ReturnType<typeof startVaultLlmServer>>;
  let builtinServer: RunningServer;
  let fakeComputer: ReturnType<typeof Bun.serve>;
  const execCalls: string[] = [];
  const httpRequests: string[] = [];

  type TokenHandler = (
    tail: Array<Record<string, unknown>>,
  ) => LlmScriptDecision;
  const tokenHandlers = new Map<string, TokenHandler>();

  function makeToken(handler: TokenHandler): string {
    const tok = `tok_${randomBytes(8).toString("hex")}`;
    tokenHandlers.set(tok, handler);
    return tok;
  }

  const simpleCall0VaultScript = () => {
    const handler: TokenHandler = (tail) => {
      if (hasReceiptAfterTail(tail)) {
        return { kind: "text", text: "已收到凭据回执，本轮结束" };
      }
      return {
        kind: "tools",
        calls: [
          {
            id: "call_0",
            name: "vault_request_secret",
            arguments: JSON.stringify({ service: "ima" }),
          },
        ],
      };
    };
    return makeToken(handler);
  };

  beforeAll(async () => {
    pg = await provisionIsolatedPg("fs1fs2");
    sql = postgres(pg.url, { max: 16, onnotice: () => {} });

    fakeComputer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith("/exec")) {
          const body = (await req.json().catch(() => ({}))) as {
            command?: string;
          };
          const command = String(body.command ?? "");
          execCalls.push(command);
          httpRequests.push(`${req.method} ${u.pathname}`);
          try {
            const stdout = execSync(command, { timeout: 10_000 }).toString();
            return Response.json({
              ok: true,
              exitCode: 0,
              stdout,
              stderr: "",
              elapsedMs: 5,
            });
          } catch (err) {
            return Response.json({
              ok: false,
              exitCode: 1,
              stdout: "",
              stderr: err instanceof Error ? err.message : String(err),
              elapsedMs: 5,
            });
          }
        }
        httpRequests.push(`${req.method} ${u.pathname}`);
        if (u.pathname === "/run") return Response.json({ run: "run-1" });
        if (u.pathname === "/computers")
          return Response.json({ computers: [] });
        if (u.pathname === "/health") return Response.json({ ok: true });
        return Response.json({ ok: true });
      },
    });

    builtinLlm = await startVaultLlmServer({
      script: ({ messages, bodyText }) => {
        if (
          bodyText.includes("needs_approval") ||
          bodyText.includes('"verdict"')
        ) {
          return {
            kind: "text",
            text: JSON.stringify({
              verdict: "proceed",
              preApproved: false,
              safety: "none",
              reason: "vault fix test allow",
            }),
          };
        }
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m?.role !== "user") continue;
          const text = messageText(m.content);
          const match = text.match(/tok_[a-f0-9]{16}/);
          if (!match) continue;
          const handler = tokenHandlers.get(match[0]);
          if (handler) return handler(messages.slice(i + 1));
        }
        return { kind: "text", text: "ok" };
      },
    });

    builtinServer = await startRealServer({
      databaseUrl: pg.url,
      kernel: "builtin",
      llmBaseUrl: builtinLlm.baseUrl,
      llmApiKey: builtinLlm.apiKey,
      computerUrl: `http://127.0.0.1:${fakeComputer.port}`,
    });
  }, 300_000);

  afterAll(async () => {
    try {
      await Promise.all(
        [...spawnedServers].map((srv) => srv.stop().catch(() => undefined)),
      );
      builtinLlm?.close();
      fakeComputer?.stop(true);
      if (sql) await sql.end({ timeout: 5 });
      await pg?.cleanup();
    } catch {
      // best-effort teardown
    }
  }, 120_000);

  test("F1-1 内置同线程两次相同 raw call_0（先取消、再保存、第三次再发起）：三次各自独立行，callKey=toVisibleChatItems=lookup", async () => {
    const agentId = await getAgentId(builtinServer.baseUrl);
    const threadId = await createChannelThread(builtinServer.baseUrl, agentId);
    const sses: SseCollector[] = [];

    // 第 1 次：call_0 -> pending -> cancel
    sses.push(
      sendCommand(
        builtinServer.baseUrl,
        agentId,
        threadId,
        `第一次凭据 ${simpleCall0VaultScript()}`,
      ),
    );
    const p1 = await waitUntil(
      async () => (await vaultRowsByThread(sql, threadId))[0],
      { timeoutMs: 20_000, label: "p1 pending" },
    );
    expect(p1.status).toBe("pending");
    await waitThreadUnlocked(sql, threadId);
    expect(p1.call_key).toBeTruthy();
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId,
      row: p1,
    });

    const c1 = await postFill(builtinServer.baseUrl, p1.id, {
      intent: "cancel",
      submissionId: `f11-cancel-${randomUUID()}`,
    });
    expect(c1.status).toBe(200);
    expect((await waitVaultResumeFinished(sql, p1.id)).status).toBe("finished");
    await waitThreadUnlocked(sql, threadId);

    // 第 2 次：同 raw call_0 -> 必须是全新 pending，绝不返回第 1 次 cancelled 行
    sses.push(
      sendCommand(
        builtinServer.baseUrl,
        agentId,
        threadId,
        `第二次凭据 ${simpleCall0VaultScript()}`,
      ),
    );
    const p2 = await waitUntil(
      async () =>
        (await vaultRowsByThread(sql, threadId)).find(
          (r) => r.status === "pending",
        ),
      { timeoutMs: 20_000, label: "p2 pending" },
    );
    expect(p2.id).not.toBe(p1.id);
    expect(p2.call_key).toBeTruthy();
    expect(p2.call_key).not.toBe(String(p1.call_key));

    const afterT2Rows = await vaultRowsByThread(sql, threadId);
    expect(afterT2Rows).toHaveLength(2);
    expect(afterT2Rows.find((r) => r.id === p1.id)?.status).toBe("cancelled");
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId,
      row: afterT2Rows.find((r) => r.id === p1.id) ?? p1,
    });
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId,
      row: p2,
    });
    await waitUntil(
      async () => {
        const proj = await projectedVaultRows(sql, threadId);
        const ids = proj.map((it) => it.id).sort();
        const expected = [String(p1.call_key), String(p2.call_key)].sort();
        if (ids.join(",") !== expected.join(",")) {
          throw new Error(
            `expected projected ids ${JSON.stringify(expected)}, got ${JSON.stringify(ids)}`,
          );
        }
        return true;
      },
      { timeoutMs: 20_000, intervalMs: 200, label: "F1-1 T2 projected pair" },
    );

    // 保存第 2 次 -> 正常唤醒续跑 finished
    const canaryCid = `cid_${randomBytes(16).toString("hex")}`;
    const canaryKey = `key_${randomBytes(16).toString("hex")}`;
    const f2 = await postFill(builtinServer.baseUrl, p2.id, {
      intent: "save",
      submissionId: `f11-save-${randomUUID()}`,
      values: { ima_client_id: canaryCid, ima_api_key: canaryKey },
    });
    expect(f2.status).toBe(200);
    expect((await waitVaultResumeFinished(sql, p2.id)).status).toBe("finished");
    await waitThreadUnlocked(sql, threadId);
    const savedRow = (await vaultRowsByThread(sql, threadId)).find(
      (r) => r.id === p2.id,
    );
    if (!savedRow) throw new Error("saved row missing");
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId,
      row: savedRow,
    });

    // 第 3 次：filled 后再来同 raw call_0 -> 又一条全新 pending，旧 filled 保留
    sses.push(
      sendCommand(
        builtinServer.baseUrl,
        agentId,
        threadId,
        `第三次凭据 ${simpleCall0VaultScript()}`,
      ),
    );
    const p3 = await waitUntil(
      async () =>
        (await vaultRowsByThread(sql, threadId)).find(
          (r) => r.status === "pending",
        ),
      { timeoutMs: 20_000, label: "p3 pending" },
    );
    expect([p1.id, p2.id]).not.toContain(p3.id);
    expect(new Set([p1.call_key, p2.call_key, p3.call_key]).size).toBe(3);
    const allRows = await vaultRowsByThread(sql, threadId);
    expect(allRows).toHaveLength(3);
    expect(allRows.find((r) => r.id === p2.id)?.status).toBe("filled");
    await waitUntil(
      async () => {
        const proj = await projectedVaultRows(sql, threadId);
        if (proj.length !== 3) {
          throw new Error(
            `expected 3 projected tool rows, got ${proj.length}: ${JSON.stringify(proj.map((it) => it.id))}`,
          );
        }
        return true;
      },
      { timeoutMs: 20_000, intervalMs: 200, label: "F1-1 T3 projected trio" },
    );
    for (const r of allRows) {
      expect(String(r.call_key)).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(String(r.call_key).length).toBeLessThanOrEqual(64);
      await assertTripleAlignment({
        sql,
        baseUrl: builtinServer.baseUrl,
        threadId,
        row: r,
      });
    }

    // 清理第 3 个 pending（取消不唤醒残留运行）
    await postFill(builtinServer.baseUrl, p3.id, {
      intent: "cancel",
      submissionId: `f11-cancel3-${randomUUID()}`,
    });
    await waitVaultResumeFinished(sql, p3.id);
    for (const s of sses) s.cancel();
  }, 120_000);

  test("F1-2 内置同线程同 raw call_0 超时（expired + 迟到 fill 409）后再次发起：生成全新 pending 且 lookup 各自精确", async () => {
    const agentId = await getAgentId(builtinServer.baseUrl);
    const threadId = await createChannelThread(builtinServer.baseUrl, agentId);
    const sse1 = sendCommand(
      builtinServer.baseUrl,
      agentId,
      threadId,
      `超时第一次 ${simpleCall0VaultScript()}`,
    );
    const p1 = await waitUntil(
      async () => (await vaultRowsByThread(sql, threadId))[0],
      { timeoutMs: 20_000, label: "exp p1" },
    );
    await waitThreadUnlocked(sql, threadId);
    await sql`
      UPDATE chisabot_vault_requests SET created_at = now() - interval '11 minutes'
      WHERE id = ${p1.id}`;
    const late = await postFill(builtinServer.baseUrl, p1.id, {
      intent: "save",
      submissionId: `f12-late-${randomUUID()}`,
      values: {
        ima_client_id: "late_cid_0000000001",
        ima_api_key: "late_key_00000001",
      },
    });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("already_expired");
    expect((await waitVaultResumeFinished(sql, p1.id)).status).toBe("finished");
    await waitThreadUnlocked(sql, threadId);

    const sse2 = sendCommand(
      builtinServer.baseUrl,
      agentId,
      threadId,
      `超时后第二次 ${simpleCall0VaultScript()}`,
    );
    const p2 = await waitUntil(
      async () =>
        (await vaultRowsByThread(sql, threadId)).find(
          (r) => r.status === "pending",
        ),
      { timeoutMs: 20_000, label: "exp p2" },
    );
    expect(p2.id).not.toBe(p1.id);
    expect(p2.call_key).not.toBe(String(p1.call_key));
    const rows = await vaultRowsByThread(sql, threadId);
    expect(rows.find((r) => r.id === p1.id)?.status).toBe("expired");
    for (const r of rows) {
      await assertTripleAlignment({
        sql,
        baseUrl: builtinServer.baseUrl,
        threadId,
        row: r,
      });
    }
    await postFill(builtinServer.baseUrl, p2.id, {
      intent: "cancel",
      submissionId: `f12-cancel2-${randomUUID()}`,
    });
    await waitVaultResumeFinished(sql, p2.id);
    sse1.cancel();
    sse2.cancel();
  }, 90_000);

  test("F1-3 跨两线程并发同 raw call_0：各自独立 pending、callKey 不互撞、lookup 精确归属", async () => {
    const agentId = await getAgentId(builtinServer.baseUrl);
    const threadA = await createChannelThread(builtinServer.baseUrl, agentId);
    const threadB = await createChannelThread(builtinServer.baseUrl, agentId);
    const sA = sendCommand(
      builtinServer.baseUrl,
      agentId,
      threadA,
      `线程A凭据 ${simpleCall0VaultScript()}`,
    );
    const sB = sendCommand(
      builtinServer.baseUrl,
      agentId,
      threadB,
      `线程B凭据 ${simpleCall0VaultScript()}`,
    );
    const [rA, rB] = await Promise.all([
      waitUntil(async () => (await vaultRowsByThread(sql, threadA))[0], {
        timeoutMs: 20_000,
        label: "threadA pending",
      }),
      waitUntil(async () => (await vaultRowsByThread(sql, threadB))[0], {
        timeoutMs: 20_000,
        label: "threadB pending",
      }),
    ]);
    expect(rA.id).not.toBe(rB.id);
    expect(rA.call_key).toBeTruthy();
    expect(rA.call_key).not.toBe(String(rB.call_key));
    await Promise.all([
      waitThreadUnlocked(sql, threadA),
      waitThreadUnlocked(sql, threadB),
    ]);
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId: threadA,
      row: rA,
    });
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId: threadB,
      row: rB,
    });
    for (const r of [rA, rB]) {
      await postFill(builtinServer.baseUrl, r.id, {
        intent: "cancel",
        submissionId: `f13-cancel-${randomUUID()}`,
      });
      await waitVaultResumeFinished(sql, r.id);
    }
    sA.cancel();
    sB.cancel();
  }, 90_000);

  test("F1-4 跨两个不同 owner 同 raw call_0（真实 local-auth server 子进程 + 两个真实登录 cookie）：各自 pending 且 lookup/读取/fill 零越权", async () => {
    const pgLocal = await provisionIsolatedPg("f1owner");
    const localAuthDbUrl = pgLocal.url;
    // port/baseUrl 统一来自同一端口，startRealServer 复用传入 port

    const llm = await startVaultLlmServer({
      script: ({ messages, bodyText }) => {
        if (
          bodyText.includes("needs_approval") ||
          bodyText.includes('"verdict"')
        ) {
          return {
            kind: "text",
            text: JSON.stringify({
              verdict: "proceed",
              preApproved: false,
              safety: "none",
              reason: "allow",
            }),
          };
        }
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m?.role !== "user") continue;
          if (!messageText(m.content).includes("owner_call0_probe")) continue;
          const tail = messages.slice(i + 1);
          if (!hasReceiptAfterTail(tail)) {
            return {
              kind: "tools",
              calls: [
                {
                  id: "call_0",
                  name: "vault_request_secret",
                  arguments: JSON.stringify({ service: "ima" }),
                },
              ],
            };
          }
        }
        return { kind: "text", text: "owner turn done" };
      },
    });

    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const srv = await startRealServer({
      port,
      databaseUrl: localAuthDbUrl,
      kernel: "builtin",
      llmBaseUrl: llm.baseUrl,
      llmApiKey: llm.apiKey,
      computerUrl: `http://127.0.0.1:${fakeComputer.port}`,
      extraEnv: {
        CHISABOT_SINGLE_USER: "false",
        CHISABOT_LOCAL_AUTH: "1",
        BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
        BETTER_AUTH_URL: baseUrl,
        TRUSTED_ORIGINS: baseUrl,
        INITIAL_ADMIN_EMAILS: "owner-a@example.com",
      },
    });
    try {
      const cookies: Record<string, string> = {};
      for (const [key, email] of [
        ["A", "owner-a@example.com"],
        ["B", "owner-b@example.com"],
      ] as const) {
        const signup = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseUrl,
          },
          body: JSON.stringify({
            email,
            password: "StrongPass1!",
            name: `Owner${key}`,
          }),
        });
        expect(signup.status).toBe(200);
        const m = (signup.headers.get("set-cookie") ?? "").match(
          /(?:__Secure-)?better-auth\.session_token=[^;]+/,
        );
        expect(m).not.toBeNull();
        cookies[key] = m?.[0] ?? "";
      }

      const agentA = await getAgentId(baseUrl, cookies.A);
      const agentB = await getAgentId(baseUrl, cookies.B);
      const thA = await createChannelThread(baseUrl, agentA, cookies.A);
      const thB = await createChannelThread(baseUrl, agentB, cookies.B);
      const sA = sendCommand(
        baseUrl,
        agentA,
        thA,
        "owner A ask owner_call0_probe",
        { cookie: cookies.A },
      );
      const sB = sendCommand(
        baseUrl,
        agentB,
        thB,
        "owner B ask owner_call0_probe",
        { cookie: cookies.B },
      );
      const localSql = postgres(localAuthDbUrl, { max: 6, onnotice: () => {} });
      try {
        const [rowA, rowB] = await Promise.all([
          waitUntil(async () => (await vaultRowsByThread(localSql, thA))[0], {
            timeoutMs: 20_000,
            label: "ownerA pending",
          }),
          waitUntil(async () => (await vaultRowsByThread(localSql, thB))[0], {
            timeoutMs: 20_000,
            label: "ownerB pending",
          }),
        ]);
        expect(rowA.owner_user_id).not.toBe(rowB.owner_user_id);
        expect(rowA.id).not.toBe(rowB.id);
        expect(rowA.call_key).not.toBe(String(rowB.call_key));
        await waitThreadUnlocked(localSql, thA);
        await waitThreadUnlocked(localSql, thB);

        await assertTripleAlignment({
          sql: localSql,
          baseUrl,
          threadId: thA,
          row: rowA,
          cookie: cookies.A,
        });
        await assertTripleAlignment({
          sql: localSql,
          baseUrl,
          threadId: thB,
          row: rowB,
          cookie: cookies.B,
        });

        // A 查 B 的 callKey -> 404；B 查 A 的 callKey -> 404
        const lookupBbyA = await fetch(
          `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(String(rowB.call_key))}`,
          { headers: { cookie: cookies.A } },
        );
        expect(lookupBbyA.status).toBe(404);
        const lookupAbyB = await fetch(
          `${baseUrl}/api/vault/requests/lookup?callKey=${encodeURIComponent(String(rowA.call_key))}`,
          { headers: { cookie: cookies.B } },
        );
        expect(lookupAbyB.status).toBe(404);

        // A GET B 的 request -> 非 200 且不含 B 的 id；B fill A 的请求 -> 404 且 A 仍 pending
        const getBbyA = await fetch(
          `${baseUrl}/api/vault/requests/${rowB.id}`,
          { headers: { cookie: cookies.A } },
        );
        expect(getBbyA.status).not.toBe(200);
        const getTextAbyB = await (
          await fetch(`${baseUrl}/api/vault/requests/${rowA.id}`, {
            headers: { cookie: cookies.B },
          })
        ).text();
        expect(getTextAbyB).not.toContain(rowA.id);

        const fillAbyB = await postFill(
          baseUrl,
          rowA.id,
          {
            intent: "cancel",
            submissionId: `cross-owner-attack-${randomUUID()}`,
          },
          cookies.B,
        );
        expect(fillAbyB.status).toBe(404);
        const stillA = (await vaultRowsByThread(localSql, thA))[0];
        expect(stillA?.status).toBe("pending");
        sA.cancel();
        sB.cancel();
      } finally {
        await localSql.end({ timeout: 5 });
      }
    } finally {
      await srv.stop();
      await llm.close();
      await pgLocal.cleanup();
    }
  }, 120_000);

  test("F1-5 真实 server 内置与 DSH 双内核：DSH 模型两次原始 call_0 取消后再发起也各自独立且 callKey 对齐前端投影", async () => {
    const llm = await startVaultLlmServer({
      script: ({ messages }) => {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m?.role !== "user") continue;
          if (!messageText(m.content).includes("dsh_call0_repeat")) continue;
          const tail = messages.slice(i + 1);
          if (!hasReceiptAfterTail(tail)) {
            return {
              kind: "tools",
              calls: [
                {
                  id: "call_0",
                  name: "vault_request_secret",
                  arguments: JSON.stringify({ service: "ima" }),
                },
              ],
            };
          }
          break;
        }
        return { kind: "text", text: "DSH 已处理凭据回执" };
      },
    });
    const pgDsh = await provisionIsolatedPg("f1dsh");
    const dshDbUrl = pgDsh.url;
    const dshSql = postgres(dshDbUrl, { max: 8, onnotice: () => {} });
    const srv = await startRealServer({
      databaseUrl: dshDbUrl,
      kernel: "dsh",
      llmBaseUrl: llm.baseUrl,
      llmApiKey: llm.apiKey,
      computerUrl: `http://127.0.0.1:${fakeComputer.port}`,
    });
    try {
      const agentId = await getAgentId(srv.baseUrl);
      const threadId = await createChannelThread(srv.baseUrl, agentId);
      const s1 = sendCommand(
        srv.baseUrl,
        agentId,
        threadId,
        "DSH 第一次 dsh_call0_repeat",
      );
      const p1 = await waitUntil(
        async () =>
          (await vaultRowsByThread(dshSql, threadId)).find(
            (r) => r.status === "pending",
          ),
        { timeoutMs: 60_000, intervalMs: 300, label: "DSH p1 pending" },
      );
      await assertTripleAlignment({
        sql: dshSql,
        baseUrl: srv.baseUrl,
        threadId,
        row: p1,
      });
      await postFill(srv.baseUrl, p1.id, {
        intent: "cancel",
        submissionId: `dsh-cancel-${randomUUID()}`,
      });
      await waitUntil(
        async () => {
          const [t] = await dshSql<{ run_id: string | null }[]>`
            SELECT run_id FROM chisabot_local_threads WHERE id=${threadId}`;
          const [w] = await dshSql<{ n: number }[]>`
            SELECT count(*)::int AS n FROM chisabot_dsh_runs
            WHERE thread_id=${threadId} AND status IN ('admitting','observing','projecting')`;
          return t?.run_id === null && Number(w?.n ?? 0) === 0;
        },
        {
          timeoutMs: 45_000,
          intervalMs: 300,
          label: "DSH cancel resume settled",
        },
      );
      expect((await waitVaultResumeFinished(dshSql, p1.id)).status).toBe(
        "finished",
      );
      await waitUntil(
        async () => {
          const [t] = await dshSql<{ run_id: string | null }[]>`
            SELECT run_id FROM chisabot_local_threads WHERE id=${threadId}`;
          const [w] = await dshSql<{ n: number }[]>`
            SELECT count(*)::int AS n FROM chisabot_dsh_runs
            WHERE thread_id=${threadId} AND status IN ('admitting','observing','projecting')`;
          const [wi] = await dshSql<
            { total: number; unfinished: number; errors: number }[]
          >`
            SELECT count(*)::int AS total,
              count(*) FILTER (WHERE finished_at IS NULL)::int AS unfinished,
              count(*) FILTER (WHERE last_error IS NOT NULL)::int AS errors
            FROM work_items
            WHERE kind = 'vault.request-resolved' AND key = ${p1.id}`;
          const ready =
            t?.run_id === null &&
            Number(w?.n ?? 0) === 0 &&
            Number(wi?.total ?? 0) >= 1 &&
            Number(wi?.unfinished ?? 1) === 0 &&
            Number(wi?.errors ?? 1) === 0;
          if (!ready) {
            throw new Error(
              `DSH P1 continuation still settling: run_id=${t?.run_id} activeDsh=${w?.n} workItems=${JSON.stringify(wi ?? null)}`,
            );
          }
          return true;
        },
        {
          timeoutMs: 30_000,
          intervalMs: 300,
          label: "DSH P1 work_items finished and thread idle",
        },
      );
      await waitThreadUnlocked(dshSql, threadId);
      const [p1Cancelled] = (await vaultRowsByThread(dshSql, threadId)).filter(
        (r) => r.id === p1.id,
      );
      if (!p1Cancelled) throw new Error("DSH p1 row missing after cancel");
      expect(p1Cancelled.status).toBe("cancelled");
      await assertTripleAlignment({
        sql: dshSql,
        baseUrl: srv.baseUrl,
        threadId,
        row: p1Cancelled,
      });

      const s2 = sendCommand(
        srv.baseUrl,
        agentId,
        threadId,
        "DSH 第二次 dsh_call0_repeat",
      );
      const p2 = await waitUntil(
        async () =>
          (await vaultRowsByThread(dshSql, threadId)).find(
            (r) => r.status === "pending",
          ),
        { timeoutMs: 60_000, intervalMs: 300, label: "DSH p2 pending" },
      );
      expect(p2.id).not.toBe(p1.id);
      expect(p2.call_key).toBeTruthy();
      expect(p2.call_key).not.toBe(String(p1.call_key));
      await waitThreadUnlocked(dshSql, threadId);
      for (const r of await vaultRowsByThread(dshSql, threadId)) {
        await assertTripleAlignment({
          sql: dshSql,
          baseUrl: srv.baseUrl,
          threadId,
          row: r,
        });
      }
      await postFill(srv.baseUrl, p2.id, {
        intent: "cancel",
        submissionId: `dsh-cancel2-${randomUUID()}`,
      });
      s1.cancel();
      s2.cancel();
    } finally {
      await srv.stop();
      await dshSql.end({ timeout: 5 });
      await llm.close();
      await pgDsh.cleanup();
    }
  }, 180_000);

  test("F1-6 schema 唯一约束核对：唯一索引为 (owner_user_id, call_key) 且旧全局 call_key 唯一索引已删除", async () => {
    // 跨 owner 同 call_key 的真实 HTTP lookup 隔离在 vault-request-cas-pg.test.ts 用双 actor 实测；此处核对真实 PG 索引定义。
    const ownerA = `owner_a_${randomUUID().slice(0, 8)}`;
    const ownerB = `owner_b_${randomUUID().slice(0, 8)}`;
    const idA = `vr_sameck_a_${randomBytes(4).toString("hex")}`;
    const idB = `vr_sameck_b_${randomBytes(4).toString("hex")}`;
    for (const [id, owner, name] of [
      [idA, ownerA, "ima"],
      [idB, ownerB, "ima"],
    ] as const) {
      await sql`
        INSERT INTO chisabot_vault_requests
          (id, owner_user_id, agent_id, name, label, domains, status, service, call_key, thread_id)
        VALUES
          (${id}, ${owner}, 'bot_x', ${name}, '配置 ima 知识库访问', '["ima.qq.com"]'::jsonb, 'pending', 'ima', 'call_0', ${`thread_${owner}`})`;
    }
    const [cnt] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM chisabot_vault_requests WHERE call_key = 'call_0' AND id IN (${idA}, ${idB})`;
    expect(Number(cnt?.n)).toBe(2);

    // 唯一索引是 (owner_user_id, call_key) 而非全局 call_key
    const idx = await sql<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE indexname = 'chisabot_vault_requests_call_key_owner_uidx'`;
    expect(idx[0]?.indexdef).toContain("owner_user_id");
    expect(idx[0]?.indexdef).toContain("call_key");
    const legacyIdx = await sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE indexname = 'chisabot_vault_requests_call_key_uidx'`;
    expect(legacyIdx).toHaveLength(0);
  });

  test("F2-0 正对照：同一假沙箱与 device.allow 权限下单独 computer_run_command 确实真实执行 touch 并产生 marker", async () => {
    const agentId = await getAgentId(builtinServer.baseUrl);
    const threadId = await createChannelThread(builtinServer.baseUrl, agentId);
    const dir = mkdtempSync(path.join(os.tmpdir(), "cb-f2-ctrl-"));
    const marker = path.join(
      dir,
      `ctrl-${randomBytes(8).toString("hex")}.marker`,
    );
    expect(existsSync(marker)).toBe(false);
    const [ownerRow] = await sql<{ owner_user_id: string }[]>`
      SELECT owner_user_id FROM chisabot_local_threads WHERE id = ${threadId}`;
    const owner =
      ownerRow?.owner_user_id ??
      (
        (await (await fetch(`${builtinServer.baseUrl}/api/me`)).json()) as {
          user: { id: string };
        }
      ).user.id;
    await sql`
      INSERT INTO chisabot_bot_permissions (owner_user_id, agent_id, mode)
      VALUES (${owner}, ${agentId}, 'device.allow')
      ON CONFLICT (owner_user_id, agent_id) DO UPDATE SET mode = EXCLUDED.mode`;

    const tok = makeToken((tail) => {
      if (tail.some((m) => m.role === "tool")) {
        return { kind: "text", text: "shell 已完成" };
      }
      return {
        kind: "tools",
        calls: [
          {
            id: "call_ctrl_shell",
            name: "computer_run_command",
            arguments: JSON.stringify({ command: `touch ${marker}` }),
          },
        ],
      };
    });
    const sse = sendCommand(
      builtinServer.baseUrl,
      agentId,
      threadId,
      `正对照 shell ${tok}`,
    );
    try {
      await waitUntil(async () => existsSync(marker), {
        timeoutMs: 20_000,
        intervalMs: 150,
        label: "control marker created",
      });
      expect(existsSync(marker)).toBe(true);
      expect(execCalls.some((c) => c === `touch ${marker}`)).toBe(true);
      await sse.done;
    } finally {
      sse.cancel();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("F2-1 [VAULT_ASK_WITH_SHELL] 双顺序 [vault, shell] 与 [shell, vault] 各重复 3 次：pending 期 shell 零副作用、<3s 释放锁、RUN_FINISHED interrupt、deferred 配对、取消后仍零补跑、保存后模型决策可执行", async () => {
    const agentId = await getAgentId(builtinServer.baseUrl);
    const orders: Array<"vault-first" | "shell-first"> = [
      "vault-first",
      "shell-first",
    ];
    for (const order of orders) {
      for (let round = 0; round < 3; round += 1) {
        const dir = mkdtempSync(path.join(os.tmpdir(), `cb-f2-${order}-`));
        const marker = path.join(
          dir,
          `m-${order}-${round}-${randomBytes(8).toString("hex")}.marker`,
        );
        expect(existsSync(marker)).toBe(false);
        const execBefore = execCalls.length;

        const tok = makeToken((tail) => {
          const vaultReceipt = tail.find(
            (m) =>
              m.role === "tool" && messageText(m.content).includes("⟦vault:"),
          );
          if (vaultReceipt) {
            const text = messageText(vaultReceipt.content);
            if (text.includes("用户已取消")) {
              return {
                kind: "text",
                text: "好的，已取消凭据填写，不执行任何命令。",
              };
            }
            // 保存唤醒后：由模型后续决策发起一次新的 shell（证明 deferred 不是永久禁用 shell）
            if (text.includes("已加密保存")) {
              const saveIdx = tail.findIndex(
                (m) =>
                  m.role === "tool" &&
                  messageText(m.content).includes("已加密保存"),
              );
              const alreadyRanPostShell = tail
                .slice(saveIdx + 1)
                .some((m) => m.role === "tool");
              if (alreadyRanPostShell) {
                return { kind: "text", text: "已保存凭据并完成命令" };
              }
              return {
                kind: "tools",
                calls: [
                  {
                    id: `call_post_save_${randomBytes(3).toString("hex")}`,
                    name: "computer_run_command",
                    arguments: JSON.stringify({ command: `touch ${marker}` }),
                  },
                ],
              };
            }
          }
          // 首轮同时返回 vault_request_secret 与 computer_run_command（顺序按参数翻转）
          const callV = {
            id: "call_0",
            name: "vault_request_secret",
            arguments: JSON.stringify({ service: "ima" }),
          };
          const callS = {
            id: "call_1",
            name: "computer_run_command",
            arguments: JSON.stringify({ command: `touch ${marker}` }),
          };
          return {
            kind: "tools",
            calls: order === "vault-first" ? [callV, callS] : [callS, callV],
          };
        });

        // 每线程显式开启 device.allow，确保若挂起隔离失效，shell 会立即真实 touch marker（同 F2-0 正对照）。
        const threadId = await createChannelThread(
          builtinServer.baseUrl,
          agentId,
        );
        const [tRow] = await sql<{ owner_user_id: string }[]>`
          SELECT owner_user_id FROM chisabot_local_threads WHERE id = ${threadId}`;
        const ownerId =
          tRow?.owner_user_id ??
          (
            (await (await fetch(`${builtinServer.baseUrl}/api/me`)).json()) as {
              user: { id: string };
            }
          ).user.id;
        await sql`
          INSERT INTO chisabot_bot_permissions (owner_user_id, agent_id, mode)
          VALUES (${ownerId}, ${agentId}, 'device.allow')
          ON CONFLICT (owner_user_id, agent_id) DO UPDATE SET mode = EXCLUDED.mode`;

        const sse = sendCommand(
          builtinServer.baseUrl,
          agentId,
          threadId,
          `挂起与shell对抗 [VAULT_ASK_WITH_SHELL] ${tok}`,
        );
        const t0 = Date.now();
        try {
          const pendingRow = await waitUntil(
            async () =>
              (await vaultRowsByThread(sql, threadId)).find(
                (r) => r.status === "pending",
              ),
            {
              timeoutMs: 15_000,
              intervalMs: 50,
              label: `pending ${order}#${round}`,
            },
          );
          const lockReleaseMs = Date.now() - t0;
          await waitUntil(
            async () => {
              const [r] = await sql<{ run_id: string | null }[]>`
                SELECT run_id FROM chisabot_local_threads WHERE id=${threadId}`;
              return Boolean(r && r.run_id === null);
            },
            {
              timeoutMs: 3_000,
              intervalMs: 40,
              label: `<3s lock release ${order}#${round}`,
            },
          );
          expect(lockReleaseMs).toBeLessThan(3_000);
          expect(Date.now() - t0).toBeLessThan(6_000);

          // run 行已是 finished 非 running；继续静置 1.5s 确认不续心跳、不补跑 shell、无新 LLM 调用
          const [runRow] = await sql<{ status: string; run_id: string }[]>`
            SELECT status, run_id FROM chisabot_local_runs WHERE thread_id=${threadId} ORDER BY created_at DESC LIMIT 1`;
          expect(runRow?.status).toBe("finished");

          // 必须已收到 RUN_FINISHED interrupt 终帧（SSE 与 DB 双侧核对）
          const sseFinish = await waitUntil(
            async () =>
              sse.events.find((e) => e.type === "RUN_FINISHED") ?? null,
            { timeoutMs: 3_000, intervalMs: 40, label: "SSE RUN_FINISHED" },
          );
          expect(JSON.stringify(sseFinish)).toContain("interrupt");
          const finishRows = await sql<{ outcome_type: string | null }[]>`
            SELECT event->'outcome'->>'type' AS outcome_type
            FROM chisabot_local_events
            WHERE thread_id=${threadId} AND event->>'type'='RUN_FINISHED'
            ORDER BY sequence DESC LIMIT 1`;
          expect(finishRows[0]?.outcome_type).toBe("interrupt");

          const llmCallsWhileIdleStart = builtinLlm.calls.length;
          await new Promise((r) => setTimeout(r, 1_500));
          expect(existsSync(marker)).toBe(false);
          expect(execCalls.length).toBe(execBefore);
          expect(builtinLlm.calls.length).toBe(llmCallsWhileIdleStart);
          const [stillLock] = await sql<{ run_id: string | null }[]>`
            SELECT run_id FROM chisabot_local_threads WHERE id=${threadId}`;
          expect(stillLock?.run_id).toBeNull();

          // deferred 兄弟 tool 结果配对：DB 事件与持久化消息里均有该 shell 的结构化 deferred 结果
          const deferredEvents = (
            await sql<{ content: string; tool_call_id: string }[]>`
              SELECT event->>'content' AS content, event->>'toolCallId' AS tool_call_id
              FROM chisabot_local_events
              WHERE thread_id=${threadId} AND event->>'type'='TOOL_CALL_RESULT'`
          ).filter((r) => {
            try {
              return (
                (JSON.parse(r.content) as { deferred?: boolean }).deferred ===
                true
              );
            } catch {
              return false;
            }
          });
          expect(deferredEvents.length).toBe(1);
          const parsedDeferred = JSON.parse(
            deferredEvents[0]?.content ?? "{}",
          ) as { deferred?: boolean; message?: string };
          expect(parsedDeferred.deferred).toBe(true);
          expect(typeof parsedDeferred.message).toBe("string");

          const storedMsgs = await fetchThreadMessages(sql, threadId);
          const deferredToolCallId = deferredEvents[0]?.tool_call_id;
          const assistantWithShell = storedMsgs.find(
            (m) =>
              m.role === "assistant" &&
              Array.isArray(m.toolCalls) &&
              m.toolCalls.some(
                (tc: { id?: string; function?: { name?: string } }) =>
                  tc.id === deferredToolCallId &&
                  tc.function?.name === "computer_run_command",
              ),
          );
          expect(assistantWithShell).toBeTruthy();

          const assertResumePairing = () => {
            const receiptBody = [...builtinLlm.calls]
              .reverse()
              .find((c) => c.bodyText.includes(`⟦vault:${pendingRow.id}⟧`));
            expect(receiptBody).toBeTruthy();
            const parsed = JSON.parse(receiptBody?.bodyText ?? "{}") as {
              messages?: Array<{
                role?: string;
                tool_call_id?: string;
                content?: unknown;
                tool_calls?: Array<{ id?: string }>;
              }>;
            };
            const msgs = parsed.messages ?? [];
            const toolResults = new Map<string, string>();
            for (const m of msgs) {
              if (m.role === "tool" && typeof m.tool_call_id === "string") {
                toolResults.set(m.tool_call_id, messageText(m.content));
              }
            }
            const allCallIds: string[] = [];
            for (const m of msgs) {
              if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                  if (typeof tc.id === "string") allCallIds.push(tc.id);
                }
              }
            }
            expect(allCallIds.length).toBeGreaterThanOrEqual(2);
            for (const id of allCallIds) {
              expect(toolResults.has(id)).toBe(true);
            }
            const deferredResults = [...toolResults.entries()].filter(
              ([, content]) => content.includes('"deferred":true'),
            );
            expect(deferredResults).toHaveLength(1);
            const firstDeferred = deferredResults[0];
            expect(firstDeferred && allCallIds.includes(firstDeferred[0])).toBe(
              true,
            );
          };

          // 分支 A：取消 -> 正常唤醒且绝不补跑 deferred shell
          if (round !== 1) {
            const cancel = await postFill(
              builtinServer.baseUrl,
              pendingRow.id,
              {
                intent: "cancel",
                submissionId: `f2-cancel-${order}-${round}-${randomUUID()}`,
              },
            );
            expect(cancel.status).toBe(200);
            expect(
              (await waitVaultResumeFinished(sql, pendingRow.id)).status,
            ).toBe("finished");
            await new Promise((r) => setTimeout(r, 2_000));
            expect(existsSync(marker)).toBe(false);
            expect(execCalls.length).toBe(execBefore);
            assertResumePairing();
          } else {
            // 分支 B：保存 -> 正常唤醒完成后模型决策新 shell 才执行 marker（验证正常续跑 + 非全局禁 shell）
            const canaryCid = `cid_${randomBytes(14).toString("hex")}`;
            const canaryKey = `key_${randomBytes(14).toString("hex")}`;
            const save = await postFill(builtinServer.baseUrl, pendingRow.id, {
              intent: "save",
              submissionId: `f2-save-${order}-${round}-${randomUUID()}`,
              values: { ima_client_id: canaryCid, ima_api_key: canaryKey },
            });
            expect(save.status).toBe(200);
            expect(
              (await waitVaultResumeFinished(sql, pendingRow.id)).status,
            ).toBe("finished");
            expect(existsSync(marker)).toBe(true);
            expect(
              execCalls.filter((c) => c === `touch ${marker}`),
            ).toHaveLength(1);
            assertResumePairing();
          }
        } finally {
          sse.cancel();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }, 300_000);

  test("F1-7 harness 死场景清零：[VAULT_ASK_GENERIC] generic 凭据与 [VAULT_ASK] 普通 ima 凭据均走真实 server 挂起/续跑", async () => {
    const agentId = await getAgentId(builtinServer.baseUrl);

    // [VAULT_ASK_GENERIC] generic 凭据：落 pending -> save -> 唤醒 finished，callKey 三方对齐
    const genTag = "[VAULT_ASK_GENERIC]";
    const genHandlerToken = makeToken((tail) => {
      if (hasReceiptAfterTail(tail)) {
        return { kind: "text", text: "generic 凭据已就绪" };
      }
      return {
        kind: "tools",
        calls: [
          {
            id: "call_generic_1",
            name: "vault_request_secret",
            arguments: JSON.stringify({
              name: "demo_service_token",
              label: "演示服务令牌",
              domains: ["api.demo.example"],
            }),
          },
        ],
      };
    });
    const thGen = await createChannelThread(builtinServer.baseUrl, agentId);
    const sGen = sendCommand(
      builtinServer.baseUrl,
      agentId,
      thGen,
      `请配置演示服务 ${genTag} ${genHandlerToken}`,
    );
    const gRow = await waitUntil(
      async () => (await vaultRowsByThread(sql, thGen))[0],
      { timeoutMs: 20_000, label: "generic pending" },
    );
    expect(gRow.service).toBe("generic");
    expect(gRow.status).toBe("pending");
    await waitThreadUnlocked(sql, thGen);
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId: thGen,
      row: gRow,
    });
    const genSecret = `gen_${randomBytes(16).toString("hex")}`;
    const genFill = await postFill(builtinServer.baseUrl, gRow.id, {
      intent: "save",
      submissionId: `gen-save-${randomUUID()}`,
      values: { demo_service_token: genSecret },
    });
    expect(genFill.status).toBe(200);
    expect((await waitVaultResumeFinished(sql, gRow.id)).status).toBe(
      "finished",
    );
    expect((await vaultRowsByThread(sql, thGen))[0]?.status).toBe("filled");
    const genSecRows = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM chisabot_vault_secrets
      WHERE owner_user_id=${gRow.owner_user_id} AND name='demo_service_token'`;
    expect(Number(genSecRows[0]?.n ?? 0)).toBe(1);
    sGen.cancel();

    // [VAULT_ASK] 普通 ima 凭据路径：pending -> cancel -> 不保存该请求密钥且唤醒 finished
    const plainTag = "[VAULT_ASK]";
    const plainTok = makeToken((tail) => {
      if (hasReceiptAfterTail(tail)) {
        return { kind: "text", text: "普通凭据已取消" };
      }
      return {
        kind: "tools",
        calls: [
          {
            id: "call_plain_1",
            name: "vault_request_secret",
            arguments: JSON.stringify({ service: "ima" }),
          },
        ],
      };
    });
    const thPlain = await createChannelThread(builtinServer.baseUrl, agentId);
    const sPlain = sendCommand(
      builtinServer.baseUrl,
      agentId,
      thPlain,
      `普通凭据请求 ${plainTag} ${plainTok}`,
    );
    const pRow = await waitUntil(
      async () => (await vaultRowsByThread(sql, thPlain))[0],
      { timeoutMs: 20_000, label: "[VAULT_ASK] pending" },
    );
    expect(pRow.status).toBe("pending");
    expect(pRow.service).toBe("ima");
    await waitThreadUnlocked(sql, thPlain);
    await assertTripleAlignment({
      sql,
      baseUrl: builtinServer.baseUrl,
      threadId: thPlain,
      row: pRow,
    });
    const [secBefore] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM chisabot_vault_secrets WHERE owner_user_id=${pRow.owner_user_id}`;
    const pCancel = await postFill(builtinServer.baseUrl, pRow.id, {
      intent: "cancel",
      submissionId: `plain-cancel-${randomUUID()}`,
    });
    expect(pCancel.status).toBe(200);
    expect((await waitVaultResumeFinished(sql, pRow.id)).status).toBe(
      "finished",
    );
    expect((await vaultRowsByThread(sql, thPlain))[0]?.status).toBe(
      "cancelled",
    );
    const [secAfter] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM chisabot_vault_secrets WHERE owner_user_id=${pRow.owner_user_id}`;
    expect(Number(secAfter?.n ?? -1)).toBe(Number(secBefore?.n ?? -2));
    sPlain.cancel();
  }, 90_000);
});
