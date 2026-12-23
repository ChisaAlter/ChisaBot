import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import type { DatabaseNotificationDriver } from "../db/listener";

export type RuntimeServerContext = {
  /** 对端 socket 地址（Bun requestIP / Node socket.remoteAddress），用于可信代理判断。 */
  remoteAddress?: string;
  timeout(request: Request, seconds: number): void;
  upgrade(
    request: Request,
    options?: {
      data?: unknown;
      headers?: Record<string, string>;
    },
  ): boolean;
};

export type RuntimeWebSocket<TData = unknown> = {
  readonly data: TData;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | ArrayBuffer | Uint8Array, compress?: boolean): unknown;
  close(code?: number, reason?: string): void;
  ping?(data?: string | Uint8Array): unknown;
};

export type RuntimeServeOptions<TData = unknown> = {
  port: number;
  hostname: string;
  fetch: (
    request: Request,
    server: RuntimeServerContext,
  ) => Response | undefined | Promise<Response | undefined>;
  websocket: {
    sendPings?: boolean;
    idleTimeout?: number;
    open(ws: RuntimeWebSocket<TData>): void;
    message(
      ws: RuntimeWebSocket<TData>,
      raw: string | Buffer | Uint8Array,
    ): void;
    pong?(ws: RuntimeWebSocket<TData>): void;
    close(ws: RuntimeWebSocket<TData>, code: number, reason: string): void;
  };
};

export type RuntimeHttpServerHandle = {
  port: number;
  stop(): Promise<void> | void;
};

export type RuntimeDatabaseHandle = {
  db: Database;
  notificationDriver?: DatabaseNotificationDriver;
  close?: () => Promise<void>;
};

export type ChisaBotServerHost = {
  config?: DeploymentConfig;
  createDatabase: (config: DeploymentConfig) => Promise<RuntimeDatabaseHandle>;
  serve: <TData>(
    options: RuntimeServeOptions<TData>,
  ) => Promise<RuntimeHttpServerHandle> | RuntimeHttpServerHandle;
  /** Whether `startChisaBotServer` binds `SIGINT`/`SIGTERM` handlers directly (default: true). */
  registerProcessSignals?: boolean;
};
