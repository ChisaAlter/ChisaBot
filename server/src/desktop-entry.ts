import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesktopLocalAllowedOrigins } from "./auth/desktop-local-guard";
import { readRunningBuild } from "./build-info";
import {
  buildDesktopLocalConfig,
  type DeploymentConfig,
  hasDesktopLocalSecretsInEnv,
} from "./config";
import { createPgliteNotificationDriver } from "./db/listener";
import { createPgliteDatabase } from "./db/pglite-client";
import { type StartedChisaBotServer, startChisaBotServer } from "./index";
import { createNodeServeAdapter } from "./runtime/node-http";

export type DesktopInitMessage = {
  type: "init";
  keyEncryptionKey?: string;
  localSessionToken?: string;
};

export type DesktopShutdownMessage = {
  type: "shutdown";
};

export type DesktopStatusStage = "migrating" | "starting";

export type DesktopParentEvent =
  | { type: "status"; stage: DesktopStatusStage; message: string }
  | { type: "ready"; port: number; version: string }
  | { type: "error"; error: string };

export type StartDesktopLocalServerOptions = {
  config?: DeploymentConfig;
  keyEncryptionKey?: string;
  localSessionToken?: string;
  port?: number;
  databaseUrl?: string;
  migrationsDir?: string;
  opsMetricsPath?: string;
  onStatus?: (stage: DesktopStatusStage, message: string) => void;
};

function sendIpc(payload: DesktopParentEvent): void {
  if (typeof process.send !== "function") return;
  try {
    process.send(payload);
  } catch {
    // Parent IPC channel already closed during teardown.
  }
}

function readDesktopVersion(): string {
  const buildVersion = readRunningBuild().version;
  if (buildVersion && buildVersion !== "0.0.0") {
    return buildVersion;
  }
  try {
    const metaPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "chisabot-local-server-meta.json",
    );
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
      version?: unknown;
    };
    if (typeof meta.version === "string" && meta.version.trim()) {
      return meta.version.trim();
    }
  } catch {
    // Ignore missing/invalid metadata file; fall back to build-info version.
  }
  return buildVersion;
}

export function resolveDesktopMigrationsDir(configured?: string): string {
  if (configured?.trim()) {
    return resolve(configured.trim());
  }
  const entryDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(entryDir, "drizzle"),
    join(entryDir, "..", "drizzle"),
    join(entryDir, "..", "..", "server", "drizzle"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "meta", "_journal.json"))) {
      return candidate;
    }
  }
  return join(entryDir, "drizzle");
}

function isDirectCliEntry(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    return resolve(arg1) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * Starts ChisaBot in embedded Desktop Local Mode (Node.js HTTP/WS + PGlite WASM + pgvector).
 * Exported so tests and Electron `ELECTRON_RUN_AS_NODE=1` forks share the exact same boot path.
 */
export async function startDesktopLocalServer(
  options: StartDesktopLocalServerOptions = {},
): Promise<StartedChisaBotServer & { version: string }> {
  const config =
    options.config ??
    buildDesktopLocalConfig({
      ...(options.keyEncryptionKey !== undefined
        ? { keyEncryptionKey: options.keyEncryptionKey }
        : {}),
      ...(options.localSessionToken !== undefined
        ? { localSessionToken: options.localSessionToken }
        : {}),
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.databaseUrl !== undefined
        ? { databaseUrl: options.databaseUrl }
        : {}),
      ...(options.migrationsDir !== undefined
        ? { migrationsDir: options.migrationsDir }
        : {}),
      ...(options.opsMetricsPath !== undefined
        ? { opsMetricsPath: options.opsMetricsPath }
        : {}),
    });

  const token = config.desktopLocalToken;
  if (!token) {
    throw new Error(
      "CHISABOT_DESKTOP_LOCAL_TOKEN is required in desktop-local mode.",
    );
  }

  const migrationsDir = resolveDesktopMigrationsDir(
    options.migrationsDir ?? config.migrationsDir,
  );
  const trustedExtras = (config.environment.TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  let allowedOrigins = buildDesktopLocalAllowedOrigins(
    config.port,
    trustedExtras,
  );

  const nodeServe = createNodeServeAdapter({
    desktopLocalGuard: {
      token,
      getAllowedOrigins: () => allowedOrigins,
    },
  });

  const started = await startChisaBotServer({
    config,
    registerProcessSignals: false,
    async createDatabase(cfg) {
      options.onStatus?.("migrating", "正在初始化本地数据库…");
      const handle = await createPgliteDatabase(cfg.databaseUrl, {
        migrationsDir,
      });
      options.onStatus?.("starting", "正在启动本地服务…");
      return {
        db: handle.db,
        notificationDriver: createPgliteNotificationDriver(handle.pg),
        close: handle.close,
      };
    },
    serve: async (serveOptions) => {
      const handle = await nodeServe(serveOptions);
      allowedOrigins = buildDesktopLocalAllowedOrigins(
        handle.port,
        trustedExtras,
      );
      return handle;
    },
  });

  const version = readDesktopVersion();
  return { ...started, version };
}

function waitForInitSecrets(): Promise<{
  keyEncryptionKey?: string;
  localSessionToken?: string;
}> {
  const hasIpc = typeof process.send === "function";
  const envHasSecrets = hasDesktopLocalSecretsInEnv();
  if (!hasIpc) {
    return Promise.resolve({});
  }

  return new Promise((resolveInit, rejectInit) => {
    let settled = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      process.off("message", onMessage);
    };

    const onMessage = (message: unknown) => {
      if (settled || !message || typeof message !== "object") return;
      const msg = message as Partial<DesktopInitMessage>;
      if (msg.type !== "init") return;
      settled = true;
      cleanup();
      resolveInit({
        ...(typeof msg.keyEncryptionKey === "string"
          ? { keyEncryptionKey: msg.keyEncryptionKey }
          : {}),
        ...(typeof msg.localSessionToken === "string"
          ? { localSessionToken: msg.localSessionToken }
          : {}),
      });
    };

    process.on("message", onMessage);

    if (envHasSecrets) {
      // Allow tests or standalone invocations that pass secrets via env to proceed cleanly
      // if no parent IPC `init` arrives immediately.
      fallbackTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveInit({});
      }, 150);
    } else {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectInit(
          new Error("Timed out waiting for parent IPC init secrets message."),
        );
      }, 30_000);
    }
  });
}

async function runDesktopCli(): Promise<void> {
  let startedServer: (StartedChisaBotServer & { version: string }) | undefined;
  let shuttingDown = false;

  const triggerShutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      process.exit(exitCode);
    }, 4_500);
    forceExitTimer.unref?.();
    void (startedServer ? startedServer.shutdown() : Promise.resolve())
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(forceExitTimer);
        process.exit(exitCode);
      });
  };

  process.on("SIGTERM", () => triggerShutdown(0));
  process.on("SIGINT", () => triggerShutdown(0));
  process.on("message", (message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      (message as Partial<DesktopShutdownMessage>).type === "shutdown"
    ) {
      triggerShutdown(0);
    }
  });

  try {
    const initSecrets = await waitForInitSecrets();
    if (shuttingDown) return;
    startedServer = await startDesktopLocalServer({
      ...initSecrets,
      onStatus(stage, message) {
        sendIpc({ type: "status", stage, message });
      },
    });
    if (shuttingDown) {
      await startedServer.shutdown().catch(() => undefined);
      return;
    }
    const readyPayload: DesktopParentEvent = {
      type: "ready",
      port: startedServer.port,
      version: startedServer.version,
    };
    sendIpc(readyPayload);
    process.stdout.write(`${JSON.stringify(readyPayload)}\n`);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error ?? "Unknown error");
    sendIpc({ type: "error", error: message });
    process.stderr.write(`[desktop-entry] startup failed: ${message}\n`);
    process.exit(1);
  }
}

if (isDirectCliEntry()) {
  void runDesktopCli();
}
