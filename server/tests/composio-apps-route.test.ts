import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import type { BrokerApp, ComposioBroker } from "../src/plugins/broker";
import { createPluginRoutes } from "../src/plugins/routes";
import type { PluginStore } from "../src/plugins/store";

function makeRequireUser(
  role: "admin" | "user",
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", {
      id: `${role}-1`,
      email: `${role}@example.com`,
      role,
    });
    await next();
  };
}

function makeStubStore(urls: string[] = []): PluginStore {
  return {
    serverUrls: async () => urls,
  } as unknown as PluginStore;
}

describe("GET/POST /composio/apps configuration state", () => {
  test("GET /composio/apps returns 200 structured unconfigured state when COMPOSIO_API_KEY is unset while POST still refuses with 503", async () => {
    const routes = createPluginRoutes(
      makeStubStore(),
      makeRequireUser("admin"),
      async () => true,
      undefined,
      undefined,
    );

    const getRes = await routes.request("/composio/apps?q=");
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      configured: false,
      apps: [],
    });

    const postRes = await routes.request("/composio/apps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "slack" }),
    });
    expect(postRes.status).toBe(503);
    const postBody = (await postRes.json()) as { error?: string };
    expect(postBody.error).toContain("COMPOSIO_API_KEY");
  });

  test("GET /composio/apps still requires admin role even when Composio is unconfigured", async () => {
    const routes = createPluginRoutes(
      makeStubStore(),
      makeRequireUser("user"),
      async () => true,
      undefined,
      undefined,
    );

    const res = await routes.request("/composio/apps?q=");
    expect(res.status).toBe(403);
  });

  test("GET /composio/apps returns configured: true with enabled markers when configured, and 502 on real vendor outage", async () => {
    const sampleApps: BrokerApp[] = [
      {
        slug: "slack",
        name: "Slack",
        description: "Team messaging",
        logo: null,
        actionCount: 12,
        categories: ["communication"],
        connection: { kind: "consent" },
      },
      {
        slug: "unsupported-app",
        name: "Unsupported",
        description: "Cannot connect",
        logo: null,
        actionCount: 3,
        categories: [],
        connection: { kind: "unsupported", reason: "custom oauth required" },
      },
    ];
    let shouldFail = false;
    const broker = {
      listApps: async () => {
        if (shouldFail) throw new Error("upstream unavailable");
        return sampleApps;
      },
    } as unknown as ComposioBroker;

    const routes = createPluginRoutes(
      makeStubStore(["composio://slack"]),
      makeRequireUser("admin"),
      async () => true,
      undefined,
      { broker },
    );

    const okRes = await routes.request("/composio/apps?q=sla");
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      configured: true,
      apps: [
        {
          slug: "slack",
          name: "Slack",
          description: "Team messaging",
          logo: null,
          actionCount: 12,
          categories: ["communication"],
          connection: { kind: "consent" },
          enabled: true,
        },
      ],
    });

    shouldFail = true;
    const failRes = await routes.request("/composio/apps?q=");
    expect(failRes.status).toBe(502);
  });
});
