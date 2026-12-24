import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuthConfig, createAuthApp } from "../auth/server";

const ORIGIN = "https://gateway.test";
const ADMIN_PASSWORD = "AdminPass1!";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const HASH_OPTIONS = { memoryCost: 8192, timeCost: 1 };

function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error("invalid base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totpCode(secretBase32: string, stepOffset = 0): string {
  const secret = decodeBase32(secretBase32);
  const step = Math.floor(Date.now() / 30_000) + stepOffset;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function cookieFrom(response: Response, name: string): string {
  const cookies = response.headers.getSetCookie?.() ?? [];
  const match = cookies.find((cookie) => cookie.startsWith(`${name}=`));
  if (!match) return "";
  const pair = match.split(";")[0] ?? "";
  const value = pair.slice(name.length + 1);
  return value ? pair : "";
}

const apps: Array<ReturnType<typeof createAuthApp>> = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function adminHash(): Promise<string> {
  return Bun.password.hash(ADMIN_PASSWORD, {
    algorithm: "argon2id",
    ...HASH_OPTIONS,
  });
}

async function buildApp(overrides: Partial<AuthConfig> = {}) {
  const app = createAuthApp({
    databasePath: ":memory:",
    username: "admin",
    passwordHash: await adminHash(),
    publicOrigin: ORIGIN,
    identitySecret: "s".repeat(32),
    skipAppIdentityCheck: true,
    hashOptions: HASH_OPTIONS,
    ...overrides,
  });
  apps.push(app);
  return app;
}

async function request(
  app: ReturnType<typeof createAuthApp>,
  path: string,
  init: RequestInit & { client?: string } = {},
) {
  const headers: Record<string, string> = {
    origin: ORIGIN,
    "x-chisabot-client": init.client ?? "203.0.113.5",
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body !== undefined && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  const response = await app.fetch(
    new Request(`${ORIGIN}${path}`, { ...init, headers }),
  );
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { response, text, json };
}

async function login(
  app: ReturnType<typeof createAuthApp>,
  username: string,
  password: string,
  client = "203.0.113.5",
) {
  return request(app, "/auth/login", {
    method: "POST",
    client,
    body: JSON.stringify({ username, password, remember: false, next: "/" }),
  });
}

describe("gateway TOTP two-factor authentication", () => {
  test("enables TOTP, requires it at login, accepts backup codes, and disables", async () => {
    const app = await buildApp();
    const first = await login(app, "admin", ADMIN_PASSWORD);
    expect(first.response.status).toBe(200);
    const sessionCookie = cookieFrom(first.response, "__Host-chisabot_session");
    expect(sessionCookie).not.toBe("");

    const statusBefore = await request(app, "/auth/2fa/status", {
      headers: { cookie: sessionCookie },
    });
    expect(statusBefore.json).toMatchObject({
      ok: true,
      enabled: false,
      backupCodesRemaining: 0,
    });

    const setup = await request(app, "/auth/2fa/setup", {
      method: "POST",
      headers: { cookie: sessionCookie },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    expect(setup.response.status).toBe(200);
    const secret = String(setup.json?.secret ?? "");
    expect(secret).not.toBe("");
    expect(String(setup.json?.otpauthUrl ?? "")).toContain("otpauth://totp/");

    const enable = await request(app, "/auth/2fa/enable", {
      method: "POST",
      headers: { cookie: sessionCookie },
      body: JSON.stringify({ code: totpCode(secret) }),
    });
    expect(enable.response.status).toBe(200);
    const backupCodes = (enable.json?.backupCodes as string[]) ?? [];
    expect(backupCodes.length).toBe(10);

    const statusAfter = await request(app, "/auth/2fa/status", {
      headers: { cookie: sessionCookie },
    });
    expect(statusAfter.json).toMatchObject({
      ok: true,
      enabled: true,
      backupCodesRemaining: 10,
    });

    const challenged = await login(app, "admin", ADMIN_PASSWORD);
    expect(challenged.response.status).toBe(200);
    expect(challenged.json).toMatchObject({ ok: true, requiresTotp: true });
    expect(cookieFrom(challenged.response, "__Host-chisabot_session")).toBe("");
    const challengeCookie = cookieFrom(
      challenged.response,
      "__Host-chisabot_2fa",
    );
    expect(challengeCookie).not.toBe("");

    const verified = await request(app, "/auth/login/totp", {
      method: "POST",
      headers: { cookie: challengeCookie },
      body: JSON.stringify({
        code: totpCode(secret, 1),
        remember: true,
        next: "/",
      }),
    });
    expect(verified.response.status).toBe(200);
    const verifiedCookie = cookieFrom(
      verified.response,
      "__Host-chisabot_session",
    );
    expect(verifiedCookie).not.toBe("");

    const sessions = await request(app, "/auth/sessions", {
      headers: { cookie: verifiedCookie },
    });
    expect(sessions.response.status).toBe(200);
    const sessionList =
      (sessions.json?.sessions as Array<{ current: boolean }>) ?? [];
    expect(sessionList.length).toBeGreaterThanOrEqual(1);
    expect(sessionList.some((session) => session.current)).toBe(true);

    const challengedAgain = await login(app, "admin", ADMIN_PASSWORD);
    const challengeCookieAgain = cookieFrom(
      challengedAgain.response,
      "__Host-chisabot_2fa",
    );
    const backupLogin = await request(app, "/auth/login/totp", {
      method: "POST",
      headers: { cookie: challengeCookieAgain },
      body: JSON.stringify({ code: backupCodes[0], next: "/" }),
    });
    expect(backupLogin.response.status).toBe(200);
    expect(
      cookieFrom(backupLogin.response, "__Host-chisabot_session"),
    ).not.toBe("");

    const challengedThird = await login(app, "admin", ADMIN_PASSWORD);
    const challengeCookieThird = cookieFrom(
      challengedThird.response,
      "__Host-chisabot_2fa",
    );
    const reusedBackup = await request(app, "/auth/login/totp", {
      method: "POST",
      headers: { cookie: challengeCookieThird },
      body: JSON.stringify({ code: backupCodes[0], next: "/" }),
    });
    expect(reusedBackup.response.status).toBe(401);

    const disabled = await request(app, "/auth/2fa/disable", {
      method: "POST",
      headers: { cookie: verifiedCookie },
      body: JSON.stringify({
        password: ADMIN_PASSWORD,
        code: totpCode(secret, 1),
      }),
    });
    expect(disabled.response.status).toBe(200);
    const direct = await login(app, "admin", ADMIN_PASSWORD);
    expect(direct.response.status).toBe(200);
    expect(direct.json).toMatchObject({ ok: true, next: "/" });
    expect(cookieFrom(direct.response, "__Host-chisabot_session")).not.toBe("");
  });

  test("stores TOTP secrets encrypted at rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chisabot-gateway-"));
    tempDirs.push(dir);
    const databasePath = join(dir, "sessions.sqlite");
    const app = await buildApp({ databasePath });
    const first = await login(app, "admin", ADMIN_PASSWORD);
    const cookie = cookieFrom(first.response, "__Host-chisabot_session");
    const setup = await request(app, "/auth/2fa/setup", {
      method: "POST",
      headers: { cookie },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    const secret = String(setup.json?.secret ?? "");
    const db = new Database(databasePath, { readonly: true });
    const row = db
      .query(
        "SELECT secret FROM totp_credentials WHERE principal_key = 'admin'",
      )
      .get() as { secret: string } | null;
    db.close();
    expect(row?.secret.startsWith("v1.")).toBe(true);
    expect(row?.secret).not.toContain(secret);
  });
});

describe("gateway password reset and sessions", () => {
  test("admin-generated reset link works for builtin admin and friend accounts", async () => {
    const app = await buildApp({ email: "admin@example.com" });
    const first = await login(app, "admin", ADMIN_PASSWORD);
    const adminCookie = cookieFrom(first.response, "__Host-chisabot_session");

    const resetLink = await request(app, "/auth/admin/security/reset-link", {
      method: "POST",
      headers: { cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(resetLink.response.status).toBe(201);
    const inviteUrl = String(
      (resetLink.json?.invite as { url?: string } | undefined)?.url ?? "",
    );
    const token = new URL(inviteUrl).searchParams.get("invite") ?? "";
    expect(token).not.toBe("");

    const inviteInfo = await request(
      app,
      `/auth/invite?token=${encodeURIComponent(token)}`,
    );
    expect(inviteInfo.response.status).toBe(200);
    expect(inviteInfo.json).toMatchObject({
      ok: true,
      kind: "reset",
      username: "admin",
    });

    const reset = await request(app, "/auth/invite", {
      method: "POST",
      body: JSON.stringify({
        token,
        password: "NewAdmin2@",
        remember: false,
      }),
    });
    expect(reset.response.status).toBe(200);
    const newCookie = cookieFrom(reset.response, "__Host-chisabot_session");
    expect(newCookie).not.toBe("");

    const oldSession = await request(app, "/auth/session", {
      headers: { cookie: adminCookie },
    });
    expect(oldSession.json).toMatchObject({ authenticated: false });
    expect((await login(app, "admin", ADMIN_PASSWORD)).response.status).toBe(
      401,
    );
    expect((await login(app, "admin", "NewAdmin2@")).response.status).toBe(200);

    const invitesEnabled = await request(app, "/auth/admin/invites-enabled", {
      method: "PUT",
      headers: { cookie: newCookie },
      body: JSON.stringify({ enabled: true }),
    });
    expect(invitesEnabled.response.status).toBe(200);
    const created = await request(app, "/auth/admin/accounts", {
      method: "POST",
      headers: { cookie: newCookie },
      body: JSON.stringify({
        username: "friend",
        displayName: "Friend",
        password: "FriendPass1!",
        email: "friend@example.com",
        role: "user",
      }),
    });
    expect(created.response.status).toBe(201);
    const accountId = String(
      (created.json?.account as { id?: string } | undefined)?.id ?? "",
    );
    const friendReset = await request(
      app,
      `/auth/admin/accounts/${accountId}/reset`,
      {
        method: "POST",
        headers: { cookie: newCookie },
        body: JSON.stringify({}),
      },
    );
    expect(friendReset.response.status).toBe(201);
    const friendToken =
      new URL(
        String(
          (friendReset.json?.invite as { url?: string } | undefined)?.url ?? "",
        ),
      ).searchParams.get("invite") ?? "";
    const friendInvite = await request(
      app,
      `/auth/invite?token=${encodeURIComponent(friendToken)}`,
    );
    expect(friendInvite.json).toMatchObject({
      ok: true,
      kind: "reset",
      username: "friend",
    });
    const friendResetDone = await request(app, "/auth/invite", {
      method: "POST",
      body: JSON.stringify({
        token: friendToken,
        password: "FriendPass2@",
        remember: false,
      }),
    });
    expect(friendResetDone.response.status).toBe(200);
    expect((await login(app, "friend", "FriendPass2@")).response.status).toBe(
      200,
    );
  });

  test("password reset still requires TOTP when the account has 2FA enabled", async () => {
    const app = await buildApp();
    const adminLogin = await login(app, "admin", ADMIN_PASSWORD);
    const adminCookie = cookieFrom(
      adminLogin.response,
      "__Host-chisabot_session",
    );
    await request(app, "/auth/admin/invites-enabled", {
      method: "PUT",
      headers: { cookie: adminCookie },
      body: JSON.stringify({ enabled: true }),
    });
    const created = await request(app, "/auth/admin/accounts", {
      method: "POST",
      headers: { cookie: adminCookie },
      body: JSON.stringify({
        username: "friend",
        displayName: "Friend",
        password: "FriendPass1!",
        email: "friend@example.com",
        role: "user",
      }),
    });
    expect(created.response.status).toBe(201);
    const accountId = String(
      (created.json?.account as { id?: string } | undefined)?.id ?? "",
    );
    const friendLogin = await login(app, "friend", "FriendPass1!");
    const friendCookie = cookieFrom(
      friendLogin.response,
      "__Host-chisabot_session",
    );
    const setup = await request(app, "/auth/2fa/setup", {
      method: "POST",
      headers: { cookie: friendCookie },
      body: JSON.stringify({ password: "FriendPass1!" }),
    });
    const secret = String(setup.json?.secret ?? "");
    const enable = await request(app, "/auth/2fa/enable", {
      method: "POST",
      headers: { cookie: friendCookie },
      body: JSON.stringify({ code: totpCode(secret) }),
    });
    expect(enable.response.status).toBe(200);

    const resetLink = await request(
      app,
      `/auth/admin/accounts/${accountId}/reset`,
      {
        method: "POST",
        headers: { cookie: adminCookie },
        body: JSON.stringify({}),
      },
    );
    expect(resetLink.response.status).toBe(201);
    const token =
      new URL(
        String(
          (resetLink.json?.invite as { url?: string } | undefined)?.url ?? "",
        ),
      ).searchParams.get("invite") ?? "";
    const reset = await request(app, "/auth/invite", {
      method: "POST",
      body: JSON.stringify({
        token,
        password: "FriendPass2@",
        remember: false,
      }),
    });
    expect(reset.response.status).toBe(200);
    expect(reset.json).toMatchObject({ ok: true, requiresTotp: true });
    expect(cookieFrom(reset.response, "__Host-chisabot_session")).toBe("");
    const challengeCookie = cookieFrom(reset.response, "__Host-chisabot_2fa");
    expect(challengeCookie).not.toBe("");
    const verified = await request(app, "/auth/login/totp", {
      method: "POST",
      headers: { cookie: challengeCookie },
      body: JSON.stringify({
        code: totpCode(secret, 1),
        remember: false,
        next: "/",
      }),
    });
    expect(verified.response.status).toBe(200);
    expect(cookieFrom(verified.response, "__Host-chisabot_session")).not.toBe(
      "",
    );
  });

  test("self-service reset sends an email when enabled and SMTP is configured", async () => {
    const messages: string[] = [];
    const smtpServer: Server = createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      let inData = false;
      let data = "";
      socket.write("220 fake SMTP\r\n");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf("\r\n");
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf("\r\n");
          if (inData) {
            if (line === ".") {
              inData = false;
              messages.push(data);
              data = "";
              socket.write("250 OK\r\n");
            } else {
              data += `${line}\r\n`;
            }
            continue;
          }
          if (line.startsWith("EHLO")) {
            socket.write("250-fake\r\n250 AUTH LOGIN\r\n");
          } else if (line === "AUTH LOGIN") {
            socket.write("334 VXNlcm5hbWU6\r\n");
          } else if (line === Buffer.from("smtp-user").toString("base64")) {
            socket.write("334 UGFzc3dvcmQ6\r\n");
          } else if (line === Buffer.from("smtp-pass").toString("base64")) {
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else if (line.startsWith("MAIL FROM")) {
            socket.write("250 OK\r\n");
          } else if (line.startsWith("RCPT TO")) {
            socket.write("250 OK\r\n");
          } else if (line === "DATA") {
            inData = true;
            socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (line === "QUIT") {
            socket.write("221 Bye\r\n");
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      smtpServer.listen(0, "127.0.0.1", resolve),
    );
    const address = smtpServer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const app = await buildApp({
        email: "admin@example.com",
        smtp: {
          host: "127.0.0.1",
          port,
          secure: false,
          user: "smtp-user",
          pass: "smtp-pass",
          from: "ChisaBot <no-reply@example.com>",
        },
      });
      const disabled = await request(app, "/auth/password-reset/request", {
        method: "POST",
        body: JSON.stringify({ username: "admin" }),
      });
      expect(disabled.response.status).toBe(403);

      const first = await login(app, "admin", ADMIN_PASSWORD);
      const cookie = cookieFrom(first.response, "__Host-chisabot_session");
      const enabled = await request(app, "/auth/admin/security", {
        method: "PUT",
        headers: { cookie },
        body: JSON.stringify({ passwordResetEnabled: true }),
      });
      expect(enabled.response.status).toBe(200);
      expect(enabled.json).toMatchObject({
        ok: true,
        passwordResetEnabled: true,
        smtpConfigured: true,
      });

      const requested = await request(app, "/auth/password-reset/request", {
        method: "POST",
        body: JSON.stringify({ username: "admin" }),
      });
      expect(requested.response.status).toBe(200);
      expect(requested.json).toMatchObject({ ok: true });

      const deadline = Date.now() + 3000;
      while (messages.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(messages.length).toBe(1);
      const raw = messages[0] ?? "";
      const bodyStart = raw.indexOf("\r\n\r\n");
      const encodedBody = raw.slice(bodyStart + 4).replace(/\r\n/g, "");
      const decoded = Buffer.from(encodedBody, "base64").toString("utf8");
      const linkMatch = decoded.match(
        /https:\/\/gateway\.test\/login\?invite=cbi_[A-Za-z0-9_-]+/,
      );
      expect(linkMatch).not.toBeNull();
      const token =
        new URL(linkMatch?.[0] ?? "").searchParams.get("invite") ?? "";
      expect(token).not.toBe("");

      const reset = await request(app, "/auth/invite", {
        method: "POST",
        body: JSON.stringify({
          token,
          password: "ResetViaMail1!",
          remember: false,
        }),
      });
      expect(reset.response.status).toBe(200);
      expect(
        (await login(app, "admin", "ResetViaMail1!")).response.status,
      ).toBe(200);

      const unknown = await request(app, "/auth/password-reset/request", {
        method: "POST",
        body: JSON.stringify({ username: "nobody" }),
      });
      expect(unknown.response.status).toBe(200);
      expect(unknown.json).toMatchObject({ ok: true });
    } finally {
      await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
    }
  });

  test("lists sessions and revokes one or all other sessions", async () => {
    const app = await buildApp();
    const first = await login(app, "admin", ADMIN_PASSWORD, "203.0.113.10");
    const second = await login(app, "admin", ADMIN_PASSWORD, "203.0.113.11");
    const third = await login(app, "admin", ADMIN_PASSWORD, "203.0.113.12");
    const cookie1 = cookieFrom(first.response, "__Host-chisabot_session");
    const cookie2 = cookieFrom(second.response, "__Host-chisabot_session");
    const cookie3 = cookieFrom(third.response, "__Host-chisabot_session");
    expect(cookie1).not.toBe("");
    expect(cookie2).not.toBe("");
    expect(cookie3).not.toBe("");

    const listed = await request(app, "/auth/sessions", {
      headers: { cookie: cookie1 },
    });
    expect(listed.response.status).toBe(200);
    const sessions =
      (listed.json?.sessions as Array<{
        id: string;
        current: boolean;
        clientIp: string | null;
      }>) ?? [];
    expect(sessions.length).toBe(3);
    expect(sessions.filter((session) => session.current).length).toBe(1);
    const other = sessions.find(
      (session) => session.clientIp === "203.0.113.11",
    );
    expect(other).toBeDefined();
    expect(other?.current).toBe(false);

    const revoked = await request(app, `/auth/sessions/${other?.id}`, {
      method: "POST",
      headers: { cookie: cookie1 },
      body: JSON.stringify({}),
    });
    expect(revoked.response.status).toBe(200);
    const revokedSession = await request(app, "/auth/session", {
      headers: { cookie: cookie2 },
    });
    expect(revokedSession.json).toMatchObject({ authenticated: false });

    const revokeOthers = await request(app, "/auth/sessions/revoke-others", {
      method: "POST",
      headers: { cookie: cookie1 },
      body: JSON.stringify({}),
    });
    expect(revokeOthers.response.status).toBe(200);
    expect(revokeOthers.json).toMatchObject({ ok: true, revoked: 1 });
    const currentStillValid = await request(app, "/auth/session", {
      headers: { cookie: cookie1 },
    });
    expect(currentStillValid.json).toMatchObject({ authenticated: true });
    const thirdRevoked = await request(app, "/auth/session", {
      headers: { cookie: cookie3 },
    });
    expect(thirdRevoked.json).toMatchObject({ authenticated: false });
  });
});
