import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_HARNESS_FLAGS,
  type HarnessFlags,
} from "../../shared/admin-workbench";
import { defaultCapabilities } from "../../shared/devices";
import type { AuditEventInput, AuditStore } from "../src/audit";
import {
  createDesktopBrowserBridge,
  DesktopBrowserBridgeError,
} from "../src/computer/desktop-browser-bridge";
import {
  ActionRefusedError,
  createComputerGateway,
  StaleSnapshotError,
} from "../src/computer/gateway";
import type { ComputerProvider } from "../src/computer/provider";
import type { SnapshotStore, StoredSnapshot } from "../src/computer/snapshot-store";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";

function createMemoryAuditStore() {
  const events: AuditEventInput[] = [];
  const store: AuditStore = {
    async insert(input) {
      events.push(input);
    },
  };
  return { store, events };
}

function createMemorySnapshotStore() {
  const map = new Map<string, StoredSnapshot>();
  const store: SnapshotStore = {
    async load(botId) {
      return map.get(botId);
    },
    async save(botId, snapshot) {
      map.set(botId, snapshot);
    },
    async clear(botId) {
      map.delete(botId);
    },
  };
  return { store, map };
}

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev-bridge-1",
    ownerUserId: "user-1",
    name: "Desktop Chrome",
    platform: "darwin",
    osVersion: "15.0",
    hostname: "macbook",
    arch: "arm64",
    clientVersion: "1.0.0",
    capabilities: defaultCapabilities(),
    allowedRoots: [],
    paused: false,
    revoked: false,
    lastSeenAt: new Date().toISOString(),
    lastIp: "127.0.0.1",
    createdAt: new Date(0).toISOString(),
    botIds: [],
    lastUsedBy: null,
    tokenHash: "tok",
    ...overrides,
  };
}

describe("computer/gateway", () => {
  test("persists snapshots, enforces StaleSnapshotError on generation/session drift, audits before acting, and handles approvalGate replay", async () => {
    const { store: auditStore, events: auditEvents } = createMemoryAuditStore();
    const { store: snapshots } = createMemorySnapshotStore();
    let currentSession = "session-1";
    const callOrder: string[] = [];
    let fetchCalls = 0;

    const provider: ComputerProvider = {
      name: "stub",
      isolation: "shared",
      async locate() {
        return "http://computer.local:8080";
      },
      async status(botId) {
        return {
          botId,
          state: "ready",
        };
      },
      async stop() {
        return { wasRunning: false };
      },
      async reset() {
        return { cleared: true };
      },
      async list() {
        return [];
      },
      async sessionOf() {
        return currentSession;
      },
    };

    const recordedAuditStore: AuditStore = {
      async insert(input) {
        callOrder.push(`audit:${input.eventType}`);
        await auditStore.insert(input);
      },
    };

    const fetchImpl = (async (input: string | URL | Request) => {
      fetchCalls += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      callOrder.push(`fetch:${new URL(url).pathname}`);
      if (url.endsWith("/snapshot")) {
        return Response.json({
          snapshotId: 1,
          url: "https://app.example.com/form",
          title: "Form",
          elements: [
            { ref: "e1", role: "button", name: "Continue" },
            { ref: "e2", role: "button", name: "Delete Account" },
          ],
        });
      }
      if (url.endsWith("/click")) {
        return Response.json({
          clicked: "e1",
          url: "https://app.example.com/done",
          title: "Done",
        });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    let completedPayload: unknown;
    let replayNext = false;

    const gateway = createComputerGateway({
      provider,
      auditStore: recordedAuditStore,
      snapshots,
      fetchImpl,
      policy: () => ({
        mode: "enforce",
        deny: ['contains(element.name, "Delete")'],
        allow: ["true"],
      }),
      approvalGate: async () => {
        if (replayNext) {
          return {
            replay: {
              clicked: "e1",
              url: "https://app.example.com/replayed",
              title: "Replayed",
            },
            complete: async () => {},
          };
        }
        return {
          complete: async (result) => {
            completedPayload = result;
          },
        };
      },
    });

    // 1. Snapshot persists ref map with session-1 and wraps untrusted content notice
    const snap = await gateway.snapshot("bot-1");
    expect(snap.snapshotId).toBe(1);
    expect((snap as { untrusted?: string }).untrusted).toContain("web page");

    // 2. Policy refusal throws ActionRefusedError and never invokes fetchImpl
    const fetchCountBeforeRefusal = fetchCalls;
    await expect(
      gateway.click("bot-1", { id: "user-1" }, { ref: "e2", snapshotId: 1 }),
    ).rejects.toBeInstanceOf(ActionRefusedError);
    expect(fetchCalls).toBe(fetchCountBeforeRefusal);

    // 3. Audit-before-act ordering + approvalGate.complete on valid click
    callOrder.length = 0;
    const clicked = await gateway.click(
      "bot-1",
      { id: "user-1" },
      { ref: "e1", snapshotId: 1 },
    );
    expect(clicked.url).toBe("https://app.example.com/done");
    expect(clicked.element).toEqual({ role: "button", name: "Continue" });
    expect(completedPayload).toEqual({
      clicked: "e1",
      url: "https://app.example.com/done",
      title: "Done",
    });
    expect(callOrder[0]).toStartWith("audit:");
    expect(callOrder[1]).toBe("fetch:/click");

    // 4. Stale generation (snapshotId mismatch) refuses with StaleSnapshotError AND writes audit failure
    const fetchBeforeStale = fetchCalls;
    await expect(
      gateway.click("bot-1", { id: "user-1" }, { ref: "e1", snapshotId: 99 }),
    ).rejects.toBeInstanceOf(StaleSnapshotError);
    expect(fetchCalls).toBe(fetchBeforeStale);
    expect(auditEvents.some((e) => e.eventType === "computer.action_failed")).toBe(
      true,
    );

    // 5. Session change invalidates stored snapshot -> StaleSnapshotError
    currentSession = "session-2";
    await expect(
      gateway.click("bot-1", { id: "user-1" }, { ref: "e1", snapshotId: 1 }),
    ).rejects.toBeInstanceOf(StaleSnapshotError);

    // 6. ApprovalGate replay returns cached result without calling fetchImpl
    currentSession = "session-1";
    replayNext = true;
    const fetchBeforeReplay = fetchCalls;
    const replayed = await gateway.click(
      "bot-1",
      { id: "user-1" },
      { ref: "e1", snapshotId: 1 },
    );
    expect((replayed as { title?: string }).title).toBe("Replayed");
    expect(fetchCalls).toBe(fetchBeforeReplay);
  });
});

describe("computer/desktop-browser-bridge", () => {
  const bridges: Array<ReturnType<typeof createDesktopBrowserBridge>> = [];

  afterEach(() => {
    for (const b of bridges.splice(0)) {
      b.dispose();
    }
  });

  test("enforces device authorization, single-origin cookie validation, scrubbing, and WebAuthn rpId/replay guards", async () => {
    let nowMs = Date.parse("2026-06-15T12:00:00.000Z");
    const desktop = makeDevice({ id: "dev-ok", ownerUserId: "u1" });
    const paused = makeDevice({ id: "dev-paused", ownerUserId: "u1", paused: true });
    const mobile = makeDevice({ id: "dev-mob", ownerUserId: "u1", platform: "ios" });
    const revoked = makeDevice({ id: "dev-rev", ownerUserId: "u1", revoked: true });
    const devices = new Map(
      [desktop, paused, mobile, revoked].map((d) => [d.id, d]),
    );
    let flags: HarnessFlags = {
      ...DEFAULT_HARNESS_FLAGS,
      cookieImport: true,
      passkeyForward: true,
    };

    const bridge = createDesktopBrowserBridge({
      deviceStore: {
        async get(id) {
          return devices.get(id) ?? null;
        },
        async forOwner(uid) {
          return [...devices.values()].filter((d) => d.ownerUserId === uid);
        },
        async audit() {
          return "a-1";
        },
      } as Pick<DeviceStore, "get" | "forOwner" | "audit">,
      getHarnessFlags: () => flags,
      now: () => nowMs,
      challengeReplayTtlMs: 60_000,
    });
    bridges.push(bridge);

    // setDeviceScopes negative checks (non-owner, revoked, mobile)
    await expect(
      bridge.setDeviceScopes("u2", "dev-ok", ["browser_bridge"]),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      bridge.setDeviceScopes("u1", "dev-rev", ["browser_bridge"]),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      bridge.setDeviceScopes("u1", "dev-mob", ["browser_bridge"]),
    ).rejects.toMatchObject({ status: 400 });

    // Missing scope blocks cookie approval (403)
    await expect(
      bridge.createCookieApproval({
        ownerUserId: "u1",
        deviceId: "dev-ok",
        botId: "bot-1",
        origin: "https://github.com",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Grant browser_bridge scope
    const granted = await bridge.setDeviceScopes("u1", "dev-ok", [
      "browser_bridge",
      "browser_bridge",
    ]);
    expect(granted).toEqual(["browser_bridge"]);
    expect(bridge.peekDeviceScopes("u1", "dev-ok")).toEqual(["browser_bridge"]);

    // Paused device rejected with 409
    await bridge.setDeviceScopes("u1", "dev-paused", ["browser_bridge"]);
    await expect(
      bridge.createCookieApproval({
        ownerUserId: "u1",
        deviceId: "dev-paused",
        botId: "bot-1",
        origin: "https://github.com",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Cookie approval: single-origin check rejects cross-origin cookie smuggling (400)
    const req = await bridge.createCookieApproval({
      ownerUserId: "u1",
      deviceId: "dev-ok",
      botId: "bot-1",
      origin: "https://github.com",
    });
    await expect(
      bridge.respondCookieApproval({
        ownerUserId: "u1",
        deviceId: "dev-ok",
        requestId: req.requestId,
        decision: {
          approved: true,
          cookies: [
            {
              name: "session",
              value: "evil",
              domain: "evil.com",
              path: "/",
              secure: true,
              httpOnly: true,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Valid single-origin approval delivers cookies once then scrubs plaintext
    const waiter = bridge.waitForCookieApproval("u1", req.requestId);
    await bridge.respondCookieApproval({
      ownerUserId: "u1",
      deviceId: "dev-ok",
      requestId: req.requestId,
      decision: {
        approved: true,
        cookies: [
          {
            name: "session",
            value: "secret-cookie-val",
            domain: "github.com",
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ],
      },
    });
    const delivered = await waiter;
    expect(delivered.approved).toBe(true);
    if (delivered.approved) {
      expect(delivered.cookies[0]?.value).toBe("secret-cookie-val");
    }
    const secondRead = await bridge.waitForCookieApproval("u1", req.requestId);
    expect(secondRead.approved).toBe(true);
    if (secondRead.approved) {
      expect(secondRead.cookies).toEqual([]);
    }

    // WebAuthn rpId mismatch rejected (400)
    const validChallenge = "YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo";
    await expect(
      bridge.createWebAuthnRequest({
        ownerUserId: "u1",
        deviceId: "dev-ok",
        botId: "bot-1",
        kind: "get",
        origin: "https://login.github.com",
        rpId: "evil.com",
        challenge: validChallenge,
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Valid WebAuthn request succeeds once, then SHA-256 replay guard rejects duplicate challenge (409)
    const pkReq = await bridge.createWebAuthnRequest({
      ownerUserId: "u1",
      deviceId: "dev-ok",
      botId: "bot-1",
      kind: "get",
      origin: "https://login.github.com",
      rpId: "github.com",
      challenge: validChallenge,
    });
    expect(pkReq.status).toBe("pending");

    await expect(
      bridge.createWebAuthnRequest({
        ownerUserId: "u1",
        deviceId: "dev-ok",
        botId: "bot-1",
        kind: "get",
        origin: "https://login.github.com",
        rpId: "github.com",
        challenge: validChallenge,
      }),
    ).rejects.toBeInstanceOf(DesktopBrowserBridgeError);

    // After replay TTL expires via injected clock, challenge cache prunes cleanly
    nowMs += 61_000;
    const pkReqAfterTtl = await bridge.createWebAuthnRequest({
      ownerUserId: "u1",
      deviceId: "dev-ok",
      botId: "bot-1",
      kind: "get",
      origin: "https://login.github.com",
      rpId: "github.com",
      challenge: validChallenge,
    });
    expect(pkReqAfterTtl.status).toBe("pending");

    // Disabled harness flag rejects WebAuthn with 409
    flags = { ...flags, passkeyForward: false };
    await expect(
      bridge.createWebAuthnRequest({
        ownerUserId: "u1",
        deviceId: "dev-ok",
        botId: "bot-1",
        kind: "get",
        origin: "https://login.github.com",
        rpId: "github.com",
        challenge: "MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});
