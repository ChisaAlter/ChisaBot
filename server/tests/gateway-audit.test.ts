import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthApp } from "../../deploy/public/auth/server";

const ORIGIN = "https://chisabot.invalid";
const ADMIN_PASSWORD = "admin-pass-123";
const SECRET = "0123456789abcdef0123456789abcdef";

let dir = "";
let app: ReturnType<typeof createAuthApp>;
let cookie = "";
const pushedAuditEvents: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "chisabot-gateway-audit-"));
  const passwordHash = await Bun.password.hash(ADMIN_PASSWORD, {
    algorithm: "argon2id",
    memoryCost: 4096,
    timeCost: 1,
  });
  app = createAuthApp({
    databasePath: join(dir, "auth.sqlite"),
    username: "admin",
    passwordHash,
    publicOrigin: ORIGIN,
    identitySecret: SECRET,
    invites: true,
    appUrl: "http://127.0.0.1:3001",
    skipAppIdentityCheck: true,
    hashOptions: { memoryCost: 4096, timeCost: 1 },
    appFetch: async (input, init) => {
      const url = new URL(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/api/internal/gateway/account-role") {
        return Response.json({
          ok: true,
          applied: true,
          version: body.version ?? 1,
        });
      }
      if (url.pathname === "/api/internal/gateway/audit-events") {
        for (const event of body.events ?? []) pushedAuditEvents.push(event);
        return Response.json({
          ok: true,
          accepted: (body.events ?? []).length,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const login = await app.fetch(
    new Request(`${ORIGIN}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ username: "admin", password: ADMIN_PASSWORD }),
    }),
  );
  expect(login.status).toBe(200);
  const setCookie = login.headers.get("set-cookie") ?? "";
  cookie = setCookie.split(";")[0] ?? "";
  expect(cookie).toContain("__Host-chisabot_session=");
}, 30000);

afterAll(async () => {
  app?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function adminRequest(
  path: string,
  method: string,
  body?: unknown,
): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        Origin: ORIGIN,
        Cookie: cookie,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function flushAll() {
  for (let i = 0; i < 10; i += 1) {
    const result = await app.flushGatewayAudit();
    if (result.remaining === 0) return;
  }
}

describe("gateway account operations audit", () => {
  test("records admin account, invite and password operations and pushes them to the app", async () => {
    expect(
      (
        await adminRequest("/auth/admin/invites-enabled", "PUT", {
          enabled: true,
        })
      ).status,
    ).toBe(200);

    const created = await adminRequest("/auth/admin/accounts", "POST", {
      username: "alice",
      displayName: "Alice",
      password: "alice-pass-123",
      role: "user",
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      account: { id: string };
    };
    const accountId = createdBody.account.id;

    expect(
      (
        await adminRequest(`/auth/admin/accounts/${accountId}`, "PATCH", {
          role: "admin",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await adminRequest(`/auth/admin/accounts/${accountId}`, "PATCH", {
          disabled: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await adminRequest(`/auth/admin/accounts/${accountId}`, "PATCH", {
          password: "new-alice-pass-456",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await adminRequest(
          `/auth/admin/accounts/${accountId}/reset`,
          "POST",
          {},
        )
      ).status,
    ).toBe(201);

    const invite = await adminRequest("/auth/admin/invites", "POST", {
      role: "user",
      hours: 24,
      note: "for bob",
    });
    expect(invite.status).toBe(201);
    const inviteBody = (await invite.json()) as {
      invite: { id: string; url: string };
    };
    expect(
      (
        await adminRequest(
          `/auth/admin/invites/${inviteBody.invite.id}`,
          "DELETE",
        )
      ).status,
    ).toBe(200);

    const inviteToken = new URL(inviteBody.invite.url).searchParams.get(
      "invite",
    );
    const accepted = await app.fetch(
      new Request(`${ORIGIN}/auth/invite`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({
          token: inviteToken,
          username: "bob",
          password: "bob-pass-123",
        }),
      }),
    );
    // The invite was revoked above, so this is refused; create a fresh one to accept.
    expect(accepted.status).toBe(404);
    const freshInvite = await adminRequest("/auth/admin/invites", "POST", {
      role: "user",
      hours: 24,
    });
    const freshBody = (await freshInvite.json()) as {
      invite: { url: string };
    };
    const freshToken = new URL(freshBody.invite.url).searchParams.get("invite");
    const acceptedFresh = await app.fetch(
      new Request(`${ORIGIN}/auth/invite`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({
          token: freshToken,
          username: "bob",
          password: "bob-pass-123",
        }),
      }),
    );
    expect(acceptedFresh.status).toBe(200);

    expect(
      (await adminRequest(`/auth/admin/accounts/${accountId}`, "DELETE"))
        .status,
    ).toBe(200);

    await flushAll();
    const types = pushedAuditEvents.map((event) => event.eventType);
    expect(types).toContain("gateway.invites_toggled");
    expect(types).toContain("gateway.account_created");
    expect(types).toContain("gateway.account_updated");
    expect(types).toContain("gateway.password_reset_requested");
    expect(types).toContain("gateway.invite_created");
    expect(types).toContain("gateway.invite_revoked");
    expect(types).toContain("gateway.invite_used");
    expect(types).toContain("gateway.account_deleted");

    const updated = pushedAuditEvents.filter(
      (event) => event.eventType === "gateway.account_updated",
    );
    expect(updated.length).toBeGreaterThanOrEqual(3);
    const serialized = JSON.stringify(pushedAuditEvents);
    expect(serialized).not.toContain("alice-pass-123");
    expect(serialized).not.toContain("new-alice-pass-456");
    expect(serialized).not.toContain("bob-pass-123");
    for (const event of pushedAuditEvents) {
      if (event.eventType === "gateway.invite_used") {
        expect(event.actorName).toBe("bob");
        expect(String(event.actorUserId)).toMatch(/^u_/);
        continue;
      }
      expect(event.actorUserId).toBe("dev-local-user");
      expect(event.actorName).toBe("admin");
    }
  }, 30000);
});
