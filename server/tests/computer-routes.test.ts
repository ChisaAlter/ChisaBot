import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import type { ComputerGateway } from "../src/computer/gateway";
import {
  CaptureBusyError,
  ComputerUnavailableError,
  PageTimeoutError,
} from "../src/computer/gateway";
import type { PolicyStore } from "../src/computer/policy-store";
import { createComputerRoutes } from "../src/computer/routes";

describe("computer routes", () => {
  test("gets a screenshot through the governed computer gateway", async () => {
    const requestedBotIds: string[] = [];
    const gateway = {
      screenshot: async (botId: string) => {
        requestedBotIds.push(botId);
        return { image: "aGVsbG8=", mimeType: "image/png" as const };
      },
    } as unknown as ComputerGateway;
    const policyStore = {} as PolicyStore;
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      _context,
      next,
    ) => next();
    // Permissive: what this covers is the gateway seam, not who may act as the Bot. That question
    // has its own suite in bot-access.test.ts.
    const routes = createComputerRoutes(
      gateway,
      policyStore,
      requireUser,
      async () => true,
    );

    const response = await routes.request(
      "http://chisabot.test/bot-17/screenshot",
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      image: "aGVsbG8=",
      mimeType: "image/png",
    });
    expect(requestedBotIds).toEqual(["bot-17"]);
  });
});

/**
 * The fleet listing is the one route here that is not about the Bot in its path.
 *
 * `:botId` is ignored and the handler returns every computer, so a signed-in person asking about a
 * Bot they own learned every Bot id in the deployment and whether its computer was running,
 * private coworkers included. Being signed in is not the question; administering the deployment is.
 */
const member: AuthenticatedActor = {
  id: "user-1",
  email: "member@chisabot.test",
  role: "user",
};

const administrator: AuthenticatedActor = {
  id: "admin-1",
  email: "admin@chisabot.test",
  role: "admin",
};

function asActor(
  actor: AuthenticatedActor,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", actor);
    await next();
  };
}

function appFor(actor: AuthenticatedActor, computers: () => Promise<unknown>) {
  let listed = 0;
  const countingGateway = {
    async computers() {
      listed += 1;
      return computers();
    },
  } as ComputerGateway;

  return {
    app: createComputerRoutes(
      countingGateway,
      {} as PolicyStore,
      asActor(actor),
      // Permissive. Whether this person may act as the Bot in the path is a different question with
      // its own suite, and `:botId` is not what this route answers about anyway.
      async () => true,
    ),
    listed: () => listed,
  };
}

describe("computer fleet listing", () => {
  test("refuses a signed-in user the fleet, and does not ask the gateway", async () => {
    const { app, listed } = appFor(member, async () => ({
      isolation: "per-bot",
      computers: [
        { botId: "private-coworker", running: true, startedAt: null },
      ],
    }));

    const response = await app.request(
      "http://chisabot.test/any-bot/computers",
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Administrator access required.",
    });
    // Refused before the gateway is asked: a check that runs after the fleet has been read is not a
    // check, it is a filter on the response.
    expect(listed()).toBe(0);
  });

  test("lets an administrator see the fleet", async () => {
    const fleet = {
      isolation: "per-bot" as const,
      computers: [
        {
          botId: "private-coworker",
          running: true,
          startedAt: "2026-08-20T00:00:00.000Z",
          egress: null,
        },
      ],
    };
    const { app, listed } = appFor(administrator, async () => fleet);

    const response = await app.request(
      "http://chisabot.test/any-bot/computers",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(fleet);
    expect(listed()).toBe(1);
  });
});

/**
 * The kind of human input is what the path says, and only what the path says.
 *
 * The route checks `:kind` against the four gestures a person's mouse and keyboard produce, and then
 * built the call as `{ kind, ...body }`, so a body carrying its own `kind` replaced the value that
 * had just been checked. The gateway puts that value straight into the path it calls on the
 * computer, so the check decided one thing and the request went somewhere else.
 *
 * This route is the one that deliberately skips the policy decision and the audit row, because a
 * takeover exists so a person can type the thing nothing should keep. That makes it the worst one to
 * be able to redirect: nothing downstream writes the row that would have shown where it went.
 */
describe("human input", () => {
  function recordingGateway() {
    const calls: Array<{ botId: string; input: Record<string, unknown> }> = [];
    const gateway = {
      humanInput: async (botId: string, input: Record<string, unknown>) => {
        calls.push({ botId, input });
        return { ok: true };
      },
    } as unknown as ComputerGateway;
    return {
      calls,
      app: createComputerRoutes(
        gateway,
        {} as PolicyStore,
        asActor(member),
        async () => true,
      ),
    };
  }

  async function send(body: unknown, kind = "click") {
    const { app, calls } = recordingGateway();
    const response = await app.request(
      `http://chisabot.test/bot-1/human/${kind}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    return { response, calls };
  }

  test("carries a real gesture through with its coordinates", async () => {
    const { response, calls } = await send({ x: 10, y: 20 });

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input.kind).toBe("click");
    expect(calls[0]?.input.x).toBe(10);
  });

  test("a body naming its own kind does not decide where the call goes", async () => {
    // `../computers/reset` is the shape that matters: the gateway interpolates this into the path it
    // calls, and a fetch resolves the `..` away, so the request lands on a different endpoint of the
    // computer's API carrying the deployment's computer token.
    const { calls } = await send({ kind: "../computers/reset", x: 1, y: 1 });

    expect(calls[0]?.input.kind).toBe("click");
  });

  test("a body naming its own kind cannot reach the shell either", async () => {
    const { calls } = await send(
      { kind: "../exec", text: "cat /workspace/notes" },
      "type",
    );

    expect(calls[0]?.input.kind).toBe("type");
  }, 10_000);

  test("a kind the path does not allow is still refused", async () => {
    // The existing check, which must go on working: the four gestures are the whole surface.
    const { response, calls } = await send({ x: 1 }, "screenshot");

    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

/**
 * CB-103：用户接管时右栏在直播，卡片截图让路。这是预期内的状态，回 409 + reason=user_control，
 * 不是 503（服务器错误）。只是直播让路（没人接管）的老行为不变，仍是 503 + liveCast。
 */
describe("screenshot while a person has control (CB-103)", () => {
  const routesThrowing = (error: Error) =>
    createComputerRoutes(
      {
        screenshot: async () => {
          throw error;
        },
      } as unknown as ComputerGateway,
      {} as PolicyStore,
      async (_context, next) => next(),
      async () => true,
    );

  test("user control → 409 with reason=user_control", async () => {
    const response = await routesThrowing(
      new CaptureBusyError("Live screen is streaming.", true, true),
    ).request("http://chisabot.test/bot-17/screenshot");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      captureBusy: true,
      liveCast: true,
      userControl: true,
      reason: "user_control",
    });
  });

  test("live cast without a takeover stays 503 + liveCast", async () => {
    const response = await routesThrowing(
      new CaptureBusyError("Live screen is streaming.", true),
    ).request("http://chisabot.test/bot-17/screenshot");
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ captureBusy: true, liveCast: true });
    expect(body.reason).toBeUndefined();
  });

  test("poll header maps expected busy/timeout/control states to 200 structured payload", async () => {
    const cases = [
      {
        error: new CaptureBusyError("Live screen is streaming.", true),
        status: 503,
        match: { frame: null, status: 503, captureBusy: true, liveCast: true },
      },
      {
        error: new CaptureBusyError("Human driving.", true, true),
        status: 409,
        match: {
          frame: null,
          status: 409,
          captureBusy: true,
          liveCast: true,
          userControl: true,
          reason: "user_control",
        },
      },
      {
        error: new PageTimeoutError("Page paint busy."),
        status: 422,
        match: { frame: null, status: 422, pageTimeout: true },
      },
      {
        error: new ComputerUnavailableError("No computer."),
        status: 503,
        match: { frame: null, status: 503 },
      },
    ];

    for (const entry of cases) {
      const app = routesThrowing(entry.error);
      const pollRes = await app.request(
        "http://chisabot.test/bot-17/screenshot",
        {
          headers: { "x-chisabot-screen-poll": "1" },
        },
      );
      expect(pollRes.status).toBe(200);
      expect(await pollRes.json()).toMatchObject(entry.match);

      const rawRes = await app.request(
        "http://chisabot.test/bot-17/screenshot",
      );
      expect(rawRes.status).toBe(entry.status);
    }
  });

  test("concurrent /screenshot coalesces and transient captureBusy retries once", async () => {
    let calls = 0;
    const coalescedApp = createComputerRoutes(
      {
        screenshot: async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { image: "aGVsbG8=", mimeType: "image/png" as const };
        },
      } as unknown as ComputerGateway,
      {} as PolicyStore,
      async (_context, next) => next(),
      async () => true,
    );
    const [r1, r2] = await Promise.all([
      coalescedApp.request("http://chisabot.test/bot-17/screenshot"),
      coalescedApp.request("http://chisabot.test/bot-17/screenshot"),
    ]);
    expect(calls).toBe(1);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(await r1.json()).toEqual(await r2.json());

    let retryCalls = 0;
    const retryApp = createComputerRoutes(
      {
        screenshot: async () => {
          retryCalls += 1;
          if (retryCalls === 1) {
            throw new CaptureBusyError("Transient capture.", false, false);
          }
          return { image: "b2s=", mimeType: "image/png" as const };
        },
      } as unknown as ComputerGateway,
      {} as PolicyStore,
      async (_context, next) => next(),
      async () => true,
    );
    const retried = await retryApp.request(
      "http://chisabot.test/bot-17/screenshot",
    );
    expect(retryCalls).toBe(2);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({
      image: "b2s=",
      mimeType: "image/png",
    });
  });
});

/**
 * CB-103：GET /control 任何情况下都是 200 + 明确状态（none / live / user_control / unreachable），
 * 不再回 409 / 503。部署重启、电脑没起来、截图让路、3 秒没回，都归到 unreachable 并带 reason。
 */
describe("GET /control always answers 200 with a state (CB-103)", () => {
  const routesWith = (control: ComputerGateway["control"]) =>
    createComputerRoutes(
      { control } as unknown as ComputerGateway,
      {} as PolicyStore,
      async (_context, next) => next(),
      async () => true,
    );
  const base = {
    since: "2026-10-27T00:00:00.000Z",
    requested: false,
    transitioning: false,
    resumeSnapshotRequired: false,
  };
  const read = async (control: ComputerGateway["control"]) => {
    const response = await routesWith(control).request(
      "http://chisabot.test/bot-17/control",
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  };

  test("idle → none", async () => {
    const { status, body } = await read(async () => ({
      ...base,
      holder: "bot" as const,
      live: false,
    }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "none", holder: "bot" });
  });

  test("an older computer without the live flag → none", async () => {
    const { status, body } = await read(async () => ({
      ...base,
      holder: "bot" as const,
    }));
    expect(status).toBe(200);
    expect(body.state).toBe("none");
  });

  test("live cast → live", async () => {
    const { status, body } = await read(async () => ({
      ...base,
      holder: "bot" as const,
      live: true,
    }));
    expect(status).toBe(200);
    expect(body.state).toBe("live");
  });

  test("a person holding the wheel → user_control (even while live)", async () => {
    const { status, body } = await read(async () => ({
      ...base,
      holder: "human" as const,
      live: true,
    }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "user_control", holder: "human" });
  });

  test("agent-computer answered 503 → unreachable", async () => {
    const { status, body } = await read(async () => {
      throw new ComputerUnavailableError("HTTP 503");
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "unreachable", reason: "unavailable" });
  });

  test("connection refused → unreachable", async () => {
    const { status, body } = await read(async () => {
      throw new ComputerUnavailableError(
        "The assistant's computer could not be reached (ECONNREFUSED).",
      );
    });
    expect(status).toBe(200);
    expect(body.state).toBe("unreachable");
  });

  test("locate failed → unreachable with reason locate_failed", async () => {
    const { status, body } = await read(async () => {
      throw new ComputerUnavailableError(
        "The computer address is not allowed.",
      );
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      state: "unreachable",
      reason: "locate_failed",
    });
  });

  test("CaptureBusy → unreachable, not 503", async () => {
    const { status, body } = await read(async () => {
      throw new CaptureBusyError("Live screen is streaming.", true, true);
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      state: "unreachable",
      reason: "capture_busy",
    });
  });

  test("an unexpected error → unreachable, not 500", async () => {
    const { status, body } = await read(async () => {
      throw new TypeError("fetch failed");
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "unreachable", reason: "error" });
  });

  test("no answer within 3 seconds → unreachable timeout, and the read is aborted", async () => {
    let aborted = false;
    const started = Date.now();
    const { status, body } = await read(
      (_botId, _requestId, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const elapsed = Date.now() - started;
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "unreachable", reason: "timeout" });
    expect(aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(4500);
  }, 10_000);
});
