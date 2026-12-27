import { afterEach, describe, expect, test } from "bun:test";
import { createPgliteDatabase } from "../src/db/client";
import {
  applyMcpHealthProbe,
  createMcpHealthStore,
  createMcpHealthSweep,
  initialMcpHealthState,
  isMcpHealthCheckDue,
  MCP_HEALTH_RECHECK_MS,
  MCP_HEALTH_RETRY_MS,
  type McpHealthProbeOutcome,
  type McpHealthState,
} from "../src/plugins/mcp-health";

const T0 = Date.parse("2026-12-24T00:00:00.000Z");

function timeoutFailure(
  at: number,
  error = "request timed out",
): McpHealthProbeOutcome {
  return { ok: false, at, error, timeout: true };
}

function nonTimeoutFailure(
  at: number,
  error = "HTTP 500",
): McpHealthProbeOutcome {
  return { ok: false, at, error, timeout: false };
}

describe("MCP health state machine", () => {
  test("initial state is due immediately and success schedules a 6h recheck", () => {
    const initial = initialMcpHealthState("srv-a");
    expect(isMcpHealthCheckDue(initial, T0)).toBe(true);

    const ok = applyMcpHealthProbe(initial, { ok: true, at: T0 });
    expect(ok.state.status).toBe("healthy");
    expect(ok.state.lastOkAt).toBe(new Date(T0).toISOString());
    expect(ok.state.nextCheckAt).toBe(
      new Date(T0 + MCP_HEALTH_RECHECK_MS).toISOString(),
    );
    expect(ok.shouldRemove).toBe(false);
    expect(ok.shouldAlert).toBe(false);
    expect(isMcpHealthCheckDue(ok.state, T0 + MCP_HEALTH_RECHECK_MS - 1)).toBe(
      false,
    );
    expect(isMcpHealthCheckDue(ok.state, T0 + MCP_HEALTH_RECHECK_MS)).toBe(
      true,
    );
  });

  test("failure retries after 30 minutes and 3 consecutive timeouts fail, remove, and alert once", () => {
    let state = initialMcpHealthState("srv-a");

    const first = applyMcpHealthProbe(state, timeoutFailure(T0));
    expect(first.state.status).toBe("degraded");
    expect(first.state.consecutiveTimeouts).toBe(1);
    expect(first.state.consecutiveFailures).toBe(1);
    expect(first.state.nextCheckAt).toBe(
      new Date(T0 + MCP_HEALTH_RETRY_MS).toISOString(),
    );
    expect(first.shouldRemove).toBe(false);
    expect(first.shouldAlert).toBe(false);
    state = first.state;

    const second = applyMcpHealthProbe(
      state,
      timeoutFailure(T0 + MCP_HEALTH_RETRY_MS),
    );
    expect(second.state.status).toBe("degraded");
    expect(second.state.consecutiveTimeouts).toBe(2);
    state = second.state;

    const third = applyMcpHealthProbe(
      state,
      timeoutFailure(T0 + 2 * MCP_HEALTH_RETRY_MS),
    );
    expect(third.state.status).toBe("failed");
    expect(third.state.consecutiveTimeouts).toBe(3);
    expect(third.state.nextCheckAt).toBeNull();
    expect(third.shouldRemove).toBe(true);
    expect(third.shouldAlert).toBe(true);
    expect(
      isMcpHealthCheckDue(third.state, T0 + 10 * MCP_HEALTH_RECHECK_MS),
    ).toBe(false);

    const handledState: McpHealthState = {
      ...third.state,
      removedAt: new Date(T0 + 2 * MCP_HEALTH_RETRY_MS).toISOString(),
      alertSentAt: new Date(T0 + 2 * MCP_HEALTH_RETRY_MS).toISOString(),
    };
    const fourth = applyMcpHealthProbe(
      handledState,
      timeoutFailure(T0 + 3 * MCP_HEALTH_RETRY_MS),
    );
    expect(fourth.state.status).toBe("failed");
    expect(fourth.shouldRemove).toBe(false);
    expect(fourth.shouldAlert).toBe(false);
  });

  test("non-timeout failures reset the consecutive timeout counter", () => {
    let state = initialMcpHealthState("srv-a");
    state = applyMcpHealthProbe(state, timeoutFailure(T0)).state;
    state = applyMcpHealthProbe(
      state,
      timeoutFailure(T0 + MCP_HEALTH_RETRY_MS),
    ).state;
    expect(state.consecutiveTimeouts).toBe(2);

    const nonTimeout = applyMcpHealthProbe(
      state,
      nonTimeoutFailure(T0 + 2 * MCP_HEALTH_RETRY_MS),
    );
    expect(nonTimeout.state.status).toBe("degraded");
    expect(nonTimeout.state.consecutiveTimeouts).toBe(0);
    expect(nonTimeout.state.consecutiveFailures).toBe(3);
    expect(nonTimeout.shouldRemove).toBe(false);

    const nextTimeout = applyMcpHealthProbe(
      nonTimeout.state,
      timeoutFailure(T0 + 3 * MCP_HEALTH_RETRY_MS),
    );
    expect(nextTimeout.state.status).toBe("degraded");
    expect(nextTimeout.state.consecutiveTimeouts).toBe(1);
    expect(nextTimeout.shouldRemove).toBe(false);
  });

  test("success after failures resets counters and clears alert state", () => {
    let state = initialMcpHealthState("srv-a");
    state = applyMcpHealthProbe(state, timeoutFailure(T0)).state;
    state = {
      ...state,
      alertSentAt: new Date(T0).toISOString(),
      removedAt: new Date(T0).toISOString(),
    };
    const recovered = applyMcpHealthProbe(state, {
      ok: true,
      at: T0 + MCP_HEALTH_RETRY_MS,
    });
    expect(recovered.state.status).toBe("healthy");
    expect(recovered.state.consecutiveFailures).toBe(0);
    expect(recovered.state.consecutiveTimeouts).toBe(0);
    expect(recovered.state.lastError).toBeNull();
    expect(recovered.state.alertSentAt).toBeNull();
    expect(recovered.state.removedAt).toBeNull();
    expect(recovered.state.nextCheckAt).toBe(
      new Date(T0 + MCP_HEALTH_RETRY_MS + MCP_HEALTH_RECHECK_MS).toISOString(),
    );
  });
});

describe("MCP health store and sweep", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  async function setup() {
    const handle = await createPgliteDatabase("pglite://memory");
    closers.push(handle.close);
    const store = createMcpHealthStore(handle.db);
    await store.ensure();
    return { store, rawSql: handle.db.$client };
  }

  test("store persists probe outcomes and marks removal/alert timestamps", async () => {
    const { store } = await setup();
    const initial = await store.get("srv-a");
    expect(initial.status).toBe("healthy");
    expect(initial.nextCheckAt).toBeNull();

    const ok = await store.recordProbe("srv-a", { ok: true, at: T0 });
    expect(ok.state.status).toBe("healthy");
    const loaded = await store.get("srv-a");
    expect(loaded.lastOkAt).toBe(new Date(T0).toISOString());
    expect(loaded.nextCheckAt).toBe(
      new Date(T0 + MCP_HEALTH_RECHECK_MS).toISOString(),
    );

    const failed = await store.recordProbe("srv-a", timeoutFailure(T0 + 1));
    expect(failed.state.status).toBe("degraded");
    const marked = await store.markRemoved("srv-a", T0 + 2);
    expect(marked.removedAt).toBe(new Date(T0 + 2).toISOString());
    const alerted = await store.markAlertSent("srv-a", T0 + 3);
    expect(alerted.alertSentAt).toBe(new Date(T0 + 3).toISOString());

    await store.delete("srv-a");
    expect((await store.get("srv-a")).lastOkAt).toBeNull();
  });

  test("sweep probes due servers, retries after 30m, and quarantines + alerts once after 3 timeouts", async () => {
    const { store } = await setup();
    let now = T0;
    const outcomes: Array<{ ok: boolean; error?: string }> = [
      { ok: true },
      { ok: false, error: "request timed out" },
      { ok: false, error: "request timed out" },
      { ok: false, error: "request timed out" },
    ];
    const probed: string[] = [];
    const quarantined: Array<{ serverId: string; by: string; reason: string }> =
      [];
    const alerts: Array<{ serverId: string; title: string; error: string }> =
      [];

    const sweep = createMcpHealthSweep({
      store,
      now: () => now,
      listServers: async () => [
        {
          id: "srv-a",
          title: "Docs MCP",
          provenance: "custom",
          lastError: null,
        },
      ],
      probeServer: async (serverId) => {
        probed.push(serverId);
        return outcomes.shift() ?? { ok: true };
      },
      quarantineServer: async (serverId, by, reason) => {
        quarantined.push({ serverId, by, reason });
      },
      alert: async (input) => {
        alerts.push({
          serverId: input.serverId,
          title: input.title,
          error: input.error,
        });
      },
    });

    const first = await sweep.runOnce();
    expect(first.checked).toEqual(["srv-a"]);
    expect(probed).toEqual(["srv-a"]);
    expect((await store.get("srv-a")).status).toBe("healthy");

    now = T0 + MCP_HEALTH_RECHECK_MS - 1;
    expect((await sweep.runOnce()).checked).toEqual([]);
    expect(probed).toHaveLength(1);

    now = T0 + MCP_HEALTH_RECHECK_MS;
    const second = await sweep.runOnce();
    expect(second.checked).toEqual(["srv-a"]);
    let state = await store.get("srv-a");
    expect(state.status).toBe("degraded");
    expect(state.consecutiveTimeouts).toBe(1);
    expect(state.nextCheckAt).toBe(
      new Date(now + MCP_HEALTH_RETRY_MS).toISOString(),
    );

    now += MCP_HEALTH_RETRY_MS - 1;
    expect((await sweep.runOnce()).checked).toEqual([]);
    now += 1;
    await sweep.runOnce();
    state = await store.get("srv-a");
    expect(state.status).toBe("degraded");
    expect(state.consecutiveTimeouts).toBe(2);
    expect(quarantined).toHaveLength(0);
    expect(alerts).toHaveLength(0);

    now += MCP_HEALTH_RETRY_MS;
    const third = await sweep.runOnce();
    expect(third.failed).toEqual(["srv-a"]);
    expect(third.quarantined).toEqual(["srv-a"]);
    expect(third.alerted).toEqual(["srv-a"]);
    state = await store.get("srv-a");
    expect(state.status).toBe("failed");
    expect(state.consecutiveTimeouts).toBe(3);
    expect(state.nextCheckAt).toBeNull();
    expect(state.removedAt).not.toBeNull();
    expect(state.alertSentAt).not.toBeNull();
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]?.by).toBe("mcp-health");
    expect(quarantined[0]?.reason).toContain("连续 3 次超时");
    expect(alerts).toEqual([
      { serverId: "srv-a", title: "Docs MCP", error: "request timed out" },
    ]);

    now += 10 * MCP_HEALTH_RECHECK_MS;
    const after = await sweep.runOnce();
    expect(after.checked).toEqual([]);
    expect(after.quarantined).toEqual([]);
    expect(after.alerted).toEqual([]);
    expect(probed).toHaveLength(4);
    expect(quarantined).toHaveLength(1);
    expect(alerts).toHaveLength(1);
  });

  test("sweep handles a pre-failed state pending quarantine/alert and skips device/composio servers", async () => {
    const { store } = await setup();
    const failedState: McpHealthState = {
      ...initialMcpHealthState("srv-failed"),
      status: "failed",
      consecutiveFailures: 3,
      consecutiveTimeouts: 3,
      lastError: "timed out",
      nextCheckAt: null,
    };
    await store.upsert(failedState);
    await store.upsert({
      ...initialMcpHealthState("srv-orphan"),
      status: "healthy",
    });

    const probed: string[] = [];
    const quarantined: string[] = [];
    const alerts: string[] = [];
    const sweep = createMcpHealthSweep({
      store,
      now: () => T0,
      listServers: async () => [
        {
          id: "srv-failed",
          title: "Failed MCP",
          provenance: "custom",
          lastError: "timed out",
        },
        {
          id: "srv-device",
          title: "Device MCP",
          provenance: "device",
          lastError: null,
        },
        {
          id: "srv-composio",
          title: "Composio App",
          provenance: "composio",
          lastError: null,
        },
      ],
      probeServer: async (serverId) => {
        probed.push(serverId);
        return { ok: true };
      },
      quarantineServer: async (serverId) => {
        quarantined.push(serverId);
      },
      alert: async (input) => {
        alerts.push(input.serverId);
      },
    });

    const report = await sweep.runOnce();
    expect(report.checked).toEqual([]);
    expect(report.quarantined).toEqual(["srv-failed"]);
    expect(report.alerted).toEqual(["srv-failed"]);
    expect(probed).toEqual([]);
    expect(quarantined).toEqual(["srv-failed"]);
    expect(alerts).toEqual(["srv-failed"]);
    expect((await store.get("srv-failed")).removedAt).not.toBeNull();
    expect((await store.get("srv-failed")).alertSentAt).not.toBeNull();
    expect((await store.get("srv-orphan")).lastOkAt).toBeNull();
    expect((await store.list()).map((state) => state.serverId)).toEqual([
      "srv-failed",
    ]);

    const again = await sweep.runOnce();
    expect(again.quarantined).toEqual([]);
    expect(again.alerted).toEqual([]);
  });

  test("a recovered server resumes 6h rechecks after a successful manual probe", async () => {
    const { store } = await setup();
    let now = T0;
    const sweep = createMcpHealthSweep({
      store,
      now: () => now,
      listServers: async () => [
        {
          id: "srv-a",
          title: "Docs MCP",
          provenance: "custom",
          lastError: null,
        },
      ],
      probeServer: async () => ({ ok: true }),
    });
    await sweep.runOnce();
    expect((await store.get("srv-a")).status).toBe("healthy");

    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    expect((await store.get("srv-a")).status).toBe("failed");

    const recovered = await store.recordProbe("srv-a", { ok: true, at: now });
    expect(recovered.state.status).toBe("healthy");
    expect(recovered.state.nextCheckAt).toBe(
      new Date(now + MCP_HEALTH_RECHECK_MS).toISOString(),
    );

    now += MCP_HEALTH_RECHECK_MS;
    const report = await sweep.runOnce();
    expect(report.checked).toEqual(["srv-a"]);
  });

  test("a failed server recovers when an admin refresh succeeds after the failure (OpenBot #35126/#33787 family)", async () => {
    const { store } = await setup();
    let now = T0;
    let toolsRefreshedAt: string | null = null;
    let lastError: string | null = "timed out";
    const probed: string[] = [];
    const sweep = createMcpHealthSweep({
      store,
      now: () => now,
      listServers: async () => [
        {
          id: "srv-a",
          title: "Docs MCP",
          provenance: "custom",
          lastError,
          toolsRefreshedAt,
        },
      ],
      probeServer: async (serverId) => {
        probed.push(serverId);
        return { ok: true };
      },
    });

    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    expect((await store.get("srv-a")).status).toBe("failed");

    // 管理员修好服务器、手动刷新成功之前的 sweep 仍然不碰它。
    now += 60_000;
    await sweep.runOnce();
    expect((await store.get("srv-a")).status).toBe("failed");
    expect(probed).toEqual([]);

    // 手动刷新成功：refreshTools 清空 lastError 并推进 toolsRefreshedAt。
    now += 60_000;
    lastError = null;
    toolsRefreshedAt = new Date(now).toISOString();
    await sweep.runOnce();

    const recovered = await store.get("srv-a");
    expect(recovered.status).toBe("healthy");
    expect(recovered.lastError).toBeNull();
    expect(recovered.nextCheckAt).toBe(
      new Date(now + MCP_HEALTH_RECHECK_MS).toISOString(),
    );
    // 恢复后回到 6 小时复查节奏。
    now += MCP_HEALTH_RECHECK_MS;
    const report = await sweep.runOnce();
    expect(report.checked).toEqual(["srv-a"]);
    expect(probed).toEqual(["srv-a"]);
  });

  test("a manual refresh that left an error behind does not fake a recovery", async () => {
    const { store } = await setup();
    const now = T0;
    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    expect((await store.get("srv-a")).status).toBe("failed");

    const sweep = createMcpHealthSweep({
      store,
      now: () => now + 60_000,
      listServers: async () => [
        {
          id: "srv-a",
          title: "Docs MCP",
          provenance: "custom",
          lastError: "still failing",
          toolsRefreshedAt: new Date(now + 60_000).toISOString(),
        },
      ],
      probeServer: async () => ({ ok: true }),
    });
    await sweep.runOnce();
    expect((await store.get("srv-a")).status).toBe("failed");
  });

  test("a refresh older than the last probe does not revive a degraded server", async () => {
    const { store } = await setup();
    const now = T0;
    await store.recordProbe("srv-a", timeoutFailure(now));
    await store.recordProbe("srv-a", timeoutFailure(now));
    const degraded = await store.get("srv-a");
    expect(degraded.status).toBe("degraded");

    const sweep = createMcpHealthSweep({
      store,
      now: () => now + 60_000,
      listServers: async () => [
        {
          id: "srv-a",
          title: "Docs MCP",
          provenance: "custom",
          lastError: null,
          toolsRefreshedAt: new Date(now - 10_000).toISOString(),
        },
      ],
      probeServer: async () => ({ ok: true }),
    });
    await sweep.runOnce();
    expect((await store.get("srv-a")).status).toBe("degraded");
  });
});
