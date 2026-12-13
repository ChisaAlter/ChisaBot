import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { withComputerActivity } from "../src/computer/activity-recorder";
import type { ActivityStore } from "../src/computer/activity-store";
import { createComputerGateway } from "../src/computer/gateway";
import type { PageFrameStore } from "../src/computer/page-frames";
import type { ComputerProvider } from "../src/computer/provider";
import { createComputerRoutes } from "../src/computer/routes";
import { createInMemorySnapshotStore } from "../src/computer/snapshot-store";

const ACTOR_ID = "user-coalesce-1";
const BOT_ID = "bot-coalesce-1";

function makeRequireUser(): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    c.set("actor", {
      id: ACTOR_ID,
      role: "user",
      email: "user@example.com",
      name: "Coalesce Tester",
    });
    await next();
  };
}

function createHarness(options: {
  screenshotDelayMs?: number;
  failScreenshotStatus?: number;
  failScreenshotBody?: Record<string, unknown>;
  withPageFrames?: boolean;
} = {}) {
  let screenshotCalls = 0;
  let activeScreenshots = 0;
  let captureBusyCount = 0;
  let failFlag = Boolean(options.failScreenshotStatus);
  const savedFrames: Array<{
    computerId: string;
    toolCallId: string;
    url: string;
  }> = [];
  const activitySteps: Array<{
    id: string;
    kind: string;
    hasFrame?: boolean;
  }> = [];
  let stepSeq = 0;

  const provider: ComputerProvider = {
    name: "stub",
    isolation: "shared",
    locate: async () => "http://127.0.0.1:4100",
    status: async (botId) => ({ botId, state: "ready" }),
    stop: async () => ({ wasRunning: false }),
    reset: async () => ({ cleared: true }),
    list: async () => [],
    sessionOf: async () => "s1",
  };

  const snapshots = createInMemorySnapshotStore();

  const fetchImpl = (async (input: string | URL | Request) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const pathname = new URL(urlStr).pathname;

    if (pathname === "/status") {
      return Response.json({
        state: "ready",
        url: "https://example.com/page",
        title: "Example Page",
        control: { holder: "bot", waiting: false },
        liveCast: false,
      });
    }
    if (pathname === "/navigate") {
      return Response.json({
        url: "https://example.com/page",
        title: "Example Page",
        text: "Hello world",
        truncated: false,
        elapsedMs: 10,
      });
    }
    if (pathname === "/run") {
      return Response.json({ run: "s1" });
    }
    if (pathname === "/click") {
      return Response.json({
        action: "click",
        clicked: "e1",
        ref: "e1",
        url: "https://example.com/page",
        title: "Example Page",
        elapsedMs: 5,
      });
    }
    if (pathname === "/screenshot") {
      screenshotCalls += 1;
      if (activeScreenshots > 0) {
        captureBusyCount += 1;
        return Response.json(
          { error: "Capture gate busy", busy: true },
          { status: 503 },
        );
      }
      activeScreenshots += 1;
      try {
        if (options.screenshotDelayMs) {
          await new Promise((r) => setTimeout(r, options.screenshotDelayMs));
        }
        if (failFlag && options.failScreenshotStatus) {
          return Response.json(
            options.failScreenshotBody ?? {
              error: "Live cast active",
              busy: true,
              liveCast: true,
            },
            { status: options.failScreenshotStatus },
          );
        }
        return Response.json({
          base64: Buffer.from("png-bytes").toString("base64"),
          width: 1280,
          height: 720,
          capturedAt: new Date().toISOString(),
          url: "https://example.com/page",
        });
      } finally {
        activeScreenshots -= 1;
      }
    }
    return Response.json({ error: `unexpected path ${pathname}` }, { status: 404 });
  }) as unknown as typeof fetch;

  const activityStore: ActivityStore = {
    begin: async (input: { kind: string }) => {
      stepSeq += 1;
      const id = `step-${stepSeq}`;
      activitySteps.push({ id, kind: input.kind });
      return id;
    },
    finish: async (id: string, patch: { hasFrame?: boolean }) => {
      const step = activitySteps.find((s) => s.id === id);
      if (step && patch.hasFrame) step.hasFrame = true;
    },
    bump: async () => {},
    list: async () => [],
    get: async () => null,
    clear: async () => {},
  } as unknown as ActivityStore;

  const pageFrames: PageFrameStore = {
    save: async (input: { computerId: string; toolCallId: string; url: string }) => {
      savedFrames.push({
        computerId: input.computerId,
        toolCallId: input.toolCallId,
        url: input.url,
      });
    },
    load: async () => null,
    list: async () => [],
    deleteForComputer: async () => {},
  } as unknown as PageFrameStore;

  const auditStore: AuditStore = {
    insert: async () => {},
  };

  const baseGateway = createComputerGateway({
    provider,
    auditStore,
    policy: () => ({
      mode: "enforce",
      allow: ["true"],
      deny: [],
    }),
    allowPrivateTransport: true,
    fetchImpl,
    snapshots,
    pageFrames: options.withPageFrames === false ? undefined : pageFrames,
  });

  const wrappedGateway = withComputerActivity(baseGateway, {
    store: () => activityStore,
    pageFrames: options.withPageFrames === false ? undefined : pageFrames,
  });

  const routes = createComputerRoutes(
    wrappedGateway,
    { load: async () => ({ defaultDecision: "allow", rules: [] }) } as never,
    makeRequireUser(),
    async () => true,
    options.withPageFrames === false ? undefined : pageFrames,
  );

  return {
    baseGateway,
    wrappedGateway,
    routes,
    snapshots,
    setFail: (v: boolean) => {
      failFlag = v;
    },
    stats: () => ({
      screenshotCalls,
      captureBusyCount,
      savedFrames: [...savedFrames],
      activitySteps: [...activitySteps],
    }),
  };
}

describe("computer gateway screenshot coalescing and navigate frame deduplication", () => {
  test("POST /:botId/navigate with matching toolCallId captures 1 screenshot, avoids CaptureBusyError, and saves 1 pageFrames row", async () => {
    const h = createHarness({ screenshotDelayMs: 25 });
    const res = await h.routes.request(`/${BOT_ID}/navigate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-chisabot-tool-call": "tc-nav-1",
      },
      body: JSON.stringify({
        url: "https://example.com/page",
        toolCallId: "tc-nav-1",
      }),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));

    const s = h.stats();
    expect(s.screenshotCalls).toBe(1);
    expect(s.captureBusyCount).toBe(0);
    expect(s.savedFrames).toHaveLength(1);
    expect(s.savedFrames[0]?.toolCallId).toBe("tc-nav-1");
  });

  test("concurrent gateway.screenshot(botId) calls coalesce to 1 transport call and clean up after rejection", async () => {
    const h = createHarness({ screenshotDelayMs: 30 });
    const [a, b, c] = await Promise.all([
      h.baseGateway.screenshot(BOT_ID),
      h.baseGateway.screenshot(BOT_ID),
      h.wrappedGateway.screenshot(BOT_ID),
    ]);
    expect(a.base64).toBe(b.base64);
    expect(b.base64).toBe(c.base64);
    expect(h.stats().screenshotCalls).toBe(1);
    expect(h.stats().captureBusyCount).toBe(0);

    // Rejection cleans up inFlightScreenshots so subsequent calls retry cleanly
    const hFail = createHarness({
      screenshotDelayMs: 15,
      failScreenshotStatus: 503,
      failScreenshotBody: {
        error: "Live cast active",
        busy: true,
        liveCast: true,
      },
    });
    const [r1, r2] = await Promise.allSettled([
      hFail.baseGateway.screenshot(BOT_ID),
      hFail.baseGateway.screenshot(BOT_ID),
    ]);
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect(hFail.stats().screenshotCalls).toBe(1);

    hFail.setFail(false);
    const recovered = await hFail.baseGateway.screenshot(BOT_ID);
    expect(recovered.base64).toBe(Buffer.from("png-bytes").toString("base64"));
    expect(hFail.stats().screenshotCalls).toBe(2);
  });

  test("preserves activity-recorder captureFrame for navigations without toolCallId, mismatched toolCallId, direct gateway navigate, and click actions", async () => {
    // 1. Navigate without toolCallId -> captureFrame saves activity:<stepId>
    const hNoTc = createHarness({ screenshotDelayMs: 10 });
    const resNoTc = await hNoTc.routes.request(`/${BOT_ID}/navigate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/page" }),
    });
    expect(resNoTc.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(
      hNoTc.stats().savedFrames.some((f) => f.toolCallId.startsWith("activity:")),
    ).toBe(true);

    // 2. Navigate with mismatched header vs body toolCallId -> both coalesce cleanly with 0 CaptureBusyError
    const hMismatch = createHarness({ screenshotDelayMs: 15 });
    const resMismatch = await hMismatch.routes.request(`/${BOT_ID}/navigate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-chisabot-tool-call": "tc-header",
      },
      body: JSON.stringify({
        url: "https://example.com/page",
        toolCallId: "tc-body",
      }),
    });
    expect(resMismatch.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(hMismatch.stats().captureBusyCount).toBe(0);
    expect(hMismatch.stats().savedFrames.some((f) => f.toolCallId === "tc-body")).toBe(true);
    expect(
      hMismatch.stats().savedFrames.some((f) => f.toolCallId.startsWith("activity:")),
    ).toBe(true);

    // 3. Direct gateway.navigate (headless-tools / surface-tools) still captures activity frame
    const hDirect = createHarness({ screenshotDelayMs: 10 });
    await hDirect.wrappedGateway.navigate(
      BOT_ID,
      { id: ACTOR_ID, userId: ACTOR_ID },
      "https://example.com/page",
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(
      hDirect.stats().savedFrames.some((f) => f.toolCallId.startsWith("activity:")),
    ).toBe(true);

    // 4. Click action still captures activity frame
    const hClick = createHarness({ screenshotDelayMs: 10 });
    await hClick.snapshots.save(BOT_ID, {
      snapshotId: 1,
      url: "https://example.com/page",
      session: "s1",
      elements: new Map([
        ["e1", { ref: "e1", role: "button", name: "Submit" }],
      ]),
    });
    await hClick.wrappedGateway.click(
      BOT_ID,
      { id: ACTOR_ID, userId: ACTOR_ID },
      { ref: "e1", snapshotId: 1 },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(
      hClick.stats().savedFrames.some((f) => f.toolCallId.startsWith("activity:")),
    ).toBe(true);
  });
});
