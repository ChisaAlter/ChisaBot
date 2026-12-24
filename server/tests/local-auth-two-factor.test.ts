import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { createRoleRepository } from "../src/auth/guards";
import { createAuth } from "../src/auth/index";
import { clearPendingAuthLinks } from "../src/auth/local-auth-mailer";
import { loadConfig } from "../src/config";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { users } from "../src/db/schema";

const BASE_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "pglite://memory",
  KEY_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"),
  CHISABOT_LOCAL_AUTH: "1",
  BETTER_AUTH_SECRET: "x".repeat(48),
  BETTER_AUTH_URL: "http://localhost:3001",
  INITIAL_ADMIN_EMAILS:
    "admin@example.com,admin-reset@example.com,admin-verify@example.com",
  TRUSTED_ORIGINS: "http://localhost:3001,http://localhost:3010",
  CHISABOT_APP_URL: "http://localhost:3010",
};

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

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

let db: Database;
let closeDb: (() => Promise<void>) | null = null;

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: join(import.meta.dir, "..", "drizzle"),
  });
  db = handle.db;
  closeDb = handle.close;
}, 30_000);

afterAll(async () => {
  clearPendingAuthLinks();
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
}, 30_000);

function buildApp(env: Record<string, string> = {}) {
  const config = loadConfig({ ...BASE_ENV, ...env });
  const auth = createAuth(config, db);
  const app = createApp(config, auth as never, createRoleRepository(db));
  return { config, auth, app };
}

async function request(
  app: ReturnType<typeof buildApp>["app"],
  path: string,
  init: RequestInit = {},
) {
  const response = await app.request(`http://localhost:3001${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3001",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { response, text, json };
}

describe("local auth configuration", () => {
  test("enables local email/password without OIDC and exposes capabilities", async () => {
    const { config, app } = buildApp();
    expect(config.auth?.localAuth).toMatchObject({
      signupEnabled: true,
      requireEmailVerification: false,
    });
    expect(config.singleUser).toBe(false);
    const capabilities = await request(app, "/api/capabilities");
    expect(capabilities.json).toMatchObject({
      authProviders: [],
      localAuth: {
        enabled: true,
        signupEnabled: true,
        requireEmailVerification: false,
        passwordResetEnabled: true,
        smtpConfigured: false,
      },
    });
  });

  test("validates SMTP and local auth flags", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        CHISABOT_SMTP_HOST: "smtp.example.com",
      }),
    ).toThrow(/CHISABOT_SMTP_FROM/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        CHISABOT_SMTP_HOST: "smtp.example.com",
        CHISABOT_SMTP_FROM: "ChisaBot <no-reply@example.com>",
        CHISABOT_SMTP_USER: "user",
      }),
    ).toThrow(/CHISABOT_SMTP_USER and CHISABOT_SMTP_PASS/);
    const disabledSignup = loadConfig({
      ...BASE_ENV,
      CHISABOT_LOCAL_SIGNUP: "0",
    });
    expect(disabledSignup.auth?.localAuth?.signupEnabled).toBe(false);
    const withSmtp = loadConfig({
      ...BASE_ENV,
      CHISABOT_SMTP_HOST: "smtp.example.com",
      CHISABOT_SMTP_PORT: "465",
      CHISABOT_SMTP_FROM: "ChisaBot <no-reply@example.com>",
    });
    expect(withSmtp.auth?.localAuth?.smtp).toMatchObject({
      host: "smtp.example.com",
      port: 465,
      secure: true,
    });
  });
});

describe("local email/password auth and 2FA", () => {
  test("signs up, signs in, and rejects weak passwords", async () => {
    const { app } = buildApp();
    const weak = await request(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({
        email: "weak@example.com",
        password: "password",
        name: "Weak",
      }),
    });
    expect(weak.response.status).toBe(400);
    expect(weak.text).toContain("密码");

    const signup = await request(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin@example.com",
        password: "StrongPass1!",
        name: "Admin",
      }),
    });
    expect(signup.response.status).toBe(200);
    const cookie = cookieFrom(signup.response, "better-auth.session_token");
    expect(cookie).not.toBe("");
    const me = await request(app, "/api/me", { headers: { cookie } });
    expect(me.response.status).toBe(200);
    expect(me.json?.user).toMatchObject({
      email: "admin@example.com",
      role: "admin",
      twoFactorEnabled: false,
    });

    const wrong = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin@example.com",
        password: "WrongPass1!",
      }),
    });
    expect(wrong.response.status).toBe(401);

    const signin = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin@example.com",
        password: "StrongPass1!",
      }),
    });
    expect(signin.response.status).toBe(200);
    expect(cookieFrom(signin.response, "better-auth.session_token")).not.toBe(
      "",
    );
  });

  test("enables TOTP, requires it at sign-in, accepts backup codes, and rejects replay", async () => {
    const { app } = buildApp();
    const signup = await request(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({
        email: "totp@example.com",
        password: "StrongPass2@",
        name: "Totp",
      }),
    });
    expect(signup.response.status).toBe(200);
    const sessionCookie = cookieFrom(
      signup.response,
      "better-auth.session_token",
    );

    const enable = await request(app, "/api/auth/two-factor/enable", {
      method: "POST",
      headers: { cookie: sessionCookie },
      body: JSON.stringify({ password: "StrongPass2@" }),
    });
    expect(enable.response.status).toBe(200);
    const totpURI = String(enable.json?.totpURI ?? "");
    const secret = new URL(totpURI).searchParams.get("secret") ?? "";
    expect(secret).not.toBe("");
    const backupCodes = (enable.json?.backupCodes as string[]) ?? [];
    expect(backupCodes.length).toBe(10);

    const confirm = await request(app, "/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: { cookie: sessionCookie },
      body: JSON.stringify({ code: totpCode(secret) }),
    });
    expect(confirm.response.status).toBe(200);
    const confirmedCookie =
      cookieFrom(confirm.response, "better-auth.session_token") ||
      sessionCookie;
    const me = await request(app, "/api/me", {
      headers: { cookie: confirmedCookie },
    });
    expect(me.json?.user).toMatchObject({ twoFactorEnabled: true });

    const signin = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "totp@example.com",
        password: "StrongPass2@",
      }),
    });
    expect(signin.response.status).toBe(200);
    expect(signin.json).toMatchObject({
      twoFactorRedirect: true,
      twoFactorMethods: ["totp"],
    });
    expect(cookieFrom(signin.response, "better-auth.session_token")).toBe("");
    const twoFactorCookie = cookieFrom(
      signin.response,
      "better-auth.two_factor",
    );
    expect(twoFactorCookie).not.toBe("");

    const verify = await request(app, "/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: { cookie: twoFactorCookie },
      body: JSON.stringify({ code: totpCode(secret, 1) }),
    });
    expect(verify.response.status).toBe(200);
    const verifiedCookie = cookieFrom(
      verify.response,
      "better-auth.session_token",
    );
    expect(verifiedCookie).not.toBe("");
    expect(
      (
        await request(app, "/api/me", {
          headers: { cookie: verifiedCookie },
        })
      ).response.status,
    ).toBe(200);

    const signinAgain = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "totp@example.com",
        password: "StrongPass2@",
      }),
    });
    const twoFactorCookieAgain = cookieFrom(
      signinAgain.response,
      "better-auth.two_factor",
    );
    const invalidCode = await request(app, "/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: { cookie: twoFactorCookieAgain },
      body: JSON.stringify({ code: "000000" }),
    });
    expect(invalidCode.response.status).toBe(401);

    const backup = await request(
      app,
      "/api/auth/two-factor/verify-backup-code",
      {
        method: "POST",
        headers: { cookie: twoFactorCookieAgain },
        body: JSON.stringify({ code: backupCodes[0] }),
      },
    );
    expect(backup.response.status).toBe(200);
    expect(cookieFrom(backup.response, "better-auth.session_token")).not.toBe(
      "",
    );

    const signinThird = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "totp@example.com",
        password: "StrongPass2@",
      }),
    });
    const twoFactorCookieThird = cookieFrom(
      signinThird.response,
      "better-auth.two_factor",
    );
    const reusedBackup = await request(
      app,
      "/api/auth/two-factor/verify-backup-code",
      {
        method: "POST",
        headers: { cookie: twoFactorCookieThird },
        body: JSON.stringify({ code: backupCodes[0] }),
      },
    );
    expect(reusedBackup.response.status).toBe(401);
  });

  test("resets password through admin fallback link and revokes sessions", async () => {
    const { app } = buildApp();
    const signup = await request(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin-reset@example.com",
        password: "StrongPass1!",
        name: "Admin Reset",
      }),
    });
    const adminCookie = cookieFrom(
      signup.response,
      "better-auth.session_token",
    );
    const resetLink = await request(
      app,
      "/api/admin/auth/password-reset-link",
      {
        method: "POST",
        headers: { cookie: adminCookie },
        body: JSON.stringify({ email: "admin-reset@example.com" }),
      },
    );
    expect(resetLink.response.status).toBe(200);
    expect(resetLink.json).toMatchObject({ ok: true, sent: false });
    const url = String(resetLink.json?.url ?? "");
    expect(url).toContain("/reset-password?token=");
    const token = new URL(url).searchParams.get("token") ?? "";
    expect(token).not.toBe("");

    const reset = await request(app, "/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ newPassword: "NewStrong3#", token }),
    });
    expect(reset.response.status).toBe(200);

    const oldSession = await request(app, "/api/me", {
      headers: { cookie: adminCookie },
    });
    expect(oldSession.response.status).toBe(401);

    const oldPassword = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin-reset@example.com",
        password: "StrongPass1!",
      }),
    });
    expect(oldPassword.response.status).toBe(401);
    const newPassword = await request(app, "/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin-reset@example.com",
        password: "NewStrong3#",
      }),
    });
    expect(newPassword.response.status).toBe(200);
    const newCookie = cookieFrom(
      newPassword.response,
      "better-auth.session_token",
    );
    expect(newCookie).not.toBe("");

    const verificationLink = await request(
      app,
      "/api/admin/auth/verification-link",
      {
        method: "POST",
        headers: { cookie: newCookie },
        body: JSON.stringify({ email: "admin-reset@example.com" }),
      },
    );
    expect(verificationLink.response.status).toBe(200);
    const verifyUrl = String(verificationLink.json?.url ?? "");
    const verifyToken = new URL(verifyUrl).searchParams.get("token") ?? "";
    expect(verifyToken).not.toBe("");
    const verified = await request(
      app,
      `/api/auth/verify-email?token=${encodeURIComponent(verifyToken)}&callbackURL=${encodeURIComponent("http://localhost:3010/sign?verified=1")}`,
      { method: "GET" },
    );
    expect([200, 302]).toContain(verified.response.status);
    const [adminRow] = await db
      .select({ emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.email, "admin-reset@example.com"));
    expect(adminRow?.emailVerified).toBe(true);
  });

  test("admin fallback endpoints require administrator role", async () => {
    const { app } = buildApp();
    const adminSignup = await request(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({
        email: "admin-verify@example.com",
        password: "StrongPass1!",
        name: "Admin Verify",
      }),
    });
    expect(adminSignup.response.status).toBe(200);
    const userSignup = await request(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({
        email: "member@example.com",
        password: "StrongPass4$",
        name: "Member",
      }),
    });
    expect(userSignup.response.status).toBe(200);
    const userCookie = cookieFrom(
      userSignup.response,
      "better-auth.session_token",
    );
    const forbidden = await request(
      app,
      "/api/admin/auth/password-reset-link",
      {
        method: "POST",
        headers: { cookie: userCookie },
        body: JSON.stringify({ email: "member@example.com" }),
      },
    );
    expect(forbidden.response.status).toBe(403);
    const forbiddenVerify = await request(
      app,
      "/api/admin/auth/verification-link",
      {
        method: "POST",
        headers: { cookie: userCookie },
        body: JSON.stringify({ email: "member@example.com" }),
      },
    );
    expect(forbiddenVerify.response.status).toBe(403);
  });
});
