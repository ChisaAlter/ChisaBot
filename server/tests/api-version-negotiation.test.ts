import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  API_VERSION,
  API_VERSION_HEADER,
  API_VERSION_POLICY,
  type ApiVersionPolicy,
  isApiVersionCompatible,
  MIN_CLIENT_VERSION,
  negotiateApiVersion,
} from "../../shared/api-version";
import { createApiVersionMiddleware } from "../src/api-version";
import { parseBuildInfo, versionPayload } from "../src/build-info";

describe("API version negotiation", () => {
  test("version payload advertises apiVersion and minClientVersion", () => {
    const commit = "a".repeat(40);
    const payload = versionPayload(
      parseBuildInfo(
        { version: "0.1.225", buildId: "test", commit },
        "0.1.225",
      ),
    );
    expect(payload.version).toBe("0.1.225");
    expect(payload.buildId).toBe("test");
    expect(payload.commit).toBe(commit);
    expect(payload.apiVersion).toBe(API_VERSION);
    expect(payload.minClientVersion).toBe(MIN_CLIENT_VERSION);
    expect(payload.supportedApiVersions).toEqual([API_VERSION]);
  });

  test("compatibility helper accepts supported versions and rejects future/invalid ones", () => {
    expect(isApiVersionCompatible(API_VERSION)).toBe(true);
    expect(isApiVersionCompatible(1)).toBe(true);
    expect(isApiVersionCompatible(API_VERSION + 1)).toBe(false);
    expect(isApiVersionCompatible(0)).toBe(false);
    expect(isApiVersionCompatible("1")).toBe(false);
    expect(isApiVersionCompatible(undefined)).toBe(false);
  });
});

function requestWith(input: {
  headers?: Record<string, string>;
  query?: Record<string, string>;
}) {
  const headers = new Headers(input.headers ?? {});
  const query = new URLSearchParams(input.query ?? {});
  return {
    header: (name: string) => headers.get(name),
    query: (name: string) => query.get(name),
  };
}

describe("API version negotiation sources", () => {
  test("defaults to the current version when no version is declared", () => {
    const result = negotiateApiVersion(requestWith({}));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.requested).toBeNull();
    expect(result.version).toBe(API_VERSION);
    expect(result.deprecated).toBe(false);
    expect(result.headers["x-chisabot-api-version"]).toBe(String(API_VERSION));
    expect(result.headers.vary).toContain("X-ChisaBot-Api-Version");
  });

  test("accepts the header, query parameter, and Accept media type", () => {
    for (const request of [
      requestWith({ headers: { [API_VERSION_HEADER]: "1" } }),
      requestWith({ query: { apiVersion: "1" } }),
      requestWith({
        headers: { accept: "application/vnd.chisabot+json; version=1" },
      }),
      requestWith({
        headers: { accept: "application/json; version=1" },
      }),
      requestWith({
        headers: { accept: "application/vnd.chisabot.v1+json" },
      }),
    ]) {
      const result = negotiateApiVersion(request);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.version).toBe(1);
    }
  });

  test("rejects malformed versions and conflicting sources", () => {
    const invalid = negotiateApiVersion(
      requestWith({ headers: { [API_VERSION_HEADER]: "abc" } }),
    );
    expect(invalid).toMatchObject({
      ok: false,
      reason: "invalid_version",
      status: 400,
    });
    const zero = negotiateApiVersion(
      requestWith({ query: { apiVersion: "0" } }),
    );
    expect(zero).toMatchObject({ ok: false, reason: "invalid_version" });
    const conflict = negotiateApiVersion(
      requestWith({
        headers: { [API_VERSION_HEADER]: "1" },
        query: { apiVersion: "2" },
      }),
    );
    expect(conflict).toMatchObject({
      ok: false,
      reason: "version_conflict",
      status: 400,
    });
  });

  test("rejects future or unsupported versions with 426", () => {
    const future = negotiateApiVersion(
      requestWith({
        headers: { [API_VERSION_HEADER]: String(API_VERSION + 1) },
      }),
    );
    expect(future).toMatchObject({
      ok: false,
      reason: "unsupported_version",
      status: 426,
    });
    if (!future.ok) {
      expect(future.headers["x-chisabot-api-version"]).toBe(
        String(API_VERSION),
      );
      expect(future.headers["x-chisabot-supported-api-versions"]).toContain(
        String(API_VERSION),
      );
    }
  });

  test("marks deprecated versions with deprecation headers and sunset date", () => {
    const policy: ApiVersionPolicy = {
      currentVersion: 2,
      minVersion: 1,
      supportedVersions: [1, 2],
      deprecatedVersions: [1],
      sunsetDates: { 1: "Wed, 01 Jan 2027 00:00:00 GMT" },
    };
    const result = negotiateApiVersion(
      requestWith({ headers: { [API_VERSION_HEADER]: "1" } }),
      policy,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version).toBe(1);
    expect(result.deprecated).toBe(true);
    expect(result.headers.deprecation).toBe("true");
    expect(result.headers["x-chisabot-api-version-deprecated"]).toBe("true");
    expect(result.headers.warning).toContain("deprecated");
    expect(result.headers.sunset).toBe("Wed, 01 Jan 2027 00:00:00 GMT");
    expect(result.headers["x-chisabot-api-version"]).toBe("1");
  });

  test("default policy advertises only the current version", () => {
    expect(API_VERSION_POLICY.supportedVersions).toEqual([API_VERSION]);
    expect(API_VERSION_POLICY.deprecatedVersions).toEqual([]);
  });
});

describe("API version middleware", () => {
  function appWithPolicy(policy?: ApiVersionPolicy) {
    const app = new Hono();
    app.use("/api/*", createApiVersionMiddleware(policy));
    app.get("/api/ping", (context) => context.json({ ok: true }));
    return app;
  }

  test("adds negotiation headers to successful responses", async () => {
    const response = await appWithPolicy().request("/api/ping", {
      headers: { [API_VERSION_HEADER]: "1" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-chisabot-api-version")).toBe("1");
    expect(response.headers.get("x-chisabot-min-client-version")).toBe(
      MIN_CLIENT_VERSION,
    );
    expect(response.headers.get("x-chisabot-supported-api-versions")).toBe("1");
    expect(response.headers.get("vary")).toContain("X-ChisaBot-Api-Version");
  });

  test("returns 426 with supported versions for unsupported requests", async () => {
    const response = await appWithPolicy().request("/api/ping", {
      headers: { [API_VERSION_HEADER]: "99" },
    });
    expect(response.status).toBe(426);
    expect(response.headers.get("x-chisabot-api-version")).toBe("1");
    expect(await response.json()).toMatchObject({
      code: "unsupported_version",
      apiVersion: API_VERSION,
      supportedApiVersions: [API_VERSION],
    });
  });

  test("returns 400 for invalid or conflicting requests", async () => {
    const invalid = await appWithPolicy().request("/api/ping?apiVersion=abc");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "invalid_version" });
    const conflict = await appWithPolicy().request("/api/ping?apiVersion=2", {
      headers: { [API_VERSION_HEADER]: "1" },
    });
    expect(conflict.status).toBe(400);
    expect(await conflict.json()).toMatchObject({ code: "version_conflict" });
  });
});
