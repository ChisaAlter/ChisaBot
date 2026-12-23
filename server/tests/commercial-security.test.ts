import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  appContentSecurityPolicy,
  CSP_HEADER,
} from "../../shared/content-security-policy";
import { createApp } from "../src/app";
import {
  createDevRequireUser,
  isLoopbackHostHeader,
  singleUserAllowRemote,
} from "../src/auth/dev-actor";
import {
  gatewayClientIp,
  isTrustedProxyAddress,
} from "../src/auth/gateway-identity";
import type { AppVariables } from "../src/auth/guards";
import { readRunningBuild } from "../src/build-info";
import { loadConfig } from "../src/config";
import { imQueryTokenAllowed } from "../src/im/service";
import { mountStaticApp } from "../src/runtime/static-app";
import { applySecurityHeaders } from "../src/security/http-hardening";
import { builtinWebSearchEnabled } from "../src/web/search-settings";
import {
  resetSearchState,
  SEARCH_NOT_CONFIGURED,
  searchResultText,
  searchWeb,
} from "../src/web/tools";

const baseEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "pglite://memory",
  KEY_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"),
  CHISABOT_SINGLE_USER: "true",
};

describe("commercial security hardening", () => {
  test("single-user mode defaults to loopback bind and rejects non-loopback hosts", async () => {
    const config = loadConfig(baseEnv);
    expect(config.bindHost).toBe("127.0.0.1");
    expect(isLoopbackHostHeader("localhost:3001")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1:3001")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:3001")).toBe(true);
    expect(isLoopbackHostHeader("192.168.1.20:3001")).toBe(false);
    expect(singleUserAllowRemote({})).toBe(false);
    expect(singleUserAllowRemote({ CHISABOT_SINGLE_USER_ALLOW_REMOTE: "1" })).toBe(
      true,
    );

    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", createDevRequireUser());
    app.get("/x", (context) => context.json({ ok: true }));
    expect((await app.request("http://localhost/x")).status).toBe(200);
    expect(
      (
        await app.request("http://localhost/x", {
          headers: { host: "192.168.1.20:3001" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("http://localhost/x", {
          headers: { "x-forwarded-for": "203.0.113.9" },
        })
      ).status,
    ).toBe(403);
  });

  test("gatewayClientIp ignores forwarded headers from untrusted peers", () => {
    const headers = new Headers({ "x-real-ip": "203.0.113.9" });
    expect(gatewayClientIp(headers, { remoteAddress: "203.0.113.5" })).toBe(
      "203.0.113.5",
    );
    expect(gatewayClientIp(headers, { remoteAddress: "127.0.0.1" })).toBe(
      "203.0.113.9",
    );
    expect(gatewayClientIp(headers, { remoteAddress: "172.18.0.2" })).toBe(
      "203.0.113.9",
    );
    expect(
      gatewayClientIp(headers, {
        remoteAddress: "10.0.0.5",
        trustedProxies: new Set(["10.0.0.0/8"]),
      }),
    ).toBe("203.0.113.9");
    expect(
      gatewayClientIp(headers, {
        remoteAddress: "192.168.1.5",
        trustedProxies: new Set(["10.0.0.0/8"]),
      }),
    ).toBe("192.168.1.5");
    expect(isTrustedProxyAddress("172.18.0.2")).toBe(true);
    expect(isTrustedProxyAddress("203.0.113.5")).toBe(false);
  });

  test("IM reverse WebSocket query token is opt-in", () => {
    expect(imQueryTokenAllowed({})).toBe(false);
    expect(imQueryTokenAllowed({ CHISABOT_IM_ALLOW_QUERY_TOKEN: "1" })).toBe(
      true,
    );
  });

  test("unauthenticated version exposes build identity without secrets and capabilities stay minimal", async () => {
    const config = loadConfig({
      ...baseEnv,
      CHISABOT_SINGLE_USER: "false",
      GOOGLE_OAUTH_CLIENT_ID: "google-client-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "google-client-secret",
      INITIAL_ADMIN_EMAILS: "admin@example.com",
      BETTER_AUTH_SECRET: "x".repeat(48),
      BETTER_AUTH_URL: "https://chisabot.example.com",
      CHISABOT_PUBLIC_URL: "https://chisabot.example.com",
      TRUSTED_ORIGINS: "https://chisabot.example.com",
    });
    const app = createApp(config);
    const version = (await (
      await app.request("http://localhost/api/version")
    ).json()) as Record<string, unknown>;
    expect(version).toMatchObject({
      version: expect.any(String),
      buildId: expect.any(String),
      apiVersion: expect.any(Number),
      minClientVersion: expect.any(String),
    });
    if ("commit" in version) {
      expect(version.commit).toMatch(/^[0-9a-f]{40}$/u);
    }
    expect(version).not.toHaveProperty("gatewayIdentity");
    expect(JSON.stringify(version)).not.toMatch(
      /api[_-]?key|sk-[a-zA-Z0-9]|password|secret|DATABASE_URL|BEGIN (RSA |OPENSSH )?PRIVATE/iu,
    );
    const capabilities = (await (
      await app.request("http://localhost/api/capabilities")
    ).json()) as Record<string, unknown>;
    expect(capabilities).toMatchObject({
      mode: "local",
      deploymentMode: "server",
      authProviders: ["google"],
    });
    expect(capabilities).not.toHaveProperty("computerAvailable");
    expect(capabilities).not.toHaveProperty("updaterAvailable");
    expect(capabilities).not.toHaveProperty("extras");
  });

  test("unauthenticated GET /api/version includes buildId for updater health check", async () => {
    const config = loadConfig({
      ...baseEnv,
      CHISABOT_SINGLE_USER: "false",
      GOOGLE_OAUTH_CLIENT_ID: "google-client-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "google-client-secret",
      INITIAL_ADMIN_EMAILS: "admin@example.com",
      BETTER_AUTH_SECRET: "x".repeat(48),
      BETTER_AUTH_URL: "https://chisabot.example.com",
      CHISABOT_PUBLIC_URL: "https://chisabot.example.com",
      TRUSTED_ORIGINS: "https://chisabot.example.com",
    });
    const app = createApp(config);
    const response = await app.request("http://localhost/api/version");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    const build = readRunningBuild();
    expect(body.version).toBe(build.version);
    expect(body.buildId).toBe(build.buildId);
    expect(typeof body.buildId).toBe("string");
    expect(body.buildId).not.toBe("");
    expect(body).not.toHaveProperty("gatewayIdentity");
  });

  test("CSP is enforced without unsafe-eval and static app sends security headers", async () => {
    const policy = appContentSecurityPolicy(["'sha256-abc'"]);
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).toContain("script-src 'self' blob: 'wasm-unsafe-eval'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(CSP_HEADER).toBe("Content-Security-Policy");

    const headers = new Headers();
    applySecurityHeaders(headers, { https: true });
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("strict-transport-security")).toContain("max-age=31536000");

    const dir = await mkdtemp(join(tmpdir(), "cb-csp-"));
    try {
      await writeFile(join(dir, "index.html"), "<html><body>app</body></html>");
      const app = new Hono<{ Variables: AppVariables }>();
      mountStaticApp(app, dir);
      const response = await app.request("http://localhost/");
      expect(response.headers.get(CSP_HEADER)).toContain("default-src 'self'");
      expect(response.headers.get("content-security-policy-report-only")).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("builtin web_search HTML scraping is off by default and opt-in", async () => {
    const previous = process.env.CHISABOT_WEB_SEARCH_BUILTIN;
    try {
      delete process.env.CHISABOT_WEB_SEARCH_BUILTIN;
      resetSearchState();
      expect(builtinWebSearchEnabled()).toBe(false);
      const disabled = await searchWeb("test", 3, undefined, {
        fetchPage: async () => {
          throw new Error("must not fetch search engine HTML");
        },
      });
      expect(disabled).toMatchObject({
        hits: [],
        sourceDown: true,
        disabled: true,
      });
      expect(searchResultText(disabled)).toBe(SEARCH_NOT_CONFIGURED);

      process.env.CHISABOT_WEB_SEARCH_BUILTIN = "1";
      expect(builtinWebSearchEnabled()).toBe(true);
      const enabled = await searchWeb("test", 3, undefined, {
        fetchPage: async () => ({
          status: 200,
          body: '<div class="result results_links"><a class="result__a" href="https://example.com/a">Example</a><a class="result__snippet">Snippet</a></div>',
        }),
      });
      expect(enabled.hits).toHaveLength(1);
      expect(enabled.hits[0]?.url).toBe("https://example.com/a");
    } finally {
      if (previous === undefined) delete process.env.CHISABOT_WEB_SEARCH_BUILTIN;
      else process.env.CHISABOT_WEB_SEARCH_BUILTIN = previous;
      resetSearchState();
    }
  });
});
