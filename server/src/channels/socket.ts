import type { Context, MiddlewareHandler } from "hono";
import {
  createWSMessageEvent,
  defineWebSocketHelper,
  type UpgradeWebSocket,
  WSContext,
  type WSEvents,
  type WSMessageReceive,
  type WSReadyState,
} from "hono/ws";

export type ChannelSocketData = {
  events: WSEvents<unknown>;
  url: URL;
  protocol: string;
};

export type RawChannelWebSocket = {
  readonly data: ChannelSocketData;
  readonly readyState: WSReadyState;
  send(data: string | ArrayBuffer | Uint8Array, compress?: boolean): unknown;
  close(code?: number, reason?: string): void;
};

export type ChannelWebSocketHandler = {
  open(ws: RawChannelWebSocket): void;
  message(
    ws: RawChannelWebSocket,
    message: string | Uint8Array | ArrayBuffer,
  ): void;
  close(ws: RawChannelWebSocket, code: number, reason: string): void;
  error?(ws: RawChannelWebSocket, error: unknown): void;
};

type UpgradeCapableServer = {
  upgrade(
    request: Request,
    options: { data: ChannelSocketData; headers?: Record<string, string> },
  ): boolean;
};

function getUpgradeServer(c: Context): UpgradeCapableServer | undefined {
  const env = c.env as
    | { server?: UpgradeCapableServer }
    | UpgradeCapableServer
    | undefined;
  if (!env || typeof env !== "object") return undefined;
  if (
    "server" in env &&
    env.server &&
    typeof env.server.upgrade === "function"
  ) {
    return env.server;
  }
  if ("upgrade" in env && typeof env.upgrade === "function") {
    return env;
  }
  return undefined;
}

function createWSContext(ws: RawChannelWebSocket): WSContext<unknown> {
  return new WSContext({
    send: (source, options) => {
      ws.send(source, options?.compress);
    },
    raw: ws,
    readyState: ws.readyState,
    url: ws.data.url,
    protocol: ws.data.protocol,
    close(code, reason) {
      ws.close(code, reason);
    },
  });
}

function createCloseEvent(code: number, reason: string): CloseEvent {
  if (typeof CloseEvent === "function") {
    return new CloseEvent("close", { code, reason });
  }
  return Object.assign(new Event("close"), {
    code,
    reason,
    wasClean: code === 1000,
  }) as unknown as CloseEvent;
}

function toMessageReceive(
  message: string | Uint8Array | ArrayBuffer,
): WSMessageReceive {
  if (typeof message === "string") return message;
  if (message instanceof ArrayBuffer) return message;
  if (
    message.byteOffset === 0 &&
    message.byteLength === message.buffer.byteLength
  ) {
    return message.buffer;
  }
  return message.buffer.slice(
    message.byteOffset,
    message.byteOffset + message.byteLength,
  );
}

const defaultUpgradeHelper: UpgradeWebSocket<unknown> = defineWebSocketHelper(
  (c, events) => {
    const server = getUpgradeServer(c);
    if (!server) {
      throw new TypeError("env has to include the 2nd argument of fetch.");
    }
    const protocol =
      c.req.header("sec-websocket-protocol")?.split(",")[0]?.trim() ?? "";
    if (
      server.upgrade(c.req.raw, {
        data: {
          events,
          url: new URL(c.req.url),
          protocol,
        },
        ...(protocol
          ? { headers: { "sec-websocket-protocol": protocol } }
          : {}),
      })
    ) {
      return new Response(null);
    }
  },
);

const defaultWebsocketHandler: ChannelWebSocketHandler = {
  open(ws) {
    ws.data.events.onOpen?.(new Event("open"), createWSContext(ws));
  },
  message(ws, message) {
    ws.data.events.onMessage?.(
      createWSMessageEvent(toMessageReceive(message)),
      createWSContext(ws),
    );
  },
  close(ws, code, reason) {
    ws.data.events.onClose?.(
      createCloseEvent(code, reason),
      createWSContext(ws),
    );
  },
  error(ws, error) {
    const event = new Event("error");
    Object.defineProperty(event, "error", { value: error, enumerable: false });
    ws.data.events.onError?.(event, createWSContext(ws));
  },
};

export type WebSocketAdapter = {
  upgradeWebSocket: UpgradeWebSocket<unknown>;
  websocket: ChannelWebSocketHandler;
};

let activeAdapter: WebSocketAdapter = {
  upgradeWebSocket: defaultUpgradeHelper,
  websocket: defaultWebsocketHandler,
};

/**
 * Replaces the process-wide WebSocket upgrade adapter (defaults to the runtime-agnostic
 * `server.upgrade()` adapter compatible with both Bun's `Bun.serve` and Node's `node-http.ts`).
 */
export function configureWebSocketAdapter(adapter: WebSocketAdapter): void {
  activeAdapter = adapter;
}

/** Resets the WebSocket adapter back to the built-in default (primarily for tests). */
export function resetWebSocketAdapter(): void {
  activeAdapter = {
    upgradeWebSocket: defaultUpgradeHelper,
    websocket: defaultWebsocketHandler,
  };
}

/**
 * The one WebSocket upgrade middleware for the process.
 * Delegates dynamically to `activeAdapter` so routes mounted before or after runtime initialization
 * share the active host's WebSocket upgrade mechanism.
 */
export const upgradeWebSocket: UpgradeWebSocket<unknown> = ((
  createEventsOrContext:
    | ((c: Context) => WSEvents<unknown> | Promise<WSEvents<unknown>>)
    | Context,
  eventsOrOptions?: unknown,
  options?: unknown,
) => {
  if (typeof createEventsOrContext === "function") {
    const createEvents = createEventsOrContext;
    const handler: MiddlewareHandler = async (c, next) => {
      const delegated = activeAdapter.upgradeWebSocket(
        createEvents,
        eventsOrOptions,
      );
      return delegated(c, next);
    };
    return handler;
  }
  return activeAdapter.upgradeWebSocket(
    createEventsOrContext,
    eventsOrOptions as WSEvents<unknown>,
    options,
  );
}) as UpgradeWebSocket<unknown>;

export const websocket: ChannelWebSocketHandler = {
  open(ws) {
    activeAdapter.websocket.open(ws);
  },
  message(ws, message) {
    activeAdapter.websocket.message(ws, message);
  },
  close(ws, code, reason) {
    activeAdapter.websocket.close(ws, code, reason);
  },
  error(ws, error) {
    activeAdapter.websocket.error?.(ws, error);
  },
};
