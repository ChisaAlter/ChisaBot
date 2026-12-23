import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { buildDesktopLocalAllowedOrigins, DESKTOP_LOCAL_HEADER_NAME } from "../src/auth/desktop-local-guard";
import { DEV_ACTOR, initializeDevActorUser } from "../src/auth/dev-actor";
import {
  GATEWAY_IDENTITY_HEADER,
  LOCAL_CALLER_HEADER,
  signGatewayIdentity,
} from "../src/auth/gateway-identity";
import {
  createActorIdentityResolvers,
  createGatewayProvisioner,
} from "../src/auth/gateway-provision";
import {
  createGatewayRoleSyncRoutes,
  parseGatewayRoleVersionEntry,
} from "../src/auth/gateway-role-sync";
import { createRoleRepository } from "../src/auth/guards";
import { stampSignIn } from "../src/auth/index";
import {
  applyConfiguredAdmin,
  clearRoles,
  isConfiguredAdmin,
  roleForEmail,
  seedRole,
  setRole,
  syncExistingUserRole,
} from "../src/auth/roles";
import type { DeploymentConfig } from "../src/config";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { userRoles, users } from "../src/db/schema";

const TEST_SECRET = "0123456789abcdef0123456789abcdef";

let db: Database;
let closeDb: (() => Promise<void>) | null = null;

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: join(import.meta.dir, "..", "drizzle"),
  });
  db = handle.db;
  closeDb = handle.close;
});

afterAll(async () => {
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
});

describe("auth/roles, stampSignIn, and initializeDevActorUser on PGlite", () => {
  test("manages user roles, configured admin floor, and existing-user sync without orphans", async () => {
    expect(isConfiguredAdmin(" Admin@Example.COM ", ["admin@example.com"])).toBe(
      true,
    );
    expect(roleForEmail("user@example.com", ["admin@example.com"])).toBe("user");
    expect(roleForEmail("admin@example.com", ["admin@example.com"])).toBe(
      "admin",
    );

    const roleRepo = createRoleRepository(db);

    // Syncing a non-existent user does not create an orphan users row
    const orphanSynced = await syncExistingUserRole(db, "ghost-user", "admin");
    expect(orphanSynced).toBe(false);
    expect(await roleRepo.rolesForUser("ghost-user")).toEqual([]);

    // Insert real user
    await db.insert(users).values({
      id: "role-user-1",
      email: "alice@example.com",
      name: "Alice",
      emailVerified: false,
    });

    await seedRole(db, "role-user-1", "alice@example.com", []);
    expect(await roleRepo.rolesForUser("role-user-1")).toEqual(["user"]);

    // applyConfiguredAdmin promotes once and returns false on repeat
    expect(await applyConfiguredAdmin(db, "role-user-1", [])).toBe(false);
    expect(
      await applyConfiguredAdmin(db, "missing-user", ["alice@example.com"]),
    ).toBe(false);
    expect(
      await applyConfiguredAdmin(db, "role-user-1", ["ALICE@example.com"]),
    ).toBe(true);
    expect(await roleRepo.rolesForUser("role-user-1")).toEqual(["admin"]);
    expect(
      await applyConfiguredAdmin(db, "role-user-1", ["alice@example.com"]),
    ).toBe(false);

    // setRole replaces previous role atomically
    await setRole(db, "role-user-1", "user");
    expect(await roleRepo.rolesForUser("role-user-1")).toEqual(["user"]);

    // syncExistingUserRole updates and null clears all roles
    expect(await syncExistingUserRole(db, "role-user-1", "admin")).toBe(true);
    expect(await roleRepo.rolesForUser("role-user-1")).toEqual(["admin"]);
    expect(await syncExistingUserRole(db, "role-user-1", null)).toBe(true);
    expect(await roleRepo.rolesForUser("role-user-1")).toEqual([]);

    // clearRoles is idempotent
    await clearRoles(db, "role-user-1");
    expect(await roleRepo.rolesForUser("role-user-1")).toEqual([]);
  });

  test("stampSignIn updates lastSignedInAt monotonically and initializeDevActorUser preserves custom name", async () => {
    await db.insert(users).values({
      id: "stamp-user-1",
      email: "stamp@example.com",
      name: "Stamp",
      emailVerified: false,
    });

    const t1 = new Date("2026-06-15T10:00:00.000Z");
    const t2 = new Date("2026-06-15T12:00:00.000Z");
    const tEarlier = new Date("2026-06-15T09:00:00.000Z");

    await stampSignIn(db, "stamp-user-1", t1);
    await stampSignIn(db, "stamp-user-1", t2);
    await stampSignIn(db, "stamp-user-1", tEarlier);

    const [row] = await db
      .select({ lastSignedInAt: users.lastSignedInAt })
      .from(users)
      .where(eq(users.id, "stamp-user-1"));
    expect(row?.lastSignedInAt?.toISOString()).toBe(t2.toISOString());

    expect(await initializeDevActorUser(db, false)).toBe(false);
    expect(await initializeDevActorUser(db, true)).toBe(true);

    await db
      .update(users)
      .set({ name: "My Custom Local Name" })
      .where(eq(users.id, DEV_ACTOR.id));
    await initializeDevActorUser(db, true);

    const [devRow] = await db
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, DEV_ACTOR.id));
    expect(devRow?.name).toBe("My Custom Local Name");
    expect(devRow?.email).toBe(DEV_ACTOR.email);
  });
});

describe("auth/gateway-provision and auth/gateway-role-sync on PGlite", () => {
  test("parseGatewayRoleVersionEntry validates persisted payloads strictly", () => {
    expect(
      parseGatewayRoleVersionEntry({ version: 2, role: "admin", syncedAt: 100 }),
    ).toEqual({ version: 2, versioned: true, role: "admin", syncedAt: 100 });
    expect(
      parseGatewayRoleVersionEntry({
        version: 1,
        versioned: false,
        role: null,
        syncedAt: Number.NaN,
      }),
    ).toEqual({ version: 1, versioned: false, role: null, syncedAt: 0 });
    expect(parseGatewayRoleVersionEntry(null)).toBeNull();
    expect(parseGatewayRoleVersionEntry([])).toBeNull();
    expect(
      parseGatewayRoleVersionEntry({ version: 0, role: "user" }),
    ).toBeNull();
    expect(
      parseGatewayRoleVersionEntry({ version: 1, versioned: "yes", role: "user" }),
    ).toBeNull();
    expect(
      parseGatewayRoleVersionEntry({ version: 1, role: "owner" }),
    ).toBeNull();
  });

  test("createGatewayProvisioner coordinates monotonic role sync and blocks stale/revoked tokens", async () => {
    const provisioner = createGatewayProvisioner(db);
    const roleRepo = createRoleRepository(db);
    const userId = "gw-user-sync-1";

    const initial = await provisioner.provisionGatewayUser(
      {
        id: userId,
        email: `${userId}@accounts.chisabot.local`,
        name: "Gateway User",
        role: "admin",
      },
      { version: 1, issuedAt: 1_000 },
    );
    expect(initial?.role).toBe("admin");
    expect(await roleRepo.rolesForUser(userId)).toEqual(["admin"]);
    const [provisionedUser] = await db
      .select({ onboardingCompletedAt: users.onboardingCompletedAt })
      .from(users)
      .where(eq(users.id, userId));
    expect(provisionedUser?.onboardingCompletedAt).toBeNull();

    // Authoritative demotion to user at version 2
    const demoted =
      await provisioner.gatewayRoleCoordinator.applyAuthoritativeSync(
        userId,
        "user",
        2,
      );
    expect(demoted).toEqual({ applied: true, currentVersion: 2 });
    expect(await roleRepo.rolesForUser(userId)).toEqual(["user"]);

    // Stale v1 signed request claiming admin cannot re-escalate
    const staleAttempt = await provisioner.provisionGatewayUser(
      {
        id: userId,
        email: `${userId}@accounts.chisabot.local`,
        name: "Gateway User",
        role: "admin",
      },
      { version: 1, issuedAt: 2_000 },
    );
    expect(staleAttempt?.role).toBe("user");
    expect(await roleRepo.rolesForUser(userId)).toEqual(["user"]);

    // Unversioned signed request is also blocked from overwriting versioned state
    const unversionedAttempt = await provisioner.provisionGatewayUser(
      {
        id: userId,
        email: `${userId}@accounts.chisabot.local`,
        name: "Gateway User",
        role: "admin",
      },
      { issuedAt: 9_999 },
    );
    expect(unversionedAttempt?.role).toBe("user");

    // Authoritative deactivation (role: null) at version 3
    const deactivated =
      await provisioner.gatewayRoleCoordinator.applyAuthoritativeSync(
        userId,
        null,
        3,
      );
    expect(deactivated).toEqual({ applied: true, currentVersion: 3 });
    expect(await roleRepo.rolesForUser(userId)).toEqual([]);

    // Both stale v2 and same-version v3 signed requests are rejected with null
    expect(
      await provisioner.provisionGatewayUser(
        {
          id: userId,
          email: `${userId}@accounts.chisabot.local`,
          name: "Gateway User",
          role: "admin",
        },
        { version: 2, issuedAt: 3_000 },
      ),
    ).toBeNull();
    expect(
      await provisioner.provisionGatewayUser(
        {
          id: userId,
          email: `${userId}@accounts.chisabot.local`,
          name: "Gateway User",
          role: "admin",
        },
        { version: 3, issuedAt: 3_000 },
      ),
    ).toBeNull();

    // Concurrent sync race: higher version always wins and persists in PGlite
    const userId2 = "gw-user-race-2";
    const [r5, r3, r4] = await Promise.all([
      provisioner.gatewayRoleCoordinator.applyAuthoritativeSync(
        userId2,
        "user",
        5,
      ),
      provisioner.gatewayRoleCoordinator.applyAuthoritativeSync(
        userId2,
        "admin",
        3,
      ),
      provisioner.gatewayRoleCoordinator.applyAuthoritativeSync(
        userId2,
        "admin",
        4,
      ),
    ]);
    expect(r5.applied).toBe(true);
    expect(r3.applied).toBe(false);
    expect(r4.applied).toBe(false);
    expect(
      provisioner.gatewayRoleCoordinator.getVersion(userId2)?.version,
    ).toBe(5);
    expect(provisioner.gatewayRoleCoordinator.getVersion(userId2)?.role).toBe(
      "user",
    );
  });

  test("createGatewayRoleSyncRoutes enforces local caller auth, validation, idempotency, and 409 conflicts", async () => {
    const provisioner = createGatewayProvisioner(db);
    const routes = createGatewayRoleSyncRoutes({
      gatewaySecret: TEST_SECRET,
      syncAccountRole: (userId, role, version) =>
        provisioner.gatewayRoleCoordinator.applyAuthoritativeSync(
          userId,
          role,
          version,
        ),
    });

    const userId = "route-sync-user";
    await db.insert(users).values({
      id: userId,
      email: `${userId}@accounts.chisabot.local`,
      name: "Route Sync",
      emailVerified: false,
    });
    await setRole(db, userId, "admin");

    // Proxied request -> 404 even with valid local caller secret
    const proxied = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.1",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId, role: "user", version: 1 }),
    });
    expect(proxied.status).toBe(404);
    expect(proxied.headers.get("cache-control")).toBe("no-store");

    // Wrong local caller secret -> 404
    const wrongSecret = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: "wrong",
      },
      body: JSON.stringify({ userId, role: "user", version: 1 }),
    });
    expect(wrongSecret.status).toBe(404);

    // Oversized body (> 4 KiB) -> 413
    const huge = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId, role: "user", extra: "a".repeat(5000) }),
    });
    expect(huge.status).toBe(413);

    // Malformed JSON -> 400
    const badJson = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: "{oops",
    });
    expect(badJson.status).toBe(400);

    // DEV_ACTOR or unknown extra fields -> 400
    const devActorSync = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId: DEV_ACTOR.id, role: "user", version: 1 }),
    });
    expect(devActorSync.status).toBe(400);

    // Valid v2 sync -> 200 and updates user_roles
    const applied = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId, role: "user", version: 2 }),
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({
      ok: true,
      applied: true,
      version: 2,
    });
    const dbRoles = await db
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(eq(userRoles.userId, userId));
    expect(dbRoles.map((r) => r.role)).toEqual(["user"]);

    // Idempotent replay of v2 with same role -> 200
    const replay = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId, role: "user", version: 2 }),
    });
    expect(replay.status).toBe(200);

    // Same version v2 with conflicting role -> 409
    const conflict = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId, role: "admin", version: 2 }),
    });
    expect(conflict.status).toBe(409);

    // Stale version v1 -> 409
    const stale = await routes.request("/account-role", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_CALLER_HEADER]: TEST_SECRET,
      },
      body: JSON.stringify({ userId, role: "admin", version: 1 }),
    });
    expect(stale.status).toBe(409);
  });

  test("createActorIdentityResolvers handles gateway, desktop-local, and multi-user modes", async () => {
    const provisioner = createGatewayProvisioner(db);
    const roleRepository = createRoleRepository(db);
    const allowedOrigins = buildDesktopLocalAllowedOrigins(3001);

    // 1. Gateway mode
    const gwResolvers = createActorIdentityResolvers({
      config: { singleUser: true, desktopLocal: false } as DeploymentConfig,
      desktopLocalAllowedOrigins: allowedOrigins,
      gatewaySecret: TEST_SECRET,
      roleRepository,
      getAuth: () => undefined,
      provisionGatewayUser: provisioner.provisionGatewayUser,
    });

    const signed = signGatewayIdentity(TEST_SECRET, {
      id: "resolver-gw-1",
      name: "Resolver GW",
      role: "user",
      version: 1,
    });
    const gwReq = new Request("http://chisabot.local/api", {
      headers: { [GATEWAY_IDENTITY_HEADER]: signed },
    });
    expect(await gwResolvers.identifyUser(gwReq)).toEqual({
      id: "resolver-gw-1",
      name: "Resolver GW",
    });
    expect(
      await gwResolvers.resolveOAuthSessionUserId(gwReq.headers),
    ).toBe("resolver-gw-1");
    expect(await gwResolvers.actorFor("resolver-gw-1")).toEqual({
      id: "resolver-gw-1",
      role: "user",
    });
    expect(
      await gwResolvers.identifyActor(new Request("http://chisabot.local/api")),
    ).toEqual({ id: "", role: "user" });

    // 2. Desktop-local mode
    const desktopResolvers = createActorIdentityResolvers({
      config: {
        singleUser: true,
        desktopLocal: true,
        desktopLocalToken: "desktop-tok-1",
      } as DeploymentConfig,
      desktopLocalAllowedOrigins: allowedOrigins,
      gatewaySecret: undefined,
      roleRepository,
      getAuth: () => undefined,
      provisionGatewayUser: provisioner.provisionGatewayUser,
    });
    const desktopOk = await desktopResolvers.resolveRequestActor(
      new Request("http://127.0.0.1:3001/api", {
        headers: { [DESKTOP_LOCAL_HEADER_NAME]: "desktop-tok-1" },
      }),
    );
    expect(desktopOk.id).toBe(DEV_ACTOR.id);
    expect(
      await desktopResolvers.resolveOAuthSessionUserId(new Headers()),
    ).toBeNull();
  });
});
