import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve as bunServe } from "bun";
import { readRunningBuild } from "../build-info";
import type { DeploymentConfig } from "../config";
import {
  createDatabase,
  createPgliteDatabase,
  isPgliteUrl,
} from "../db/client";
import { createPgliteNotificationDriver } from "../db/listener";
import type {
  ChisaBotServerHost,
  RuntimeHttpServerHandle,
  RuntimeServeOptions,
} from "./host";

function defaultMigrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "drizzle");
}

/**
 * Default Bun runtime host for `server/src/index.ts` (Docker / dev deployments).
 * Isolated in this module so Node.js bundles (`desktop-entry.ts`) never import `"bun"`.
 */
export function createBunServerHost(
  overrides: { config?: DeploymentConfig } = {},
): ChisaBotServerHost {
  return {
    ...(overrides.config ? { config: overrides.config } : {}),
    async createDatabase(config) {
      if (isPgliteUrl(config.databaseUrl)) {
        const handle = await createPgliteDatabase(config.databaseUrl, {
          migrationsDir: config.migrationsDir ?? defaultMigrationsDir(),
          version: readRunningBuild().version,
        });
        return {
          db: handle.db,
          notificationDriver: createPgliteNotificationDriver(handle.pg),
          close: handle.close,
        };
      }
      const db = createDatabase(config.databaseUrl, {
        max: config.databasePoolMax,
        statementTimeoutMs: config.databaseStatementTimeoutMs,
        lockTimeoutMs: config.databaseLockTimeoutMs,
      });
      return {
        db,
        close: async () => {
          await db.$client.close();
        },
      };
    },
    serve<TData>(options: RuntimeServeOptions<TData>): RuntimeHttpServerHandle {
      const server = bunServe<TData>({
        port: options.port,
        hostname: options.hostname,
        fetch(request, bunServer) {
          const remoteAddress = bunServer.requestIP(request)?.address;
          return options.fetch(request, {
            ...(remoteAddress ? { remoteAddress } : {}),
            timeout: (req, seconds) => bunServer.timeout(req, seconds),
            upgrade: (req, upgradeOpts) =>
              (
                bunServer.upgrade as (
                  request: Request,
                  options?: {
                    data?: unknown;
                    headers?: Record<string, string>;
                  },
                ) => boolean
              )(req, upgradeOpts),
          });
        },
        websocket: {
          ...(options.websocket.sendPings !== undefined
            ? { sendPings: options.websocket.sendPings }
            : {}),
          ...(options.websocket.idleTimeout !== undefined
            ? { idleTimeout: options.websocket.idleTimeout }
            : {}),
          open(ws) {
            options.websocket.open(ws);
          },
          message(ws, raw) {
            options.websocket.message(ws, raw);
          },
          pong(ws) {
            options.websocket.pong?.(ws);
          },
          close(ws, code, reason) {
            options.websocket.close(ws, code, reason);
          },
        },
      });

      return {
        port: server.port ?? options.port,
        stop() {
          server.stop(true);
        },
      };
    },
    registerProcessSignals: true,
  };
}
