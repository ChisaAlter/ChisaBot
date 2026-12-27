"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { createNodeAgent } = require("../src/agent/core");

function makeFakeWebSocketClass(instances) {
  return class FakeNodeWebSocket extends EventEmitter {
    constructor(url, opts) {
      super();
      this.url = url;
      this.opts = opts;
      this.readyState = 0;
      this.sent = [];
      this.terminated = false;
      this.closed = false;
      instances.push(this);
    }

    send(data) {
      this.sent.push(JSON.parse(data));
    }

    open() {
      this.readyState = 1;
      this.emit("open");
    }

    receive(msg) {
      this.emit("message", JSON.stringify(msg));
    }

    terminate() {
      this.terminated = true;
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.emit("close", 1006, Buffer.from("")));
    }

    close(code = 1000, reason = "") {
      this.closed = true;
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.emit("close", code, Buffer.from(reason)));
    }

    rejectHttp(statusCode, body) {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      this.emit("unexpected-response", {}, res);
      queueMicrotask(() => {
        if (body) res.emit("data", body);
        res.emit("end");
      });
    }
  };
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs = 600) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitMs(10);
  }
}

describe("createNodeAgent", () => {
  it("terminates silent connections via armWatchdog and reconnects with exponential backoff", async () => {
    const sockets = [];
    const reconnectEvents = [];
    const FakeWs = makeFakeWebSocketClass(sockets);

    const agent = createNodeAgent({
      serverUrl: "https://bot.example.com",
      getToken: () => "cbd_valid_token",
      ops: { run: async () => ({}), platform: "win32" },
      WebSocket: FakeWs,
      silenceMs: 30,
      backoffBaseMs: 25,
      unrefTimers: true,
    });
    agent.events.on("reconnect", (ev) => reconnectEvents.push(ev));

    try {
      agent.start();
      await waitUntil(() => sockets.length >= 1);
      assert.equal(sockets.length, 1);
      sockets[0].open();
      assert.equal(sockets[0].sent[0].type, "hello");

      // Watchdog terminates after ~30ms silence -> triggers backoff reconnect (~17-33ms)
      await waitUntil(() => sockets.length >= 2);
      assert.equal(sockets[0].terminated, true);
      assert.ok(sockets.length >= 2);
      assert.equal(reconnectEvents[0].attempt, 1);

      // Force second close to verify backoff attempt increments
      sockets[1].close(1006, "");
      await waitUntil(() => reconnectEvents.some((e) => e.attempt >= 2));
      assert.ok(reconnectEvents.some((e) => e.attempt >= 2));
    } finally {
      agent.stop();
    }
  });

  it("performs quiet invalid-token 401 retries without emitting revoked, but halts on explicit revoked:true", async () => {
    const sockets = [];
    const states = [];
    const reconnects = [];
    let revokedEmitted = 0;
    const FakeWs = makeFakeWebSocketClass(sockets);

    const agent = createNodeAgent({
      serverUrl: "https://bot.example.com",
      getToken: () => "cbd_stale_token",
      ops: {
        run: async () => ({}),
        platform: "win32",
        stopAll: () => {},
      },
      WebSocket: FakeWs,
      silenceMs: 0,
      invalidTokenRetryMs: 30,
      unrefTimers: true,
    });
    agent.events.on("state", (ev) => states.push(ev));
    agent.events.on("reconnect", (ev) => reconnects.push(ev));
    agent.events.on("revoked", () => {
      revokedEmitted += 1;
    });

    try {
      agent.start();
      await waitMs(5);
      assert.equal(sockets.length, 1);

      // 401 without revoked:true -> enters revoked UI state, schedules quiet retry, does NOT emit revoked event
      sockets[0].rejectHttp(401, JSON.stringify({ error: "invalid token" }));
      await waitMs(10);
      assert.equal(agent.state, "revoked");
      assert.equal(revokedEmitted, 0);
      assert.equal(reconnects[0].invalidToken, true);

      // Wait for quiet retry socket #2
      await waitMs(45);
      assert.equal(sockets.length, 2);
      // Quiet retry must not flicker state back to "connecting"
      assert.equal(
        states.filter((s) => s.state === "connecting").length,
        1,
      );

      // Explicit revoked:true -> permanently stops and emits revoked event
      sockets[1].rejectHttp(401, JSON.stringify({ revoked: true }));
      await waitMs(45);
      assert.equal(revokedEmitted, 1);
      assert.equal(sockets.length, 2);
    } finally {
      agent.stop();
    }
  });

  it("syncFullAccess prompts local acceptance and cleans up operations on expiry", async () => {
    const sockets = [];
    const fullAccessEvents = [];
    const stopReasons = [];
    const FakeWs = makeFakeWebSocketClass(sockets);

    const agent = createNodeAgent({
      serverUrl: "https://bot.example.com",
      getToken: () => "cbd_full_token",
      ops: {
        run: async () => ({}),
        platform: "win32",
        stopAll: (reason) => stopReasons.push(reason),
      },
      acceptFullAccess: async () => true,
      WebSocket: FakeWs,
      silenceMs: 0,
      unrefTimers: true,
    });
    agent.events.on("full_access", (ev) => fullAccessEvents.push(ev));

    try {
      agent.start();
      await waitMs(5);
      sockets[0].open();
      sockets[0].receive({
        type: "welcome",
        device: {
          id: "dev_1",
          fullAccess: true,
          fullAccessUntil: "2026-12-13T18:00:00.000Z",
          fullAccessRemainingMs: 45,
          capabilities: {},
        },
      });

      await waitMs(15);
      assert.equal(agent.fullAccess, true);
      assert.ok(
        sockets[0].sent.some(
          (m) => m.type === "local_audit" && m.action === "full_access_accepted",
        ),
      );
      assert.deepEqual(fullAccessEvents[0], { on: true });

      // Wait for expiry timer (45ms) -> disables fullAccess and stops background operations
      await waitMs(50);
      assert.equal(agent.fullAccess, false);
      assert.ok(stopReasons.includes("full_access_expired"));
      assert.ok(
        fullAccessEvents.some((e) => e.on === false && e.expired === true),
      );
    } finally {
      agent.stop();
    }
  });
  it("announces a PC local approval wait so the server does not count it against the call timeout", async () => {
    const sockets = [];
    const FakeWs = makeFakeWebSocketClass(sockets);
    const seen = [];
    const approveRequests = [];
    const agent = createNodeAgent({
      serverUrl: "https://bot.example.com",
      getToken: () => "cbd_approval_token",
      ops: {
        run: async () => ({ ok: true }),
        platform: "win32",
        features: ["shell"],
      },
      local: () => ({ paused: false, forceLocalApproval: true }),
      approve: async (req) => {
        approveRequests.push(req);
        seen.push(sockets[0].sent.map((m) => m.type));
        return "approve";
      },
      WebSocket: FakeWs,
      silenceMs: 0,
      unrefTimers: true,
    });

    try {
      agent.start();
      await waitMs(5);
      sockets[0].open();
      sockets[0].receive({
        type: "welcome",
        device: {
          id: "dev_approval",
          capabilities: { shell: "allow" },
          paused: false,
        },
      });
      sockets[0].receive({
        type: "call",
        id: "call-1",
        operation: "shell",
        args: { command: "echo hi" },
        botName: "ChisaBot",
        timeoutMs: 30_000,
      });
      await waitUntil(() =>
        sockets[0].sent.some(
          (m) => m.type === "result" && m.id === "call-1",
        ),
      );
      const types = sockets[0].sent
        .filter((m) => m.id === "call-1")
        .map((m) => m.type);
      assert.deepEqual(types, [
        "local_approval_pending",
        "local_approval_done",
        "result",
      ]);
      assert.ok(seen[0].includes("local_approval_pending"));
      assert.equal(approveRequests[0]?.remainingMs, 120_000);
    } finally {
      agent.stop();
    }
  });
});


