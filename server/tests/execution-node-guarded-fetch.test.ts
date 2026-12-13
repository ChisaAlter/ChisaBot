import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  createExecutionNodeStore,
  type ExecutionNodeStorage,
  type StoredExecutionNodeRow,
} from "../src/admin/execution-node-store";
import {
  ComputerUnavailableError,
  createComputerTransport,
} from "../src/computer/client";
import {
  createDynamicExecutionNodeProvider,
  createSharedComputerProvider,
  ProviderError,
} from "../src/computer/provider";

function createMemoryStorage(): ExecutionNodeStorage {
  const rows = new Map<string, StoredExecutionNodeRow>();
  return {
    async ensure() {},
    async list() {
      return Array.from(rows.values());
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async upsert(row) {
      rows.set(row.id, { ...row });
    },
    async setActive(id) {
      for (const row of rows.values()) {
        row.isActive = id !== null && row.id === id;
      }
    },
    async delete(id) {
      return rows.delete(id);
    },
  };
}

describe("execution node & computer transport IP-pinned guardedFetch", () => {
  let sinkServer: ReturnType<typeof Bun.serve>;
  let redirectServer: ReturnType<typeof Bun.serve>;
  let targetServer: ReturnType<typeof Bun.serve>;
  let sinkHits = 0;

  beforeAll(() => {
    sinkServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        sinkHits += 1;
        return Response.json({ ok: true, leaked: true });
      },
    });

    redirectServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        return new Response(null, {
          status: 302,
          headers: {
            location: `http://127.0.0.1:${sinkServer.port}/redirected${url.pathname}`,
          },
        });
      },
    });

    targetServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") {
          return Response.json({ ok: true, ready: true, status: "ok" });
        }
        if (url.pathname === "/computers") {
          return Response.json({
            computers: [{ botId: "canary-bot", running: true, status: "running" }],
          });
        }
        if (url.pathname === "/run") {
          return Response.json({ runId: "run-pinned-1" });
        }
        if (url.pathname === "/ping") {
          return Response.json({ pong: true, host: req.headers.get("host") });
        }
        if (url.pathname === "/files/download") {
          const payload = new TextEncoder().encode("pinned-stream-payload");
          return new Response(payload, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(payload.byteLength),
            },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
  });

  afterAll(() => {
    sinkServer.stop(true);
    redirectServer.stop(true);
    targetServer.stop(true);
  });

  test("rejects 3xx redirects across probeEndpoint, provider, and computer transport with zero sink hits", async () => {
    sinkHits = 0;
    const redirectBase = `http://127.0.0.1:${redirectServer.port}`;
    const store = createExecutionNodeStore({
      storage: createMemoryStorage(),
      encryptionKey: randomBytes(32).toString("hex"),
    });

    const probeRes = await store.probeDraft({
      baseUrl: redirectBase,
      allowPrivateNetwork: true,
    });
    expect(probeRes.ok).toBe(false);
    expect(sinkHits).toBe(0);

    const dynamicProvider = createDynamicExecutionNodeProvider({
      resolveActiveNode: () => ({
        id: "node-redirect",
        name: "redirect-node",
        baseUrl: redirectBase,
        allowPrivateNetwork: true,
      }),
    });
    await expect(dynamicProvider.list()).rejects.toThrow(ProviderError);
    const status = await dynamicProvider.status("canary-bot");
    expect(status.state).toBe("unreachable");
    expect(sinkHits).toBe(0);

    const transport = createComputerTransport({
      allowPrivateHosts: true,
    });
    await expect(
      transport.call(redirectBase, "canary-bot", "/ping", { method: "GET" }),
    ).rejects.toThrow(ComputerUnavailableError);
    await expect(
      transport.download(redirectBase, "canary-bot", "/files/download"),
    ).rejects.toThrow(ComputerUnavailableError);
    expect(sinkHits).toBe(0);
  });

  test("pins socket connections directly to resolved DNS IP without a second OS lookup", async () => {
    let dnsLookups = 0;
    const resolveDns = async (hostname: string) => {
      dnsLookups += 1;
      if (hostname === "dns-pin-canary.invalid") {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      throw new Error(`unexpected hostname lookup: ${hostname}`);
    };
    const unresolvableBase = `http://dns-pin-canary.invalid:${targetServer.port}`;

    const store = createExecutionNodeStore({
      storage: createMemoryStorage(),
      encryptionKey: randomBytes(32).toString("hex"),
      resolveDns,
    });
    const probeRes = await store.probeDraft({
      baseUrl: unresolvableBase,
      allowPrivateNetwork: true,
    });
    expect(probeRes.ok).toBe(true);
    expect(probeRes.ready).toBe(true);
    expect(dnsLookups).toBe(1);

    const dynamicProvider = createDynamicExecutionNodeProvider({
      resolveActiveNode: () => ({
        id: "node-pin",
        name: "pin-node",
        baseUrl: unresolvableBase,
        allowPrivateNetwork: true,
      }),
      resolveDns,
    });
    const statusRes = await dynamicProvider.status("canary-bot");
    expect(statusRes.state).toBe("ready");

    const sharedProvider = createSharedComputerProvider({
      baseUrl: unresolvableBase,
      allowPrivate: true,
      resolveDns,
    });
    const listRes = await sharedProvider.list();
    expect(listRes).toHaveLength(1);
    expect(listRes[0]?.botId).toBe("canary-bot");

    const transport = createComputerTransport({
      allowPrivateHosts: true,
      resolveDns,
    });
    const ping = await transport.call<{ pong: boolean; host: string }>(
      unresolvableBase,
      "canary-bot",
      "/ping",
      { method: "GET" },
    );
    expect(ping.pong).toBe(true);
    expect(ping.host).toBe(`dns-pin-canary.invalid:${targetServer.port}`);

    const dl = await transport.download(
      unresolvableBase,
      "canary-bot",
      "/files/download",
    );
    const downloadedText = await new Response(dl.body).text();
    expect(downloadedText).toBe("pinned-stream-payload");
    expect(dl.bytes).toBe("pinned-stream-payload".length);
  });

  test("blocks cloud metadata IP even when allowPrivateNetwork / allowPrivateHosts is true, and blocks private IPs when false", async () => {
    const metadataResolver = async () => [
      { address: "169.254.169.254", family: 4 },
    ];
    const store = createExecutionNodeStore({
      storage: createMemoryStorage(),
      encryptionKey: randomBytes(32).toString("hex"),
      resolveDns: metadataResolver,
    });
    const probeMeta = await store.probeDraft({
      baseUrl: "http://metadata-canary.invalid:80",
      allowPrivateNetwork: true,
    });
    expect(probeMeta.ok).toBe(false);

    const transportMeta = createComputerTransport({
      allowPrivateHosts: true,
      resolveDns: metadataResolver,
    });
    await expect(
      transportMeta.call(
        "http://metadata-canary.invalid:80",
        "canary-bot",
        "/ping",
        { method: "GET" },
      ),
    ).rejects.toThrow(ComputerUnavailableError);

    const transportNoPrivate = createComputerTransport({
      allowPrivateHosts: false,
    });
    await expect(
      transportNoPrivate.call(
        `http://127.0.0.1:${targetServer.port}`,
        "canary-bot",
        "/ping",
        { method: "GET" },
      ),
    ).rejects.toThrow(ComputerUnavailableError);
  });
});
