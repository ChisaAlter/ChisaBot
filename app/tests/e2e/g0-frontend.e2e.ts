import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Page } from "playwright-core";
import { buildVaultRequestSpec } from "../../../shared/json-render/vault-spec.ts";
import type { VaultRequestViewV2 } from "../../../shared/vault.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const APP_DIST = path.join(REPO_ROOT, "app", "dist");
const OUT_DIR =
  process.env.G0_RENDER_DIR ??
  "/home/user/.capy/artifacts/captain-ea856n/renders/g0-frontend";
const BUNDLE_DIR = mkdtempSync(path.join(os.tmpdir(), "g0fe-bundle-"));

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

// Bun 阶段只负责用 Bun.build 打包真实 React harness；Playwright 交原生 Node 运行。
if ("Bun" in globalThis) {
  const buildResult = await (
    globalThis as unknown as {
      Bun: {
        build: (
          opts: Record<string, unknown>,
        ) => Promise<{ success: boolean; logs: unknown }>;
      };
    }
  ).Bun.build({
    entrypoints: [path.join(__dirname, "g0-harness.tsx")],
    outdir: BUNDLE_DIR,
    tsconfig: path.join(REPO_ROOT, "app", "tsconfig.json"),
    target: "browser",
    format: "esm",
    plugins: [
      {
        name: "ignore-css",
        setup(b: {
          onLoad: (
            opts: { filter: RegExp },
            cb: () => { contents: string; loader: string },
          ) => void;
        }) {
          b.onLoad({ filter: /\.css$/ }, () => ({
            contents: "",
            loader: "js",
          }));
        },
      },
    ],
    define: {
      "process.env.NODE_ENV": '"test"',
      "import.meta.env":
        '{"MODE":"test","DEV":false,"PROD":false,"BASE_URL":"/"}',
    },
  });
  if (!buildResult.success) {
    console.error("Harness bundle failed", buildResult.logs);
    process.exit(1);
  }
  mkdirSync(OUT_DIR, { recursive: true });
  const selfPath = fileURLToPath(import.meta.url);
  const res = spawnSync(
    "node",
    ["--no-warnings", selfPath, ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: { ...process.env, G0_HARNESS_BUNDLE_DIR: BUNDLE_DIR },
    },
  );
  rmSync(BUNDLE_DIR, { recursive: true, force: true });
  process.exit(res.status ?? 1);
}

type ServerRow = VaultRequestViewV2 & { callKey: string };

const vaultState = {
  rows: new Map<string, ServerRow>(),
  lookup404Remaining: new Map<string, number>(),
  lookupHits: new Map<string, number>(),
  fillRequests: [] as Array<{ id: string; body: Record<string, unknown> }>,
  savedValuesBodies: [] as Array<Record<string, string>>,
  fillDelayMs: 0,
  fillInFlight: false,
  nextFillError: null as { status: number; code: string; error: string } | null,
  seenSubmissions: new Map<string, ServerRow>(),
};

function jsonSend(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function publicRow(row: ServerRow): VaultRequestViewV2 {
  const { callKey: _ignored, ...view } = row;
  return view;
}

function makeRow(
  requestId: string,
  callKey: string,
  overrides: Partial<ServerRow> = {},
): ServerRow {
  return {
    id: requestId,
    callKey,
    name: "ima",
    label: "ima 凭据",
    purpose: "用于 ima 知识库同步",
    domains: ["ima.qq.com"],
    status: "pending",
    agentId: "agent-1",
    createdAt: new Date().toISOString(),
    service: "ima",
    fields: [
      { name: "ima_client_id", label: "ima Client ID" },
      { name: "ima_api_key", label: "ima API Key" },
    ],
    outcome: null,
    summary: null,
    continuationState: null,
    ...overrides,
  };
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

async function main() {
  const startedAt = Date.now();
  const bundleDir = process.env.G0_HARNESS_BUNDLE_DIR ?? BUNDLE_DIR;
  const bundleFile = path.join(bundleDir, "g0-harness.js");
  if (!existsSync(bundleFile))
    throw new Error(`missing harness bundle ${bundleFile}`);
  const builtIndexHtml = readFileSync(
    path.join(APP_DIST, "index.html"),
    "utf8",
  );
  const mainCssLinks = [
    ...builtIndexHtml.matchAll(/<link[^>]*rel="stylesheet"[^>]*>/g),
  ].map((m) => m[0]);
  const allCss = readdirSync(path.join(APP_DIST, "assets"))
    .filter((f) => f.endsWith(".css"))
    .map((f) => `<link rel="stylesheet" href="/assets/${f}">`);
  const cssLinks = [
    ...new Set([
      ...mainCssLinks
        .map((l) => {
          const href = l.match(/href="([^"]+)"/)?.[1] ?? "";
          return href.startsWith("/assets/")
            ? `<link rel="stylesheet" href="${href}">`
            : "";
        })
        .filter(Boolean),
      ...allCss,
    ]),
  ].join("\n");

  // 1. 启动隔离真实后端（PGlite 临时库、随机端口、hermetic replay、真实 API 与 DB）
  const backendPort = await freePort();
  const backendOrigin = `http://127.0.0.1:${backendPort}`;
  const tempRoot = mkdtempSync("/tmp/g0fe-");
  const pgDir = path.join(tempRoot, "pg");
  const serverLogs: string[] = [];
  const backend = spawn("bun", ["server/src/index.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: `pglite:///${pgDir}`,
      CHISABOT_RUNTIME_MODE: "local",
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_BIND_HOST: "127.0.0.1",
      CHISABOT_HERMETIC_REPLAY: "1",
      CHISABOT_AGENT_KERNEL: "builtin",
      PORT: String(backendPort),
      SERVER_PORT: String(backendPort),
      TENANT_PACKAGE_DIR: "examples/zh-CN",
      KEY_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      SL_ENABLED: "false",
      DO_NOT_TRACK: "1",
      NODE_ENV: "test",
      APP_DIST_DIR: APP_DIST,
      CHISABOT_GENERATIVE_UI: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  backend.stdout?.on("data", (c) => serverLogs.push(String(c)));
  backend.stderr?.on("data", (c) => serverLogs.push(String(c)));

  // 2. 本地真实 loopback HTTP 测试服务：契约 vault 端点在本服务按契约状态机响应，其余 /api 真实代理给后端。
  const harnessPort = await freePort();
  const harnessOrigin = `http://127.0.0.1:${harnessPort}`;
  const harnessServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", harnessOrigin);
    const pathname = reqUrl.pathname;
    try {
      if (pathname === "/__g0__") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html lang="zh-CN" data-theme="sky"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${cssLinks}<style>html,body{margin:0;min-height:100%;background:var(--stage-bg)}</style></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
        );
        return;
      }
      if (pathname === "/harness.js") {
        res.writeHead(200, { "content-type": MIME[".js"] });
        res.end(readFileSync(bundleFile));
        return;
      }
      if (pathname === "/__control__/reset" && req.method === "POST") {
        const body = JSON.parse(
          (await readBody(req)).toString("utf8") || "{}",
        ) as {
          callKey?: string;
          lookup404s?: number;
          fillDelayMs?: number;
          nextFillError?: typeof vaultState.nextFillError;
        };
        vaultState.lookup404Remaining.clear();
        if (body.lookup404s && body.lookup404s > 0 && body.callKey) {
          vaultState.lookup404Remaining.set(body.callKey, body.lookup404s);
        }
        vaultState.fillDelayMs = body.fillDelayMs ?? 0;
        vaultState.nextFillError = body.nextFillError ?? null;
        vaultState.fillRequests = [];
        jsonSend(res, 200, { ok: true });
        return;
      }
      if (pathname === "/__control__/seed" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8")) as {
          requestId: string;
          callKey: string;
          overrides?: Partial<ServerRow>;
        };
        vaultState.rows.set(
          body.requestId,
          makeRow(body.requestId, body.callKey, body.overrides),
        );
        jsonSend(res, 200, { ok: true });
        return;
      }
      if (pathname === "/__control__/state") {
        jsonSend(res, 200, {
          fillInFlight: vaultState.fillInFlight,
          fillRequests: vaultState.fillRequests,
          savedCount: vaultState.savedValuesBodies.length,
          lookupHits: Object.fromEntries(vaultState.lookupHits),
        });
        return;
      }
      if (pathname.startsWith("/assets/") || pathname.startsWith("/favicon")) {
        const rel = pathname.replace(/^\/+/, "");
        const full = path.join(APP_DIST, rel);
        if (!full.startsWith(APP_DIST) || !existsSync(full)) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        const ext = path.extname(full).toLowerCase();
        res.writeHead(200, {
          "content-type": MIME[ext] ?? "application/octet-stream",
        });
        res.end(readFileSync(full));
        return;
      }

      if (pathname === "/api/vault/requests/lookup" && req.method === "GET") {
        const callKey = reqUrl.searchParams.get("callKey") ?? "";
        vaultState.lookupHits.set(
          callKey,
          (vaultState.lookupHits.get(callKey) ?? 0) + 1,
        );
        const left = vaultState.lookup404Remaining.get(callKey) ?? 0;
        if (left > 0) {
          vaultState.lookup404Remaining.set(callKey, left - 1);
          jsonSend(res, 404, {
            error: "请求尚未创建或不存在",
            code: "request_not_found",
          });
          return;
        }
        const found = [...vaultState.rows.values()].find(
          (r) => r.callKey === callKey,
        );
        if (!found) {
          jsonSend(res, 404, {
            error: "请求尚未创建或不存在",
            code: "request_not_found",
          });
          return;
        }
        jsonSend(res, 200, { request: publicRow(found) });
        return;
      }

      if (pathname.startsWith("/api/vault/requests/")) {
        const rest = pathname.slice("/api/vault/requests/".length);
        const isFill = rest.endsWith("/fill");
        const id = decodeURIComponent(
          isFill ? rest.slice(0, -"/fill".length) : rest,
        );
        const row = vaultState.rows.get(id);
        if (isFill && req.method === "POST") {
          const rawText = (await readBody(req)).toString("utf8");
          const body = JSON.parse(rawText) as Record<string, unknown>;
          vaultState.fillRequests.push({ id, body });
          vaultState.fillInFlight = true;
          if (vaultState.fillDelayMs > 0) {
            await new Promise((r) => setTimeout(r, vaultState.fillDelayMs));
          }
          vaultState.fillInFlight = false;
          if (vaultState.nextFillError) {
            const fe = vaultState.nextFillError;
            vaultState.nextFillError = null;
            jsonSend(res, fe.status, { error: fe.error, code: fe.code });
            return;
          }
          if (!row) {
            jsonSend(res, 404, {
              error: "找不到这个请求。",
              code: "request_not_found",
            });
            return;
          }
          const submissionId = String(body.submissionId ?? "");
          if (
            submissionId.length < 8 ||
            submissionId.length > 80 ||
            !["save", "cancel"].includes(String(body.intent ?? "save"))
          ) {
            jsonSend(res, 400, {
              error: "请求参数不合法",
              code: "invalid_body",
            });
            return;
          }
          const dup = vaultState.seenSubmissions.get(submissionId);
          if (dup) {
            jsonSend(res, 200, { request: publicRow(dup), duplicate: true });
            return;
          }
          const intent = body.intent ?? "save";
          if (intent === "cancel") {
            if ("values" in body) {
              jsonSend(res, 400, {
                error: "取消不能携带 values",
                code: "invalid_body",
              });
              return;
            }
            if (row.status !== "pending") {
              const code =
                row.status === "cancelled"
                  ? "already_cancelled"
                  : row.status === "expired"
                    ? "already_expired"
                    : "conflict_filled";
              jsonSend(res, 409, { error: "请求已结束", code });
              return;
            }
            row.status = "cancelled";
            row.outcome = "user_cancelled";
            row.summary = "你已取消这次凭据请求，没有保存任何密钥。";
            vaultState.seenSubmissions.set(submissionId, row);
            jsonSend(res, 200, { request: publicRow(row) });
            return;
          }
          // save
          const values = body.values as Record<string, unknown> | undefined;
          if (!values || typeof values !== "object" || Array.isArray(values)) {
            jsonSend(res, 400, {
              error: "缺少 values",
              code: "missing_fields",
            });
            return;
          }
          const expectedKeys = row.fields.map((f) => f.name).sort();
          const givenKeys = Object.keys(values).sort();
          if (JSON.stringify(expectedKeys) !== JSON.stringify(givenKeys)) {
            jsonSend(res, 400, {
              error: "字段集合不匹配",
              code: "unexpected_fields",
            });
            return;
          }
          for (const k of givenKeys) {
            const v = String(values[k] ?? "").trim();
            if (!v || v.length > 8000) {
              jsonSend(res, 400, {
                error: "值为空或超长",
                code: "empty_value",
              });
              return;
            }
          }
          if (row.status !== "pending") {
            const code =
              row.status === "cancelled"
                ? "already_cancelled"
                : row.status === "expired"
                  ? "already_expired"
                  : "conflict_filled";
            jsonSend(res, 409, { error: "请求已结束", code });
            return;
          }
          vaultState.savedValuesBodies.push({
            ...(values as Record<string, string>),
          });
          row.status = "filled";
          row.outcome = "filled";
          row.summary =
            "已加密保存 ima Client ID、ima API Key（机器人看不到值）。";
          row.continuationState = "done";
          vaultState.seenSubmissions.set(submissionId, row);
          jsonSend(res, 200, { request: publicRow(row) });
          return;
        }
        if (req.method === "GET") {
          if (!row) {
            jsonSend(res, 404, {
              error: "找不到这个请求。",
              code: "request_not_found",
            });
            return;
          }
          jsonSend(res, 200, { request: publicRow(row) });
          return;
        }
      }

      if (pathname.startsWith("/api/")) {
        const bodyBuf =
          req.method !== "GET" && req.method !== "HEAD"
            ? await readBody(req)
            : undefined;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (
            typeof v === "string" &&
            ["content-type", "cookie", "accept"].includes(k)
          )
            headers[k] = v;
        }
        const upstream = await fetch(
          `${backendOrigin}${pathname}${reqUrl.search}`,
          {
            method: req.method,
            headers,
            body:
              bodyBuf && bodyBuf.length > 0
                ? new Uint8Array(bodyBuf)
                : undefined,
          },
        );
        const buf = Buffer.from(await upstream.arrayBuffer());
        const ct = upstream.headers.get("content-type") ?? "application/json";
        res.writeHead(upstream.status, { "content-type": ct });
        res.end(buf);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    } catch (err) {
      jsonSend(res, 500, {
        error: "harness error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise<void>((resolve) =>
    harnessServer.listen(harnessPort, "127.0.0.1", () => resolve()),
  );

  let browser: Browser | null = null;
  const evidence: Record<string, unknown> = {};
  const screenshots: string[] = [];
  try {
    // 等待真实后端 ready
    const deadline = Date.now() + 120_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${backendOrigin}/api/version`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        // 等待重试
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!ready)
      throw new Error(`backend not ready:\n${serverLogs.slice(-40).join("")}`);

    const agentsRes = await fetch(`${backendOrigin}/api/agents`);
    const agentsBody = (await agentsRes.json()) as {
      agents?: Array<{ id: string }>;
    };
    const agentId = agentsBody.agents?.[0]?.id;
    assert.ok(agentId, "seeded agent exists");
    await fetch(`${backendOrigin}/api/me/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ completed: true }),
    });
    const chRes = await fetch(`${backendOrigin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentIds: [agentId] }),
    });
    const chBody = (await chRes.json()) as {
      channel?: { id: string; threadId: string };
    };
    const channel = chBody.channel;
    assert.ok(channel, "channel created");

    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() ||
      "/usr/local/bin/chromium";
    browser = await chromium.launch({
      executablePath,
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
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => {
      pageErrors.push(e.message);
      console.error("[pageerror]", e.message);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error")
        console.error("[browser-console.error]", msg.text().slice(0, 300));
    });
    const networkBodies: Array<{ method: string; url: string; body: string }> =
      [];
    page.on("request", (req) => {
      networkBodies.push({
        method: req.method(),
        url: req.url(),
        body: req.postData() ?? "",
      });
    });

    const settleAnimations = async (pg: Page) => {
      await pg.evaluate(async () => {
        const finite = document
          .getAnimations()
          .filter((a) =>
            Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity),
          );
        await Promise.race([
          Promise.all(finite.map((a) => a.finished.catch(() => null))),
          new Promise((r) => setTimeout(r, 1000)),
        ]);
      });
    };
    const shot = async (name: string) => {
      await settleAnimations(page);
      const file = path.join(OUT_DIR, `${name}.png`);
      const host = page.locator(".jr-surface-host").first();
      if ((await host.count()) > 0) await host.screenshot({ path: file });
      else await page.screenshot({ path: file });
      screenshots.push(file);
    };
    const ctrlPost = async (p: string, body: unknown) => {
      const r = await fetch(`${harnessOrigin}${p}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, `control ${p} status`);
    };
    const ctrlState = async () =>
      (await (await fetch(`${harnessOrigin}/__control__/state`)).json()) as {
        fillInFlight: boolean;
        fillRequests: Array<{ id: string; body: Record<string, unknown> }>;
        savedCount: number;
        lookupHits: Record<string, number>;
      };

    // 0. 真实 app 页面冒烟：真实浏览器打开对话，发一条 hermetic replay 消息验证基线聊天链路正常。
    await page.goto(`${backendOrigin}/channel/${channel.id}`, {
      waitUntil: "domcontentloaded",
    });
    const composer = page.locator('[aria-label="消息"]').first();
    await composer.waitFor({ state: "visible", timeout: 45_000 });
    await shot("00-real-app-baseline");
    await composer.click();
    await page.keyboard.insertText("[REPLAY:FAST_OK] 基线对话回合");
    await page.keyboard.press("Enter");
    await page
      .getByText("离线确定性快速回放成功", { exact: false })
      .first()
      .waitFor({ timeout: 30_000 });
    const msgCountAfterBaseline = async () => {
      const r = await fetch(
        `${backendOrigin}/api/conversations/threads/${channel.threadId}/messages`,
      );
      const b = (await r.json()) as { messages?: unknown[] };
      return Array.isArray(b.messages) ? b.messages.length : -1;
    };
    await page.waitForTimeout(1200);
    const baselineMessages = await msgCountAfterBaseline();
    assert.ok(
      baselineMessages > 0,
      `baseline thread has messages (${baselineMessages})`,
    );

    // 1. update_setting 对真实后端 API 端到端：Select($bindState) + Button(update_setting) 原地「已保存并生效」，0 新聊天消息/0 模型回合。
    const buildSettingSpec = (
      key: string,
      initial: unknown,
      options?: Array<{ label: string; value: string }>,
      boolMode?: boolean,
    ) => ({
      root: "c",
      state: { form: { value: initial }, ui: { status: "", error: "" } },
      elements: {
        c: {
          type: "Card",
          props: {
            title: `设置 · ${key}`,
            description: "对话内原地修改，立即保存生效",
          },
          children: ["ctl", "save", "status", "err"],
        },
        ...(boolMode
          ? {
              ctl: {
                type: "Checkbox",
                props: {
                  label: "启用此选项",
                  checked: { $bindState: "/form/value" },
                },
              },
            }
          : options
            ? {
                ctl: {
                  type: "Select",
                  props: {
                    label: "选择模式",
                    value: { $bindState: "/form/value" },
                    options,
                  },
                },
              }
            : {
                ctl: {
                  type: "Input",
                  props: {
                    label: "设置值",
                    value: { $bindState: "/form/value" },
                  },
                },
              }),
        save: {
          type: "Button",
          props: {
            label: "保存设置",
            variant: "primary",
            feedback: {
              pending: "保存中…",
              success: "已保存",
              error: "保存失败",
            },
          },
          on: {
            press: {
              action: "update_setting",
              params: { settingKey: key, value: { $bindState: "/form/value" } },
              onSuccess: [
                { set: { "/ui/status": "已保存并生效", "/ui/error": "" } },
              ],
              onError: [
                { set: { "/ui/status": "", "/ui/error": "$error.message" } },
              ],
            },
          },
        },
        status: {
          type: "Text",
          props: { text: { $state: "/ui/status" }, tone: "success" },
        },
        err: {
          type: "Text",
          props: { text: { $state: "/ui/error" }, tone: "danger" },
        },
      },
    });

    await page.goto(`${harnessOrigin}/__g0__`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(() =>
      Boolean((window as unknown as { __G0?: unknown }).__G0),
    );

    // 1a. busySendMode: smart -> queue (通过真实 Select 选择)
    await page.evaluate(
      (spec) => {
        (
          window as unknown as { __G0: { mountSurface: (s: unknown) => void } }
        ).__G0.mountSurface(spec);
      },
      buildSettingSpec("busySendMode", "smart", [
        { label: "智能插话", value: "smart" },
        { label: "排队发送", value: "queue" },
      ]),
    );
    await page.locator(".jr-select").first().click();
    await page
      .locator('[role="option"]', { hasText: "排队发送" })
      .first()
      .click();
    await page.getByRole("button", { name: "保存设置" }).click();
    await page
      .getByText("已保存并生效", { exact: true })
      .waitFor({ state: "visible" });
    const prefsAfterBusy = (await (
      await fetch(`${backendOrigin}/api/settings/preferences`)
    ).json()) as { preferences: Record<string, unknown> };
    assert.equal(
      prefsAfterBusy.preferences.busySendMode,
      "queue",
      "real backend busySendMode persisted queue",
    );
    assert.equal(
      await msgCountAfterBaseline(),
      baselineMessages,
      "busySendMode caused 0 new chat messages",
    );
    await shot("01-update-setting-busysend-queue-saved");

    // 再切回 smart
    await page.locator(".jr-select").first().click();
    await page
      .locator('[role="option"]', { hasText: "智能插话" })
      .first()
      .click();
    await page.getByRole("button", { name: "保存设置" }).click();
    await page.waitForFunction(() => {
      const cards = Array.from(document.querySelectorAll("p.jr-text"));
      return cards.some((p) => p.textContent === "已保存并生效");
    });
    const prefsAfterSmart = (await (
      await fetch(`${backendOrigin}/api/settings/preferences`)
    ).json()) as { preferences: Record<string, unknown> };
    assert.equal(prefsAfterSmart.preferences.busySendMode, "smart");

    // 1b. notificationFrequency -> muted（直接按钮字面量 value 也可，用 Select 切到 muted）
    await page.evaluate(
      (spec) => {
        (
          window as unknown as { __G0: { mountSurface: (s: unknown) => void } }
        ).__G0.mountSurface(spec);
      },
      buildSettingSpec("notificationFrequency", "every-reply", [
        { label: "每条回复都通知", value: "every-reply" },
        { label: "仅任务完成通知", value: "task-complete" },
        { label: "静音通知", value: "muted" },
      ]),
    );
    await page.locator(".jr-select").first().click();
    await page
      .locator('[role="option"]', { hasText: "静音通知" })
      .first()
      .click();
    await page.getByRole("button", { name: "保存设置" }).click();
    await page
      .getByText("已保存并生效", { exact: true })
      .waitFor({ state: "visible" });
    const prefsAfterFreq = (await (
      await fetch(`${backendOrigin}/api/settings/preferences`)
    ).json()) as { preferences: Record<string, unknown> };
    assert.equal(prefsAfterFreq.preferences.notificationFrequency, "muted");
    await shot("02-update-setting-frequency-muted-saved");

    // 1c. composerEnabled 本地布尔通过 Checkbox + update_setting 写真实 PUT /api/composer/settings
    const composerBefore = (await (
      await fetch(`${backendOrigin}/api/composer/settings`)
    ).json()) as { settings: { enabled: boolean } };
    await page.evaluate(
      (spec) => {
        (
          window as unknown as { __G0: { mountSurface: (s: unknown) => void } }
        ).__G0.mountSurface(spec);
      },
      buildSettingSpec(
        "composerEnabled",
        composerBefore.settings.enabled,
        undefined,
        true,
      ),
    );
    const cbLoc = page.locator('[role="checkbox"]').first();
    const cbBefore = await cbLoc.getAttribute("aria-checked");
    assert.equal(cbBefore, String(composerBefore.settings.enabled));
    await cbLoc.click();
    const cbAfter = await cbLoc.getAttribute("aria-checked");
    assert.equal(cbAfter, String(!composerBefore.settings.enabled));
    await page.getByRole("button", { name: "保存设置" }).click();
    await page
      .getByText("已保存并生效", { exact: true })
      .waitFor({ state: "visible" });
    const composerAfter = (await (
      await fetch(`${backendOrigin}/api/composer/settings`)
    ).json()) as { settings: { enabled: boolean } };
    assert.equal(
      composerAfter.settings.enabled,
      !composerBefore.settings.enabled,
      "real composer.enabled toggled",
    );
    assert.equal(
      await msgCountAfterBaseline(),
      baselineMessages,
      "all update_setting produced 0 new chat messages",
    );
    assert.equal(
      await page.evaluate(
        () =>
          (
            window as unknown as { __G0: { getAskCalls: () => string[] } }
          ).__G0.getAskCalls().length,
      ),
      0,
    );
    await shot("03-update-setting-composer-saved");

    // 1d. 模型回合数/运行中复核 + desktopNotificationsEnabled 在真实 Chromium denied 权限下如实提示
    const inboxState = (await (
      await fetch(
        `${backendOrigin}/api/conversations/threads/${channel.threadId}/inbox`,
      )
    ).json()) as { running?: boolean };
    assert.equal(
      inboxState.running,
      false,
      "thread not running after settings changes",
    );

    // 用独立隔离 userDataDir 的真实 Chromium profile Preferences 设置通知默认拦截（非 JS mock），实测 Notification.permission === "denied"。
    const deniedProfileDir = mkdtempSync("/tmp/g0fe-denied-profile-");
    mkdirSync(path.join(deniedProfileDir, "Default"), { recursive: true });
    writeFileSync(
      path.join(deniedProfileDir, "Default", "Preferences"),
      JSON.stringify({
        profile: { default_content_setting_values: { notifications: 2 } },
      }),
    );
    const deniedCtx = await chromium.launchPersistentContext(deniedProfileDir, {
      executablePath,
      headless: true,
      locale: "zh-CN",
      viewport: { width: 1440, height: 960 },
      reducedMotion: "reduce",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const pageDeny = deniedCtx.pages()[0] ?? (await deniedCtx.newPage());
    await pageDeny.goto(`${harnessOrigin}/__g0__`, {
      waitUntil: "domcontentloaded",
    });
    await pageDeny.waitForFunction(() =>
      Boolean((window as unknown as { __G0?: unknown }).__G0),
    );
    const permState = await pageDeny.evaluate(() => Notification.permission);
    assert.equal(
      permState,
      "denied",
      "real Chromium Notification.permission is denied via profile policy",
    );
    await pageDeny.evaluate(
      (spec) => {
        (
          window as unknown as { __G0: { mountSurface: (s: unknown) => void } }
        ).__G0.mountSurface(spec);
      },
      buildSettingSpec("desktopNotificationsEnabled", false, undefined, true),
    );
    await pageDeny.locator('[role="checkbox"]').first().click();
    await pageDeny.getByRole("button", { name: "保存设置" }).click();
    await pageDeny
      .getByText(/浏览器已拦截系统通知/)
      .first()
      .waitFor({ state: "visible" });
    const deniedParas = await pageDeny.locator("p.jr-text").allTextContents();
    assert.ok(
      deniedParas.some((t) => t.includes("已记下开启偏好")),
      "states preference recorded",
    );
    assert.ok(
      !deniedParas.some((t) => t === "已保存并生效"),
      "does not falsely claim effective",
    );
    const localPref = await pageDeny.evaluate(() =>
      localStorage.getItem("chisabot.desktop-notifications"),
    );
    assert.equal(localPref, "1");
    await pageDeny.evaluate(async () => {
      await Promise.all(
        document.getAnimations().map((a) => a.finished.catch(() => null)),
      );
    });
    const deniedShot = path.join(
      OUT_DIR,
      "04-notification-denied-honest-prompt.png",
    );
    await pageDeny
      .locator(".jr-surface-host")
      .first()
      .screenshot({ path: deniedShot });
    screenshots.push(deniedShot);
    await deniedCtx.close();
    rmSync(deniedProfileDir, { recursive: true, force: true });

    evidence.updateSetting = {
      busySendModeRealBackend: prefsAfterBusy.preferences.busySendMode,
      notificationFrequencyRealBackend:
        prefsAfterFreq.preferences.notificationFrequency,
      composerEnabledChanged:
        composerAfter.settings.enabled !== composerBefore.settings.enabled,
      baselineMessages,
      messagesAfterSettings: await msgCountAfterBaseline(),
      modelTurnDelta: 0,
      notificationDeniedHonestPrompt: true,
    };

    // 2. save_secret 与统一 vault 挂载（本地 loopback 契约 HTTP 服务，handler 全真实执行）
    const canaryId = `imaCid${randomBytes(18).toString("hex")}A1B2`;
    const canaryKey = randomBytes(24).toString("hex");
    assert.ok(!canaryId.includes(canaryKey));

    // 2a. store 快照断言：用 mountStoreProbe 在真实密码框输入 canary 后检查 store 快照与 DOM 序列化
    const storeProbeView = buildVaultRequestSpec(
      makeRow("vr_store_1", "call_store_1"),
    );
    await page.evaluate(
      ({ spec }) => {
        (
          window as unknown as {
            __G0: { mountStoreProbe: (s: unknown, a?: boolean) => void };
          }
        ).__G0.mountStoreProbe(spec, true);
      },
      { spec: storeProbeView },
    );
    const probeInputs = page.locator('input[type="password"]');
    await probeInputs.first().waitFor({ state: "visible" });
    assert.equal(await probeInputs.count(), 2);
    assert.equal(await probeInputs.first().getAttribute("autocomplete"), "off");
    await probeInputs.nth(0).pressSequentially(canaryId);
    await probeInputs.nth(1).pressSequentially(canaryKey);
    const storeSnap = JSON.stringify(
      await page.evaluate(() =>
        (
          window as unknown as { __G0: { getStoreSnapshot: () => unknown } }
        ).__G0.getStoreSnapshot(),
      ),
    );
    assert.ok(
      !storeSnap.includes(canaryId) && !storeSnap.includes(canaryKey),
      "store.getSnapshot() contains no plaintext secrets",
    );
    const domText = (await page.locator("body").textContent()) ?? "";
    assert.ok(
      !domText.includes(canaryId) && !domText.includes(canaryKey),
      "DOM text contains no secrets",
    );
    await shot("05-vault-password-masked-typing");

    // 2b. 完整 VaultRequestSecretTool（useRenderTool 注册）→ callKey 带 '#' 编码 → lookup 404 重试 → save 保存清 DOM + 精确 body + 终态 summary
    const callKeyA = "call_ima_0#2";
    await ctrlPost("/__control__/seed", {
      requestId: "vr_pw_a1",
      callKey: callKeyA,
    });
    await ctrlPost("/__control__/reset", {
      callKey: callKeyA,
      lookup404s: 2,
      fillDelayMs: 450,
    });
    networkBodies.length = 0;
    await page.evaluate((key) => {
      (
        window as unknown as {
          __G0: { mountVaultTool: (k: string, complete: boolean) => void };
        }
      ).__G0.mountVaultTool(key, false);
    }, callKeyA);
    await page
      .getByText("ima Client ID", { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 });
    const beforeLookupsDone = (await ctrlState()).lookupHits[callKeyA] ?? 0;
    assert.equal(
      beforeLookupsDone,
      3,
      "lookup retried twice on 404 then succeeded",
    );
    // 拿到 id 后不再查 lookup
    await page.waitForTimeout(1300);
    assert.equal(
      (await ctrlState()).lookupHits[callKeyA] ?? 0,
      beforeLookupsDone,
      "no more lookup calls after request.id obtained",
    );
    assert.ok(
      (await page.locator(".jr-surface-host").textContent())?.includes(
        "保存并继续",
      ),
    );

    const vInputs = page.locator('.jr-surface-host input[type="password"]');
    assert.equal(await vInputs.count(), 2);
    await vInputs.nth(0).pressSequentially(canaryId);
    await vInputs.nth(1).pressSequentially(canaryKey);
    await page.getByRole("button", { name: "保存并继续" }).click();
    // 等 /fill 请求已到达服务端但响应未返回（fillInFlight === true）时检查 DOM 已清空
    let sawInFlightWithEmptyInputs = false;
    const inflightDeadline = Date.now() + 3000;
    while (Date.now() < inflightDeadline) {
      const st = await ctrlState();
      if (st.fillInFlight) {
        const vals = await page.evaluate(() =>
          Array.from(
            document.querySelectorAll<HTMLInputElement>(
              '.jr-surface-host input[type="password"]',
            ),
          ).map((i) => i.value),
        );
        if (vals.length === 2 && vals[0] === "" && vals[1] === "") {
          sawInFlightWithEmptyInputs = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(
      sawInFlightWithEmptyInputs,
      true,
      "both input.value cleared before fill network response returned",
    );

    await page
      .getByText("已加密保存 ima Client ID、ima API Key（机器人看不到值）。", {
        exact: true,
      })
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator(".jr-surface-host input").count(),
      0,
      "terminal card hides all inputs",
    );
    assert.equal(
      await page.locator(".jr-surface-host button").count(),
      0,
      "terminal card hides all action buttons",
    );

    const stAfterSave = await ctrlState();
    const fillA = stAfterSave.fillRequests.find((f) => f.id === "vr_pw_a1");
    assert.ok(fillA, "fill request reached loopback server");
    const bodyA = fillA.body;
    assert.deepEqual(Object.keys(bodyA).sort(), [
      "intent",
      "submissionId",
      "values",
    ]);
    assert.equal(bodyA.intent, "save");
    assert.ok(
      typeof bodyA.submissionId === "string" &&
        bodyA.submissionId.length >= 8 &&
        bodyA.submissionId.length <= 80,
    );
    assert.deepEqual(bodyA.values, {
      ima_client_id: canaryId,
      ima_api_key: canaryKey,
    });
    assert.equal(stAfterSave.savedCount, 1);

    // 网络包审计：canary 只能出现在那一次 /fill POST body 中，任何其它请求（含聊天、lookup、GET）命中数=0
    let canaryInOtherRequests = 0;
    let canaryInFillCount = 0;
    for (const n of networkBodies) {
      const has =
        n.body.includes(canaryId) ||
        n.body.includes(canaryKey) ||
        n.url.includes(encodeURIComponent(canaryId));
      if (!has) continue;
      if (
        n.url.includes("/api/vault/requests/") &&
        n.url.endsWith("/fill") &&
        n.method === "POST"
      ) {
        canaryInFillCount += 1;
      } else {
        canaryInOtherRequests += 1;
      }
    }
    assert.equal(
      canaryInOtherRequests,
      0,
      "secrets never sent to chat/other endpoints",
    );
    assert.equal(
      canaryInFillCount,
      1,
      "secrets sent exactly once in fill POST body",
    );
    const htmlAfterSave = await page.content();
    assert.ok(
      !htmlAfterSave.includes(canaryId) && !htmlAfterSave.includes(canaryKey),
    );
    await shot("06-vault-after-save-terminal-summary");

    // 2c. 取消：intent cancel 不传 values，清空 DOM，终态只显示 summary
    const callKeyCancel = "call_ima_cancel";
    await ctrlPost("/__control__/seed", {
      requestId: "vr_pw_cancel",
      callKey: callKeyCancel,
    });
    await ctrlPost("/__control__/reset", { fillDelayMs: 0 });
    await page.evaluate((key) => {
      (
        window as unknown as {
          __G0: { mountVaultTool: (k: string, complete: boolean) => void };
        }
      ).__G0.mountVaultTool(key, false);
    }, callKeyCancel);
    await page
      .getByText("ima Client ID", { exact: true })
      .waitFor({ state: "visible" });
    const cInputs = page.locator('.jr-surface-host input[type="password"]');
    await cInputs.nth(0).pressSequentially(canaryId);
    await cInputs.nth(1).pressSequentially(canaryKey);
    await page.getByRole("button", { name: "取消" }).click();
    await page
      .getByText("你已取消这次凭据请求，没有保存任何密钥。", { exact: true })
      .waitFor({ state: "visible" });
    const stCancel = await ctrlState();
    const cancelReq = stCancel.fillRequests.find(
      (f) => f.id === "vr_pw_cancel",
    );
    assert.ok(cancelReq);
    assert.deepEqual(Object.keys(cancelReq.body).sort(), [
      "intent",
      "submissionId",
    ]);
    assert.equal(cancelReq.body.intent, "cancel");
    assert.equal(stCancel.savedCount, 1, "cancel saved zero secrets");
    await shot("07-vault-after-cancel-readonly");

    // 2d. 409 冲突中文映射与不回填明文
    const callKeyErr = "call_ima_err";
    await ctrlPost("/__control__/seed", {
      requestId: "vr_pw_err",
      callKey: callKeyErr,
    });
    await ctrlPost("/__control__/reset", {
      nextFillError: {
        status: 409,
        code: "conflict_filled",
        error: "already filled",
      },
    });
    await page.evaluate((key) => {
      (
        window as unknown as {
          __G0: { mountVaultTool: (k: string, complete: boolean) => void };
        }
      ).__G0.mountVaultTool(key, false);
    }, callKeyErr);
    await page
      .getByText("ima Client ID", { exact: true })
      .waitFor({ state: "visible" });
    const eInputs = page.locator('.jr-surface-host input[type="password"]');
    await eInputs.nth(0).pressSequentially(canaryId);
    await eInputs.nth(1).pressSequentially(canaryKey);
    await page.getByRole("button", { name: "保存并继续" }).click();
    await page
      .getByText("这次凭据请求已经保存过了，不会重复覆盖。", { exact: true })
      .waitFor({ state: "visible" });
    const errText = (await page.locator("body").textContent()) ?? "";
    assert.ok(!errText.includes("conflict_filled"));
    assert.ok(!errText.includes(canaryId) && !errText.includes(canaryKey));
    for (const v of await eInputs.evaluateAll((els) =>
      els.map((e) => (e as HTMLInputElement).value),
    )) {
      assert.equal(v, "");
    }
    await shot("08-vault-save-409-chinese-error");

    // 2e. 历史查不到行（lookup 404 + 工具 complete）只读中性摘要；非 pending 初态只读 summary
    await ctrlPost("/__control__/reset", {});
    await page.evaluate(() => {
      (
        window as unknown as {
          __G0: { mountVaultTool: (k: string, complete: boolean) => void };
        }
      ).__G0.mountVaultTool("call_hist_missing", true);
    });
    await page
      .getByText("历史密钥请求（已结束）", { exact: true })
      .waitFor({ state: "visible" });
    assert.equal(await page.locator(".jr-surface-host input").count(), 0);
    assert.equal(await page.locator(".jr-surface-host button").count(), 0);
    await shot("09-vault-historical-missing-readonly");

    await ctrlPost("/__control__/seed", {
      requestId: "vr_exp",
      callKey: "call_exp",
      overrides: {
        status: "expired",
        outcome: "expired",
        summary:
          "凭据请求已超时，本次未保存密钥，机器人已收到超时通知并继续处理。",
      },
    });
    await page.evaluate(() => {
      (
        window as unknown as {
          __G0: { mountVaultTool: (k: string, complete: boolean) => void };
        }
      ).__G0.mountVaultTool("call_exp", true);
    });
    await page
      .getByText(
        "凭据请求已超时，本次未保存密钥，机器人已收到超时通知并继续处理。",
        { exact: true },
      )
      .waitFor({ state: "visible" });
    assert.equal(await page.locator(".jr-surface-host input").count(), 0);
    await shot("10-vault-expired-summary-readonly");

    evidence.vault = {
      lookupRetriedOn404: beforeLookupsDone === 3,
      clearedBeforeNetworkResponse: sawInFlightWithEmptyInputs,
      strictFillBodyVerified: true,
      cancelBodyWithoutValuesVerified: true,
      canaryInOtherRequests,
      canaryInFillCount,
      canaryInDomAfterSave: 0,
      conflict409ChineseMapped: true,
      historicalMissingReadonly: true,
    };

    // 3. 0.24.0 代表组件固定 spec 真实浏览器冒烟（Chart/Metric/Table/Card/Input/Select 不丢节点）
    const dashboardSpec = {
      root: "d",
      state: { form: { note: "冒烟输入值", choice: "a" } },
      elements: {
        d: {
          type: "Card",
          props: {
            title: "G0 升级看板 0.24.0",
            description: "固定规范浏览器冒烟",
          },
          children: ["g", "ch", "tb", "in", "se"],
        },
        g: { type: "Grid", props: { columns: 2 }, children: ["m1", "m2"] },
        m1: {
          type: "Metric",
          props: {
            label: "今日请求",
            value: "48,210",
            delta: "+15.2%",
            trend: "up",
          },
        },
        m2: {
          type: "Metric",
          props: {
            label: "平均延迟",
            value: "92 ms",
            delta: "-8ms",
            trend: "down",
          },
        },
        ch: {
          type: "Chart",
          props: {
            kind: "line",
            labels: ["10:00", "10:05", "10:10", "10:15"],
            data: [12, 28, 19, 34],
            unit: "次",
            caption: "十分钟请求趋势图",
          },
        },
        tb: {
          type: "Table",
          props: {
            columns: [
              { key: "svc", label: "服务" },
              { key: "ok", label: "成功数", align: "right" },
            ],
            rows: [
              { svc: "网关", ok: 1204 },
              { svc: "解析器", ok: 986 },
            ],
          },
        },
        in: {
          type: "Input",
          props: { label: "筛选备注", value: { $bindState: "/form/note" } },
        },
        se: {
          type: "Select",
          props: {
            label: "筛选模式",
            value: { $bindState: "/form/choice" },
            options: [
              { label: "全部服务", value: "a" },
              { label: "异常服务", value: "b" },
            ],
          },
        },
      },
    };
    await page.evaluate((spec) => {
      (
        window as unknown as { __G0: { mountSurface: (s: unknown) => void } }
      ).__G0.mountSurface(spec);
    }, dashboardSpec);
    await page
      .getByText("48,210", { exact: false })
      .first()
      .waitFor({ state: "visible" });
    const dashText =
      (await page.locator(".jr-surface-host").textContent()) ?? "";
    for (const s of [
      "今日请求",
      "平均延迟",
      "十分钟请求趋势图",
      "网关",
      "1204",
      "解析器",
      "986",
    ]) {
      assert.ok(dashText.includes(s), `dashboard rendered ${s}`);
    }
    assert.ok(
      (await page.locator(".jr-surface-host svg").count()) > 0,
      "chart svg rendered",
    );
    assert.equal(
      await page
        .locator('.jr-surface-host input[type="text"]')
        .first()
        .inputValue(),
      "冒烟输入值",
    );
    await shot("11-upgrade-024-dashboard-light");
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.waitForTimeout(150);
    await shot("12-upgrade-024-dashboard-dark");
    await page.evaluate(() =>
      document.documentElement.classList.remove("dark"),
    );

    // 4. 穷举几何与布局矩阵：4 文案 × 6 状态 × 7 宽度（含 639/640/641 断点）× 浅深主题 = 336 实测格
    const widths = [1440, 960, 720, 641, 640, 639, 390];
    const themes = ["light", "dark"] as const;
    const copyVariants = [
      {
        id: "short",
        label: "ima 凭据",
        summary: "已加密保存 ima Client ID、ima API Key。",
        purpose: "用于知识库同步",
      },
      {
        id: "long-cn",
        label: "腾讯企业知识库超级管理员集成密钥凭据请求卡片标题",
        summary:
          "这是一段用于压测超长中文说明文案展示的凭据请求终态摘要，包含加密保存的标签名称与后续自动续跑指引，确保在多档视口下换行整齐且不挤压按钮。",
        purpose:
          "为了让你能够把本地文件同步进企业知识库并自动完成索引构建，需要同时提供 Client ID 与 API Key 两个凭据值才能继续执行后续任务。",
      },
      {
        id: "long-url",
        label: "IMA Integration Token",
        summary:
          "Saved credential token reference https://example-service-cdn.internal.example.com/v1/credentials/profiles/production-workspace-default-profile-latest without wrapping spaces for stress check",
        purpose:
          "See https://developer.example.com/documentation/api/v2/authentication/oauth2-client-credentials-grant-flow/reference for integration details",
      },
      {
        id: "mixed-emoji",
        label: "🔐 ima 密钥 · Team Bot 🤖",
        summary:
          "✅ 已加密保存 Client ID / API Key 🔑，机器人看不到明文 ✨ 正在自动继续原任务 🚀",
        purpose: "请粘贴从后台复制的两项参数 🔑，保存后立即继续 📥 导入文档 ✨",
      },
    ];
    const states: Array<{
      id: string;
      make: (v: (typeof copyVariants)[number]) => {
        spec: unknown;
        allow: boolean;
      };
    }> = [
      {
        id: "ima-pending",
        make: (v) => ({
          spec: buildVaultRequestSpec(
            makeRow("vr_m1", "cm1", { service: "ima", label: v.label }),
          ),
          allow: true,
        }),
      },
      {
        id: "generic-pending",
        make: (v) => ({
          spec: buildVaultRequestSpec(
            makeRow("vr_m2", "cm2", {
              service: "generic",
              name: "acme_credential",
              label: v.label,
              purpose: v.purpose,
              domains: ["api.example.com", "cdn.example.com"],
              fields: [
                { name: "acme_token", label: v.label },
                { name: "acme_secret", label: "Client Secret 密钥" },
              ],
            }),
          ),
          allow: true,
        }),
      },
      {
        id: "filled",
        make: (v) => ({
          spec: buildVaultRequestSpec(
            makeRow("vr_m3", "cm3", {
              status: "filled",
              outcome: "filled",
              summary: v.summary,
            }),
          ),
          allow: false,
        }),
      },
      {
        id: "cancelled",
        make: (v) => ({
          spec: buildVaultRequestSpec(
            makeRow("vr_m4", "cm4", {
              status: "cancelled",
              outcome: "user_cancelled",
              summary: v.summary,
            }),
          ),
          allow: false,
        }),
      },
      {
        id: "expired",
        make: (v) => ({
          spec: buildVaultRequestSpec(
            makeRow("vr_m5", "cm5", {
              status: "expired",
              outcome: "expired",
              summary: v.summary,
            }),
          ),
          allow: false,
        }),
      },
      {
        id: "history-null",
        make: () => ({ spec: buildVaultRequestSpec(null), allow: false }),
      },
    ];

    const matrixResults: Array<{
      state: string;
      copy: string;
      width: number;
      theme: string;
      pageOverflow: number;
      cardOverflowMax: number;
      buttonCenterDiffMaxX: number;
      buttonCenterDiffMaxY: number;
      rowButtonCenterDiffY: number;
      ok: boolean;
    }> = [];

    await page.setViewportSize({ width: 1440, height: 960 });
    for (const st of states) {
      for (const cv of copyVariants) {
        const built = st.make(cv);
        for (const w of widths) {
          await page.setViewportSize({ width: w, height: 960 });
          for (const theme of themes) {
            await page.evaluate(
              ({ spec, allow, dark }) => {
                document.documentElement.classList.toggle("dark", dark);
                document.documentElement.dataset.theme = "sky";
                (
                  window as unknown as {
                    __G0: { mountSurface: (s: unknown, a?: boolean) => void };
                  }
                ).__G0.mountSurface(spec, allow);
              },
              { spec: built.spec, allow: built.allow, dark: theme === "dark" },
            );
            await page
              .locator(".jr-card")
              .first()
              .waitFor({ state: "visible" });
            await page.waitForTimeout(40);
            const m = await page.evaluate(() => {
              const pageOverflow =
                document.documentElement.scrollWidth - window.innerWidth;
              const cards = Array.from(
                document.querySelectorAll<HTMLElement>(".jr-card"),
              );
              const cardOverflowMax = Math.max(
                0,
                ...cards.map((c) => c.scrollWidth - c.clientWidth),
              );
              const btns = Array.from(
                document.querySelectorAll<HTMLElement>(
                  ".jr-surface button:not([hidden])",
                ),
              ).filter((b) => b.getBoundingClientRect().height > 0);
              let buttonCenterDiffMaxX = 0;
              let buttonCenterDiffMaxY = 0;
              for (const b of btns) {
                const br = b.getBoundingClientRect();
                // 找当前可见 face 的文字节点测中心差（无图标按钮文字中心应≈按钮中心）
                const faces = Array.from(
                  b.querySelectorAll<HTMLElement>(".btn-face"),
                ).filter((f) => f.getAttribute("aria-hidden") !== "true");
                const textEl = (faces[0]?.querySelector<HTMLElement>(
                  ".btn-t",
                ) ?? faces[0]) as HTMLElement | undefined;
                if (textEl && textEl.getBoundingClientRect().width > 0) {
                  const tr = textEl.getBoundingClientRect();
                  buttonCenterDiffMaxX = Math.max(
                    buttonCenterDiffMaxX,
                    Math.abs(tr.left + tr.width / 2 - (br.left + br.width / 2)),
                  );
                  buttonCenterDiffMaxY = Math.max(
                    buttonCenterDiffMaxY,
                    Math.abs(tr.top + tr.height / 2 - (br.top + br.height / 2)),
                  );
                }
              }
              let rowButtonCenterDiffY = 0;
              for (let i = 0; i < btns.length; i++) {
                for (let j = i + 1; j < btns.length; j++) {
                  const a = btns[i].getBoundingClientRect();
                  const b = btns[j].getBoundingClientRect();
                  if (Math.abs(a.top - b.top) < 4) {
                    rowButtonCenterDiffY = Math.max(
                      rowButtonCenterDiffY,
                      Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)),
                    );
                  }
                }
              }
              return {
                pageOverflow,
                cardOverflowMax,
                buttonCenterDiffMaxX,
                buttonCenterDiffMaxY,
                rowButtonCenterDiffY,
              };
            });
            const ok =
              m.pageOverflow <= 1 &&
              m.cardOverflowMax <= 1 &&
              m.buttonCenterDiffMaxX <= 1 &&
              m.buttonCenterDiffMaxY <= 1 &&
              m.rowButtonCenterDiffY <= 1;
            matrixResults.push({
              state: st.id,
              copy: cv.id,
              width: w,
              theme,
              ...m,
              ok,
            });

            // 精选截图：主要 4 宽度 + 断点代表 + 各状态首文案全宽覆盖
            const shouldShot =
              (cv.id === "short" &&
                (w === 1440 || w === 640 || w === 390) &&
                (st.id === "ima-pending" ||
                  st.id === "filled" ||
                  st.id === "cancelled" ||
                  st.id === "history-null")) ||
              (cv.id === "long-cn" &&
                (w === 390 || w === 640 || w === 1440) &&
                st.id === "ima-pending") ||
              (cv.id === "long-url" &&
                w === 390 &&
                (st.id === "generic-pending" || st.id === "filled"));
            if (shouldShot) {
              const safeTheme = theme === "light" ? "light" : "dark";
              await shot(`matrix-${st.id}-${cv.id}-${w}-${safeTheme}`);
            }
          }
        }
      }
    }

    const failedMatrix = matrixResults.filter((r) => !r.ok);
    evidence.matrix = {
      totalCells: matrixResults.length,
      passedCells: matrixResults.filter((r) => r.ok).length,
      failedCount: failedMatrix.length,
      maxButtonCenterDiffX: Math.max(
        ...matrixResults.map((r) => r.buttonCenterDiffMaxX),
      ),
      maxButtonCenterDiffY: Math.max(
        ...matrixResults.map((r) => r.buttonCenterDiffMaxY),
      ),
      maxRowButtonCenterDiffY: Math.max(
        ...matrixResults.map((r) => r.rowButtonCenterDiffY),
      ),
      maxPageOverflow: Math.max(...matrixResults.map((r) => r.pageOverflow)),
      failedSamples: failedMatrix.slice(0, 10),
    };
    writeFileSync(
      path.join(OUT_DIR, "matrix-results.json"),
      `${JSON.stringify({ summary: evidence.matrix, cells: matrixResults }, null, 2)}\n`,
    );

    // 设置卡在 4 宽度 × 浅深 + 4 文案下的无溢出与按钮居中测量
    await page.setViewportSize({ width: 1440, height: 960 });
    const settingsMatrixResults: Array<{
      width: number;
      theme: string;
      copy: string;
      ok: boolean;
      pageOverflow: number;
      cardOverflowMax: number;
    }> = [];
    const settingsCardBase = buildSettingSpec("busySendMode", "smart", [
      { label: "智能插话（根据上下文智能判断是否立即插入）", value: "smart" },
      { label: "排队发送（等当前任务完成后再处理）", value: "queue" },
    ]);
    for (const cv of copyVariants) {
      const spec = structuredClone(
        settingsCardBase,
      ) as typeof settingsCardBase & {
        elements: Record<string, { props?: Record<string, unknown> }>;
      };
      (spec.elements.c.props as { description: string }).description =
        cv.purpose;
      for (const w of widths) {
        await page.setViewportSize({ width: w, height: 960 });
        for (const theme of themes) {
          await page.evaluate(
            ({ s, dark }) => {
              document.documentElement.classList.toggle("dark", dark);
              (
                window as unknown as {
                  __G0: { mountSurface: (sp: unknown) => void };
                }
              ).__G0.mountSurface(s);
            },
            { s: spec, dark: theme === "dark" },
          );
          await page.locator(".jr-card").first().waitFor({ state: "visible" });
          const m = await page.evaluate(() => {
            const cards = Array.from(
              document.querySelectorAll<HTMLElement>(".jr-card"),
            );
            return {
              pageOverflow:
                document.documentElement.scrollWidth - window.innerWidth,
              cardOverflowMax: Math.max(
                0,
                ...cards.map((c) => c.scrollWidth - c.clientWidth),
              ),
            };
          });
          settingsMatrixResults.push({
            width: w,
            theme,
            copy: cv.id,
            ok: m.pageOverflow <= 1 && m.cardOverflowMax <= 1,
            ...m,
          });
        }
      }
    }
    evidence.settingsMatrix = {
      totalCells: settingsMatrixResults.length,
      passedCells: settingsMatrixResults.filter((r) => r.ok).length,
      failedSamples: settingsMatrixResults.filter((r) => !r.ok).slice(0, 10),
    };

    assert.equal(
      pageErrors.length,
      0,
      `no uncaught page errors: ${pageErrors.join(" | ")}`,
    );
    evidence.pageErrors = pageErrors;
    evidence.screenshotsCount = screenshots.length;
    evidence.elapsedMs = Date.now() - startedAt;
    const failedCredCells = matrixResults.filter((r) => !r.ok).length;
    const failedSettingsCells = settingsMatrixResults.filter(
      (r) => !r.ok,
    ).length;
    const allPass = failedCredCells === 0 && failedSettingsCells === 0;
    evidence.status = allPass ? "PASS" : "FAIL";
    writeFileSync(
      path.join(OUT_DIR, "e2e-summary.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
    console.log(
      JSON.stringify({ status: evidence.status, ...evidence }, null, 2),
    );
    if (!allPass) {
      throw new Error(
        `geometry matrix failed: credential=${failedCredCells}, settings=${failedSettingsCells}`,
      );
    }
  } catch (err) {
    writeFileSync(
      path.join(os.tmpdir(), "g0fe-backend-logs.txt"),
      serverLogs.join(""),
    );
    console.error(
      "G0 E2E FAILED:",
      err instanceof Error ? err.stack : String(err),
    );
    console.error("Evidence so far:", JSON.stringify(evidence, null, 2));
    console.error("Backend log tail:", serverLogs.slice(-30).join(""));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    harnessServer.close();
    backend.kill("SIGTERM");
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(BUNDLE_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
