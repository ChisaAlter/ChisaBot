import { describe, expect, test } from "bun:test";
import { execFileSync, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import {
  connect as createNetConnection,
  createServer as createNetServer,
} from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { resetBotLifecycleForTests } from "../src/agents/lifecycle";
import { createApp } from "../src/app";
import { buildDesktopLocalConfig, loadConfig } from "../src/config";
import { startDesktopLocalServer } from "../src/desktop-entry";
import { getRuntimeQuiesceController } from "../src/runtime/quiesce";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SERVER_ROOT = resolve(import.meta.dir, "..");
const MIGRATIONS_DIR = join(SERVER_ROOT, "drizzle");
const TENANT_PACKAGE_DIR = join(REPO_ROOT, "examples", "zh-CN");
const nodeRequire = createRequire(import.meta.url);

function resolveInstalledPackageDir(
  pkgName: string,
  fromDir?: string,
): string {
  const segments = pkgName.split("/");
  const candidates = [
    ...(fromDir
      ? [
          join(fromDir, "node_modules", ...segments),
          resolve(fromDir, "..", ...segments),
        ]
      : []),
    join(SERVER_ROOT, "node_modules", ...segments),
    join(REPO_ROOT, "node_modules", ...segments),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "package.json"))) {
      return realpathSync(dir);
    }
  }
  const pkgJson = nodeRequire.resolve(`${pkgName}/package.json`, {
    paths: [fromDir, SERVER_ROOT, REPO_ROOT].filter((p): p is string =>
      Boolean(p),
    ),
  });
  return dirname(realpathSync(pkgJson));
}

function randomKeyEncryptionKey(): string {
  return randomBytes(32).toString("base64");
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close(() => rejectPort(new Error("Failed to allocate free port")));
        return;
      }
      const { port } = address;
      srv.close(() => resolvePort(port));
    });
  });
}

/** Sends a real RFC 6455 HTTP Upgrade handshake over TCP and returns the raw HTTP status code. */
function probeWsUpgradeStatus(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<number> {
  return new Promise((resolveStatus, rejectStatus) => {
    const socket = createNetConnection({ host: "127.0.0.1", port });
    let buffer = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveStatus(code);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectStatus(new Error(`Timed out probing WS upgrade on ${path}`));
    }, 5_000);
    socket.once("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const firstLineEnd = buffer.indexOf("\r\n");
      if (firstLineEnd >= 0) {
        clearTimeout(timer);
        const match = /^HTTP\/1\.\d\s+(\d{3})/.exec(
          buffer.slice(0, firstLineEnd),
        );
        finish(match ? Number(match[1]) : 0);
      }
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectStatus(err);
      }
    });
  });
}

function openWs(
  url: string,
  headers: Record<string, string> = {},
): Promise<WebSocket> {
  return new Promise((resolveWs, rejectWs) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      rejectWs(new Error(`Timed out opening WebSocket ${url}`));
    }, 5_000);
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveWs(ws);
    });
    ws.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectWs(err);
    });
  });
}

describe("desktop-local config and server-mode isolation", () => {
  test("validates CHISABOT_DESKTOP_LOCAL_TOKEN length, defaults bindHost to 127.0.0.1, and accepts pglite:// DATABASE_URL", () => {
    const baseEnv = {
      DATABASE_URL: "pglite://memory",
      KEY_ENCRYPTION_KEY: randomKeyEncryptionKey(),
      CHISABOT_DESKTOP_LOCAL: "true",
    };

    expect(() => loadConfig(baseEnv)).toThrow(/CHISABOT_DESKTOP_LOCAL_TOKEN/);
    expect(() =>
      loadConfig({ ...baseEnv, CHISABOT_DESKTOP_LOCAL_TOKEN: "too-short" }),
    ).toThrow(/CHISABOT_DESKTOP_LOCAL_TOKEN/);

    const validToken = randomBytes(32).toString("hex");
    const cfg = loadConfig({
      ...baseEnv,
      CHISABOT_DESKTOP_LOCAL_TOKEN: validToken,
      CHISABOT_MIGRATIONS_DIR: MIGRATIONS_DIR,
      CHISABOT_OPS_METRICS_PATH: "/tmp/chisabot-test-ops.json",
    });
    expect(cfg.desktopLocal).toBe(true);
    expect(cfg.desktopLocalToken).toBe(validToken);
    expect(cfg.bindHost).toBe("127.0.0.1");
    expect(cfg.singleUser).toBe(true);
    expect(cfg.migrationsDir).toBe(MIGRATIONS_DIR);
    expect(cfg.opsMetricsPath).toBe("/tmp/chisabot-test-ops.json");
  });

  test("server mode exposes deploymentMode=server and does NOT mount /api/local/migration/*", async () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgres://chisabot:chisabot@127.0.0.1:5432/chisabot",
      KEY_ENCRYPTION_KEY: randomKeyEncryptionKey(),
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_UPDATER_DIR: "/tmp/updater",
    });
    const app = createApp(
      cfg,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        localMigration: {
          listBots: async () => [],
          countSkills: async () => 0,
          countMemories: async () => 0,
          countSchedules: async () => 0,
          modelSettings: {
            get: async () => ({
              provider: "openai",
              model: "gpt-4o",
              baseUrl: "https://api.openai.com/v1",
              useApiKey: true,
              hasApiKey: false,
              source: "environment",
            }),
            resolve: async () => ({
              provider: "openai",
              model: "gpt-4o",
              baseUrl: "https://api.openai.com/v1",
              useApiKey: true,
              apiKey: null,
            }),
          },
          readUserInstructions: async () => null,
        },
      },
    );

    const capsRes = await app.request("http://127.0.0.1/api/capabilities");
    expect(capsRes.status).toBe(200);
    const caps = (await capsRes.json()) as Record<string, unknown>;
    expect(caps.deploymentMode).toBe("server");
    expect(caps.computerAvailable).toBe(false);
    expect(caps.updaterAvailable).toBe(true);

    const migSummaryRes = await app.request(
      "http://127.0.0.1/api/local/migration/summary",
    );
    expect(migSummaryRes.status).toBe(404);
    const migExportRes = await app.request(
      "http://127.0.0.1/api/local/migration/export-model",
      {
        method: "POST",
        body: JSON.stringify({ confirmTransferSecrets: true }),
      },
    );
    expect(migExportRes.status).toBe(404);
  });
});

describe("desktop-local live Node HTTP + PGlite server", () => {
  test("enforces loopback token/Origin auth, serves static files safely, supports migration export and WS upgrades", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-desktop-local-"));
    const appDistDir = join(tempDir, "app-dist");
    mkdirSync(join(appDistDir, "assets"), { recursive: true });
    writeFileSync(
      join(appDistDir, "index.html"),
      "<!doctype html><html><body><div id='root'>ChisaBot</div></body></html>",
    );
    writeFileSync(
      join(appDistDir, "assets", "bundle.js"),
      "console.log('ok');",
    );
    writeFileSync(join(tempDir, "secret.txt"), "top-secret-outside-dist");

    const port = await allocateFreePort();
    const localToken = randomBytes(32).toString("hex");
    const keyEncryptionKey = randomKeyEncryptionKey();
    const opsMetricsPath = join(tempDir, "ops-budgets.json");

    const config = buildDesktopLocalConfig(
      {
        keyEncryptionKey,
        localSessionToken: localToken,
        port,
        databaseUrl: "pglite://memory",
        migrationsDir: MIGRATIONS_DIR,
        opsMetricsPath,
      },
      {
        TENANT_PACKAGE_DIR,
        APP_DIST_DIR: appDistDir,
        PROFILES_DIR: join(tempDir, "profiles"),
        CHISABOT_IM: "0",
        CHISABOT_PC_UPDATE_WATCH_INTERVAL_MS: "0",
      },
    );

    const server = await startDesktopLocalServer({ config });
    const origin = `http://127.0.0.1:${server.port}`;

    try {
      // 1. Public endpoints require no token.
      const healthRes = await fetch(`${origin}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: "ok" });

      const versionRes = await fetch(`${origin}/api/version`);
      expect(versionRes.status).toBe(200);
      const versionJson = (await versionRes.json()) as Record<string, unknown>;
      expect(versionJson.gatewayIdentity).toBeUndefined();

      const capsRes = await fetch(`${origin}/api/capabilities`);
      expect(capsRes.status).toBe(200);
      const caps = (await capsRes.json()) as Record<string, unknown>;
      expect(caps.deploymentMode).toBe("desktop-local");
      expect(caps.computerAvailable).toBe(false);
      expect(caps.updaterAvailable).toBe(false);

      // 2. Auth guard: missing / invalid token -> 401; header & cookie -> 200.
      const unauthMe = await fetch(`${origin}/api/me`);
      expect(unauthMe.status).toBe(401);

      const badHeaderMe = await fetch(`${origin}/api/me`, {
        headers: { "X-ChisaBot-Local-Token": "wrong-token-value" },
      });
      expect(badHeaderMe.status).toBe(401);

      const headerMe = await fetch(`${origin}/api/me`, {
        headers: { "X-ChisaBot-Local-Token": localToken },
      });
      expect(headerMe.status).toBe(200);
      const meBody = (await headerMe.json()) as {
        user: { id: string; role: string };
      };
      expect(meBody.user.id).toBe("dev-local-user");
      expect(meBody.user.role).toBe("admin");

      const cookieMe = await fetch(`${origin}/api/me`, {
        headers: { Cookie: `chisabot_local_token=${localToken}` },
      });
      expect(cookieMe.status).toBe(200);

      // 3. Cross-origin state-changing request -> 403 even with valid cookie.
      const crossOriginPut = await fetch(
        `${origin}/api/settings/instructions`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Cookie: `chisabot_local_token=${localToken}`,
            Origin: "https://evil.example",
          },
          body: JSON.stringify({ instructions: "pwned" }),
        },
      );
      expect(crossOriginPut.status).toBe(403);

      // Same-origin loopback state-changing request -> 200.
      const validPut = await fetch(`${origin}/api/settings/instructions`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: `chisabot_local_token=${localToken}`,
          Origin: origin,
        },
        body: JSON.stringify({ instructions: "请始终使用简洁中文回答。" }),
      });
      expect(validPut.status).toBe(200);

      // Create a bot so migration summary reflects real persisted bots.
      const createBotRes = await fetch(`${origin}/api/agents`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ChisaBot-Local-Token": localToken,
        },
        body: JSON.stringify({
          name: "本地小助手",
          title: "桌面效率助手",
          roleDescription: "协助处理本地任务。",
          visibility: "private",
        }),
      });
      expect(createBotRes.status).toBe(201);

      // 4. Local migration summary & secret-confirmed model export.
      const summaryBeforeRes = await fetch(
        `${origin}/api/local/migration/summary`,
        { headers: { "X-ChisaBot-Local-Token": localToken } },
      );
      expect(summaryBeforeRes.status).toBe(200);
      const summaryBefore = (await summaryBeforeRes.json()) as {
        bots: Array<{
          id: string;
          name: string;
          skillCount: number;
          memoryCount: number;
          scheduleCount: number;
        }>;
        modelConfigured: boolean;
        pooledKeyCount: number;
        hasUserInstructions: boolean;
      };
      expect(summaryBefore.bots.some((b) => b.name === "本地小助手")).toBe(
        true,
      );
      expect(summaryBefore.modelConfigured).toBe(false);
      expect(summaryBefore.hasUserInstructions).toBe(true);

      // Export without explicit confirmation -> 400.
      const exportNoConfirm = await fetch(
        `${origin}/api/local/migration/export-model`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-ChisaBot-Local-Token": localToken,
          },
          body: JSON.stringify({ confirmTransferSecrets: false }),
        },
      );
      expect(exportNoConfirm.status).toBe(400);

      // Save model settings with primary + pooled key, then export decrypted secrets.
      const saveModelRes = await fetch(`${origin}/api/admin/model-settings`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-ChisaBot-Local-Token": localToken,
        },
        body: JSON.stringify({
          provider: "openai",
          model: "gpt-4o-mini",
          baseUrl: "https://api.openai.com/v1",
          useApiKey: true,
          apiKey: "sk-local-primary-secret-123456",
          pooledKeys: [
            { label: "备选密钥", apiKey: "sk-local-pooled-secret-654321" },
          ],
        }),
      });
      expect(saveModelRes.status).toBe(200);

      const summaryAfterRes = await fetch(
        `${origin}/api/local/migration/summary`,
        { headers: { "X-ChisaBot-Local-Token": localToken } },
      );
      expect(summaryAfterRes.status).toBe(200);
      const summaryAfter = (await summaryAfterRes.json()) as {
        modelConfigured: boolean;
        modelProvider?: string;
        modelName?: string;
        pooledKeyCount: number;
      };
      expect(summaryAfter.modelConfigured).toBe(true);
      expect(summaryAfter.modelProvider).toBe("openai");
      expect(summaryAfter.modelName).toBe("gpt-4o-mini");
      expect(summaryAfter.pooledKeyCount).toBe(1);

      const exportRes = await fetch(
        `${origin}/api/local/migration/export-model`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-ChisaBot-Local-Token": localToken,
          },
          body: JSON.stringify({ confirmTransferSecrets: true }),
        },
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get("cache-control")).toContain("no-store");
      const exported = (await exportRes.json()) as {
        connection: {
          provider: string;
          model: string;
          baseUrl: string;
          useApiKey: boolean;
          apiKey: string | null;
          pooledKeys: Array<{ label: string; apiKey: string }>;
        };
      };
      expect(exported.connection.provider).toBe("openai");
      expect(exported.connection.model).toBe("gpt-4o-mini");
      expect(exported.connection.apiKey).toBe("sk-local-primary-secret-123456");
      expect(exported.connection.pooledKeys).toHaveLength(1);
      expect(exported.connection.pooledKeys[0]?.apiKey).toBe(
        "sk-local-pooled-secret-654321",
      );

      // 5. Device enrollment via X-ChisaBot-Local-Token + WS upgrades.
      const enrollRes = await fetch(`${origin}/api/devices/enroll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ChisaBot-Local-Token": localToken,
        },
        body: JSON.stringify({
          name: "My Local PC",
          platform: "linux",
          hostname: "local-dev",
        }),
      });
      expect(enrollRes.status).toBe(201);
      const enrolled = (await enrollRes.json()) as { token: string };
      expect(enrolled.token.length).toBeGreaterThan(10);

      const wsOrigin = `ws://127.0.0.1:${server.port}`;
      // Channel WS with valid cookie -> connects cleanly
      const validChanWs = await openWs(`${wsOrigin}/api/channels/events`, {
        Cookie: `chisabot_local_token=${localToken}`,
        Origin: origin,
      });
      validChanWs.close();

      // Device agent WS with X-Device-Token and NO browser cookie -> connects cleanly
      const deviceWs = await openWs(`${wsOrigin}/api/devices/agent/ws`, {
        "X-Device-Token": enrolled.token,
      });
      deviceWs.close();

      // 6. Zero-dependency static file serving + SPA fallback + traversal guard.
      const indexRes = await fetch(`${origin}/`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("content-type")).toContain("text/html");
      expect(indexRes.headers.get("cache-control")).toBe("no-cache");

      const assetRes = await fetch(`${origin}/assets/bundle.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("cache-control")).toContain("immutable");

      const missingAssetRes = await fetch(`${origin}/assets/stale.js`);
      expect(missingAssetRes.status).toBe(404);

      const spaRes = await fetch(`${origin}/settings/connection`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain("ChisaBot");

      const traversalRes = await fetch(`${origin}/%2e%2e/secret.txt`);
      expect(await traversalRes.text()).not.toContain(
        "top-secret-outside-dist",
      );

      const encodedBackslashRes = await fetch(`${origin}/..%5csecret.txt`);
      expect(encodedBackslashRes.status).toBe(404);
      expect(await encodedBackslashRes.text()).not.toContain(
        "top-secret-outside-dist",
      );
    } finally {
      await server.shutdown();
      resetBotLifecycleForTests();
      getRuntimeQuiesceController().resumeAdmission();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("bundles desktop-entry.ts for Node.js with zero bun imports and boots under real node over IPC + WS", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-node-bundle-"));
    const bundlePath = join(tempDir, "server.mjs");
    try {
      const { EXTERNAL_PACKAGES } = nodeRequire(
        join(REPO_ROOT, "pc", "scripts", "stage-local-server.js"),
      ) as { EXTERNAL_PACKAGES: readonly string[] };
      execFileSync(
        process.execPath,
        [
          "build",
          join(SERVER_ROOT, "src", "desktop-entry.ts"),
          "--target=node",
          "--format=esm",
          "--outfile",
          bundlePath,
          ...EXTERNAL_PACKAGES.flatMap((pkg) => ["--external", pkg]),
        ],
        { cwd: REPO_ROOT, stdio: "pipe" },
      );

      const bundleCode = await Bun.file(bundlePath).text();
      expect(bundleCode).not.toMatch(/from\s+["']bun["']/);
      expect(bundleCode).not.toMatch(/from\s+["']hono\/bun["']/);

      writeFileSync(
        join(tempDir, "chisabot-local-server-meta.json"),
        JSON.stringify({ version: "0.1.215-test" }),
      );

      // Symlink externalized packages (matching pc/scripts/stage-local-server.js layout),
      // resolving across both workspace server/node_modules and hoisted repo root node_modules.
      const linkType = process.platform === "win32" ? "junction" : "dir";
      mkdirSync(join(tempDir, "node_modules", "@electric-sql"), {
        recursive: true,
      });
      symlinkSync(
        resolveInstalledPackageDir("@electric-sql/pglite"),
        join(tempDir, "node_modules", "@electric-sql", "pglite"),
        linkType,
      );
      symlinkSync(
        resolveInstalledPackageDir("@electric-sql/pglite-pgvector"),
        join(tempDir, "node_modules", "@electric-sql", "pglite-pgvector"),
        linkType,
      );
      const cssTreeDir = resolveInstalledPackageDir("css-tree");
      symlinkSync(
        cssTreeDir,
        join(tempDir, "node_modules", "css-tree"),
        linkType,
      );
      symlinkSync(
        resolveInstalledPackageDir("mdn-data", cssTreeDir),
        join(tempDir, "node_modules", "mdn-data"),
        linkType,
      );

      const port = await allocateFreePort();
      const localToken = randomBytes(32).toString("hex");
      const keyEncryptionKey = randomKeyEncryptionKey();
      const pgDir = join(tempDir, "pgdata");

      const child = fork(bundlePath, [], {
        execPath: "node",
        cwd: tempDir,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          PORT: String(port),
          CHISABOT_BIND_HOST: "127.0.0.1",
          CHISABOT_DESKTOP_LOCAL: "true",
          CHISABOT_SINGLE_USER: "true",
          CHISABOT_AGENT_KERNEL: "builtin",
          DATABASE_URL: pathToFileURL(pgDir).href.replace(/^file:/, "pglite:"),
          TENANT_PACKAGE_DIR,
          CHISABOT_MIGRATIONS_DIR: MIGRATIONS_DIR,
          CHISABOT_OPS_METRICS_PATH: join(tempDir, "ops-budgets.json"),
          PROFILES_DIR: join(tempDir, "profiles"),
          CHISABOT_IM: "0",
          CHISABOT_PC_UPDATE_WATCH_INTERVAL_MS: "0",
        },
      });

      const stages: string[] = [];
      let stderrText = "";
      child.stderr?.on("data", (chunk) => {
        stderrText += String(chunk);
      });

      try {
        const readyMsg = await new Promise<{
          type: string;
          port: number;
          version: string;
        }>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => {
            rejectReady(
              new Error(
                `Timed out waiting for Node IPC ready. stderr: ${stderrText}`,
              ),
            );
          }, 30_000);
          child.on("message", (msg: unknown) => {
            if (!msg || typeof msg !== "object") return;
            const rec = msg as Record<string, unknown>;
            if (rec.type === "status" && typeof rec.stage === "string") {
              stages.push(rec.stage);
            } else if (rec.type === "ready") {
              clearTimeout(timer);
              resolveReady(
                rec as { type: string; port: number; version: string },
              );
            } else if (rec.type === "error") {
              clearTimeout(timer);
              rejectReady(new Error(`Node child error: ${String(rec.error)}`));
            }
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            rejectReady(
              new Error(
                `Node child exited early with ${code}. stderr: ${stderrText}`,
              ),
            );
          });
          // Send secrets strictly via IPC init (never CLI argv or env).
          child.send({
            type: "init",
            keyEncryptionKey,
            localSessionToken: localToken,
          });
        });

        expect(stages).toContain("migrating");
        expect(stages).toContain("starting");
        expect(readyMsg.port).toBe(port);
        expect(readyMsg.version).toBe("0.1.215-test");

        const origin = `http://127.0.0.1:${port}`;
        const healthRes = await fetch(`${origin}/health`);
        expect(healthRes.status).toBe(200);

        const unauthRes = await fetch(`${origin}/api/me`);
        expect(unauthRes.status).toBe(401);

        const authedRes = await fetch(`${origin}/api/me`, {
          headers: { "X-ChisaBot-Local-Token": localToken },
        });
        expect(authedRes.status).toBe(200);

        // Verify exact 401 / 403 / 101 WS upgrade responses against the REAL Node.js HTTP server!
        expect(await probeWsUpgradeStatus(port, "/api/channels/events")).toBe(
          401,
        );
        expect(
          await probeWsUpgradeStatus(port, "/api/channels/events", {
            Cookie: `chisabot_local_token=${localToken}`,
            Origin: "https://evil.example",
          }),
        ).toBe(403);
        expect(
          await probeWsUpgradeStatus(port, "/api/channels/events", {
            Cookie: `chisabot_local_token=${localToken}`,
            Origin: origin,
          }),
        ).toBe(101);

        const exitCode = await new Promise<number | null>(
          (resolveExit, rejectExit) => {
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              rejectExit(
                new Error("Timed out waiting for graceful IPC shutdown"),
              );
            }, 10_000);
            child.once("exit", (code) => {
              clearTimeout(timer);
              resolveExit(code);
            });
            child.send({ type: "shutdown" });
          },
        );
        expect(exitCode).toBe(0);
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);
});
