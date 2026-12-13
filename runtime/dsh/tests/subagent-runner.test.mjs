import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSessionRunner } from "../src/subagent-runner.mjs";

describe("runtime/dsh subagent-runner createSessionRunner", () => {
  it("serializes concurrent work per sessionId without blocking distinct sessions", async () => {
    const runner = createSessionRunner({
      ctx: { sessions: { flush: async () => {} } },
      config: { ownerUserId: "u-1" },
      generation: "gen-1",
      router: { routes: new Map(), clearSession: () => {} },
      credentials: { deleteEphemeralKey: () => {} },
      disposableSessions: {},
      loopLimits: {},
      maxIdleSessions: 4,
      sessionIdleTtlMs: 60_000,
      invokeGateway: async () => {},
    });

    const trace = [];
    let releaseFirst;
    const gate = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = runner.serialized("sess-a", async () => {
      trace.push("a1-start");
      await gate;
      trace.push("a1-end");
      return "first";
    });
    const p2 = runner.serialized("sess-a", async () => {
      trace.push("a2-start");
      trace.push("a2-end");
      return "second";
    });
    const pOther = runner.serialized("sess-b", async () => {
      trace.push("b1");
      return "other";
    });

    // sess-b finishes even while sess-a is gated
    assert.equal(await pOther, "other");
    assert.deepEqual(trace, ["a1-start", "b1"]);

    releaseFirst();
    assert.deepEqual(await Promise.all([p1, p2]), ["first", "second"]);
    assert.deepEqual(trace, ["a1-start", "b1", "a1-end", "a2-start", "a2-end"]);
  });

  it("enforces eviction eligibility and executes evictSession cleanup in strict order", async () => {
    const order = [];
    const routes = new Map([["route-evict", { id: "route-evict" }]]);

    const runner = createSessionRunner({
      ctx: {
        sessions: {
          flush: async (session) => {
            order.push(`flush:${session.id}`);
          },
        },
      },
      config: { ownerUserId: "u-1" },
      generation: "gen-1",
      router: {
        routes,
        clearSession: (sid) => {
          order.push(`router.clearSession:${sid}`);
        },
      },
      credentials: {
        deleteEphemeralKey: (keyRef) => {
          order.push(`credentials.delete:${keyRef}`);
        },
      },
      disposableSessions: {},
      loopLimits: {},
      maxIdleSessions: 1,
      sessionIdleTtlMs: 1_000,
      invokeGateway: async () => {},
    });

    const makeState = (id, opts) => ({
      binding: { sessionId: id, runId: `run-${id}` },
      released: opts.released,
      waiting: opts.waiting ?? null,
      lastUsedAt: opts.lastUsedAt ?? 1,
      keyRef: opts.keyRef,
      routeId: opts.routeId,
      disposers: [
        async () => {
          order.push(`disposer1:${id}`);
        },
        async () => {
          order.push(`disposer2:${id}`);
        },
      ],
      routeFiber: {
        dispose: async () => {
          order.push(`routeFiber.dispose:${id}`);
        },
      },
      handle: {
        agent: {
          status: opts.status,
          session: { id },
        },
        dispose: async () => {
          order.push(`handle.dispose:${id}`);
        },
      },
    });

    // 1. Unreleased, waiting, or running sessions must NOT be evicted
    runner.sessions.set(
      "s-unreleased",
      makeState("s-unreleased", { released: false, status: "idle" }),
    );
    runner.sessions.set(
      "s-waiting",
      makeState("s-waiting", {
        released: true,
        waiting: { approvalId: "ap" },
        status: "idle",
      }),
    );
    runner.sessions.set(
      "s-running",
      makeState("s-running", { released: true, status: "running" }),
    );

    // 2. Released + idle + not waiting session past TTL MUST be evicted in exact order
    runner.sessions.set(
      "s-evict",
      makeState("s-evict", {
        released: true,
        status: "idle",
        keyRef: "eph-key-1",
        routeId: "route-evict",
        lastUsedAt: Date.now() - 10_000,
      }),
    );

    await runner.sweepSessions();

    assert.equal(runner.sessions.has("s-unreleased"), true);
    assert.equal(runner.sessions.has("s-waiting"), true);
    assert.equal(runner.sessions.has("s-running"), true);
    assert.equal(runner.sessions.has("s-evict"), false);
    assert.equal(routes.has("route-evict"), false);
    assert.equal(runner.getEvictedCount(), 1);

    assert.deepEqual(order, [
      "flush:s-evict",
      "disposer1:s-evict",
      "disposer2:s-evict",
      "credentials.delete:eph-key-1",
      "routeFiber.dispose:s-evict",
      "router.clearSession:s-evict",
      "handle.dispose:s-evict",
    ]);
  });
});
