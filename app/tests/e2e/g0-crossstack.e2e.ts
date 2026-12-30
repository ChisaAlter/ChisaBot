/**
 * G0 前端 × ima/vault 后端合并树全跨端真实 E2E（生产 Drizzle 迁移 + Docker PG16 + 真后端子进程 + loopback 假 LLM + 真 Chromium）。
 *
 * 运行命令（依赖仓库根已安装依赖与 Playwright Chromium，先用 bun run build 生成 app/dist）：
 *   node --no-warnings app/tests/e2e/g0-crossstack.e2e.ts
 *
 * 不使用 Bun API（直接 node 原生运行，规避 Bun#9882 影响 Playwright stdio）。
 * 全部测试数据为隔离实例临时库与随机 canary，无任何真实密钥；场景 A/B 复用后端已定义 tag，其余触发词不带 [ALL_CAPS] 方括号。
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Page } from "playwright-core";
import postgres from "postgres";
import { buildVaultRequestSpec } from "../../../shared/json-render/vault-spec.ts";
import type { VaultRequestViewV2 } from "../../../shared/vault.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const APP_DIST = path.join(REPO_ROOT, "app", "dist");
const OUT_DIR =
  process.env.G0_CROSSSTACK_RENDER_DIR ??
  "/home/user/.capy/artifacts/captain-ea856n/renders/HOME-1254-crossstack";
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

if (!existsSync(path.join(APP_DIST, "index.html"))) {
  throw new Error(
    `Missing built frontend at ${APP_DIST}; run "bun run build" before this script.`,
  );
}

function docker(args: string[], timeoutMs = 90_000): string {
  const r = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (r.status !== 0) {
    throw new Error(`docker ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r.stdout.trim();
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(
  url: string,
  timeoutMs: number,
  isServerDead?: () => string | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dead = isServerDead?.();
    if (dead) throw new Error(dead);
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

type LlmCall = {
  at: number;
  bodyText: string;
  isVaultResume: boolean;
  stream: boolean;
  resumeRequestId?: string;
  durationMs?: number;
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) =>
        p && typeof p === "object" && "text" in p
          ? String((p as { text?: unknown }).text ?? "")
          : "",
      )
      .join("\n");
  }
  return "";
}

type ToolCallSpec = { id: string; name: string; arguments: string };

function buildSettingToolSpec() {
  return {
    root: "c",
    state: { form: { busySendMode: "smart" }, ui: { status: "", error: "" } },
    elements: {
      c: {
        type: "Card",
        props: {
          title: "对话内调整忙碌发送模式",
          description: "原地保存生效，不发送聊天消息",
        },
        children: ["sel", "btn", "st", "er"],
      },
      sel: {
        type: "Select",
        props: {
          label: "忙碌时消息模式",
          value: { $bindState: "/form/busySendMode" },
          options: [
            { label: "智能插话", value: "smart" },
            { label: "排队发送", value: "queue" },
          ],
        },
      },
      btn: {
        type: "Button",
        props: { label: "保存忙碌设置", variant: "primary" },
        on: {
          press: {
            action: "update_setting",
            params: {
              settingKey: "busySendMode",
              value: { $bindState: "/form/busySendMode" },
            },
            onSuccess: [
              { set: { "/ui/status": "已保存并生效", "/ui/error": "" } },
            ],
            onError: [
              { set: { "/ui/status": "", "/ui/error": "$error.message" } },
            ],
          },
        },
      },
      st: {
        type: "Text",
        props: { text: { $state: "/ui/status" }, tone: "success" },
      },
      er: {
        type: "Text",
        props: { text: { $state: "/ui/error" }, tone: "danger" },
      },
    },
  };
}

type LlmDecision =
  | {
      kind: "text";
      text: string;
      resumeRequestId?: string;
      durationMs?: number;
    }
  | { kind: "tools"; calls: ToolCallSpec[] };

/** 按 toolCallId 精确配对「本轮最后一条 user 之后」的 vault_request_secret 调用与其回执 tool 消息。 */
function findCurrentVaultReceipt(
  messages: Array<Record<string, unknown>>,
): { content: string; requestId: string } | null {
  let lastUserIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    if (
      messages[i]?.role === "user" &&
      !textOf(messages[i]?.content).trimStart().startsWith("【当前时间】")
    )
      lastUserIdx = i;
  }
  for (let i = messages.length - 1; i > lastUserIdx; i--) {
    const m = messages[i];
    if (m?.role !== "tool") continue;
    const tcId =
      typeof m.tool_call_id === "string"
        ? m.tool_call_id
        : typeof m.toolCallId === "string"
          ? m.toolCallId
          : null;
    if (!tcId) continue;
    const content = textOf(m.content);
    const match = content.match(/⟦vault:(vr_[a-f0-9]+)⟧/);
    if (!match?.[1]) continue;
    const paired = messages.slice(lastUserIdx + 1, i).some((am) => {
      if (am?.role !== "assistant") return false;
      const calls = Array.isArray(am.tool_calls)
        ? am.tool_calls
        : Array.isArray(am.toolCalls)
          ? am.toolCalls
          : [];
      return (
        calls as Array<{ id?: string; function?: { name?: string } }>
      ).some(
        (tc) =>
          tc?.id === tcId && tc?.function?.name === "vault_request_secret",
      );
    });
    if (paired) return { content, requestId: match[1] };
  }
  return null;
}

function decideLlm(
  messages: Array<Record<string, unknown>>,
  markerPath: string,
  paceQueueMs: number[],
  resumedDurations: Map<string, number>,
): LlmDecision {
  const receipt = findCurrentVaultReceipt(messages);
  if (receipt) {
    if (/用户已取消/.test(receipt.content)) {
      return {
        kind: "text",
        text: "好的，这次凭据请求已取消，未保存任何密钥（取消回执已收到）。",
        resumeRequestId: receipt.requestId,
      };
    }
    const durationMs = paceQueueMs.shift() ?? 0;
    resumedDurations.set(receipt.requestId, durationMs);
    return {
      kind: "text",
      text: `ima 连接凭据已就绪，后台已自动继续任务 G0_DONE_${receipt.requestId}（G0_CROSS_RESUME_DONE），全程未展示密钥。`,
      resumeRequestId: receipt.requestId,
      ...(durationMs > 0 ? { durationMs } : {}),
    };
  }
  let renderToolResult: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant") break;
    if (m.role === "tool") {
      const c = textOf(m.content);
      if (c.includes("界面已在对话中显示") || c.startsWith("UI shown.")) {
        if (!renderToolResult) renderToolResult = c;
      }
    }
  }
  if (renderToolResult) {
    return {
      kind: "text",
      text: "设置卡已展示，请直接在上方卡片内保存，无需再发聊天消息。",
    };
  }

  const joinedUser = messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .join("\n");
  if (joinedUser.includes("对话里帮我调整忙碌发送模式设置")) {
    return {
      kind: "tools",
      calls: [
        {
          id: "call_render_setting_d",
          name: "render_ui",
          arguments: JSON.stringify({
            title: "调整忙碌发送模式",
            spec: JSON.stringify(buildSettingToolSpec()),
          }),
        },
      ],
    };
  }
  if (joinedUser.includes("[VAULT_ASK_WITH_SHELL]")) {
    return {
      kind: "tools",
      calls: [
        {
          id: `call_vault_${randomBytes(8).toString("hex")}`,
          name: "vault_request_secret",
          arguments: JSON.stringify({
            service: "ima",
            name: "ima_api_key",
            label: "模型误写标签",
            purpose: "取消场景测试",
          }),
        },
        {
          id: "call_shell_sibling",
          name: "computer_run_command",
          arguments: JSON.stringify({ command: `touch ${markerPath}` }),
        },
      ],
    };
  }
  if (
    joinedUser.includes("[VAULT_ASK_IMA]") ||
    joinedUser.includes("[VAULT_ASK]")
  ) {
    return {
      kind: "tools",
      calls: [
        {
          id: `call_vault_${randomBytes(8).toString("hex")}`,
          name: "vault_request_secret",
          arguments: JSON.stringify({
            service: "ima",
            name: "ima",
            label: "模型乱写标签",
            domains: ["evil.example"],
          }),
        },
      ],
    };
  }
  if (
    joinedUser.includes("selectSkills") ||
    joinedUser.includes("JSON array")
  ) {
    return { kind: "text", text: "[]" };
  }
  if (
    joinedUser.includes('"verdict"') ||
    joinedUser.includes("needs_approval")
  ) {
    return {
      kind: "text",
      text: JSON.stringify({
        verdict: "proceed",
        preApproved: false,
        safety: "none",
        reason: "g0 cross allow",
      }),
    };
  }
  return { kind: "text", text: "好的，收到。" };
}

async function startFakeLlm(markerPath: string) {
  const calls: LlmCall[] = [];
  const paceQueueMs: number[] = [];
  const resumedDurations = new Map<string, number>();
  const apiKey = `g0-cross-key-${randomBytes(12).toString("hex")}`;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        req.method === "GET" &&
        (url.pathname === "/v1/models" || url.pathname === "/models")
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "grok-4.7",
                object: "model",
                created: 1735689600,
                owned_by: "g0-cross-test",
              },
            ],
          }),
        );
        return;
      }
      if (
        req.method !== "POST" ||
        !url.pathname.endsWith("/chat/completions")
      ) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(bodyText || "{}") as Record<string, unknown>;
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<Record<string, unknown>>)
        : [];
      const decision = decideLlm(
        messages,
        markerPath,
        paceQueueMs,
        resumedDurations,
      );
      const isVaultResume =
        decision.kind === "text" && Boolean(decision.resumeRequestId);
      calls.push({
        at: Date.now(),
        bodyText,
        isVaultResume,
        stream: body.stream === true,
        ...(decision.kind === "text" && decision.resumeRequestId
          ? { resumeRequestId: decision.resumeRequestId }
          : {}),
        ...(decision.kind === "text" && decision.durationMs
          ? { durationMs: decision.durationMs }
          : {}),
      });

      const model = typeof body.model === "string" ? body.model : "grok-4.7";
      const id = `chatcmpl-${randomBytes(12).toString("hex")}`;
      const created = Math.floor(Date.now() / 1000);

      if (body.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model,
            choices: [
              {
                index: 0,
                message:
                  decision.kind === "tools"
                    ? {
                        role: "assistant",
                        content: null,
                        tool_calls: decision.calls.map((c) => ({
                          id: c.id,
                          type: "function",
                          function: { name: c.name, arguments: c.arguments },
                        })),
                      }
                    : { role: "assistant", content: decision.text },
                finish_reason:
                  decision.kind === "tools" ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 10,
              total_tokens: 20,
            },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
      });
      const send = (payload: unknown) =>
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const delta = (
        d: Record<string, unknown>,
        finish: string | null = null,
      ) =>
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: d, finish_reason: finish }],
        });
      delta({ role: "assistant", content: null });
      if (decision.kind === "text") {
        const chars = Array.from(decision.text);
        const durationMs = decision.durationMs ?? 0;
        const pieces: string[] = [];
        for (let i = 0; i < chars.length; i += 4)
          pieces.push(chars.slice(i, i + 4).join(""));
        for (const piece of pieces) {
          delta({ content: piece });
          if (durationMs > 0)
            await new Promise((r) =>
              setTimeout(
                r,
                Math.max(1, Math.floor(durationMs / pieces.length)),
              ),
            );
        }
        delta({}, "stop");
      } else {
        for (let idx = 0; idx < decision.calls.length; idx++) {
          const call = decision.calls[idx];
          if (!call) continue;
          delta({
            tool_calls: [
              {
                index: idx,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: "" },
              },
            ],
          });
          for (let off = 0; off < call.arguments.length; off += 16) {
            delta({
              tool_calls: [
                {
                  index: idx,
                  function: { arguments: call.arguments.slice(off, off + 16) },
                },
              ],
            });
          }
        }
        delta({}, "tool_calls");
      }
      res.write("data: [DONE]\n\n");
      res.end();
    })().catch((err) => {
      try {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      } catch {
        // response already ended
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    calls,
    paceQueueMs,
    resumedDurations,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function findToolCallIdsInJson(root: unknown, toolName: string): string[] {
  const found: string[] = [];
  const visit = (v: unknown) => {
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (!v || typeof v !== "object") return;
    const obj = v as Record<string, unknown>;
    const fn = obj.function;
    if (typeof obj.id === "string") {
      if (
        obj.name === toolName ||
        (fn &&
          typeof fn === "object" &&
          (fn as Record<string, unknown>).name === toolName)
      ) {
        found.push(obj.id);
      }
    }
    for (const val of Object.values(obj)) visit(val);
  };
  visit(root);
  return found;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "g0-cross-"));
  const markerPath = path.join(
    tempRoot,
    `sibling-marker-${randomBytes(6).toString("hex")}`,
  );
  const pgContainer = `chisabot-g0-cross-pg-${randomBytes(6).toString("hex")}`;
  const pgPassword = randomBytes(18).toString("hex");

  const summary: Record<string, unknown> = {};
  const screenshots: string[] = [];
  let backend: ReturnType<typeof spawn> | null = null;
  let browser: Browser | null = null;
  let sql: ReturnType<typeof postgres> | null = null;
  const backendLogs: string[] = [];
  let llm: Awaited<ReturnType<typeof startFakeLlm>> | null = null;

  try {
    // 1. Docker PG16 全新独立库 + 生产 Drizzle 全链迁移（含触发器）
    docker([
      "run",
      "-d",
      "--name",
      pgContainer,
      "--label",
      "chisabot.test=g0-cross-pg16",
      "-e",
      "POSTGRES_USER=g0test",
      "-e",
      `POSTGRES_PASSWORD=${pgPassword}`,
      "-e",
      "POSTGRES_DB=g0admin",
      "-p",
      "127.0.0.1:0:5432",
      "pgvector/pgvector:pg16",
    ]);
    const portOut = docker(["port", pgContainer, "5432/tcp"]);
    const mappedPgPort = Number(portOut.split(":").pop());
    assert.ok(
      Number.isInteger(mappedPgPort) && mappedPgPort > 0,
      "mapped pg port",
    );
    const adminUrl = `postgres://g0test:${pgPassword}@127.0.0.1:${mappedPgPort}/g0admin`;
    const adminSql = postgres(adminUrl, {
      max: 1,
      prepare: false,
      connect_timeout: 5,
      onnotice: () => {},
    });
    const pgDeadline = Date.now() + 90_000;
    let pgReady = false;
    while (Date.now() < pgDeadline) {
      try {
        await adminSql`SELECT 1`;
        pgReady = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!pgReady) {
      await adminSql.end({ timeout: 2 }).catch(() => undefined);
      throw new Error("PG16 container did not become ready");
    }
    const dbName = `g0_cross_${randomBytes(4).toString("hex")}`;
    await adminSql.unsafe(
      `CREATE DATABASE "${dbName}" TEMPLATE template0 ENCODING 'UTF8'`,
    );
    await adminSql.end({ timeout: 5 });
    const dbUrl = `postgres://g0test:${pgPassword}@127.0.0.1:${mappedPgPort}/${dbName}`;
    const mig = spawnSync("bun", ["server/scripts/migrate.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        CHISABOT_SKIP_SEARCH_BACKFILL: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 300_000,
    });
    if (mig.status !== 0) {
      throw new Error(
        `Drizzle migrate failed: ${mig.stderr}\n${mig.stdout?.slice(-2000)}`,
      );
    }
    const db = postgres(dbUrl, { max: 4, prepare: false, onnotice: () => {} });
    sql = db;

    // 2. 启动 loopback 假 LLM 与真实后端子进程（APP_DIST_DIR 直接由真后端提供 dist）
    llm = await startFakeLlm(markerPath);
    const backendPort = await freePort();
    const backendOrigin = `http://127.0.0.1:${backendPort}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: dbUrl,
      CHISABOT_RUNTIME_MODE: "local",
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_BIND_HOST: "127.0.0.1",
      CHISABOT_AGENT_KERNEL: process.env.G0_CROSS_KERNEL || "builtin",
      CHISABOT_API_RATE_LIMIT_PER_MINUTE: "0",
      PORT: String(backendPort),
      SERVER_PORT: String(backendPort),
      TENANT_PACKAGE_DIR: "examples/zh-CN",
      KEY_ENCRYPTION_KEY: ENCRYPTION_KEY,
      OPENAI_BASE_URL: llm.baseUrl,
      OPENAI_API_KEY: llm.apiKey,
      CHISABOT_GENERATIVE_UI: "true",
      SL_ENABLED: "false",
      CHISABOT_OPS_METRICS_PATH: path.join(tempRoot, "ops-metrics.json"),
      DO_NOT_TRACK: "1",
      NODE_ENV: "test",
      APP_DIST_DIR: APP_DIST,
    };
    delete env.CHISABOT_HERMETIC_REPLAY;
    backend = spawn("bun", ["server/src/index.ts"], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    backend.stdout?.on("data", (c) => backendLogs.push(String(c)));
    backend.stderr?.on("data", (c) => backendLogs.push(String(c)));
    const backendProc = backend;
    if (!backendProc) throw new Error("backend spawn missing");
    await waitForHttp(`${backendOrigin}/api/version`, 150_000, () =>
      backendProc.exitCode !== null
        ? `backend exited early (${backendProc.exitCode}): ${backendLogs.slice(-30).join("")}`
        : null,
    );

    const agentsRes = await fetch(`${backendOrigin}/api/agents`);
    const agentsBody = (await agentsRes.json()) as {
      agents?: Array<{ id: string }>;
    };
    const agentId = agentsBody.agents?.[0]?.id;
    assert.ok(agentId, "seeded agent present");
    await fetch(`${backendOrigin}/api/me/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ completed: true }),
    });
    const apiJson = async (path: string, init?: RequestInit) => {
      const r = await fetch(`${backendOrigin}${path}`, init);
      return {
        status: r.status,
        body: (await r.json().catch(() => null)) as Record<
          string,
          unknown
        > | null,
      };
    };
    const newChannel = async () => {
      const r = await fetch(`${backendOrigin}/api/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentIds: [agentId] }),
      });
      assert.ok(
        r.status === 200 || r.status === 201,
        `channel create ${r.status}`,
      );
      const b = (await r.json()) as {
        channel: { id: string; threadId: string };
      };
      return b.channel;
    };
    const msgCount = async (threadId: string) => {
      const r = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(threadId)}/messages`,
      );
      const msgs = r.body?.messages;
      return Array.isArray(msgs) ? msgs.length : -1;
    };
    const isRunning = async (threadId: string) => {
      const r = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(threadId)}/inbox`,
      );
      return Boolean((r.body as { running?: boolean } | null)?.running);
    };
    const sendViaComposer = async (page: Page, text: string) => {
      const input = page.locator('[aria-label="消息"]').first();
      await input.waitFor({ state: "visible", timeout: 45_000 });
      await input.click();
      await page.keyboard.insertText(text);
      await page.keyboard.press("Enter");
    };

    browser = await chromium.launch({
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() ||
        "/usr/local/bin/chromium",
      headless: true,
      timeout: 30_000,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu-sandbox",
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      locale: "zh-CN",
      reducedMotion: "reduce",
      deviceScaleFactor: 1,
    });
    const pageErrors: string[] = [];
    const lookupObserved: Array<{ url: string; status: number | null }> = [];
    const fillPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const makeTrackedPage = async () => {
      const p = await context.newPage();
      p.setDefaultTimeout(25_000);
      p.on("pageerror", (e) => pageErrors.push(e.message));
      p.on("response", (res) => {
        if (res.url().includes("/api/vault/requests/lookup")) {
          lookupObserved.push({ url: res.url(), status: res.status() });
        }
      });
      p.on("request", (req) => {
        if (req.method() === "POST" && req.url().includes("/fill")) {
          try {
            fillPosts.push({
              url: req.url(),
              body: JSON.parse(req.postData() ?? "{}") as Record<
                string,
                unknown
              >,
            });
          } catch {
            // JSON parse handled by assertions on count
          }
        }
      });
      return p;
    };
    const shot = async (pg: Page, name: string) => {
      await pg.evaluate(async () => {
        await Promise.race([
          Promise.all(
            document
              .getAnimations()
              .filter((a) =>
                Number.isFinite(
                  a.effect?.getComputedTiming().endTime ?? Infinity,
                ),
              )
              .map((a) => a.finished.catch(() => null)),
          ),
          new Promise((r) => setTimeout(r, 800)),
        ]);
      });
      const file = path.join(OUT_DIR, `${name}.png`);
      await pg.screenshot({ path: file });
      screenshots.push(file);
    };
    const findLatestVaultRow = async () => {
      const rows = await db<
        Array<{ id: string; call_key: string; status: string }>
      >`
        SELECT id, call_key, status FROM chisabot_vault_requests ORDER BY created_at DESC LIMIT 1`;
      return rows[0];
    };
    const fetchView = async (id: string): Promise<VaultRequestViewV2> => {
      const r = await apiJson(`/api/vault/requests/${encodeURIComponent(id)}`);
      assert.equal(r.status, 200);
      return (r.body as { request: VaultRequestViewV2 }).request;
    };

    // ══════════ 场景 A：ima 保存成功 → CAS 写密文 → 自动唤醒续跑恰好 1 次 → 终态 summary ══════════
    const chA = await newChannel();
    const pageA = await makeTrackedPage();
    await pageA.goto(`${backendOrigin}/channel/${chA.id}`, {
      waitUntil: "domcontentloaded",
    });
    await sendViaComposer(
      pageA,
      "[VAULT_ASK_IMA] 请帮我配置 ima 知识库访问并整理资料",
    );

    await pageA
      .getByText("配置 ima 知识库访问", { exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 45_000 });
    await pageA
      .locator('input[type="password"]')
      .first()
      .waitFor({ state: "visible" });
    assert.equal(
      await pageA.locator('input[type="password"]').count(),
      2,
      "two password inputs on real card",
    );
    const aLabelsText =
      (await pageA.locator(".jr-card").first().textContent()) ?? "";
    assert.ok(
      aLabelsText.includes("ima Client ID") &&
        aLabelsText.includes("ima API Key"),
      "fixed ima labels",
    );

    // 挂起后锁释放（inbox.running === false）
    const suspendedDeadline = Date.now() + 15_000;
    while ((await isRunning(chA.threadId)) && Date.now() < suspendedDeadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(
      await isRunning(chA.threadId),
      false,
      "turn suspended and lock released (inbox not running)",
    );

    const rowA = await findLatestVaultRow();
    assert.ok(rowA?.call_key, "pending row with call_key in PG16");
    assert.match(
      rowA.call_key,
      /^tc_[A-Za-z0-9_-]{40}$/,
      "call_key is platform wire tc_ format, not raw call_0",
    );
    assert.notEqual(rowA.call_key, "call_0");

    // 浏览器 lookup 查询参数与 DB call_key 字节级一致且 HTTP 200
    const deadlineLk = Date.now() + 10_000;
    while (Date.now() < deadlineLk) {
      const okHit = lookupObserved.some(
        (l) =>
          new URL(l.url).searchParams.get("callKey") === rowA.call_key &&
          l.status === 200,
      );
      if (okHit) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const matchedLookups = lookupObserved.filter(
      (l) => new URL(l.url).searchParams.get("callKey") === rowA.call_key,
    );
    assert.ok(
      matchedLookups.length > 0,
      "browser lookup query callKey matches DB call_key byte-identical",
    );
    assert.ok(
      matchedLookups.every((l) =>
        l.url.includes(`callKey=${encodeURIComponent(rowA.call_key)}`),
      ),
      "lookup query uses encodeURIComponent(callKey)",
    );
    assert.equal(
      matchedLookups[0]?.status,
      200,
      "lookup by render props callKey returns real 200 (not 404)",
    );

    // wire toolCall.id 对照（消息/工具事件中的 vault_request_secret id 与 call_key 一致）
    const msgJsonA = (
      await apiJson(
        `/api/conversations/threads/${encodeURIComponent(chA.threadId)}/messages`,
      )
    ).body;
    const wireIdsA = findToolCallIdsInJson(msgJsonA, "vault_request_secret");
    assert.ok(
      wireIdsA.includes(rowA.call_key),
      `wire/message toolCall.id (${wireIdsA.join(",")}) equals DB call_key ${rowA.call_key}`,
    );

    const canaryId = `imaId${randomBytes(18).toString("hex")}Z9`;
    const canaryKey = randomBytes(24).toString("hex");
    const pwA = pageA.locator('input[type="password"]');
    await pwA.nth(0).pressSequentially(canaryId);
    await pwA.nth(1).pressSequentially(canaryKey);
    assert.ok((await pwA.nth(0).inputValue()) === canaryId);
    await shot(pageA, "A-pending-masked-typing");

    const resumeBeforeA = llm.calls.filter((c) => c.isVaultResume).length;
    await pageA
      .getByRole("button", { name: "保存并继续", exact: true })
      .click();

    // 最终回复出现（模型被唤醒恰好一次并产出终稿）
    await pageA
      .getByText("G0_CROSS_RESUME_DONE", { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 60_000 });
    await pageA
      .getByText("已加密保存", { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 20_000 });

    const viewAfterA = await fetchView(rowA.id);
    assert.equal(viewAfterA.status, "filled", "DB request status filled");
    assert.equal(
      viewAfterA.summary && viewAfterA.summary.length > 0,
      true,
      "backend summary non-empty",
    );
    const filledCard = pageA
      .locator(".jr-card")
      .filter({ hasText: "配置 ima 知识库访问" })
      .first();
    await pageA.waitForFunction(
      ({ expectedSummary }) => {
        const cards = Array.from(document.querySelectorAll(".jr-card"));
        const c = cards.find((el) => el.textContent?.includes(expectedSummary));
        return (
          Boolean(c && c.querySelectorAll("input").length === 0) ||
          !document.querySelector('input[type="password"]')
        );
      },
      { expectedSummary: viewAfterA.summary ?? "" },
      { timeout: 20_000 },
    );
    assert.equal(
      await pageA.locator('input[type="password"]').count(),
      0,
      "inputs removed after filled",
    );
    assert.equal(
      await pageA.getByRole("button", { name: "保存并继续" }).count(),
      0,
      "save button removed after filled",
    );
    assert.ok(
      filledCard &&
        ((await pageA.locator("body").textContent()) ?? "").includes(
          viewAfterA.summary ?? "",
        ),
    );
    const resumeCallsA = llm.calls.filter((c) => c.isVaultResume);
    assert.equal(
      resumeCallsA.length - resumeBeforeA,
      1,
      "model resumed exactly once after save",
    );

    // 密钥零泄露：假 LLM 全部 HTTP body、浏览器可见文本、thread 消息 API、保险箱密文列
    const llmAllBodies = llm.calls.map((c) => c.bodyText).join("\n");
    const browserVisibleText =
      (await pageA.locator("body").textContent()) ?? "";
    const threadMessagesRaw = JSON.stringify(
      (
        await apiJson(
          `/api/conversations/threads/${encodeURIComponent(chA.threadId)}/messages`,
        )
      ).body,
    );
    const secretRows = await db<Array<{ name: string; value: string }>>`
      SELECT name, value FROM chisabot_vault_secrets WHERE name IN ('ima_client_id', 'ima_api_key')`;
    assert.equal(secretRows.length, 2, "two secrets encrypted into vault");
    for (const dump of [
      llmAllBodies,
      browserVisibleText,
      threadMessagesRaw,
      JSON.stringify(secretRows),
    ]) {
      assert.ok(
        !dump.includes(canaryId) && !dump.includes(canaryKey),
        "canary plaintext leaked into a checked surface",
      );
    }
    assert.ok(
      !browserVisibleText.includes("already_stopped") &&
        !browserVisibleText.includes("conflict_filled"),
    );

    // 记录场景 A 原始 submissionId 供场景 C 幂等核对
    const fillA = fillPosts.find(
      (f) => f.url.endsWith(`/${rowA.id}/fill`) && f.body.intent === "save",
    );
    assert.ok(fillA, "fill POST observed from real browser");
    assert.equal(fillA.body.intent, "save");
    const subA = String(fillA.body.submissionId);
    assert.ok(subA.length >= 8 && subA.length <= 80);
    assert.deepEqual(
      Object.keys(fillA.body.values as Record<string, unknown>).sort(),
      ["ima_api_key", "ima_client_id"],
    );
    await shot(pageA, "A-ima-saved-and-resumed");

    summary.scenarioA = {
      cardTitle: "配置 ima 知识库访问",
      fixedLabels: true,
      callKey: rowA.call_key,
      dbCallKeyEqualsWireToolCallId: wireIdsA.includes(rowA.call_key),
      browserLookupKeyByteIdentical: true,
      browserLookupStatus: matchedLookups[0]?.status,
      intentInBody: fillA.body.intent,
      terminalSummaryFromBackend: viewAfterA.summary,
      inputsAfterSave: 0,
      modelResumeDelta: resumeCallsA.length - resumeBeforeA,
      llmBodyCanaryHits: 0,
      browserVisibleCanaryHits: 0,
      threadMessageCanaryHits: 0,
      ciphertextColumnCanaryHits: 0,
    };

    // ══════════ 场景 B：取消与兄弟 shell 零副作用 ══════════
    const secretsBeforeB = await db<
      Array<{ n: number }>
    >`SELECT count(*)::int as n FROM chisabot_vault_secrets`;
    const countSecretsBeforeB = secretsBeforeB[0]?.n ?? 0;
    const chB = await newChannel();
    const pageB = await makeTrackedPage();
    await pageB.goto(`${backendOrigin}/channel/${chB.id}`, {
      waitUntil: "domcontentloaded",
    });
    await sendViaComposer(pageB, "[VAULT_ASK_WITH_SHELL] 请请求 ima 凭据");
    await pageB
      .getByText("配置 ima 知识库访问", { exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 45_000 });
    await pageB
      .locator('input[type="password"]')
      .first()
      .waitFor({ state: "visible" });

    const bSuspendedDeadline = Date.now() + 15_000;
    while ((await isRunning(chB.threadId)) && Date.now() < bSuspendedDeadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(
      await isRunning(chB.threadId),
      false,
      "lock released while pending card open",
    );
    assert.equal(
      existsSync(markerPath),
      false,
      "sibling shell marker absent before cancel",
    );

    const rowB = await findLatestVaultRow();
    assert.ok(rowB && rowB.id !== rowA.id, "distinct second vault request row");
    await pageB
      .locator('input[type="password"]')
      .nth(0)
      .pressSequentially(`unused_b1_${randomBytes(16).toString("hex")}`);
    await pageB
      .locator('input[type="password"]')
      .nth(1)
      .pressSequentially(`unused_b2_${randomBytes(16).toString("hex")}`);
    const fillCountBeforeCancel = fillPosts.length;
    await pageB.getByRole("button", { name: "取消", exact: true }).click();

    await pageB.waitForFunction(
      () => !document.querySelector('input[type="password"]'),
      null,
      { timeout: 20_000 },
    );
    const viewAfterB = await fetchView(rowB.id);
    assert.equal(viewAfterB.status, "cancelled", "cancelled status in backend");
    const bodyTextB = (await pageB.locator("body").textContent()) ?? "";
    assert.ok(
      viewAfterB.summary && bodyTextB.includes(viewAfterB.summary),
      "cancel summary shown verbatim",
    );
    const cancelFill = fillPosts
      .slice(fillCountBeforeCancel)
      .find((f) => f.url.endsWith(`/${rowB.id}/fill`));
    assert.ok(cancelFill, "cancel fill POST observed");
    assert.equal(cancelFill.body.intent, "cancel");
    assert.ok(!("values" in cancelFill.body), "cancel body has no values key");

    await pageB.waitForTimeout(2600);
    assert.equal(
      existsSync(markerPath),
      false,
      "sibling shell marker still absent >=2.5s after cancel (0 rerun)",
    );
    const secretsAfterB = await db<
      Array<{ n: number }>
    >`SELECT count(*)::int as n FROM chisabot_vault_secrets`;
    assert.equal(
      secretsAfterB[0]?.n ?? 0,
      countSecretsBeforeB,
      "cancel saved 0 secrets in vault",
    );
    const textAfterBWait = (await pageB.locator("body").textContent()) ?? "";
    for (const code of [
      "already_stopped",
      "already_cancelled",
      "conflict_filled",
      "invalid_body",
    ]) {
      assert.ok(
        !textAfterBWait.includes(code),
        `raw code ${code} not shown on page`,
      );
    }
    await shot(pageB, "B-ima-cancelled-no-shell");

    summary.scenarioB = {
      markerExistedBeforeCancel: existsSync(markerPath),
      markerExistedAfterCancel2s: existsSync(markerPath),
      cancelBodyKeys: Object.keys(cancelFill.body).sort(),
      cancelBodyIntent: cancelFill.body.intent,
      vaultSecretRowDelta: (secretsAfterB[0]?.n ?? 0) - countSecretsBeforeB,
      summaryShown: viewAfterB.summary,
      rawEnglishCodesOnPage: 0,
    };

    // ══════════ 场景 C：同 submissionId 幂等 duplicate:true 不二次唤醒 + 非 pending/历史 null ══════════
    const resumeBeforeDup = llm.calls.filter((c) => c.isVaultResume).length;
    const dupRes = await apiJson(
      `/api/vault/requests/${encodeURIComponent(rowA.id)}/fill`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          intent: "save",
          submissionId: subA,
          values: { ima_client_id: canaryId, ima_api_key: canaryKey },
        }),
      },
    );
    assert.equal(
      dupRes.status,
      200,
      `duplicate submission status 200 got ${dupRes.status} ${JSON.stringify(dupRes.body)}`,
    );
    assert.equal(
      (dupRes.body as { duplicate?: boolean }).duplicate,
      true,
      "duplicate:true returned on same submissionId",
    );
    await new Promise((r) => setTimeout(r, 800));
    const resumeAfterDup = llm.calls.filter((c) => c.isVaultResume).length;
    assert.equal(
      resumeAfterDup,
      resumeBeforeDup,
      "duplicate replay caused 0 extra model resume",
    );

    const newSubRes = await apiJson(
      `/api/vault/requests/${encodeURIComponent(rowA.id)}/fill`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          intent: "save",
          submissionId: randomUUID(),
          values: { ima_client_id: canaryId, ima_api_key: canaryKey },
        }),
      },
    );
    assert.equal(
      newSubRes.status,
      409,
      "different submissionId on filled row returns 409 conflict",
    );
    const nullSpec = buildVaultRequestSpec(null);
    const nullTypes = Object.values(nullSpec.elements).map(
      (el) => (el as { type: string }).type,
    );
    assert.ok(
      !nullTypes.includes("Input") && !nullTypes.includes("Button"),
      "null view renders zero inputs/buttons",
    );

    summary.scenarioC = {
      duplicateStatus: dupRes.status,
      duplicateFlag: true,
      modelResumeDeltaOnDuplicate: resumeAfterDup - resumeBeforeDup,
      newSubmissionOnFilledStatus: newSubRes.status,
      nullViewInputAndButtonCount: 0,
    };

    // ══════════ 场景 D：update_setting 通过真实 render_ui 卡提交，API 保存不发聊天、0 模型回合 ══════════
    await fetch(`${backendOrigin}/api/settings/preferences`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busySendMode: "smart" }),
    });
    const chD = await newChannel();
    const pageD = await makeTrackedPage();
    await pageD.goto(`${backendOrigin}/channel/${chD.id}`, {
      waitUntil: "domcontentloaded",
    });
    await sendViaComposer(pageD, "对话里帮我调整忙碌发送模式设置");
    await pageD
      .getByRole("button", { name: "保存忙碌设置" })
      .waitFor({ state: "visible", timeout: 45_000 });
    // 等 render_ui 回合回复完成（假 LLM 收到工具结果后给出终稿），之后测卡片点击 0 模型回合
    await pageD
      .getByText("设置卡已展示，请直接在上方卡片内保存", { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 45_000 });
    await pageD.waitForTimeout(800);

    const msgBeforeD = await msgCount(chD.threadId);
    const llmBeforeD = llm.calls.length;
    const llmFilterBeforeD = llmBeforeD;
    await pageD.locator(".jr-select").first().click();
    await pageD
      .locator('[role="option"]', { hasText: "排队发送" })
      .first()
      .click();
    await pageD.getByRole("button", { name: "保存忙碌设置" }).click();
    await pageD
      .locator("p.jr-text")
      .filter({ hasText: "已保存并生效" })
      .first()
      .waitFor({ state: "visible" });
    await pageD.waitForTimeout(1200);

    const prefAfterD = await apiJson("/api/settings/preferences");
    const busyAfterD = (
      prefAfterD.body?.preferences as Record<string, unknown> | undefined
    )?.busySendMode;
    assert.equal(
      busyAfterD,
      "queue",
      "real backend preference busySendMode persisted queue",
    );
    assert.equal(
      llm.calls.length - llmFilterBeforeD,
      0,
      "0 new model LLM calls after update_setting save",
    );
    assert.equal(
      await msgCount(chD.threadId),
      msgBeforeD,
      "0 new thread messages after update_setting save",
    );
    await shot(pageD, "D-update-setting-saved-in-conversation");

    summary.scenarioD = {
      settingKey: "busySendMode",
      realBackendValue: busyAfterD,
      cardShowsSavedEffective: true,
      modelCallDelta: llm.calls.length - llmFilterBeforeD,
      threadMessageDelta: (await msgCount(chD.threadId)) - msgBeforeD,
    };

    await pageA.close();
    await pageB.close();
    await pageD.close();

    // ══════════ 场景 E1：25 个独立全新会话 × 5 档（50/200/500/800/2400ms）× 5 轮 快续跑不刷新到屏 ══════════
    await fetch(`${backendOrigin}/api/settings/preferences`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busySendMode: "smart" }),
    });
    await pageA.close();
    await pageB.close();
    await pageD.close();

    const llmS = llm;
    assert.ok(llmS, "fake LLM started");
    const durationsE = [50, 200, 500, 800, 2400];
    const pageS = await makeTrackedPage();
    let lastFillAtS = 0;
    const onFillS = (res: import("playwright-core").Response) => {
      if (
        res.request().method() === "POST" &&
        /\/api\/vault\/requests\/[^/]+\/fill$/.test(res.url())
      ) {
        lastFillAtS = Date.now();
      }
    };
    pageS.on("response", onFillS);

    type SweepRow = {
      scope: string;
      round: number;
      requestId: string;
      durationMs: number;
      fromClickMs: number | null;
      fromFillMs: number | null;
      resumeCallsForRequest: number;
      assistantOccurrences: number;
      pass: boolean;
      error?: string;
    };
    const runOneSweepRound = async (
      page: Page,
      ch: { id: string; threadId: string },
      scope: string,
      round: number,
      durationMs: number,
      navigateFirst: boolean,
    ): Promise<SweepRow> => {
      const url = `${backendOrigin}/channel/${ch.id}`;
      const markerRows = await db<Array<{ id: string }>>`
        SELECT id FROM chisabot_vault_requests WHERE thread_id=${ch.threadId} AND status='pending' ORDER BY created_at DESC LIMIT 1`;
      const existingIds = new Set(markerRows.map((r) => r.id));
      const resumeBeforeGlobal = llmS.calls.filter(
        (c) => c.isVaultResume,
      ).length;
      let fromClickMs: number | null = null;
      let fromFillMs: number | null = null;
      let rowError: string | undefined;
      let requestId = "";
      try {
        if (navigateFirst) {
          await page.goto(url, { waitUntil: "domcontentloaded" });
        }
        await sendViaComposer(
          page,
          "[VAULT_ASK_IMA] 请帮我配置 ima 知识库访问",
        );
        const pwSel = page.locator('input[type="password"]');
        await pwSel.first().waitFor({ state: "visible", timeout: 30_000 });
        await page.waitForFunction(
          (prevCount) =>
            document.querySelectorAll('input[type="password"]').length === 2 &&
            prevCount >= 0,
          0,
          { timeout: 10_000 },
        );
        const newRows = await db<Array<{ id: string }>>`
          SELECT id FROM chisabot_vault_requests WHERE thread_id=${ch.threadId} AND status='pending' ORDER BY created_at DESC`;
        const fresh = newRows.find((r) => !existingIds.has(r.id)) ?? newRows[0];
        assert.ok(
          fresh?.id,
          `${scope} round ${round} pending request row in DB`,
        );
        requestId = fresh.id;
        const expectedMarker = `G0_DONE_${requestId}`;
        lastFillAtS = 0;
        llmS.paceQueueMs.push(durationMs);

        const canaryIdS = `imaId${randomBytes(16).toString("hex")}Z${round}`;
        const canaryKeyS = randomBytes(20).toString("hex");
        await pwSel.nth(0).pressSequentially(canaryIdS);
        await pwSel.nth(1).pressSequentially(canaryKeyS);
        const saveBtn = page.getByRole("button", {
          name: "保存并继续",
          exact: true,
        });
        assert.equal(await saveBtn.count(), 1);
        const tClick = Date.now();
        await saveBtn.click();
        // 核心验收：从点击保存到终稿出现在当前已打开页面上，绝不手动 reload 或重新导航
        await page
          .getByText(`后台已自动继续任务 ${expectedMarker}`, { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 5_000 });
        fromClickMs = Date.now() - tClick;
        fromFillMs = lastFillAtS > 0 ? Date.now() - lastFillAtS : null;
        await page.waitForFunction(
          () =>
            document.querySelectorAll('input[type="password"]').length === 0,
          undefined,
          { timeout: 5_000 },
        );
        assert.equal(
          page.url(),
          url,
          "no reload/navigation during continuation",
        );
      } catch (err) {
        rowError =
          err instanceof Error ? err.message.split("\n")[0] : String(err);
      }

      const msgs = (
        await apiJson(
          `/api/conversations/threads/${encodeURIComponent(ch.threadId)}/messages`,
        )
      ).body?.messages as
        | Array<{ role?: string; content?: unknown }>
        | undefined;
      const assistantOccurrences = Array.isArray(msgs)
        ? msgs.filter(
            (m) =>
              m.role === "assistant" &&
              typeof m.content === "string" &&
              m.content.includes(`G0_DONE_${requestId}`),
          ).length
        : -1;
      const resumeCallsForRequest = llmS.calls.filter(
        (c) => c.resumeRequestId === requestId,
      ).length;
      // 保证本轮回合在服务端完全收尾后再进入下一独立会话，避免跨会话队列干扰
      const idleDeadline = Date.now() + 5_000;
      while ((await isRunning(ch.threadId)) && Date.now() < idleDeadline) {
        await page.waitForTimeout(50);
      }
      const simulatedDur = llmS.resumedDurations.get(requestId) ?? -1;
      const pass =
        rowError === undefined &&
        fromClickMs !== null &&
        fromClickMs <= 5_000 &&
        resumeCallsForRequest === 1 &&
        assistantOccurrences === 1 &&
        simulatedDur === durationMs &&
        llmS.calls.filter((c) => c.isVaultResume).length -
          resumeBeforeGlobal ===
          1;
      const row: SweepRow = {
        scope,
        round,
        requestId,
        durationMs,
        fromClickMs,
        fromFillMs,
        resumeCallsForRequest,
        assistantOccurrences,
        pass,
        ...(rowError
          ? { error: `${rowError}; simulatedDur=${simulatedDur}` }
          : simulatedDur !== durationMs
            ? { error: `simulatedDur=${simulatedDur} != ${durationMs}` }
            : {}),
      };
      console.log(
        `[sweep:${scope}] round=${round} pace=${durationMs}ms pass=${pass} fromClickMs=${fromClickMs} fromFillMs=${fromFillMs} resumeForReq=${resumeCallsForRequest} occ=${assistantOccurrences}`,
      );
      return row;
    };

    const e1Rows: SweepRow[] = [];
    for (let i = 0; i < 25; i++) {
      const chS = await newChannel();
      e1Rows.push(
        await runOneSweepRound(
          pageS,
          chS,
          "fresh-session",
          i + 1,
          durationsE[i % durationsE.length] ?? 50,
          true,
        ),
      );
    }
    await shot(pageS, "E-fast-resume-sweep-no-reload");
    await pageS.close();

    // ══════════ 场景 E2：同一 threadId 不刷新连续 4 轮保存（不同档位 + 明确 tool_call_id 配对） ══════════
    const chT = await newChannel();
    const pageT = await makeTrackedPage();
    await pageT.goto(`${backendOrigin}/channel/${chT.id}`, {
      waitUntil: "domcontentloaded",
    });
    pageT.on("response", onFillS);
    const e2Rows: SweepRow[] = [];
    const durationsT = [50, 300, 800, 2400];
    for (let r = 0; r < 4; r++) {
      e2Rows.push(
        await runOneSweepRound(
          pageT,
          chT,
          "same-thread",
          r + 1,
          durationsT[r] ?? 50,
          false,
        ),
      );
      await pageT.waitForTimeout(300);
    }
    // 同一页面上 4 轮终稿 marker 必须同时都在（无撤回/无互相覆盖），且各自只 1 次
    for (const row of e2Rows) {
      await pageT
        .getByText(`G0_DONE_${row.requestId}`, { exact: false })
        .first()
        .waitFor({ state: "visible", timeout: 5_000 });
    }
    await shot(pageT, "E-same-thread-4-rounds-no-reload");
    pageT.off("response", onFillS);
    await pageT.close();

    const allSweepRows = [...e1Rows, ...e2Rows];
    const failedSweep = allSweepRows.filter((r) => !r.pass);
    assert.equal(
      failedSweep.length,
      0,
      `fast resume no-reload sweep failures: ${JSON.stringify(failedSweep)}`,
    );
    summary.fastResumeSweep = {
      freshSessionRounds: e1Rows.length,
      sameThreadRounds: e2Rows.length,
      durationsMs: durationsE,
      roundsPerDurationInFreshSessions: 5,
      maxFromClickMs: Math.max(...allSweepRows.map((r) => r.fromClickMs ?? -1)),
      maxFromFillMs: Math.max(...allSweepRows.map((r) => r.fromFillMs ?? -1)),
      minFromClickMs: Math.min(...allSweepRows.map((r) => r.fromClickMs ?? -1)),
      manualReloadsDuringContinuation: 0,
      allWithin5sAndExactlyOnceAndSingleResume: true,
      results: allSweepRows,
    };

    assert.equal(
      pageErrors.length,
      0,
      `uncaught page errors: ${pageErrors.join(" | ")}`,
    );
    summary.status = "PASS";
    summary.screenshotsCount = screenshots.length;
    summary.screenshots = screenshots;
    summary.elapsedMs = Date.now() - startedAt;
    for (const stale of [
      "failure-backend-logs.txt",
      "failure-crossstack.json",
    ]) {
      try {
        rmSync(path.join(OUT_DIR, stale), { force: true });
      } catch (cleanErr) {
        console.warn("stale artifact cleanup skipped:", String(cleanErr));
      }
    }
    writeFileSync(
      path.join(OUT_DIR, "crossstack-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    writeFileSync(
      path.join(OUT_DIR, "failure-backend-logs.txt"),
      backendLogs.join(""),
    );
    writeFileSync(
      path.join(OUT_DIR, "failure-crossstack.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    try {
      rmSync(path.join(OUT_DIR, "crossstack-summary.json"), { force: true });
    } catch (cleanErr) {
      console.warn("stale summary cleanup skipped:", String(cleanErr));
    }
    console.error(
      "CROSSSTACK E2E FAILED:",
      err instanceof Error ? err.stack : String(err),
    );
    console.error("Backend logs tail:\n", backendLogs.slice(-40).join(""));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    const backendToStop = backend;
    if (
      backendToStop &&
      backendToStop.exitCode === null &&
      backendToStop.signalCode === null
    ) {
      backendToStop.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            backendToStop.kill("SIGKILL");
          } catch {
            // already exited
          }
          resolve();
        }, 10_000);
        backendToStop.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (sql) await sql.end({ timeout: 5 }).catch(() => undefined);
    if (llm) await llm.close().catch(() => undefined);
    try {
      docker(["rm", "-fv", pgContainer], 60_000);
    } catch {
      // container cleanup best-effort on teardown after test result recorded
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
