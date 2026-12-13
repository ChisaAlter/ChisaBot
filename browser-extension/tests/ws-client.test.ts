import { afterEach, describe, expect, test } from "bun:test";
import type { CompanionStateReport } from "../../shared/browser-companion";
import {
  buildDeviceWsUrl,
  type CompanionCommandPayload,
  type CompanionWsClient,
  createCompanionWsClient,
  type WsCallPayload,
  type WsConnectionState,
  type WsLike,
} from "../src/background/ws-client";
import type {
  CompanionAuthRecord,
  PendingApprovalItem,
} from "../src/types/protocol";

class FakeWebSocket implements WsLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => {
      this.emit("close", { code: code ?? 1000, reason: reason ?? "" });
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  receive(payload: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

const SAMPLE_AUTH: CompanionAuthRecord = {
  serverUrl: "https://bot.example.com:8443",
  deviceToken: "cbd_test_token_1234567890",
  deviceId: "dev_ext_1",
  deviceName: "Chrome 浏览器伴侣",
  enrolledAt: "2026-12-13T00:00:00.000Z",
};

const SAMPLE_STATE: CompanionStateReport = {
  state: "controlling",
  tier: "cautious",
  allowRemoteDispatch: true,
  attached: true,
  attachedTabId: 10,
  activeTabId: 10,
  activeTabTitle: "Example",
  activeTabUrl: "https://example.com",
  tabGroupId: 1,
  tabCount: 1,
};

const activeClients: CompanionWsClient[] = [];

function trackClient(client: CompanionWsClient): CompanionWsClient {
  activeClients.push(client);
  return client;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (activeClients.length > 0) {
    activeClients.pop()?.stop();
  }
});

describe("buildDeviceWsUrl", () => {
  test("converts https to wss and http to ws while setting token query param", () => {
    expect(buildDeviceWsUrl("https://bot.example.com/app#hash", "cbd_abc")).toBe(
      "wss://bot.example.com/api/devices/agent/ws?token=cbd_abc",
    );
    expect(buildDeviceWsUrl("http://127.0.0.1:8787/foo?bar=1", "cbd_local")).toBe(
      "ws://127.0.0.1:8787/api/devices/agent/ws?token=cbd_local",
    );
  });
});

describe("createCompanionWsClient", () => {
  test("handshakes hello/welcome, answers ping, routes companion_command & approvals, and executes allowed calls", async () => {
    const sockets: FakeWebSocket[] = [];
    const states: Array<{ state: WsConnectionState; error: string | null }> = [];
    const commands: CompanionCommandPayload[] = [];
    const approvals: PendingApprovalItem[] = [];
    const closedApprovals: Array<{ id: string; decision: string }> = [];
    const remoteConfigs: Array<Record<string, unknown>> = [];

    const client = trackClient(
      createCompanionWsClient({
        getAuth: () => SAMPLE_AUTH,
        getClientVersion: () => "0.1.222",
        getCompanionState: () => SAMPLE_STATE,
        onCall: async (call) => ({ echoed: call.operation, args: call.args }),
        onCompanionCommand: (cmd) => commands.push(cmd),
        onApprovalRequest: (item) => approvals.push(item),
        onApprovalClosed: (id, decision) => closedApprovals.push({ id, decision }),
        onRemoteConfig: (device) => remoteConfigs.push(device),
        onStateChange: (state, error) => states.push({ state, error }),
        createWebSocket: (url, opts) => {
          const ws = new FakeWebSocket(url, opts.headers);
          sockets.push(ws);
          return ws;
        },
        heartbeatMs: 0,
        silenceMs: 0,
      }),
    );

    client.start();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0];
    if (!ws) throw new Error("expected first socket");
    expect(ws.headers["X-Device-Token"]).toBe(SAMPLE_AUTH.deviceToken);
    expect(ws.url).toBe(
      "wss://bot.example.com:8443/api/devices/agent/ws?token=cbd_test_token_1234567890",
    );

    ws.open();
    expect(ws.sent[0]?.type).toBe("hello");
    expect(ws.sent[0]?.clientVersion).toBe("0.1.222");

    ws.receive({ type: "welcome", device: { permissionTier: "standard" } });
    expect(client.getState().state).toBe("online");
    expect(remoteConfigs).toHaveLength(1);
    expect(ws.sent.some((msg) => msg.type === "companion_state")).toBe(true);

    ws.receive({ type: "ping" });
    expect(ws.sent.at(-1)).toEqual({ type: "pong" });

    ws.receive({
      type: "companion_command",
      command: "focus_tab",
      tabId: 42,
      reason: "user_request",
    });
    ws.receive({ type: "companion_command", command: "unknown_cmd" });
    expect(commands).toEqual([
      { command: "focus_tab", tabId: 42, reason: "user_request" },
    ]);

    ws.receive({
      type: "approval_request",
      id: "apr_1",
      operation: "browser_click",
      summary: "点击提交按钮",
      botName: "Chisa",
      remainingMs: 30_000,
    });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.id).toBe("apr_1");
    expect(client.sendApprovalDecision("apr_1", "approve")).toBe(true);
    expect(ws.sent.at(-1)).toEqual({
      type: "approval",
      id: "apr_1",
      decision: "approve",
    });

    ws.receive({ type: "approval_closed", id: "apr_1", decision: "approved" });
    expect(closedApprovals).toEqual([{ id: "apr_1", decision: "approved" }]);

    ws.receive({
      type: "call",
      id: "call_ok",
      operation: "browser_read_page",
      args: { mode: "text" },
    });
    await waitMs(10);
    expect(ws.sent.at(-1)).toEqual({
      type: "result",
      id: "call_ok",
      ok: true,
      result: { echoed: "browser_read_page", args: { mode: "text" } },
    });
    expect(states.some((entry) => entry.state === "online")).toBe(true);
  });

  test("blocks local risk deny and unapproved ask calls with local_audit while allowing _approved ask calls", async () => {
    const sockets: FakeWebSocket[] = [];
    const executed: string[] = [];

    const client = trackClient(
      createCompanionWsClient({
        getAuth: () => SAMPLE_AUTH,
        getClientVersion: () => "0.1.222",
        getCompanionState: () => SAMPLE_STATE,
        evaluateLocalRisk: (call: WsCallPayload) => {
          if (call.operation === "browser_navigate") {
            return {
              decision: "deny",
              category: "blocked_origin",
              locked: true,
              reason: "黑名单站点禁止访问",
            };
          }
          return {
            decision: "ask",
            category: "purchase",
            locked: false,
            reason: "付款动作需确认",
          };
        },
        onCall: async (call) => {
          executed.push(call.id);
          return { ok: true };
        },
        createWebSocket: (url, opts) => {
          const ws = new FakeWebSocket(url, opts.headers);
          sockets.push(ws);
          return ws;
        },
        heartbeatMs: 0,
        silenceMs: 0,
      }),
    );

    client.start();
    const ws = sockets[0];
    if (!ws) throw new Error("expected first socket");
    ws.open();

    // 1. Local deny
    ws.receive({
      type: "call",
      id: "call_deny",
      operation: "browser_navigate",
      args: { url: "https://bank.example.com" },
    });
    // 2. Unapproved ask
    ws.receive({
      type: "call",
      id: "call_ask_blocked",
      operation: "browser_click",
      args: { ref: "e1" },
    });
    // 3. Server-approved ask
    ws.receive({
      type: "call",
      id: "call_ask_ok",
      operation: "browser_click",
      args: { ref: "e1", _approved: true },
    });

    await waitMs(15);

    expect(executed).toEqual(["call_ask_ok"]);
    expect(ws.sent).toContainEqual({
      type: "result",
      id: "call_deny",
      ok: false,
      error: "黑名单站点禁止访问",
    });
    expect(ws.sent).toContainEqual({
      type: "local_audit",
      action: "browser_navigate",
      outcome: "denied",
      summary: "黑名单站点禁止访问",
    });
    expect(ws.sent).toContainEqual({
      type: "result",
      id: "call_ask_blocked",
      ok: false,
      error: "付款动作需确认",
    });
    expect(ws.sent).toContainEqual({
      type: "local_audit",
      action: "browser_click",
      outcome: "blocked_unapproved",
      summary: "付款动作需确认",
    });
    expect(ws.sent).toContainEqual({
      type: "result",
      id: "call_ask_ok",
      ok: true,
      result: { ok: true },
    });
  });

  test("aborts in-flight call on cancel message without sending result", async () => {
    const sockets: FakeWebSocket[] = [];
    let aborted = false;

    const client = trackClient(
      createCompanionWsClient({
        getAuth: () => SAMPLE_AUTH,
        getClientVersion: () => "0.1.222",
        getCompanionState: () => SAMPLE_STATE,
        onCall: (_call, signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              resolve({ cancelled: true });
            });
          }),
        createWebSocket: (url, opts) => {
          const ws = new FakeWebSocket(url, opts.headers);
          sockets.push(ws);
          return ws;
        },
        heartbeatMs: 0,
        silenceMs: 0,
      }),
    );

    client.start();
    const ws = sockets[0];
    if (!ws) throw new Error("expected first socket");
    ws.open();
    ws.receive({
      type: "call",
      id: "call_cancel_1",
      operation: "browser_wait",
      args: {},
    });
    await waitMs(5);
    ws.receive({ type: "cancel", id: "call_cancel_1" });
    await waitMs(10);

    expect(aborted).toBe(true);
    expect(ws.sent.some((msg) => msg.id === "call_cancel_1")).toBe(false);
  });

  test("armWatchdog closes silent socket with 4000 and scheduleReconnect reconnects with backoff", async () => {
    const sockets: FakeWebSocket[] = [];

    const client = trackClient(
      createCompanionWsClient({
        getAuth: () => SAMPLE_AUTH,
        getClientVersion: () => "0.1.222",
        getCompanionState: () => SAMPLE_STATE,
        onCall: async () => ({}),
        createWebSocket: (url, opts) => {
          const ws = new FakeWebSocket(url, opts.headers);
          sockets.push(ws);
          return ws;
        },
        heartbeatMs: 0,
        silenceMs: 25,
        backoffBaseMs: 20,
      }),
    );

    client.start();
    expect(sockets).toHaveLength(1);
    sockets[0]?.open();

    // Wait for silence watchdog (25ms) -> close 4000 -> reconnect backoff (~20-23ms)
    await waitMs(80);
    expect(sockets[0]?.closeCalls[0]).toEqual({
      code: 4000,
      reason: "silence_timeout",
    });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("revoked message permanently shuts down with close 4401, cancels running calls, and does not reconnect", async () => {
    const sockets: FakeWebSocket[] = [];
    let revokedCount = 0;
    let callAborted = false;

    const client = trackClient(
      createCompanionWsClient({
        getAuth: () => SAMPLE_AUTH,
        getClientVersion: () => "0.1.222",
        getCompanionState: () => SAMPLE_STATE,
        onCall: (_call, signal) =>
          new Promise(() => {
            signal.addEventListener("abort", () => {
              callAborted = true;
            });
          }),
        onRevoked: () => {
          revokedCount += 1;
        },
        createWebSocket: (url, opts) => {
          const ws = new FakeWebSocket(url, opts.headers);
          sockets.push(ws);
          return ws;
        },
        heartbeatMs: 0,
        silenceMs: 0,
        backoffBaseMs: 15,
      }),
    );

    client.start();
    const ws = sockets[0];
    if (!ws) throw new Error("expected first socket");
    ws.open();
    ws.receive({
      type: "call",
      id: "call_revoked",
      operation: "browser_wait",
      args: {},
    });
    await waitMs(5);

    ws.receive({ type: "revoked" });
    await waitMs(40);

    expect(callAborted).toBe(true);
    expect(revokedCount).toBe(1);
    expect(client.getState().state).toBe("revoked");
    expect(ws.closeCalls[0]).toEqual({ code: 4401, reason: "revoked" });
    expect(sockets).toHaveLength(1);
  });
});
