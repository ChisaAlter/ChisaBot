import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import {
  clearMaintenanceMarker,
  clearMaintenanceProbeCache,
  conversationAdmissionClosedAsync,
  readMaintenanceStatus,
} from "../src/conversations/maintenance";
import { createSseConnectionLimiter } from "../src/lib/sse";
import {
  createTurnConcurrencyLimiter,
} from "../src/rate-limit";

const environment = {
  NODE_ENV: "test",
  DATABASE_URL: "pglite://memory",
  CHISABOT_SINGLE_USER: "true",
  KEY_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"),
  AGENT_COMPUTER_URL: "http://127.0.0.1:4100",
};

function appWithOptions(options: Record<string, unknown>) {
  const config = loadConfig(environment);
  const args: Parameters<typeof createApp> = [config];
  args[createApp.length] = options;
  return createApp(...args);
}

describe("health readiness", () => {
  test("liveness is always 200 and readiness reflects database ping", async () => {
    let fail = false;
    const app = appWithOptions({
      pingDatabase: async () => {
        if (fail) throw new Error("db down");
      },
    });
    expect((await app.request("/health/live")).status).toBe(200);
    const ok = await app.request("/health");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      status: "ok",
      checks: { database: { ok: true } },
    });
    fail = true;
    const degraded = await app.request("/health");
    expect(degraded.status).toBe(503);
    expect(await degraded.json()).toMatchObject({
      status: "degraded",
      checks: { database: { ok: false } },
    });
  });
});

describe("observability", () => {
  test("requests carry a request id and metrics are admin-only Prometheus text", async () => {
    const app = appWithOptions({});
    const response = await app.request("/api/version", {
      headers: { "x-request-id": "req-12345678" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("req-12345678");
    const metrics = await app.request("/metrics");
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("content-type")).toContain("text/plain");
    const body = await metrics.text();
    expect(body).toContain("chisabot_http_requests_total");
    expect(body).toContain("chisabot_sse_connections_active");
  });

  test("global API rate limit returns 429 with Retry-After", async () => {
    const previous = process.env.CHISABOT_API_RATE_LIMIT_PER_MINUTE;
    process.env.CHISABOT_API_RATE_LIMIT_PER_MINUTE = "2";
    try {
      const app = appWithOptions({});
      expect((await app.request("/api/version")).status).toBe(200);
      expect((await app.request("/api/version")).status).toBe(200);
      const limited = await app.request("/api/version");
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBeTruthy();
      expect(await limited.json()).toMatchObject({ code: "rate_limited" });
    } finally {
      if (previous === undefined)
        delete process.env.CHISABOT_API_RATE_LIMIT_PER_MINUTE;
      else process.env.CHISABOT_API_RATE_LIMIT_PER_MINUTE = previous;
    }
  });
});

describe("concurrency and connection limits", () => {
  test("per-user turn limiter releases slots idempotently", () => {
    const limiter = createTurnConcurrencyLimiter({ maxPerUser: 2 });
    const first = limiter.tryAcquire("user-1");
    const second = limiter.tryAcquire("user-1");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(limiter.tryAcquire("user-1")).toBeNull();
    expect(limiter.tryAcquire("user-2")).not.toBeNull();
    first?.();
    first?.();
    expect(limiter.activeCount("user-1")).toBe(1);
    expect(limiter.tryAcquire("user-1")).not.toBeNull();
  });

  test("SSE limiter enforces per-principal and total caps", () => {
    const limiter = createSseConnectionLimiter({
      maxPerPrincipal: 1,
      maxTotal: 2,
    });
    const a = limiter.tryAcquire("ip:1");
    const b = limiter.tryAcquire("ip:2");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(limiter.tryAcquire("ip:1")).toBeNull();
    expect(limiter.tryAcquire("ip:3")).toBeNull();
    a?.();
    expect(limiter.tryAcquire("ip:3")).not.toBeNull();
  });
});

describe("maintenance marker recovery", () => {
  const roots: string[] = [];
  const originalRoot = process.env.CHISABOT_DSH_ROOT;
  afterEach(async () => {
    clearMaintenanceProbeCache();
    if (originalRoot === undefined) delete process.env.CHISABOT_DSH_ROOT;
    else process.env.CHISABOT_DSH_ROOT = originalRoot;
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  async function markerRoot() {
    const root = await mkdtemp(join(tmpdir(), "cb-maintenance-"));
    roots.push(root);
    process.env.CHISABOT_DSH_ROOT = root;
    clearMaintenanceProbeCache();
    return root;
  }

  test("fresh marker closes admission and stale marker auto-releases", async () => {
    const root = await markerRoot();
    const marker = join(root, ".maintenance");
    const now = Date.parse("2026-12-24T00:00:00Z");
    await writeFile(
      marker,
      JSON.stringify({
        job: "job-1",
        pid: 123,
        hostBootId: "boot-a",
        startedAt: new Date(now - 60_000).toISOString(),
      }),
    );
    await utimes(marker, new Date(now - 60_000), new Date(now - 60_000));
    expect(
      await conversationAdmissionClosedAsync({
        ttlMs: 0,
        now: () => now,
        bootId: "boot-a",
      }),
    ).toBe(true);

    await utimes(marker, new Date(now - 20 * 60_000), new Date(now - 20 * 60_000));
    const logs: string[] = [];
    expect(
      await conversationAdmissionClosedAsync({
        ttlMs: 0,
        now: () => now,
        bootId: "boot-a",
        log: (line) => logs.push(line),
      }),
    ).toBe(false);
    expect(logs.join("\n")).toContain("maintenance-stale-released");
    const status = await readMaintenanceStatus({ now: () => now, bootId: "boot-a" });
    expect(status.marker.exists).toBe(false);
  });

  test("marker from a previous boot is released immediately", async () => {
    const root = await markerRoot();
    const marker = join(root, ".maintenance");
    const now = Date.parse("2026-12-24T00:00:00Z");
    await writeFile(
      marker,
      JSON.stringify({
        job: "job-2",
        pid: 456,
        hostBootId: "boot-old",
        startedAt: new Date(now - 1000).toISOString(),
      }),
    );
    await utimes(marker, new Date(now - 1000), new Date(now - 1000));
    expect(
      await conversationAdmissionClosedAsync({
        ttlMs: 0,
        now: () => now,
        bootId: "boot-new",
      }),
    ).toBe(false);
    expect((await readMaintenanceStatus({ now: () => now, bootId: "boot-new" })).marker.exists).toBe(false);
  });

  test("admin clear removes the marker", async () => {
    const root = await markerRoot();
    const marker = join(root, ".maintenance");
    await writeFile(marker, "job-3");
    const result = await clearMaintenanceMarker();
    expect(result.removed).toBe(true);
    expect((await readMaintenanceStatus()).marker.exists).toBe(false);
  });
});
