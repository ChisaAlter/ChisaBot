#!/usr/bin/env node
// CB-153 & CB-154 离线实机浏览器三视口回归与截图取证：
// - CB-153：已配对电脑检测到但未配置的 CLI 仅列于底部「检测到的命令行工具（未配置）」，
//   历史默认种子保留「来自本机检测」徽章，点击「添加为实例」默认禁用且不暴露为工具；
// - CB-154：Codex 自定义网关展示「接口地址」与「网关模型：...」，保存往返触发探活且 DOM 不含明文密钥。
//
// 用法：
//   node tests/settings-layout/cb153-154.mjs [--dist app/dist] [--out <temp-dir>] [--evidence-dir tests/settings-layout/evidence]

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import sharp from "sharp";
import {
  headlessChromiumArgs,
  resolveBrowserExecutable,
} from "../../scripts/browser-executable.mjs";

const { values: opts } = parseArgs({
  options: {
    dist: { type: "string", default: "app/dist" },
    out: { type: "string" },
    "evidence-dir": { type: "string" },
    chrome: { type: "string" },
    "keep-out": { type: "boolean", default: false },
  },
});

const ROOT = process.cwd();
const DIST = path.resolve(opts.dist);
if (!fs.existsSync(path.join(DIST, "index.html"))) {
  throw new Error(`未找到构建产物 ${DIST}，请先运行 bun run --cwd app build`);
}

const CHROME =
  opts.chrome || process.env.CHROME_PATH || resolveBrowserExecutable();
if (!CHROME) {
  throw new Error("未找到本机 Edge / Chrome / Chromium 可执行文件");
}

const EVIDENCE_DIR = opts["evidence-dir"]
  ? path.resolve(opts["evidence-dir"])
  : null;
const autoTempOut = !opts.out;
const OUT = opts.out
  ? path.resolve(opts.out)
  : fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-cb153-154-"));
const createdOutDir = !autoTempOut && !fs.existsSync(OUT);
const shouldCleanupOut =
  autoTempOut || (createdOutDir && Boolean(EVIDENCE_DIR) && !opts["keep-out"]);

fs.mkdirSync(OUT, { recursive: true });
if (EVIDENCE_DIR) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

const shellFixture = JSON.parse(
  fs.readFileSync(path.join(ROOT, "perf/fixtures/api.json"), "utf8"),
);

const DETECTED_CODEX_PATH = "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd";
const DETECTED_CLAUDE_PATH =
  "C:\\Users\\demo\\AppData\\Roaming\\npm\\claude.cmd";
const DETECTED_GEMINI_PATH =
  "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini.cmd";
const INITIAL_GATEWAY_URL = "https://gateway.example.test/v1";
const UPDATED_GATEWAY_URL = "https://updated-gateway.example.test/v1";
const TEST_SECRET_VALUE = "sk-cb154-test-secret-never-leak-987654";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSafeCleanupTarget(targetDir) {
  const resolved = path.resolve(targetDir);
  if (resolved === path.parse(resolved).root) return false;
  if (isInsideOrEqual(resolved, ROOT)) return false;
  if (EVIDENCE_DIR && isInsideOrEqual(resolved, EVIDENCE_DIR)) return false;
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return true;
}

async function cleanupTempDir(dir) {
  if (!isSafeCleanupTarget(dir)) return false;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch {
      // Windows 下浏览器退出后偶发句柄短延迟释放，重试一次。
    }
    await sleep(80);
  }
  return !fs.existsSync(dir);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sanitizeEnvVars(rawEnvVars, prevEnvVars = []) {
  if (!Array.isArray(rawEnvVars)) return prevEnvVars;
  const prevByName = new Map(prevEnvVars.map((item) => [item.name, item]));
  return rawEnvVars
    .filter((item) => item && typeof item.name === "string" && item.name.trim())
    .map((item) => {
      const name = item.name.trim();
      const sensitive = Boolean(item.sensitive);
      const prev = prevByName.get(name);
      if (sensitive) {
        if (item.keepExisting) {
          return {
            name,
            sensitive: true,
            hasValue: Boolean(prev?.hasValue),
            value: "",
          };
        }
        return {
          name,
          sensitive: true,
          hasValue: Boolean(item.value && String(item.value).length > 0),
          value: "",
        };
      }
      const text = item.value == null ? "" : String(item.value);
      return {
        name,
        sensitive: false,
        hasValue: text.length > 0,
        value: text,
      };
    });
}

function createInitialState() {
  const checkedAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const instances = [
    {
      id: "inst-codex-gw",
      slug: "codex-gateway",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      driver: "codex",
      name: "Codex 自定义网关",
      description: "通过自定义 OpenAI 兼容 Responses 网关运行 Codex 编程任务。",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex_gateway",
      isDefaultSeed: false,
      sortOrder: 0,
      config: {
        commandPath: "codex",
        baseUrl: INITIAL_GATEWAY_URL,
        model: "gpt-5.2-codex",
      },
      envVars: [
        {
          name: "OPENAI_API_KEY",
          sensitive: true,
          hasValue: true,
          value: "",
        },
      ],
      probe: {
        status: "available",
        authenticated: true,
        authLabel: "API Key",
        version: "0.98.0",
        resolvedPath: DETECTED_CODEX_PATH,
        message: null,
        models: ["gpt-5.2-codex", "o4-mini"],
        checkedAt,
      },
      createdAt: checkedAt,
      updatedAt: checkedAt,
    },
    {
      id: "inst-claude-seed",
      slug: "claude-seed",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      driver: "claude",
      name: "Claude Code",
      description: "历史默认种子实例，保留「来自本机检测」标识。",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_claude_seed",
      isDefaultSeed: true,
      sortOrder: 1,
      config: {
        commandPath: "claude",
      },
      envVars: [],
      probe: {
        status: "available",
        authenticated: true,
        authLabel: "已认证",
        version: "2.1.0",
        resolvedPath: DETECTED_CLAUDE_PATH,
        message: null,
        checkedAt,
      },
      createdAt: checkedAt,
      updatedAt: checkedAt,
    },
  ];

  const envSettings = {
    "dev-pc-1": {
      settings: {
        deviceId: "dev-pc-1",
        profile: "workspace",
        isolation: "worktree",
        network: true,
        workspaceRoots: ["C:\\Projects\\Demo"],
        defaultAgent: "builtin",
        builtinModel: { kind: "server" },
        containerImage: "debian:bookworm-slim",
        memberAccess: false,
        saved: true,
        updatedAt: checkedAt,
        detected: {
          agents: [
            {
              kind: "codex",
              path: DETECTED_CODEX_PATH,
              version: "0.98.0",
            },
            {
              kind: "gemini",
              path: DETECTED_GEMINI_PATH,
              version: "0.4.2",
            },
          ],
          sandboxes: { worktree: true, git: true },
          platform: "win32",
          checkedAt,
        },
      },
      effectiveRoots: ["C:\\Projects\\Demo"],
      envRoots: [],
      online: true,
      tasks: [],
    },
    server: {
      settings: {
        deviceId: "server",
        profile: "workspace",
        isolation: "worktree",
        network: true,
        workspaceRoots: ["/srv/workspaces/demo"],
        defaultAgent: "builtin",
        builtinModel: { kind: "server" },
        containerImage: "debian:bookworm-slim",
        memberAccess: false,
        saved: true,
        updatedAt: checkedAt,
        detected: {
          agents: [],
          sandboxes: { worktree: true, git: true },
          platform: "linux",
          checkedAt,
        },
      },
      effectiveRoots: ["/srv/workspaces/demo"],
      envRoots: [],
      online: true,
      tasks: [],
    },
  };

  return {
    checkedAt,
    defaultCore: "dsh",
    dshSubagent: {
      enabled: true,
      exposeAsTool: true,
      description: "由 DSH 执行内核驱动的通用深度研究与工具编排子代理。",
      maxDepth: 2,
    },
    instances,
    envSettings,
    createRequests: [],
    updateRequests: [],
    probeRequests: [],
    missingApi: [],
  };
}

function startServer() {
  const state = createInitialState();
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.local");
    const pathname = decodeURIComponent(url.pathname);
    const method = (req.method ?? "GET").toUpperCase();

    const json = (code, value) => {
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(value));
    };

    try {
      if (pathname.startsWith("/auth")) {
        return json(200, {});
      }

      if (pathname.startsWith("/api")) {
        if (pathname === "/api/me") {
          return json(200, {
            user: {
              id: "u-fixture",
              email: "fixture@example.com",
              name: "Fixture",
              image: null,
              role: "admin",
              profileNeedsSetup: false,
              onboarding: null,
            },
          });
        }

        if (pathname === "/api/conversations/info") {
          return json(200, {
            version: "fixture",
            agents: {
              a1: { name: "a1", description: "", className: "HttpAgent" },
            },
            audioFileTranscriptionEnabled: false,
          });
        }

        if (method === "GET" && pathname === "/api/task-center") {
          return json(200, {
            tasks: [],
            outbox: [],
            sources: [],
            counts: {
              inbox: 0,
              queued: 0,
              planning: 0,
              running: 0,
              waiting_dependencies: 0,
              waiting_approval: 0,
              paused: 0,
              succeeded: 0,
              failed: 0,
              cancelled: 0,
            },
            decisionCounts: {
              pending: 0,
              approved: 0,
              rejected: 0,
              superseded: 0,
            },
            running: false,
            concurrency: 2,
          });
        }

        if (method === "GET" && pathname === "/api/workflows") {
          return json(200, {
            presets: [],
            mine: [],
            runs: [],
          });
        }

        if (method === "GET" && pathname === "/api/workers") {
          return json(200, { workers: [] });
        }

        // 0) GET/PUT /api/settings/agent-core & POST /dsh/probe（核心引擎摘要卡离线契约）
        const buildGlobalCoreResponse = () => ({
          defaultCore: state.defaultCore,
          personalDefaultCore: null,
          deploymentDefaultCore:
            state.defaultCore === "builtin" ? "builtin" : "dsh",
          failurePolicy: "fail_closed",
          canManageDeployment: true,
          desktopLocal: true,
          dshHealth: {
            status: "ready",
            nodeVersion: "v24.11.0",
            nodeSupported: true,
            runtimeEntryFound: true,
            running: true,
            version: "0.2.2",
            sessions: 1,
            runningTurns: 0,
            checkedAt: state.checkedAt,
          },
          dshSubagent: state.dshSubagent,
          engines: [
            {
              target: "dsh",
              canonicalId: "native:dsh",
              kind: "native",
              driver: "dsh",
              name: "DSH 执行内核",
              description: "DeepSeek Harness 原生会话内核",
              version: "0.2.2",
              enabled: true,
              allowAsCore: true,
              allowAsSubagent: state.dshSubagent.enabled,
              exposeAsTool: state.dshSubagent.exposeAsTool,
              toolName: "agent_dsh",
              isDefaultCore: state.defaultCore === "dsh",
              boundBotCount: 1,
              modelMode: "chisabot_catalog",
              readiness: {
                status: "ready",
                ready: true,
                message: "已连接 · 1 个会话",
              },
            },
            {
              target: "builtin",
              canonicalId: "native:builtin",
              kind: "native",
              driver: "classic",
              name: "ChisaBot 内置",
              description: "轻量零外部依赖经典执行循环",
              enabled: true,
              allowAsCore: true,
              allowAsSubagent: false,
              exposeAsTool: false,
              toolName: null,
              isDefaultCore: state.defaultCore === "builtin",
              boundBotCount: 0,
              modelMode: "chisabot_catalog",
              readiness: {
                status: "ready",
                ready: true,
                message: "始终就绪 · 经典循环",
              },
            },
            ...state.instances.map((inst) => ({
              target: `instance:${inst.id}`,
              canonicalId: `instance:${inst.id}`,
              kind: "instance",
              driver: inst.driver,
              name: inst.name,
              description: inst.description,
              instanceId: inst.id,
              slug: inst.slug,
              environmentId: inst.environmentId,
              environmentName: inst.environmentName,
              environmentOnline: inst.environmentOnline,
              version: inst.probe?.version ?? null,
              enabled: inst.enabled,
              allowAsCore: inst.allowAsCore === true,
              allowAsSubagent: inst.allowAsSubagent !== false,
              exposeAsTool: inst.exposeAsTool,
              toolName: inst.toolName,
              isDefaultCore: state.defaultCore === `instance:${inst.id}`,
              boundBotCount: 0,
              modelMode: "provider_managed",
              providerModelLabel: inst.config?.model ?? null,
              readiness: {
                status: inst.enabled ? "ready" : "unavailable",
                ready: inst.enabled && inst.allowAsCore === true,
                message: inst.enabled
                  ? inst.probe?.authLabel || "已认证"
                  : "已禁用",
              },
            })),
          ],
        });

        if (method === "GET" && pathname === "/api/settings/agent-core") {
          return json(200, buildGlobalCoreResponse());
        }
        if (method === "PUT" && pathname === "/api/settings/agent-core") {
          const body = await readJsonBody(req);
          if (typeof body.defaultCore === "string") {
            state.defaultCore =
              body.defaultCore === "default" ? "dsh" : body.defaultCore;
          }
          if (body.dshSubagent && typeof body.dshSubagent === "object") {
            state.dshSubagent = { ...state.dshSubagent, ...body.dshSubagent };
          }
          return json(200, buildGlobalCoreResponse());
        }
        if (
          method === "POST" &&
          pathname === "/api/settings/agent-core/dsh/probe"
        ) {
          return json(200, { dshHealth: buildGlobalCoreResponse().dshHealth });
        }

        // 1) GET /api/local-agents/environments
        if (method === "GET" && pathname === "/api/local-agents/environments") {
          const pcInstances = state.instances.filter(
            (i) => i.environmentId === "dev-pc-1",
          );
          const serverInstances = state.instances.filter(
            (i) => i.environmentId === "server",
          );
          return json(200, {
            environments: [
              {
                id: "dev-pc-1",
                name: "办公台式机",
                kind: "device",
                online: true,
                platform: "win32",
                profile: "workspace",
                isolation: "worktree",
                network: true,
                workspaceRoots: ["C:\\Projects\\Demo"],
                detectedAt: state.checkedAt,
                instanceCount: pcInstances.length,
                enabledCount: pcInstances.filter((i) => i.enabled).length,
              },
              {
                id: "server",
                name: "服务器本机",
                kind: "server",
                online: true,
                platform: "linux",
                profile: "workspace",
                isolation: "worktree",
                network: true,
                workspaceRoots: ["/srv/workspaces/demo"],
                detectedAt: state.checkedAt,
                instanceCount: serverInstances.length,
                enabledCount: serverInstances.filter((i) => i.enabled).length,
              },
            ],
          });
        }

        // 2) GET /api/local-agents/instances?environmentId=...
        if (method === "GET" && pathname === "/api/local-agents/instances") {
          const envId = url.searchParams.get("environmentId");
          const list = envId
            ? state.instances.filter((item) => item.environmentId === envId)
            : state.instances;
          return json(200, { instances: list });
        }

        // 3) GET /api/local-agents/environments/:envId/settings
        const envSettingsMatch = pathname.match(
          /^\/api\/local-agents\/environments\/([^/]+)\/settings$/,
        );
        if (method === "GET" && envSettingsMatch) {
          const envId = envSettingsMatch[1];
          const found = state.envSettings[envId];
          if (!found) {
            state.missingApi.push(`${method} ${pathname}`);
            return json(404, { error: "environment-not-found" });
          }
          return json(200, found);
        }

        // 4) POST /api/local-agents/instances (CB-153 交互闭环)
        if (method === "POST" && pathname === "/api/local-agents/instances") {
          const body = await readJsonBody(req);
          state.createRequests.push({ method, pathname, body });
          const now = new Date().toISOString();
          const slug = String(body.slug || body.driver || "agent").trim();
          const created = {
            id: `inst-created-${state.instances.length + 1}`,
            slug,
            environmentId: String(body.environmentId || "dev-pc-1"),
            environmentName:
              body.environmentId === "server" ? "服务器本机" : "办公台式机",
            environmentOnline: true,
            driver: body.driver,
            name: String(body.name || slug),
            description: String(body.description || ""),
            enabled: Boolean(body.enabled),
            allowAsCore: Boolean(body.allowAsCore),
            allowAsSubagent: body.allowAsSubagent !== false,
            exposeAsTool: Boolean(body.exposeAsTool),
            toolName: `agent_${slug.replace(/[^a-z0-9]+/gi, "_")}`,
            isDefaultSeed: false,
            sortOrder: state.instances.length,
            config: body.config ? { ...body.config } : {},
            envVars: sanitizeEnvVars(body.envVars, []),
            probe: null,
            createdAt: now,
            updatedAt: now,
          };
          state.instances.push(created);
          return json(200, { instance: created });
        }

        // 5a) PUT /api/local-agents/instances/:id (CB-154 交互闭环)
        const instanceMatch = pathname.match(
          /^\/api\/local-agents\/instances\/([^/]+)$/,
        );
        if (method === "PUT" && instanceMatch) {
          const id = instanceMatch[1];
          const target = state.instances.find((item) => item.id === id);
          if (!target) {
            state.missingApi.push(`${method} ${pathname}`);
            return json(404, { error: "instance-not-found" });
          }
          const body = await readJsonBody(req);
          state.updateRequests.push({ id, body });
          if (typeof body.name === "string") target.name = body.name;
          if (typeof body.slug === "string") {
            target.slug = body.slug;
            target.toolName = `agent_${body.slug.replace(/[^a-z0-9]+/gi, "_")}`;
          }
          if (typeof body.description === "string") {
            target.description = body.description;
          }
          if (typeof body.enabled === "boolean") target.enabled = body.enabled;
          if (typeof body.allowAsCore === "boolean") {
            target.allowAsCore = body.allowAsCore;
          }
          if (typeof body.allowAsSubagent === "boolean") {
            target.allowAsSubagent = body.allowAsSubagent;
          }
          if (typeof body.exposeAsTool === "boolean") {
            target.exposeAsTool = body.exposeAsTool;
          }
          if (body.config && typeof body.config === "object") {
            target.config = { ...target.config, ...body.config };
          }
          if (Array.isArray(body.envVars)) {
            target.envVars = sanitizeEnvVars(body.envVars, target.envVars);
          }
          target.updatedAt = new Date().toISOString();
          return json(200, { instance: target });
        }

        // 5b) POST /api/local-agents/instances/:id/probe (CB-154 交互闭环)
        const probeMatch = pathname.match(
          /^\/api\/local-agents\/instances\/([^/]+)\/probe$/,
        );
        if (method === "POST" && probeMatch) {
          const id = probeMatch[1];
          const target = state.instances.find((item) => item.id === id);
          if (!target) {
            state.missingApi.push(`${method} ${pathname}`);
            return json(404, { error: "instance-not-found" });
          }
          state.probeRequests.push({ id, baseUrl: target.config?.baseUrl });
          const now = new Date().toISOString();
          target.probe = {
            ...(target.probe ?? {
              status: "available",
              authenticated: true,
              authLabel: "API Key",
              version: "0.98.0",
              resolvedPath: DETECTED_CODEX_PATH,
              message: null,
            }),
            status: "available",
            authenticated: true,
            authLabel: "API Key",
            models:
              target.config?.baseUrl === UPDATED_GATEWAY_URL
                ? ["gpt-5.2-codex", "o4-mini", "gpt-5.3-codex"]
                : ["gpt-5.2-codex", "o4-mini"],
            checkedAt: now,
          };
          target.updatedAt = now;
          return json(200, { instance: target });
        }

        if (method !== "GET") {
          return json(200, {});
        }

        for (const [pattern, value] of Object.entries(shellFixture)) {
          if (new RegExp(pattern).test(pathname)) {
            return json(200, value);
          }
        }

        state.missingApi.push(`${method} ${pathname}`);
        return json(404, { error: "fixture-miss", pathname });
      }

      const relPath = pathname.replace(/^\/+/, "");
      let file = path.resolve(DIST, relPath);
      if (
        !isInsideOrEqual(DIST, file) ||
        !fs.existsSync(file) ||
        fs.statSync(file).isDirectory()
      ) {
        file = path.join(DIST, "index.html");
      }
      res.writeHead(200, {
        "content-type": MIME[path.extname(file)] || "application/octet-stream",
      });
      fs.createReadStream(file).pipe(res);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: String(error) }));
    }
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://fixture.local");
    const pathname = decodeURIComponent(url.pathname);
    if (pathname !== "/api/channels/events") {
      state.missingApi.push(`WS ${pathname}`);
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("无法获取本地离线服务器监听端口");
      }
      resolve({
        server,
        close: () => {
          for (const sock of sockets) sock.destroy();
          sockets.clear();
          server.close();
        },
        state,
        base: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function captureFrame(page, stem) {
  const pngBuffer = await page.screenshot({ type: "png" });
  const pngPath = path.join(OUT, `${stem}.png`);
  fs.writeFileSync(pngPath, pngBuffer);

  if (EVIDENCE_DIR) {
    const webpPath = path.join(EVIDENCE_DIR, `${stem}.webp`);
    await sharp(pngBuffer).webp({ quality: 82 }).toFile(webpPath);
  }
}

async function assertNoHorizontalOverflow(page, tag, stage, failures) {
  const overflow = await page.evaluate(() => {
    const docOverflow =
      document.documentElement.scrollWidth > window.innerWidth + 1;
    const scroller = document.querySelector('[data-slot="page-shell"]');
    const scrollerOverflow = scroller
      ? scroller.scrollWidth > scroller.clientWidth + 1
      : false;
    return {
      docOverflow,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      scrollerOverflow,
      scrollerScrollWidth: scroller?.scrollWidth ?? 0,
      scrollerClientWidth: scroller?.clientWidth ?? 0,
    };
  });

  if (overflow.docOverflow || overflow.scrollerOverflow) {
    failures.push(
      `${tag} (${stage}): 检测到水平溢出 ${JSON.stringify(overflow)}`,
    );
  }
}

async function scrollPageShellTo(page, top) {
  await page.evaluate((targetTop) => {
    const scroller = document.querySelector('[data-slot="page-shell"]');
    if (!scroller) return;
    scroller.scrollTop = targetTop;
  }, top);
  await page.waitForTimeout(220);
}

async function verifyViewport(browser, testCase, failures) {
  const srv = await startServer();
  const context = await browser.newContext({
    viewport: { width: testCase.width, height: testCase.height },
    locale: "zh-CN",
    colorScheme: testCase.theme,
    isMobile: testCase.width < 500,
    hasTouch: testCase.width < 500,
  });

  await context.addInitScript((theme) => {
    try {
      localStorage.setItem("chisabot-theme", theme);
    } catch {
      // 忽略私有环境存储受限
    }
  }, testCase.theme);

  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const badResponses = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && res.url().startsWith(srv.base)) {
      badResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  try {
    await page.goto(`${srv.base}/settings/agent-providers`, {
      waitUntil: "load",
      timeout: 60_000,
    });

    await page
      .getByRole("heading", { name: "智能体提供方", exact: true })
      .waitFor({ state: "visible", timeout: 30_000 });
    await page
      .getByRole("heading", { name: "Codex 自定义网关", exact: true })
      .waitFor({ state: "visible", timeout: 20_000 });
    await page
      .getByRole("heading", {
        name: "检测到的命令行工具（未配置）",
        exact: true,
      })
      .waitFor({ state: "visible", timeout: 20_000 });

    // 等待 ContentEnter 入场动画及字体排版稳定
    await page.waitForTimeout(550);

    // 校验深浅色类确实按预期生效
    const hasDarkClass = await page.evaluate(() =>
      document.documentElement.classList.contains("dark"),
    );
    if (testCase.theme === "dark" && !hasDarkClass) {
      failures.push(`${testCase.tag}: 深色模式未挂载 html.dark`);
    }
    if (testCase.theme === "light" && hasDarkClass) {
      failures.push(`${testCase.tag}: 浅色模式误挂载了 html.dark`);
    }

    // 静态断言：CB-153 & CB-154 关键元素
    const gatewayInput = page.locator(
      'input[placeholder="https://example.com/v1"]',
    );
    await gatewayInput.waitFor({ state: "visible", timeout: 10_000 });
    const initialBaseUrl = await gatewayInput.inputValue();
    if (initialBaseUrl !== INITIAL_GATEWAY_URL) {
      failures.push(
        `${testCase.tag}: 接口地址初值不匹配 actual=${initialBaseUrl}`,
      );
    }

    const gatewayModelsText = page.getByText(
      "网关模型：gpt-5.2-codex、o4-mini",
      { exact: true },
    );
    if ((await gatewayModelsText.count()) === 0) {
      failures.push(`${testCase.tag}: 未渲染 CB-154 网关模型状态行`);
    }

    const seedBadge = page.getByText("来自本机检测", { exact: true });
    if ((await seedBadge.count()) === 0) {
      failures.push(
        `${testCase.tag}: 未渲染 CB-153 历史种子「来自本机检测」徽章`,
      );
    }

    const detectedSection = page.locator('[data-slot="page-section"]').filter({
      hasText: "检测到的命令行工具（未配置）",
    });
    if ((await detectedSection.count()) !== 1) {
      failures.push(`${testCase.tag}: 未找到唯一的 CB-153 未配置检测区块`);
    }
    const detectedText = await detectedSection.innerText();
    if (
      !detectedText.includes("Gemini CLI") ||
      !detectedText.includes("未配置") ||
      !detectedText.includes("添加为实例")
    ) {
      failures.push(
        `${testCase.tag}: 未配置检测区块缺少 Gemini CLI / 未配置 / 添加为实例`,
      );
    }
    if (detectedText.includes("Codex CLI")) {
      failures.push(
        `${testCase.tag}: 已配置的 Codex 不应重复出现在未配置检测区块`,
      );
    }

    // 验证页面无明文密钥泄漏
    const initialLeakCheck = await page.evaluate(() => ({
      textHasSk: document.body.innerText.includes("sk-"),
      htmlHasSk: document.documentElement.innerHTML.includes("sk-"),
    }));
    if (initialLeakCheck.textHasSk || initialLeakCheck.htmlHasSk) {
      failures.push(`${testCase.tag}: 初始 DOM 出现明文 sk- 密钥`);
    }

    await assertNoHorizontalOverflow(page, testCase.tag, "initial", failures);

    // 帧 1（CB-154）：宽屏展示顶部环境栏、左栏历史种子徽章与右栏状态/网关模型；窄屏展示 Codex 运行时与接口地址
    const codexFramePlan = await page.evaluate((viewportWidth) => {
      const scroller = document.querySelector('[data-slot="page-shell"]');
      const input = document.querySelector(
        'input[placeholder="https://example.com/v1"]',
      );
      if (!scroller || !input) return { targetTop: 0, bothVisible: false };
      if (viewportWidth >= 1024) {
        return { targetTop: 0, bothVisible: true };
      }
      const scRect = scroller.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      const inputOffset = inputRect.top - scRect.top + scroller.scrollTop;
      return {
        targetTop: Math.max(
          0,
          Math.round(inputOffset - Math.round(scRect.height * 0.56)),
        ),
        bothVisible: false,
      };
    }, testCase.width);

    await scrollPageShellTo(page, codexFramePlan.targetTop);
    await assertNoHorizontalOverflow(page, testCase.tag, "codex", failures);
    await captureFrame(page, `${testCase.tag}-codex`);

    // 帧 2（CB-153）：滚动至底部「检测到的命令行工具（未配置）」区块
    await detectedSection.scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-slot="page-shell"]');
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
    await page.waitForTimeout(250);
    await assertNoHorizontalOverflow(page, testCase.tag, "detected", failures);

    // CB-153 几何硬断言：检测路径必须在内容列内自然换行、与右侧「添加为实例」按钮零重叠、不超出卡片右边界
    const detectedGeom = await page.evaluate(() => {
      const sec = [
        ...document.querySelectorAll('[data-slot="page-section"]'),
      ].find((el) => el.textContent?.includes("检测到的命令行工具（未配置）"));
      if (!sec) return { missing: true };
      const items = [...sec.querySelectorAll('[data-slot="item"]')];
      return {
        missing: false,
        rows: items.map((item) => {
          const desc = item.querySelector('[data-slot="item-description"]');
          const btn = item.querySelector("button");
          if (!desc || !btn) return { incomplete: true };
          const dr = desc.getBoundingClientRect();
          const br = btn.getBoundingClientRect();
          const ir = item.getBoundingClientRect();
          const overlapsButton =
            dr.left < br.right - 0.5 &&
            dr.right > br.left + 0.5 &&
            dr.top < br.bottom - 0.5 &&
            dr.bottom > br.top + 0.5;
          return {
            incomplete: false,
            descScrollWidth: desc.scrollWidth,
            descClientWidth: desc.clientWidth,
            overlapsButton,
            descRight: Math.round(dr.right * 10) / 10,
            btnLeft: Math.round(br.left * 10) / 10,
            btnRight: Math.round(br.right * 10) / 10,
            itemRight: Math.round(ir.right * 10) / 10,
          };
        }),
      };
    });
    if (detectedGeom.missing || detectedGeom.rows.length === 0) {
      failures.push(`${testCase.tag}: 未找到 CB-153 未配置检测卡片条目`);
    } else {
      for (const row of detectedGeom.rows) {
        if (row.incomplete) {
          failures.push(
            `${testCase.tag}: 检测卡片缺少描述或「添加为实例」按钮`,
          );
          continue;
        }
        if (row.descScrollWidth > row.descClientWidth + 1) {
          failures.push(
            `${testCase.tag}: CB-153 检测路径描述溢出内容列 scrollWidth=${row.descScrollWidth} clientWidth=${row.descClientWidth}`,
          );
        }
        if (row.overlapsButton) {
          failures.push(
            `${testCase.tag}: CB-153 检测路径描述与右侧「添加为实例」按钮重叠 ${JSON.stringify(row)}`,
          );
        }
        if (row.descRight > row.itemRight + 0.5) {
          failures.push(
            `${testCase.tag}: CB-153 检测路径描述右边界超出所属卡片 descRight=${row.descRight} itemRight=${row.itemRight}`,
          );
        }
        if (row.btnRight > row.itemRight + 0.5) {
          failures.push(
            `${testCase.tag}: CB-153「添加为实例」按钮右边界超出所属卡片 btnRight=${row.btnRight} itemRight=${row.itemRight}`,
          );
        }
      }
    }
    await captureFrame(page, `${testCase.tag}-detected`);

    // 交互闭环仅在 1280-light 上执行（在 2 张初始证据图落盘之后）
    if (testCase.tag === "1280-light") {
      await scrollPageShellTo(page, 0);

      // (A) 点击历史种子实例 Claude Code，确认详情头也保留「来自本机检测」徽章
      const workbenchLoc = page.locator(
        '[data-setting-item="agent-providers.agent-provider-instances"]',
      );
      await workbenchLoc.getByRole("button", { name: /Claude Code/ }).click();
      await page
        .getByRole("heading", { name: "Claude Code", exact: true })
        .waitFor({ state: "visible", timeout: 10_000 });
      const detailSeedCount = await workbenchLoc
        .getByText("来自本机检测", { exact: true })
        .count();
      if (detailSeedCount < 2) {
        failures.push(
          `1280-light: 选中历史种子后左栏与详情页应同时展示「来自本机检测」徽章，实际 count=${detailSeedCount}`,
        );
      }

      // 切回 Codex 自定义网关
      await workbenchLoc
        .getByRole("button", { name: /Codex 自定义网关/ })
        .click();
      await page
        .getByRole("heading", { name: "Codex 自定义网关", exact: true })
        .waitFor({ state: "visible", timeout: 10_000 });

      // (B) CB-154 交互闭环：修改接口地址 + 填入敏感密钥 + 保存 + 自动探活 + 校验无明文密钥
      await gatewayInput.scrollIntoViewIfNeeded();
      await gatewayInput.fill(UPDATED_GATEWAY_URL);

      const secretInput = page.locator(
        '[data-setting-item="agent-providers.agent-provider-env"] input[type="password"]',
      );
      await secretInput.scrollIntoViewIfNeeded();
      await secretInput.fill(TEST_SECRET_VALUE);

      const saveBtn = page.getByRole("button", { name: "保存配置" });
      await saveBtn.scrollIntoViewIfNeeded();
      await saveBtn.click();

      await page
        .getByText("网关模型：gpt-5.2-codex、o4-mini、gpt-5.3-codex", {
          exact: true,
        })
        .waitFor({ state: "visible", timeout: 15_000 });

      if (srv.state.updateRequests.length !== 1) {
        failures.push(
          `1280-light: 期望触发 1 次 PUT 保存，实际 ${srv.state.updateRequests.length}`,
        );
      } else if (
        srv.state.updateRequests[0].body?.config?.baseUrl !==
        UPDATED_GATEWAY_URL
      ) {
        failures.push(
          `1280-light: PUT config.baseUrl 不匹配 actual=${srv.state.updateRequests[0].body?.config?.baseUrl}`,
        );
      }

      if (srv.state.probeRequests.length !== 1) {
        failures.push(
          `1280-light: 期望保存后触发 1 次 POST probe，实际 ${srv.state.probeRequests.length}`,
        );
      }

      const savedBaseUrl = await gatewayInput.inputValue();
      if (savedBaseUrl !== UPDATED_GATEWAY_URL) {
        failures.push(
          `1280-light: 保存后接口地址未保持 actual=${savedBaseUrl}`,
        );
      }

      const postSaveSecretValue = await secretInput.inputValue();
      if (postSaveSecretValue !== "") {
        failures.push(
          `1280-light: 保存后敏感密钥框不应回显明文 actualLength=${postSaveSecretValue.length}`,
        );
      }

      const postSaveLeakCheck = await page.evaluate(() => ({
        textHasSk: document.body.innerText.includes("sk-"),
        htmlHasSk: document.documentElement.innerHTML.includes("sk-"),
      }));
      if (postSaveLeakCheck.textHasSk || postSaveLeakCheck.htmlHasSk) {
        failures.push("1280-light: 保存并探活后 DOM 出现明文 sk- 密钥泄漏");
      }

      // (C) CB-153 交互闭环：点击「添加为实例」，断言默认禁用 + 未配置区块收敛消失
      await detectedSection.scrollIntoViewIfNeeded();
      const addDetectedBtn = detectedSection.getByRole("button", {
        name: "添加为实例",
        exact: true,
      });
      await addDetectedBtn.click();

      await detectedSection.waitFor({ state: "detached", timeout: 15_000 });

      if (srv.state.createRequests.length !== 1) {
        failures.push(
          `1280-light: 期望触发 1 次 POST instances，实际 ${srv.state.createRequests.length}`,
        );
      } else {
        const createdReq = srv.state.createRequests[0].body;
        if (
          createdReq.driver !== "gemini" ||
          createdReq.enabled !== false ||
          createdReq.exposeAsTool !== false ||
          createdReq.config?.commandPath !== DETECTED_GEMINI_PATH
        ) {
          failures.push(
            `1280-light: POST instances 请求体不满足 CB-153 合同 actual=${JSON.stringify(createdReq)}`,
          );
        }
      }

      const geminiToggle = page.getByRole("switch", {
        name: "启用 Gemini CLI",
      });
      await geminiToggle.waitFor({ state: "visible", timeout: 10_000 });
      const geminiChecked = await geminiToggle.getAttribute("aria-checked");
      if (geminiChecked !== "false") {
        failures.push(
          `1280-light: 新增 Gemini CLI 实例应默认禁用，实际 aria-checked=${geminiChecked}`,
        );
      }
      const leftListText = await page
        .locator(
          '[data-setting-item="agent-providers.agent-provider-instances"]',
        )
        .innerText();
      if (
        !leftListText.includes("Gemini CLI") ||
        !leftListText.includes("已禁用")
      ) {
        failures.push(
          "1280-light: 左栏未出现默认禁用的 Gemini CLI 实例状态文案",
        );
      }
    }

    if (consoleErrors.length > 0) {
      failures.push(
        `${testCase.tag}: console.error (${consoleErrors.length}) ${JSON.stringify(consoleErrors)}`,
      );
    }
    if (pageErrors.length > 0) {
      failures.push(
        `${testCase.tag}: pageerror (${pageErrors.length}) ${JSON.stringify(pageErrors)}`,
      );
    }
    if (badResponses.length > 0 || srv.state.missingApi.length > 0) {
      failures.push(
        `${testCase.tag}: 4xx/5xx 或缺失 API responses=${JSON.stringify(badResponses)} missing=${JSON.stringify(srv.state.missingApi)}`,
      );
    }

    console.log(
      `PASS ${testCase.tag} codexScrollTop=${codexFramePlan.targetTop} bothVisible=${Boolean(codexFramePlan.bothVisible)}`,
    );
  } catch (error) {
    failures.push(`${testCase.tag}: ${String(error).slice(0, 600)}`);
  } finally {
    await context.close().catch(() => {});
    srv.close();
  }
}

const failures = [];
let browser;
let cleanedOut = false;

try {
  browser = await chromium.launch({
    headless: true,
    executablePath: CHROME,
    args: headlessChromiumArgs(),
  });

  for (const testCase of [
    { tag: "1280-light", width: 1280, height: 800, theme: "light" },
    { tag: "420-light", width: 420, height: 860, theme: "light" },
    { tag: "1280-dark", width: 1280, height: 800, theme: "dark" },
  ]) {
    await verifyViewport(browser, testCase, failures);
  }
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (shouldCleanupOut) {
    cleanedOut = await cleanupTempDir(OUT);
  }
}

if (shouldCleanupOut && !cleanedOut) {
  failures.push(`临时目录回收失败：${OUT}`);
}

if (failures.length > 0) {
  console.error(
    `FAIL cb153-154-settings-layout: ${JSON.stringify(failures, null, 2)}`,
  );
  process.exit(1);
}

console.log(
  `PASS cb153-154-settings-layout evidence=${EVIDENCE_DIR ?? "disabled"} tempOutCleaned=${shouldCleanupOut ? cleanedOut : "kept"}`,
);
