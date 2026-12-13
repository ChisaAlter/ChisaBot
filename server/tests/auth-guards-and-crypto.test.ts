import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  buildDesktopLocalAllowedOrigins,
  constantTimeTokenEqual,
  createDesktopLocalRequireUser,
  DESKTOP_LOCAL_COOKIE_NAME,
  DESKTOP_LOCAL_HEADER_NAME,
  verifyDesktopLocalOrigin,
  verifyDesktopLocalRequest,
  verifyDesktopLocalToken,
} from "../src/auth/desktop-local-guard";
import {
  createDevRequireUser,
  DEV_ACTOR,
  singleUserEnabled,
} from "../src/auth/dev-actor";
import {
  DOMAIN_REFUSAL_MESSAGE,
  emailDomainAllowed,
  normalizeDomain,
} from "../src/auth/email-domain";
import {
  actorForIdentity,
  createGatewayRequireUser,
  GATEWAY_IDENTITY_HEADER,
  GatewayReplayCache,
  gatewayClientIp,
  gatewaySecretFromEnvironment,
  gatewayUserEmail,
  isReplayedGatewayIdentity,
  LOCAL_CALLER_HEADER,
  localCallerAuthorized,
  resolveGatewayRequest,
  signGatewayIdentity,
  trustUnsignedLocal,
  verifyGatewayIdentity,
} from "../src/auth/gateway-identity";
import {
  type AppVariables,
  type AuthService,
  createRequireUser,
  type RoleRepository,
  requireAdmin,
} from "../src/auth/guards";
import { mapEntraProfile } from "../src/auth/index";
import { seal, sign, unseal, verify } from "../src/auth/signed-value";

const TEST_SECRET = "0123456789abcdef0123456789abcdef";
const ALT_SECRET = "fedcba9876543210fedcba9876543210";
const FIXED_NOW = Date.parse("2026-06-15T12:00:00.000Z");

function signLegacyHeaderWithoutNonce(
  secret: string,
  payloadObj: Record<string, unknown>,
): string {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const body = `v1.${payload}`;
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

describe("auth/gateway-identity", () => {
  test("signs and verifies valid gateway identities including version and nonce", () => {
    const token = signGatewayIdentity(
      TEST_SECRET,
      { id: "alice_01", name: "  Alice Wang  ", role: "user", version: 3 },
      FIXED_NOW,
    );
    const verified = verifyGatewayIdentity(TEST_SECRET, token, FIXED_NOW);
    expect(verified).not.toBeNull();
    expect(verified?.id).toBe("alice_01");
    expect(verified?.name).toBe("Alice Wang");
    expect(verified?.role).toBe("user");
    expect(verified?.version).toBe(3);
    expect(verified?.issuedAt).toBe(FIXED_NOW);
    expect(verified?.nonce).toBeDefined();
    expect(verified?.nonce?.length).toBeGreaterThanOrEqual(16);
  });

  test("enforces ±2 minute clock skew and rejects tampered/malformed tokens", () => {
    const token = signGatewayIdentity(
      TEST_SECRET,
      { id: "bob-user", name: "Bob", role: "admin" },
      FIXED_NOW,
    );

    expect(
      verifyGatewayIdentity(TEST_SECRET, token, FIXED_NOW + 120_000),
    ).not.toBeNull();
    expect(
      verifyGatewayIdentity(TEST_SECRET, token, FIXED_NOW - 120_000),
    ).not.toBeNull();
    expect(
      verifyGatewayIdentity(TEST_SECRET, token, FIXED_NOW + 120_001),
    ).toBeNull();
    expect(
      verifyGatewayIdentity(TEST_SECRET, token, FIXED_NOW - 120_001),
    ).toBeNull();

    // Wrong secret, empty secret, tampered signature, bad version prefix, oversized header
    expect(verifyGatewayIdentity(ALT_SECRET, token, FIXED_NOW)).toBeNull();
    expect(verifyGatewayIdentity("", token, FIXED_NOW)).toBeNull();
    expect(verifyGatewayIdentity(TEST_SECRET, null, FIXED_NOW)).toBeNull();
    expect(
      verifyGatewayIdentity(TEST_SECRET, `${token}x`, FIXED_NOW),
    ).toBeNull();
    expect(
      verifyGatewayIdentity(
        TEST_SECRET,
        token.replace(/^v1\./, "v2."),
        FIXED_NOW,
      ),
    ).toBeNull();
    expect(
      verifyGatewayIdentity(TEST_SECRET, "v1.onlytwo", FIXED_NOW),
    ).toBeNull();
    expect(
      verifyGatewayIdentity(TEST_SECRET, "a".repeat(1025), FIXED_NOW),
    ).toBeNull();

    // Invalid payload fields signed with the right secret
    const badUser = signLegacyHeaderWithoutNonce(TEST_SECRET, {
      u: "ab",
      r: "user",
      t: FIXED_NOW,
    });
    expect(verifyGatewayIdentity(TEST_SECRET, badUser, FIXED_NOW)).toBeNull();

    const badRole = signLegacyHeaderWithoutNonce(TEST_SECRET, {
      u: "alice",
      r: "superadmin",
      t: FIXED_NOW,
    });
    expect(verifyGatewayIdentity(TEST_SECRET, badRole, FIXED_NOW)).toBeNull();

    const badVersion = signLegacyHeaderWithoutNonce(TEST_SECRET, {
      u: "alice",
      r: "user",
      t: FIXED_NOW,
      v: 0,
    });
    expect(
      verifyGatewayIdentity(TEST_SECRET, badVersion, FIXED_NOW),
    ).toBeNull();

    const badNonce = signLegacyHeaderWithoutNonce(TEST_SECRET, {
      u: "alice",
      r: "user",
      t: FIXED_NOW,
      j: "short",
    });
    expect(verifyGatewayIdentity(TEST_SECRET, badNonce, FIXED_NOW)).toBeNull();

    // Empty name falls back to user id
    const noName = signLegacyHeaderWithoutNonce(TEST_SECRET, {
      u: "alice-fallback",
      n: "   ",
      r: "user",
      t: FIXED_NOW,
    });
    const parsedNoName = verifyGatewayIdentity(TEST_SECRET, noName, FIXED_NOW);
    expect(parsedNoName?.name).toBe("alice-fallback");
  });

  test("GatewayReplayCache enforces single-use, expiry sweep, and capacity eviction", () => {
    const cache = new GatewayReplayCache(2);
    expect(cache.consume("h1", FIXED_NOW + 1_000, FIXED_NOW)).toBe(true);
    expect(cache.consume("h1", FIXED_NOW + 1_000, FIXED_NOW + 500)).toBe(false);
    expect(cache.consume("h1", FIXED_NOW + 1_000, FIXED_NOW + 1_000)).toBe(
      false,
    );
    // Expired entry can be re-consumed (verifyGatewayIdentity rejects expired tokens independently)
    expect(cache.consume("h1", FIXED_NOW + 5_000, FIXED_NOW + 1_001)).toBe(
      true,
    );

    expect(cache.consume("h2", FIXED_NOW + 2_000, FIXED_NOW + 1_001)).toBe(
      true,
    );
    expect(cache.size).toBe(2);

    // Sweeps expired h2 before inserting h3
    expect(cache.consume("h3", FIXED_NOW + 6_000, FIXED_NOW + 2_500)).toBe(
      true,
    );
    expect(cache.size).toBe(2);
    expect(cache.consume("h1", FIXED_NOW + 5_000, FIXED_NOW + 2_500)).toBe(
      false,
    );

    // When all entries are still active, evicts oldest (h1) to stay at capacity 2
    expect(cache.consume("h4", FIXED_NOW + 6_000, FIXED_NOW + 2_600)).toBe(
      true,
    );
    expect(cache.size).toBe(2);
    expect(cache.consume("h3", FIXED_NOW + 6_000, FIXED_NOW + 2_600)).toBe(
      false,
    );
    expect(cache.consume("h4", FIXED_NOW + 6_000, FIXED_NOW + 2_600)).toBe(
      false,
    );
  });

  test("isReplayedGatewayIdentity rejects duplicate nonce tokens and permits legacy nonceless tokens", () => {
    const cache = new GatewayReplayCache(10);
    const signed = signGatewayIdentity(
      TEST_SECRET,
      { id: "alice", name: "Alice", role: "user" },
      FIXED_NOW,
    );
    const headers = new Headers({ [GATEWAY_IDENTITY_HEADER]: signed });

    expect(
      isReplayedGatewayIdentity(TEST_SECRET, headers, cache, FIXED_NOW),
    ).toBe(false);
    expect(
      isReplayedGatewayIdentity(TEST_SECRET, headers, cache, FIXED_NOW + 100),
    ).toBe(true);

    // Legacy token without `j` is not tracked as a replay
    const legacy = signLegacyHeaderWithoutNonce(TEST_SECRET, {
      u: "legacy-user",
      n: "Legacy",
      r: "user",
      t: FIXED_NOW,
    });
    const legacyHeaders = new Headers({ [GATEWAY_IDENTITY_HEADER]: legacy });
    expect(
      isReplayedGatewayIdentity(TEST_SECRET, legacyHeaders, cache, FIXED_NOW),
    ).toBe(false);
    expect(
      isReplayedGatewayIdentity(TEST_SECRET, legacyHeaders, cache, FIXED_NOW),
    ).toBe(false);

    // Invalid or absent header returns false (deferred to resolveGatewayRequest)
    expect(
      isReplayedGatewayIdentity(TEST_SECRET, new Headers(), cache, FIXED_NOW),
    ).toBe(false);
    expect(
      isReplayedGatewayIdentity(
        TEST_SECRET,
        new Headers({ [GATEWAY_IDENTITY_HEADER]: "bad.token.sig" }),
        cache,
        FIXED_NOW,
      ),
    ).toBe(false);
  });

  test("gatewaySecretFromEnvironment reads inline secret or secret file and enforces >=32 chars", () => {
    expect(gatewaySecretFromEnvironment({})).toBeUndefined();
    expect(
      gatewaySecretFromEnvironment({ CHISABOT_GATEWAY_SECRET: TEST_SECRET }),
    ).toBe(TEST_SECRET);
    expect(() =>
      gatewaySecretFromEnvironment({ CHISABOT_GATEWAY_SECRET: "too-short" }),
    ).toThrow("至少 32 个字符");

    const dir = mkdtempSync(join(tmpdir(), "chisabot-gw-secret-"));
    try {
      const secretPath = join(dir, "secret.txt");
      writeFileSync(secretPath, `  ${TEST_SECRET}\n`, "utf8");
      expect(
        gatewaySecretFromEnvironment({
          CHISABOT_GATEWAY_SECRET_FILE: secretPath,
        }),
      ).toBe(TEST_SECRET);

      expect(() =>
        gatewaySecretFromEnvironment({
          CHISABOT_GATEWAY_SECRET_FILE: join(dir, "missing.txt"),
        }),
      ).toThrow("读不到");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gatewayClientIp, localCallerAuthorized, trustUnsignedLocal, actorForIdentity, and resolveGatewayRequest", () => {
    expect(gatewayClientIp(new Headers())).toBeNull();
    expect(
      gatewayClientIp(
        new Headers({
          "x-real-ip": "203.0.113.5",
          "x-forwarded-for": "198.51.100.1, 10.0.0.1",
        }),
      ),
    ).toBe("203.0.113.5");
    expect(
      gatewayClientIp(
        new Headers({ "x-forwarded-for": "198.51.100.2, 10.0.0.1" }),
      ),
    ).toBe("198.51.100.2");
    expect(
      gatewayClientIp(new Headers({ "cf-connecting-ip": "198.51.100.9" })),
    ).toBeNull();

    expect(
      localCallerAuthorized(
        TEST_SECRET,
        new Headers({ [LOCAL_CALLER_HEADER]: TEST_SECRET }),
      ),
    ).toBe(true);
    expect(
      localCallerAuthorized(
        TEST_SECRET,
        new Headers({ [LOCAL_CALLER_HEADER]: ALT_SECRET }),
      ),
    ).toBe(false);
    expect(
      localCallerAuthorized(
        TEST_SECRET,
        new Headers({ [LOCAL_CALLER_HEADER]: "short" }),
      ),
    ).toBe(false);
    expect(localCallerAuthorized("", new Headers())).toBe(false);

    expect(trustUnsignedLocal({})).toBe(false);
    expect(trustUnsignedLocal({ CHISABOT_TRUST_UNSIGNED_LOCAL: "1" })).toBe(
      true,
    );

    // DEV_ACTOR identity maps back to DEV_ACTOR with admin role
    expect(
      actorForIdentity({
        id: DEV_ACTOR.id,
        name: "Ignored",
        role: "user",
        issuedAt: FIXED_NOW,
      }),
    ).toEqual({ ...DEV_ACTOR, role: "admin" });
    expect(gatewayUserEmail("friend-1")).toBe(
      "friend-1@accounts.chisabot.local",
    );

    // Valid signed identity
    const signed = signGatewayIdentity(
      TEST_SECRET,
      { id: "friend-1", name: "Friend", role: "user", version: 2 },
      FIXED_NOW,
    );
    expect(
      resolveGatewayRequest(
        TEST_SECRET,
        new Headers({ [GATEWAY_IDENTITY_HEADER]: signed }),
        FIXED_NOW,
        {},
      ),
    ).toEqual({
      kind: "actor",
      actor: {
        id: "friend-1",
        email: "friend-1@accounts.chisabot.local",
        name: "Friend",
        role: "user",
      },
      version: 2,
    });

    // Invalid identity header -> refuse even if local caller is present
    expect(
      resolveGatewayRequest(
        TEST_SECRET,
        new Headers({
          [GATEWAY_IDENTITY_HEADER]: "v1.invalid.sig",
          [LOCAL_CALLER_HEADER]: TEST_SECRET,
        }),
        FIXED_NOW,
        {},
      ),
    ).toEqual({ kind: "refuse" });

    // Proxied request without identity header -> refuse even with local caller or trustUnsignedLocal
    expect(
      resolveGatewayRequest(
        TEST_SECRET,
        new Headers({
          "x-forwarded-for": "203.0.113.10",
          [LOCAL_CALLER_HEADER]: TEST_SECRET,
        }),
        FIXED_NOW,
        { CHISABOT_TRUST_UNSIGNED_LOCAL: "1" },
      ),
    ).toEqual({ kind: "refuse" });
    expect(
      resolveGatewayRequest(
        TEST_SECRET,
        new Headers({
          "x-real-ip": "203.0.113.10",
          [LOCAL_CALLER_HEADER]: TEST_SECRET,
        }),
        FIXED_NOW,
        { CHISABOT_TRUST_UNSIGNED_LOCAL: "1" },
      ),
    ).toEqual({ kind: "refuse" });

    // Direct local caller authorized -> DEV_ACTOR
    expect(
      resolveGatewayRequest(
        TEST_SECRET,
        new Headers({ [LOCAL_CALLER_HEADER]: TEST_SECRET }),
        FIXED_NOW,
        {},
      ),
    ).toEqual({ kind: "actor", actor: DEV_ACTOR });

    // Direct unsigned fallback when CHISABOT_TRUST_UNSIGNED_LOCAL=1
    expect(
      resolveGatewayRequest(TEST_SECRET, new Headers(), FIXED_NOW, {
        CHISABOT_TRUST_UNSIGNED_LOCAL: "1",
      }),
    ).toEqual({ kind: "actor", actor: DEV_ACTOR });

    // Direct unsigned without flag -> refuse
    expect(
      resolveGatewayRequest(TEST_SECRET, new Headers(), FIXED_NOW, {}),
    ).toEqual({ kind: "refuse" });
  });

  test("createGatewayRequireUser middleware enforces auth and honours provision result", async () => {
    let capturedMeta: { version?: number; issuedAt?: number } | undefined;
    let nextProvisionResult: "pass" | "downgrade" | "revoke" = "pass";

    const app = new Hono<{ Variables: AppVariables }>();
    app.use(
      "*",
      createGatewayRequireUser(TEST_SECRET, async (actor, meta) => {
        capturedMeta = meta;
        if (nextProvisionResult === "revoke") return null;
        if (nextProvisionResult === "downgrade") {
          return { ...actor, role: "user" };
        }
        return actor;
      }),
    );
    app.get("/whoami", (c) => c.json({ actor: c.var.actor }));

    // Unauthenticated -> 401 with chisabotAuthRequired marker
    const unauth = await app.request("/whoami");
    expect(unauth.status).toBe(401);
    const unauthBody = (await unauth.json()) as {
      ok: boolean;
      chisabotAuthRequired?: boolean;
    };
    expect(unauthBody.ok).toBe(false);
    expect(unauthBody.chisabotAuthRequired).toBe(true);

    // Valid signed request -> 200 and effective actor override works
    const token = signGatewayIdentity(TEST_SECRET, {
      id: "friend-2",
      name: "Friend Two",
      role: "admin",
      version: 5,
    });
    nextProvisionResult = "downgrade";
    const okRes = await app.request("/whoami", {
      headers: { [GATEWAY_IDENTITY_HEADER]: token },
    });
    expect(okRes.status).toBe(200);
    expect(capturedMeta?.version).toBe(5);
    expect(typeof capturedMeta?.issuedAt).toBe("number");
    const okBody = (await okRes.json()) as { actor: { role: string } };
    expect(okBody.actor.role).toBe("user");

    // Revoked user (provision returns null) -> 401
    nextProvisionResult = "revoke";
    const revokedRes = await app.request("/whoami", {
      headers: { [GATEWAY_IDENTITY_HEADER]: token },
    });
    expect(revokedRes.status).toBe(401);
  });
});

describe("auth/desktop-local-guard", () => {
  const TOKEN = "desktop-session-token-secret-xyz";
  const allowedOrigins = buildDesktopLocalAllowedOrigins(3001, [
    "https://App.Local.Test:8443/path-ignored",
    "ftp://evil.example",
    "null",
    "not a url",
  ]);

  test("buildDesktopLocalAllowedOrigins normalizes loopback and valid extra origins", () => {
    expect(allowedOrigins.has("http://127.0.0.1:3001")).toBe(true);
    expect(allowedOrigins.has("http://localhost:3001")).toBe(true);
    expect(allowedOrigins.has("http://[::1]:3001")).toBe(true);
    expect(allowedOrigins.has("https://app.local.test:8443")).toBe(true);
    expect(allowedOrigins.has("ftp://evil.example")).toBe(false);
    expect(allowedOrigins.has("null")).toBe(false);
  });

  test("constantTimeTokenEqual checks exact UTF-8 equality", () => {
    expect(constantTimeTokenEqual(TOKEN, TOKEN)).toBe(true);
    expect(constantTimeTokenEqual(TOKEN, `${TOKEN}a`)).toBe(false);
    expect(
      constantTimeTokenEqual(TOKEN, `${TOKEN.slice(0, -1)}a`),
    ).toBe(false);
    expect(constantTimeTokenEqual("", TOKEN)).toBe(false);
    expect(constantTimeTokenEqual(TOKEN, "")).toBe(false);
  });

  test("verifyDesktopLocalToken prioritizes header over cookie and decodes cookie values", () => {
    const encodedToken = "tok%2Bvalue%3D1";
    const decodedToken = "tok+value=1";

    expect(
      verifyDesktopLocalToken(
        new Headers({
          cookie: `other=1; ${DESKTOP_LOCAL_COOKIE_NAME}=${encodedToken}`,
        }),
        decodedToken,
      ),
    ).toBe(true);

    // Header takes precedence: bad header fails even when cookie is valid
    expect(
      verifyDesktopLocalToken(
        new Headers({
          [DESKTOP_LOCAL_HEADER_NAME]: "wrong-header-token",
          cookie: `${DESKTOP_LOCAL_COOKIE_NAME}=${TOKEN}`,
        }),
        TOKEN,
      ),
    ).toBe(false);

    // Valid header succeeds even when cookie is wrong
    expect(
      verifyDesktopLocalToken(
        new Headers({
          [DESKTOP_LOCAL_HEADER_NAME]: TOKEN,
          cookie: `${DESKTOP_LOCAL_COOKIE_NAME}=wrong-cookie`,
        }),
        TOKEN,
      ),
    ).toBe(true);

    expect(verifyDesktopLocalToken(new Headers(), TOKEN)).toBe(false);
    expect(verifyDesktopLocalToken(new Headers(), "")).toBe(false);
  });

  test("verifyDesktopLocalOrigin and verifyDesktopLocalRequest enforce Origin on state-changing methods", () => {
    expect(verifyDesktopLocalOrigin(new Headers(), allowedOrigins)).toBe(true);
    expect(
      verifyDesktopLocalOrigin(
        new Headers({ origin: "http://LOCALHOST:3001" }),
        allowedOrigins,
      ),
    ).toBe(true);
    expect(
      verifyDesktopLocalOrigin(
        new Headers({ origin: "https://evil.example" }),
        allowedOrigins,
      ),
    ).toBe(false);
    expect(
      verifyDesktopLocalOrigin(
        new Headers({ origin: "null" }),
        allowedOrigins,
      ),
    ).toBe(false);

    // GET allows cross-origin if token matches
    expect(
      verifyDesktopLocalRequest(
        {
          method: "GET",
          headers: new Headers({
            origin: "https://evil.example",
            [DESKTOP_LOCAL_HEADER_NAME]: TOKEN,
          }),
        },
        TOKEN,
        allowedOrigins,
      ),
    ).toEqual({ ok: true });

    // POST/PUT/PATCH/DELETE reject untrusted Origin with 403 even with valid token
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const verdict = verifyDesktopLocalRequest(
        {
          method,
          headers: new Headers({
            origin: "https://evil.example",
            [DESKTOP_LOCAL_HEADER_NAME]: TOKEN,
          }),
        },
        TOKEN,
        allowedOrigins,
      );
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.status).toBe(403);
      }
    }

    // Missing token -> 401
    const missingToken = verifyDesktopLocalRequest(
      {
        method: "POST",
        headers: new Headers({ origin: "http://127.0.0.1:3001" }),
      },
      TOKEN,
      allowedOrigins,
    );
    expect(missingToken.ok).toBe(false);
    if (!missingToken.ok) {
      expect(missingToken.status).toBe(401);
    }
  });

  test("createDesktopLocalRequireUser middleware enforces 403/401 and sets DEV_ACTOR", async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use(
      "*",
      createDesktopLocalRequireUser(TOKEN, [
        "http://127.0.0.1:3001",
        "http://localhost:3001",
      ]),
    );
    app.post("/mutate", (c) => c.json({ actorId: c.var.actor.id }));

    const badOrigin = await app.request("/mutate", {
      method: "POST",
      headers: {
        origin: "https://attacker.invalid",
        [DESKTOP_LOCAL_HEADER_NAME]: TOKEN,
      },
    });
    expect(badOrigin.status).toBe(403);

    const badToken = await app.request("/mutate", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3001",
        [DESKTOP_LOCAL_HEADER_NAME]: "wrong",
      },
    });
    expect(badToken.status).toBe(401);

    const ok = await app.request("/mutate", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3001",
        cookie: `${DESKTOP_LOCAL_COOKIE_NAME}=${TOKEN}`,
      },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ actorId: DEV_ACTOR.id });
  });
});

describe("auth/signed-value", () => {
  const ENC_KEY = Buffer.alloc(32, 7).toString("base64");
  const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");

  test("sign and verify enforce label scoping, key isolation, and tamper detection", () => {
    const payload = "run-123.user-456.extra";
    const signed = sign(payload, ENC_KEY, "agent-run-assertion");
    expect(verify(signed, ENC_KEY, "agent-run-assertion")).toBe(payload);

    // Cross-label, wrong key, tampered value, tampered sig, empty/malformed
    expect(verify(signed, ENC_KEY, "other-label")).toBeNull();
    expect(verify(signed, OTHER_KEY, "agent-run-assertion")).toBeNull();
    expect(
      verify(`x${signed}`, ENC_KEY, "agent-run-assertion"),
    ).toBeNull();
    const flipped = `${signed.slice(0, -1)}${signed.endsWith("A") ? "B" : "A"}`;
    expect(verify(flipped, ENC_KEY, "agent-run-assertion")).toBeNull();
    expect(verify(undefined, ENC_KEY, "agent-run-assertion")).toBeNull();
    expect(verify("nodot", ENC_KEY, "agent-run-assertion")).toBeNull();
    expect(verify(".leadingdot", ENC_KEY, "agent-run-assertion")).toBeNull();
  });

  test("seal and unseal provide AES-256-GCM confidentiality and cross-label tamper rejection", async () => {
    const secretText = "oauth-refresh-token-super-secret-value";
    const sealed = await seal(secretText, ENC_KEY, "oauth-state");
    expect(sealed).not.toContain(secretText);
    expect(await unseal(sealed, ENC_KEY, "oauth-state")).toBe(secretText);

    // Cross-label, wrong key, tampered ciphertext, malformed input
    expect(await unseal(sealed, ENC_KEY, "different-label")).toBeNull();
    expect(await unseal(sealed, OTHER_KEY, "oauth-state")).toBeNull();
    const mid = Math.floor(sealed.length / 2);
    const tampered = `${sealed.slice(0, mid)}${sealed[mid] === "A" ? "B" : "A"}${sealed.slice(mid + 1)}`;
    expect(await unseal(tampered, ENC_KEY, "oauth-state")).toBeNull();
    expect(await unseal(undefined, ENC_KEY, "oauth-state")).toBeNull();
    expect(await unseal("not-valid-envelope", ENC_KEY, "oauth-state")).toBeNull();
  });
});

describe("auth/email-domain", () => {
  test("normalizeDomain canonicalizes case, leading @, trailing dots, and IDNA punycode", () => {
    expect(normalizeDomain("  @EXAMPLE.COM.  ")).toBe("example.com");
    expect(normalizeDomain("münchen.de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeDomain("XN--MNCHEN-3YA.DE")).toBe("xn--mnchen-3ya.de");
    expect(normalizeDomain("   ")).toBeUndefined();
    expect(normalizeDomain("@@@...")).toBeUndefined();
  });

  test("emailDomainAllowed enforces exact match, quoted local parts, and rejects multi-@ spoofing", () => {
    expect(emailDomainAllowed("anyone@anywhere.test", [])).toBe(true);
    expect(emailDomainAllowed(null, [])).toBe(true);

    const allowed = ["@Example.COM.", "münchen.de"];
    expect(emailDomainAllowed("alice@EXAMPLE.com", allowed)).toBe(true);
    expect(emailDomainAllowed('"a@b"@example.com', allowed)).toBe(true);
    expect(emailDomainAllowed("hans@xn--mnchen-3ya.de", allowed)).toBe(true);

    // Negative security boundaries
    expect(emailDomainAllowed("attacker@evil.test@example.com", allowed)).toBe(
      false,
    );
    expect(emailDomainAllowed("alice@sub.example.com", allowed)).toBe(false);
    expect(emailDomainAllowed("alice@evil-example.com", allowed)).toBe(false);
    expect(emailDomainAllowed("@example.com", allowed)).toBe(false);
    expect(emailDomainAllowed("no-at-sign", allowed)).toBe(false);
    expect(emailDomainAllowed(null, allowed)).toBe(false);
    expect(emailDomainAllowed(undefined, allowed)).toBe(false);
    expect(DOMAIN_REFUSAL_MESSAGE).toContain("email domain");
  });
});

describe("auth/guards, auth/dev-actor, and mapEntraProfile", () => {
  test("createRequireUser and requireAdmin enforce 401/403 and admin precedence", async () => {
    let sessionResult: Awaited<ReturnType<AuthService["api"]["getSession"]>> =
      null;
    let disableCookieCacheSeen: boolean | undefined;
    let repoRoles: Array<"admin" | "user"> = [];

    const auth: AuthService = {
      handler: () => new Response("ok"),
      api: {
        async getSession(input) {
          disableCookieCacheSeen = input.query?.disableCookieCache;
          return sessionResult;
        },
      },
    };
    const roleRepository: RoleRepository = {
      async rolesForUser() {
        return repoRoles;
      },
    };

    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", createRequireUser(auth, roleRepository));
    app.get("/me", (c) => c.json({ actor: c.var.actor }));
    app.get("/admin", (c) => {
      const denied = requireAdmin(c);
      if (denied) return denied;
      return c.json({ ok: true });
    });

    // No session -> 401
    const noSession = await app.request("/me");
    expect(noSession.status).toBe(401);
    expect(disableCookieCacheSeen).toBe(true);

    // Session with no roles -> 403
    sessionResult = {
      user: { id: "u1", email: "u1@example.com", name: "User One" },
    };
    repoRoles = [];
    const noRole = await app.request("/me");
    expect(noRole.status).toBe(403);

    // User role -> /me 200, /admin 403
    repoRoles = ["user"];
    expect((await app.request("/me")).status).toBe(200);
    expect((await app.request("/admin")).status).toBe(403);

    // Both user and admin in repo -> admin wins
    repoRoles = ["user", "admin"];
    const adminRes = await app.request("/admin");
    expect(adminRes.status).toBe(200);

    // Verified session.user.role bypasses repository lookup
    repoRoles = [];
    sessionResult = {
      user: { id: "u2", email: "u2@example.com", role: "admin" },
    };
    expect((await app.request("/admin")).status).toBe(200);
  });

  test("singleUserEnabled and createDevRequireUser behave deterministically", async () => {
    expect(singleUserEnabled({}, true)).toBe(false);
    expect(
      singleUserEnabled({ CHISABOT_SINGLE_USER: "true" }, false),
    ).toBe(true);
    expect(
      singleUserEnabled({ CHISABOT_DEV_NO_AUTH: "true" }, false),
    ).toBe(true);
    expect(() => singleUserEnabled({}, false)).toThrow(
      "No identity provider is configured",
    );

    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", createDevRequireUser());
    app.get("/dev", (c) => c.json({ actor: c.var.actor }));
    const res = await app.request("/dev");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ actor: DEV_ACTOR });
  });

  test("mapEntraProfile resolves email -> upn -> preferred_username and refuses missing addresses", () => {
    expect(
      mapEntraProfile({
        email: "direct@contoso.com",
        upn: "upn@contoso.com",
        preferred_username: "pref@contoso.com",
      }),
    ).toEqual({ email: "direct@contoso.com" });

    expect(
      mapEntraProfile({
        email: "not-an-email",
        upn: "upn@contoso.com",
        preferred_username: "pref@contoso.com",
      }),
    ).toEqual({ email: "upn@contoso.com" });

    expect(
      mapEntraProfile({
        preferred_username: "pref@contoso.com",
      }),
    ).toEqual({ email: "pref@contoso.com" });

    const origError = console.error;
    console.error = () => {};
    try {
      expect(mapEntraProfile({ sub: "12345", name: "No Email" })).toEqual({});
    } finally {
      console.error = origError;
    }
  });
});
