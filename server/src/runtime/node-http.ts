import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { getRequestListener } from "@hono/node-server";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  verifyDesktopLocalOrigin,
  verifyDesktopLocalToken,
} from "../auth/desktop-local-guard";
import type {
  RuntimeHttpServerHandle,
  RuntimeServeOptions,
  RuntimeServerContext,
  RuntimeWebSocket,
} from "./host";

export type NodeDesktopLocalWsGuard = {
  token: string;
  /** Dynamic getter so port 0 (ephemeral) resolves to the real bound port's allowed origins. */
  getAllowedOrigins: () => ReadonlySet<string>;
};

export type NodeHttpAdapterOptions = {
  desktopLocalGuard?: NodeDesktopLocalWsGuard;
};

const EXTENSION_ORIGIN_RE =
  /^(?:chrome-extension|moz-extension|safari-web-extension):\/\//i;

function buildWebHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (key.toLowerCase() === "set-cookie") {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value.join(", "));
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function toWebUpgradeRequest(
  incoming: IncomingMessage,
  fallbackHost: string,
): { request: Request; url: URL } {
  const host = incoming.headers.host?.trim() || fallbackHost;
  const rawUrl = incoming.url || "/";
  const url = new URL(rawUrl, `http://${host}`);
  const request = new Request(url.toString(), {
    method: incoming.method ?? "GET",
    headers: buildWebHeaders(incoming),
  });
  return { request, url };
}

function reasonPhraseFor(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 409:
      return "Conflict";
    case 426:
      return "Upgrade Required";
    case 429:
      return "Too Many Requests";
    case 502:
      return "Bad Gateway";
    case 503:
      return "Service Unavailable";
    default:
      return "Error";
  }
}

async function writeUpgradeRejection(
  socket: Duplex,
  response: Response,
): Promise<void> {
  if (socket.destroyed || !socket.writable) return;
  const body = Buffer.from(
    await response.arrayBuffer().catch(() => new ArrayBuffer(0)),
  );
  const status = response.status || 400;
  const headerLines: string[] = [
    `HTTP/1.1 ${status} ${response.statusText || reasonPhraseFor(status)}`,
    "Connection: close",
    `Content-Length: ${body.byteLength}`,
  ];
  const contentType = response.headers.get("content-type");
  if (contentType) {
    headerLines.push(`Content-Type: ${contentType}`);
  }
  try {
    socket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    if (body.byteLength > 0) socket.write(body);
  } catch {
    // Client already closed socket.
  } finally {
    socket.destroy();
  }
}

function normalizeWsPayload(raw: RawData, isBinary: boolean): string | Buffer {
  if (!isBinary) {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
    return Buffer.from(raw).toString("utf8");
  }
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function checkDesktopLocalWsUpgrade(
  url: URL,
  headers: Headers,
  guard: NodeDesktopLocalWsGuard,
): Response | null {
  const allowedOrigins = guard.getAllowedOrigins();
  const pathname = url.pathname;
  const rawOrigin = headers.get("origin")?.trim() ?? "";

  // Device agent & browser companion extension WS authenticates with X-Device-Token (not browser cookie).
  if (pathname === "/api/devices/agent/ws") {
    if (
      rawOrigin &&
      !EXTENSION_ORIGIN_RE.test(rawOrigin) &&
      !verifyDesktopLocalOrigin(headers, allowedOrigins)
    ) {
      return Response.json(
        { error: "跨源 WebSocket 连接被本地安全策略拒绝。" },
        { status: 403 },
      );
    }
    return null;
  }

  // Voice WS uses a one-time ticket minted behind requireUser + its own strict Origin verification;
  // IM reverse WS uses its own reverse token. Both still refuse foreign browser origins in local mode.
  if (pathname === "/api/voice/ws" || pathname.startsWith("/api/im/reverse/")) {
    if (rawOrigin && !verifyDesktopLocalOrigin(headers, allowedOrigins)) {
      return Response.json(
        { error: "跨源 WebSocket 连接被本地安全策略拒绝。" },
        { status: 403 },
      );
    }
    return null;
  }

  // All browser session WS upgrades (/api/channels/events, /api/channels/ws, /api/computers/:botId/stream, etc.)
  if (!verifyDesktopLocalOrigin(headers, allowedOrigins)) {
    return Response.json(
      { error: "跨源 WebSocket 连接被本地安全策略拒绝。" },
      { status: 403 },
    );
  }
  if (!verifyDesktopLocalToken(headers, guard.token)) {
    return Response.json({ error: "本地会话未授权。" }, { status: 401 });
  }
  return null;
}

/**
 * Node.js 22+ HTTP + WebSocket runtime server adapter using `node:http`, `@hono/node-server`
 * (`getRequestListener`), and `ws` (`WebSocketServer({ noServer: true })`).
 *
 * Supports:
 * - Zero-timeout SSE streaming (`server.timeout(request, 0)` clears socket/request/response timers);
 * - All Hono `upgradeWebSocket` routes (`/api/channels/events`, `/api/devices/agent/ws`, `/api/im/reverse/:id`)
 *   and pre-Hono upgrades (`/api/voice/ws`, `/api/computers/:botId/stream`);
 * - Desktop-local Origin & session token enforcement on WebSocket upgrades.
 */
export function createNodeServeAdapter(
  adapterOptions: NodeHttpAdapterOptions = {},
): <TData>(
  options: RuntimeServeOptions<TData>,
) => Promise<RuntimeHttpServerHandle> {
  return async function nodeServe<TData>(
    options: RuntimeServeOptions<TData>,
  ): Promise<RuntimeHttpServerHandle> {
    let boundPort = options.port;

    const requestListener = getRequestListener(
      async (request, bindings) => {
        const incoming = (
          bindings as { incoming?: IncomingMessage } | undefined
        )?.incoming;
        const outgoing = (
          bindings as { outgoing?: ServerResponse } | undefined
        )?.outgoing;
        const serverShim: RuntimeServerContext = {
          ...(incoming?.socket?.remoteAddress
            ? { remoteAddress: incoming.socket.remoteAddress }
            : {}),
          timeout(_req, seconds) {
            const ms = seconds <= 0 ? 0 : Math.round(seconds * 1000);
            incoming?.setTimeout(ms);
            outgoing?.setTimeout(ms);
            incoming?.socket?.setTimeout(ms);
          },
          upgrade() {
            return false;
          },
        };
        const response = await options.fetch(request, serverShim);
        return response ?? new Response(null, { status: 426 });
      },
      { overrideGlobalObjects: false },
    );

    const httpServer = createServer(requestListener);
    // Node.js 18+ defaults requestTimeout to 300s, which terminates long-lived SSE streams.
    httpServer.requestTimeout = 0;
    httpServer.headersTimeout = 60_000;
    httpServer.keepAliveTimeout = 65_000;

    const activeSockets = new Set<Duplex>();
    httpServer.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.once("close", () => {
        activeSockets.delete(socket);
      });
    });

    const wss = new WebSocketServer({ noServer: true });
    const pingTimers = new Set<ReturnType<typeof setInterval>>();

    httpServer.on(
      "upgrade",
      async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        try {
          const fallbackHost = `${options.hostname}:${boundPort}`;
          const { request: webRequest, url } = toWebUpgradeRequest(
            req,
            fallbackHost,
          );

          if (adapterOptions.desktopLocalGuard) {
            const denied = checkDesktopLocalWsUpgrade(
              url,
              webRequest.headers,
              adapterOptions.desktopLocalGuard,
            );
            if (denied) {
              await writeUpgradeRejection(socket, denied);
              return;
            }
          }

          let captured: {
            data: TData;
            headers?: Record<string, string>;
          } | null = null;

          const upgradeShim: RuntimeServerContext = {
            ...((socket as { remoteAddress?: string }).remoteAddress
              ? {
                  remoteAddress: (socket as { remoteAddress?: string })
                    .remoteAddress,
                }
              : {}),
            timeout() {},
            upgrade(_req, upgradeOpts) {
              captured = {
                data: (upgradeOpts?.data ?? {}) as TData,
                ...(upgradeOpts?.headers
                  ? { headers: upgradeOpts.headers }
                  : {}),
              };
              return true;
            },
          };

          const response = await options.fetch(webRequest, upgradeShim);
          const accepted = captured as {
            data: TData;
            headers?: Record<string, string>;
          } | null;

          if (!accepted) {
            await writeUpgradeRejection(
              socket,
              response ??
                new Response("WebSocket upgrade rejected.", { status: 400 }),
            );
            return;
          }

          const extraHeaders = accepted.headers;
          const onHeaders = (responseHeaders: string[]) => {
            if (!extraHeaders) return;
            for (const [name, value] of Object.entries(extraHeaders)) {
              if (!value) continue;
              const lower = `${name.toLowerCase()}:`;
              const existingIndex = responseHeaders.findIndex((line) =>
                line.toLowerCase().startsWith(lower),
              );
              const line = `${name}: ${value}`;
              if (existingIndex >= 0) {
                responseHeaders[existingIndex] = line;
              } else {
                responseHeaders.push(line);
              }
            }
          };

          if (extraHeaders) {
            wss.on("headers", onHeaders);
          }
          try {
            wss.handleUpgrade(req, socket, head, (nodeWs) => {
              const adaptedWs: RuntimeWebSocket<TData> = {
                data: accepted.data,
                get readyState() {
                  return nodeWs.readyState;
                },
                get bufferedAmount() {
                  return nodeWs.bufferedAmount;
                },
                send(payload, compress) {
                  if (nodeWs.readyState !== WebSocket.OPEN) return;
                  if (compress !== undefined) {
                    nodeWs.send(payload, { compress });
                  } else {
                    nodeWs.send(payload);
                  }
                },
                close(code, reason) {
                  try {
                    if (
                      nodeWs.readyState === WebSocket.OPEN ||
                      nodeWs.readyState === WebSocket.CONNECTING
                    ) {
                      nodeWs.close(code, reason);
                    }
                  } catch {
                    // Ignore invalid close codes or already-closing sockets.
                  }
                },
                ping(data) {
                  try {
                    if (nodeWs.readyState === WebSocket.OPEN) {
                      nodeWs.ping(data);
                    }
                  } catch {
                    // Ignore ping errors on closing sockets.
                  }
                },
              };

              let pingTimer: ReturnType<typeof setInterval> | undefined;
              let lastActivityAt = Date.now();
              const idleTimeoutMs =
                typeof options.websocket.idleTimeout === "number" &&
                options.websocket.idleTimeout > 0
                  ? options.websocket.idleTimeout * 1000
                  : 0;
              if (options.websocket.sendPings && idleTimeoutMs > 0) {
                const intervalMs = Math.max(
                  10_000,
                  Math.floor(idleTimeoutMs / 3),
                );
                pingTimer = setInterval(() => {
                  if (nodeWs.readyState !== WebSocket.OPEN) return;
                  if (Date.now() - lastActivityAt > idleTimeoutMs) {
                    nodeWs.terminate();
                    return;
                  }
                  adaptedWs.ping?.();
                }, intervalMs);
                pingTimer.unref?.();
                pingTimers.add(pingTimer);
              }

              const clearPing = () => {
                if (!pingTimer) return;
                clearInterval(pingTimer);
                pingTimers.delete(pingTimer);
                pingTimer = undefined;
              };

              nodeWs.on("message", (raw, isBinary) => {
                lastActivityAt = Date.now();
                options.websocket.message(
                  adaptedWs,
                  normalizeWsPayload(raw, isBinary),
                );
              });
              nodeWs.on("pong", () => {
                lastActivityAt = Date.now();
                options.websocket.pong?.(adaptedWs);
              });
              nodeWs.on("close", (code, reasonBuf) => {
                clearPing();
                options.websocket.close(
                  adaptedWs,
                  code,
                  reasonBuf.toString("utf8"),
                );
              });
              nodeWs.on("error", () => {
                clearPing();
              });

              options.websocket.open(adaptedWs);
            });
          } finally {
            if (extraHeaders) {
              wss.off("headers", onHeaders);
            }
          }
        } catch {
          await writeUpgradeRejection(
            socket,
            new Response("Internal WebSocket upgrade error.", { status: 500 }),
          );
        }
      },
    );

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => {
        httpServer.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        const addr = httpServer.address() as AddressInfo | null;
        if (addr && typeof addr.port === "number") {
          boundPort = addr.port;
        }
        resolveListen();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(options.port, options.hostname);
    });

    let stopped = false;
    return {
      port: boundPort,
      async stop(): Promise<void> {
        if (stopped) return;
        stopped = true;
        for (const timer of pingTimers) {
          clearInterval(timer);
        }
        pingTimers.clear();
        for (const client of wss.clients) {
          try {
            client.close(1001, "shutdown");
          } catch {
            // Fall through to terminate below.
          }
          try {
            client.terminate();
          } catch {
            // Socket already closed.
          }
        }
        for (const sock of activeSockets) {
          try {
            sock.destroy();
          } catch {
            // Ignore already-destroyed sockets.
          }
        }
        activeSockets.clear();
        await Promise.race([
          new Promise<void>((resolveWss) => {
            wss.close(() => resolveWss());
          }),
          new Promise<void>((resolveTimeout) => {
            const t = setTimeout(resolveTimeout, 1_000);
            t.unref?.();
          }),
        ]);
        await Promise.race([
          new Promise<void>((resolveHttp) => {
            httpServer.close(() => resolveHttp());
            httpServer.closeAllConnections?.();
          }),
          new Promise<void>((resolveTimeout) => {
            const t = setTimeout(resolveTimeout, 1_000);
            t.unref?.();
          }),
        ]);
      },
    };
  };
}
