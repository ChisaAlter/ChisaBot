import { describe, expect, test } from "bun:test";
import {
  accessFor,
  CatalogueTransportUnroutableError,
  ServerRowAmbiguousError,
} from "../src/plugins/access";
import type { CatalogueEntry } from "../src/plugins/catalogue";
import { inspectToolArguments } from "../src/plugins/content-governance";

function makeCatalogueEntry(
  overrides: Partial<CatalogueEntry> = {},
): CatalogueEntry {
  return {
    key: "demo",
    title: "Demo",
    vendor: "Demo Inc",
    summary: "Demo server",
    host: "mcp.demo.example",
    path: "/mcp",
    writeTools: [],
    docsUrl: "https://demo.example/docs",
    auth: { kind: "none" },
    ...overrides,
  };
}

describe("plugins/content-governance inspectToolArguments", () => {
  test("passes benign structured arguments without false positives", () => {
    const res = inspectToolArguments({
      query: "quarterly revenue report",
      filters: [{ field: "region", values: ["apac", "emea"] }],
      emptySecret: "",
      nullableToken: null,
      count: 42,
    });
    expect(res).toEqual({ safe: true });
  });

  test("detects sensitive field names including x- prefixes, PEM keys, Basic/Bearer headers, and provider tokens without echoing secret values", () => {
    const basicVal = `Basic ${Buffer.from("alice:supersecret", "utf8").toString("base64")}`;
    const bearerVal = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_payload";
    const openAiKey = "sk-proj1234567890abcdefghijklmnop";
    const ghToken = "ghp_1234567890abcdefghijklmnop";
    const awsKey = "AKIA1234567890ABCDEF";
    const slackToken = "xoxb-1234567890-abcdefghij";
    const pemKey = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";

    const res = inspectToolArguments({
      headers: {
        "X-Api-Key": "my-secret-api-key",
        "x-auth-token": "another-secret",
        note: basicVal,
        alt: bearerVal,
      },
      nested: [
        { blob: openAiKey },
        { blob: ghToken },
        { blob: awsKey },
        { blob: slackToken },
        { blob: pemKey },
      ],
      [openAiKey]: "value-under-secret-key",
    });

    expect(res.safe).toBe(false);
    if (res.safe) throw new Error("expected unsafe");
    expect(res.reason).toBe("sensitive_content");

    const categories = new Set(res.findings.map((f) => f.category));
    expect(categories.has("credential_field")).toBe(true);
    expect(categories.has("authorization_header")).toBe(true);
    expect(categories.has("provider_token")).toBe(true);
    expect(categories.has("private_key")).toBe(true);

    // Findings must only expose sanitized structural paths and NEVER leak secret values
    const serializedFindings = JSON.stringify(res.findings);
    for (const secret of [
      "my-secret-api-key",
      "another-secret",
      "supersecret",
      openAiKey,
      ghToken,
      awsKey,
      slackToken,
      "MIIEowIBAAKCAQEA",
    ]) {
      expect(serializedFindings).not.toContain(secret);
    }
    expect(res.findings.some((f) => f.path.includes("[property]"))).toBe(
      true,
    );
  });

  test("fails closed with inspection_limit on cyclic objects, depth > 20, node count > 2000, and string > 64 KiB", () => {
    // 1. Cyclic object
    const cyclic: Record<string, unknown> = { ok: 1 };
    cyclic.self = cyclic;
    expect(inspectToolArguments(cyclic)).toEqual({
      safe: false,
      reason: "inspection_limit",
      findings: [],
    });

    // 2. Excess nesting depth (> 20)
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 25; i++) {
      deep = { child: deep };
    }
    expect(inspectToolArguments(deep)).toEqual({
      safe: false,
      reason: "inspection_limit",
      findings: [],
    });

    // 3. Excess node count (> 2000)
    const many = { items: Array.from({ length: 2050 }, (_, i) => i) };
    expect(inspectToolArguments(many)).toEqual({
      safe: false,
      reason: "inspection_limit",
      findings: [],
    });

    // 4. Excess string length (> 64 KiB)
    expect(
      inspectToolArguments({ big: "a".repeat(64 * 1024 + 1) }),
    ).toEqual({
      safe: false,
      reason: "inspection_limit",
      findings: [],
    });
  });
});

describe("plugins/access accessFor exhaustive matrix", () => {
  test("resolves curated entries across all auth kinds (none, deployment-bearer, user-oauth, builtin)", () => {
    const baseRow = {
      provenance: "curated",
      url: "https://mcp.demo.example/mcp",
      authScheme: null,
    };

    expect(
      accessFor(baseRow, makeCatalogueEntry({ auth: { kind: "none" } })),
    ).toEqual({
      transport: "mcp",
      credential: "none",
      reachedAs: "deployment",
      toolkit: null,
    });

    expect(
      accessFor(
        baseRow,
        makeCatalogueEntry({ auth: { kind: "deployment-bearer" } }),
      ),
    ).toEqual({
      transport: "mcp",
      credential: "deployment-token",
      reachedAs: "deployment",
      toolkit: null,
    });

    expect(
      accessFor(
        baseRow,
        makeCatalogueEntry({
          auth: {
            kind: "user-oauth",
            authorizationUrl: "https://auth.demo.example/authorize",
            tokenUrl: "https://auth.demo.example/token",
            revokeUrl: "https://auth.demo.example/revoke",
            scopes: ["read"],
          },
        }),
      ),
    ).toEqual({
      transport: "mcp",
      credential: "person-oauth",
      reachedAs: "person",
      toolkit: null,
    });

    expect(
      accessFor(
        baseRow,
        makeCatalogueEntry({
          transport: "builtin-routines",
          auth: { kind: "builtin" },
        }),
      ),
    ).toEqual({
      transport: "builtin-routines",
      credential: "none",
      reachedAs: "person",
      toolkit: null,
    });
  });

  test("resolves custom URL servers and Composio rows (NO_AUTH vs credentialed vs unknown scheme)", () => {
    // Custom URL MCP server
    expect(
      accessFor(
        {
          provenance: "custom",
          url: "https://custom-mcp.example.com/sse",
          authScheme: null,
        },
        null,
      ),
    ).toEqual({
      transport: "mcp",
      credential: "deployment-token",
      reachedAs: "deployment",
      toolkit: null,
    });

    // Composio NO_AUTH -> reachedAs deployment
    expect(
      accessFor(
        {
          provenance: "composio",
          url: "composio://hackernews",
          authScheme: "NO_AUTH",
        },
        null,
      ),
    ).toEqual({
      transport: "composio",
      credential: "brokered",
      reachedAs: "deployment",
      toolkit: "hackernews",
    });

    // Composio OAUTH2 / API_KEY / null scheme -> reachedAs person
    for (const scheme of ["OAUTH2", "API_KEY", null, "UNKNOWN_SCHEME"]) {
      expect(
        accessFor(
          {
            provenance: "composio",
            url: "composio://gmail",
            authScheme: scheme,
          },
          null,
        ),
      ).toEqual({
        transport: "composio",
        credential: "brokered",
        reachedAs: "person",
        toolkit: "gmail",
      });
    }
  });

  test("throws ServerRowAmbiguousError and CatalogueTransportUnroutableError on contradictory configs", () => {
    // Curated entry paired with composio provenance -> ServerRowAmbiguousError
    expect(() =>
      accessFor(
        {
          provenance: "composio",
          url: "composio://notion",
          authScheme: "OAUTH2",
        },
        makeCatalogueEntry({ key: "notion" }),
      ),
    ).toThrow(ServerRowAmbiguousError);

    // Catalogue entry declaring transport: "composio" -> CatalogueTransportUnroutableError
    const badEntry = makeCatalogueEntry({
      key: "bad",
      transport: "composio" as unknown as CatalogueEntry["transport"],
    });
    expect(() =>
      accessFor(
        {
          provenance: "curated",
          url: "https://mcp.demo.example/mcp",
          authScheme: null,
        },
        badEntry,
      ),
    ).toThrow(CatalogueTransportUnroutableError);
  });
});
