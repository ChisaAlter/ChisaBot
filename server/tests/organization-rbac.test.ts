import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { canDeleteAgent, canManageAgent } from "../src/agents/profile-policy";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createAuditStore } from "../src/audit";
import {
  type AppVariables,
  type AuthService,
  createRequireUser,
  type RoleRepository,
  requireAdmin,
  requirePermission,
} from "../src/auth/guards";
import {
  hasPermission,
  type OrgRole,
  permissionsForRole,
  roleHasPermission,
} from "../src/auth/permissions";
import {
  CredentialRefusedError,
  createCredentialStore,
} from "../src/credentials";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { auditEvents } from "../src/db/schema";
import { createLocalConversations } from "../src/local-conversations";
import { ConversationStore } from "../src/local-conversations/conversation-store";
import { createOrganizationRoutes } from "../src/organizations/routes";
import {
  createOrganizationStore,
  ensureOrganizationMemberships,
  OrganizationError,
} from "../src/organizations/store";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

let db: Database;
let closeDb: (() => Promise<void>) | null = null;

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });
  db = handle.db;
  closeDb = handle.close;
  await db.$client.unsafe(`
    INSERT INTO users (id, email, name) VALUES
      ('u-alice', 'alice@example.com', 'Alice'),
      ('u-bob', 'bob@example.com', 'Bob'),
      ('u-carol', 'carol@example.com', 'Carol'),
      ('u-dave', 'dave@example.com', 'Dave'),
      ('u-erin', 'erin@example.com', 'Erin')
  `);
  await db.$client.unsafe(`
    INSERT INTO user_roles (user_id, role) VALUES ('u-alice', 'admin')
  `);
  await ensureOrganizationMemberships(db);
}, 30_000);

afterAll(async () => {
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
});

describe("RBAC permission policy", () => {
  test("role matrix separates owner, admin, member and viewer capabilities", () => {
    const owner = permissionsForRole("owner");
    const admin = permissionsForRole("admin");
    const member = permissionsForRole("member");
    const viewer = permissionsForRole("viewer");

    expect(owner).toContain("organization.manage");
    expect(owner).toContain("billing.manage");
    expect(owner).toContain("admin.access");
    expect(admin).toContain("admin.access");
    expect(admin).toContain("members.manage");
    expect(admin).toContain("audit.read");
    expect(admin).toContain("credentials.manage");
    expect(admin).not.toContain("organization.manage");
    expect(admin).not.toContain("billing.manage");
    expect(member).toContain("bots.write");
    expect(member).toContain("conversations.write");
    expect(member).not.toContain("admin.access");
    expect(member).not.toContain("members.manage");
    expect(member).not.toContain("audit.read");
    expect(viewer).toContain("bots.read");
    expect(viewer).toContain("conversations.read");
    expect(viewer).not.toContain("bots.write");
    expect(viewer).not.toContain("bots.delete");
    expect(viewer).not.toContain("conversations.write");
    expect(viewer).not.toContain("settings.write");
  });

  test("legacy admin keeps every permission and legacy user maps to member", () => {
    expect(hasPermission({ role: "admin" }, "admin.access")).toBe(true);
    expect(hasPermission({ role: "admin" }, "organization.manage")).toBe(true);
    expect(hasPermission({ role: "admin" }, "billing.manage")).toBe(true);
    expect(hasPermission({ role: "user" }, "bots.write")).toBe(true);
    expect(hasPermission({ role: "user" }, "admin.access")).toBe(false);
    expect(hasPermission({ role: "user" }, "members.manage")).toBe(false);
    expect(
      hasPermission({ role: "user", orgRole: "viewer" }, "conversations.write"),
    ).toBe(false);
    expect(
      hasPermission({ role: "user", orgRole: "admin" }, "admin.access"),
    ).toBe(true);
    expect(roleHasPermission("owner", "organization.manage")).toBe(true);
  });

  test("requirePermission and requireAdmin enforce the policy on Hono routes", async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", async (context, next) => {
      const role = context.req.header("x-role") as "admin" | "user";
      const orgRole = context.req.header("x-org-role") as OrgRole | undefined;
      context.set("actor", {
        id: "actor-1",
        email: "actor@example.com",
        role,
        ...(orgRole
          ? { orgRole, permissions: permissionsForRole(orgRole) }
          : {}),
      });
      await next();
    });
    app.get("/admin", (context) => {
      const denied = requireAdmin(context);
      return denied ?? context.json({ ok: true });
    });
    app.get("/members", (context) => {
      const denied = requirePermission(context, "members.manage");
      return denied ?? context.json({ ok: true });
    });

    const memberAdmin = await app.request("/admin", {
      headers: { "x-role": "user", "x-org-role": "member" },
    });
    expect(memberAdmin.status).toBe(403);
    const orgAdmin = await app.request("/admin", {
      headers: { "x-role": "user", "x-org-role": "admin" },
    });
    expect(orgAdmin.status).toBe(200);
    const legacyAdmin = await app.request("/admin", {
      headers: { "x-role": "admin" },
    });
    expect(legacyAdmin.status).toBe(200);
    const viewerManage = await app.request("/members", {
      headers: { "x-role": "user", "x-org-role": "viewer" },
    });
    expect(viewerManage.status).toBe(403);
    const adminManage = await app.request("/members", {
      headers: { "x-role": "user", "x-org-role": "admin" },
    });
    expect(adminManage.status).toBe(200);
  });

  test("createRequireUser resolves organization membership and permissions", async () => {
    const auth: AuthService = {
      handler: () => new Response("ok"),
      api: {
        getSession: async () => ({
          user: {
            id: "u-bob",
            email: "bob@example.com",
            name: "Bob",
          },
        }),
      },
    };
    const roleRepository: RoleRepository = {
      rolesForUser: async () => ["user"],
      membershipForUser: async () => ({
        organizationId: "org_default",
        role: "member",
      }),
    };
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", createRequireUser(auth, roleRepository));
    app.get("/me", (context) => context.json(context.var.actor));
    const response = await app.request("/me");
    expect(response.status).toBe(200);
    const actor = (await response.json()) as {
      role: string;
      organizationId?: string;
      orgRole?: string;
      permissions?: string[];
    };
    expect(actor.role).toBe("user");
    expect(actor.organizationId).toBe("org_default");
    expect(actor.orgRole).toBe("member");
    expect(actor.permissions).toContain("bots.write");
    expect(actor.permissions).not.toContain("admin.access");
  });
});

describe("Organization store on PGlite", () => {
  test("backfills the default organization with an owner and members", async () => {
    const store = createOrganizationStore(db);
    const organization = await store.ensureDefaultOrganization();
    expect(organization.id).toBe("org_default");
    const members = await store.listMembers(organization.id);
    expect(members.map((member) => member.userId)).toEqual([
      "u-alice",
      "u-bob",
      "u-carol",
      "u-dave",
      "u-erin",
    ]);
    expect(members[0]?.role).toBe("owner");
    expect(members.find((member) => member.userId === "u-bob")?.role).toBe(
      "member",
    );
  });

  test("invite flow enforces email binding, one-time use, expiry and revocation", async () => {
    const auditStore = createAuditStore(db);
    const store = createOrganizationStore(db, { auditStore });
    const organization = await store.ensureDefaultOrganization();

    const emailInvite = await store.createInvite(organization.id, {
      email: "Carol@Example.com",
      role: "admin",
      invitedBy: "u-alice",
      baseUrl: "https://chisabot.example",
    });
    expect(emailInvite.url).toContain(
      "https://chisabot.example/settings/organization?invite=",
    );
    expect(emailInvite.invite.email).toBe("carol@example.com");
    expect(emailInvite.invite.role).toBe("admin");

    await expect(
      store.acceptInvite(emailInvite.token, {
        id: "u-bob",
        email: "bob@example.com",
      }),
    ).rejects.toMatchObject({ status: 403 });

    const accepted = await store.acceptInvite(emailInvite.token, {
      id: "u-carol",
      email: "carol@example.com",
    });
    expect(accepted.membership.role).toBe("admin");
    expect(accepted.organization.id).toBe(organization.id);

    await expect(
      store.acceptInvite(emailInvite.token, {
        id: "u-carol",
        email: "carol@example.com",
      }),
    ).rejects.toMatchObject({ status: 409 });

    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('u-frank', 'frank@example.com', 'Frank') ON CONFLICT (id) DO NOTHING`,
    );
    const linkInvite = await store.createInvite(organization.id, {
      role: "viewer",
      invitedBy: "u-alice",
    });
    expect(linkInvite.invite.email).toBeNull();
    const joined = await store.acceptInvite(linkInvite.token, {
      id: "u-frank",
      email: "frank@example.com",
    });
    expect(joined.membership.role).toBe("viewer");

    const revoked = await store.createInvite(organization.id, {
      role: "member",
      invitedBy: "u-alice",
    });
    await store.revokeInvite(organization.id, revoked.invite.id, "u-alice");
    await expect(
      store.acceptInvite(revoked.token, {
        id: "u-dave",
        email: "dave@example.com",
      }),
    ).rejects.toMatchObject({ status: 410 });

    const expired = await store.createInvite(organization.id, {
      role: "member",
      invitedBy: "u-alice",
      expiresInHours: 1,
    });
    await db.$client.unsafe(
      `UPDATE organization_invites SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [expired.invite.id],
    );
    await expect(
      store.acceptInvite(expired.token, {
        id: "u-dave",
        email: "dave@example.com",
      }),
    ).rejects.toMatchObject({ status: 410 });

    const events = await db
      .select({ eventType: auditEvents.eventType })
      .from(auditEvents)
      .where(eq(auditEvents.targetType, "organization"));
    const types = events.map((event) => event.eventType);
    expect(types).toContain("organization.member_invited");
    expect(types).toContain("organization.invite_accepted");
    expect(types).toContain("organization.invite_revoked");
  });

  test("role changes protect the last owner and write audit events", async () => {
    const auditStore = createAuditStore(db);
    const store = createOrganizationStore(db, { auditStore });
    const organization = await store.ensureDefaultOrganization();

    await expect(
      store.setMemberRole(organization.id, "u-alice", "member", "u-alice"),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      store.removeMember(organization.id, "u-alice", "u-alice"),
    ).rejects.toMatchObject({ status: 409 });

    const promoted = await store.setMemberRole(
      organization.id,
      "u-bob",
      "admin",
      "u-alice",
    );
    expect(promoted.role).toBe("admin");
    const members = await store.listMembers(organization.id);
    expect(members.find((member) => member.userId === "u-bob")?.role).toBe(
      "admin",
    );

    await store.setMemberRole(organization.id, "u-bob", "owner", "u-alice");
    await store.setMemberRole(organization.id, "u-alice", "admin", "u-bob");
    await store.removeMember(organization.id, "u-dave", "u-bob");
    const after = await store.listMembers(organization.id);
    expect(after.some((member) => member.userId === "u-dave")).toBe(false);
    expect(after.find((member) => member.userId === "u-alice")?.role).toBe(
      "admin",
    );
    expect(after.find((member) => member.userId === "u-bob")?.role).toBe(
      "owner",
    );

    const events = await db
      .select({
        eventType: auditEvents.eventType,
        payload: auditEvents.payload,
      })
      .from(auditEvents)
      .where(eq(auditEvents.targetType, "organization"));
    const roleChange = events.find(
      (event) =>
        event.eventType === "organization.member_role_changed" &&
        (event.payload as { userId?: string; from?: string }).userId ===
          "u-bob" &&
        (event.payload as { from?: string }).from === "member",
    );
    expect(roleChange?.payload).toMatchObject({
      userId: "u-bob",
      from: "member",
      to: "admin",
    });
    expect(
      events.some((event) => event.eventType === "organization.member_removed"),
    ).toBe(true);
  });
});

describe("Organization routes and cross-organization isolation", () => {
  function buildApp(
    actorFor: (request: Request) => {
      id: string;
      email: string;
      role: "admin" | "user";
      organizationId?: string;
      orgRole?: OrgRole;
      permissions?: readonly string[];
    },
  ) {
    const store = createOrganizationStore(db, {
      auditStore: createAuditStore(db),
    });
    const requireUser = async (
      context: {
        req: { raw: Request };
        set: (key: "actor", value: AppVariables["actor"]) => void;
      },
      next: () => Promise<void>,
    ) => {
      const actor = actorFor(context.req.raw);
      context.set("actor", {
        ...actor,
        permissions: actor.permissions as AppVariables["actor"]["permissions"],
      });
      await next();
    };
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/",
      createOrganizationRoutes({
        requireUser: requireUser as never,
        jsonWriteBodyLimit: async (_context, next) => next(),
        store,
        baseUrl: "https://chisabot.example",
      }),
    );
    return { app, store };
  }

  test("member cannot invite or change roles; admin can invite and accept works", async () => {
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('u-member', 'member@example.com', 'Member') ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO organization_members (organization_id, user_id, role) VALUES ('org_default', 'u-member', 'member') ON CONFLICT (organization_id, user_id) DO NOTHING`,
    );
    const { app } = buildApp((request) => {
      const id = request.headers.get("x-user") ?? "u-member";
      if (id === "u-member") {
        return {
          id,
          email: "member@example.com",
          role: "user",
          organizationId: "org_default",
          orgRole: "member",
          permissions: permissionsForRole("member"),
        };
      }
      if (id === "u-alice") {
        return {
          id,
          email: "alice@example.com",
          role: "admin",
          organizationId: "org_default",
          orgRole: "owner",
          permissions: permissionsForRole("owner"),
        };
      }
      return {
        id,
        email: `${id}@example.com`,
        role: "user",
        organizationId: "org_default",
        orgRole: "member",
        permissions: permissionsForRole("member"),
      };
    });

    const memberInvite = await app.request(
      "/api/organizations/org_default/invites",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-user": "u-member",
        },
        body: JSON.stringify({ role: "member" }),
      },
    );
    expect(memberInvite.status).toBe(403);

    const adminInvite = await app.request(
      "/api/organizations/org_default/invites",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-user": "u-alice",
        },
        body: JSON.stringify({ role: "member" }),
      },
    );
    expect(adminInvite.status).toBe(201);
    const created = (await adminInvite.json()) as {
      token: string;
      url: string;
      invite: { id: string; role: string };
    };
    expect(created.token.length).toBeGreaterThan(20);
    expect(created.url).toContain("/settings/organization?invite=");

    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('u-new', 'new@example.com', 'New') ON CONFLICT (id) DO NOTHING`,
    );
    const accepted = await app.request("/api/organization/invites/accept", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-user": "u-new",
      },
      body: JSON.stringify({ token: created.token }),
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = (await accepted.json()) as {
      membership: { role: string; userId: string };
    };
    expect(acceptedBody.membership).toMatchObject({
      userId: "u-new",
      role: "member",
    });

    const current = await app.request("/api/organization", {
      headers: { "x-user": "u-member" },
    });
    expect(current.status).toBe(200);
    const currentBody = (await current.json()) as {
      organization: { id: string };
      membership: { role: string; permissions: string[] };
      members: Array<{ userId: string }>;
      invites: unknown[];
    };
    expect(currentBody.organization.id).toBe("org_default");
    expect(currentBody.membership.role).toBe("member");
    expect(currentBody.membership.permissions).not.toContain("members.manage");
    expect(currentBody.invites).toEqual([]);
  });

  test("a member of another organization cannot read or mutate this organization", async () => {
    await db.$client.unsafe(
      `INSERT INTO organizations (id, name, slug) VALUES ('org_other', '其他组织', 'other') ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('u-other-only', 'other-only@example.com', 'Other Only') ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO organization_members (organization_id, user_id, role) VALUES ('org_other', 'u-other-only', 'owner') ON CONFLICT (organization_id, user_id) DO NOTHING`,
    );
    const { app } = buildApp((request) => {
      const id = request.headers.get("x-user") ?? "u-other-only";
      if (id === "u-other-only") {
        return {
          id,
          email: "other-only@example.com",
          role: "user",
          organizationId: "org_other",
          orgRole: "owner",
          permissions: permissionsForRole("owner"),
        };
      }
      return {
        id: "u-alice",
        email: "alice@example.com",
        role: "admin",
        organizationId: "org_default",
        orgRole: "owner",
        permissions: permissionsForRole("owner"),
      };
    });

    const readMembers = await app.request(
      "/api/organizations/org_default/members",
      { headers: { "x-user": "u-other-only" } },
    );
    expect(readMembers.status).toBe(403);

    const changeRole = await app.request(
      "/api/organizations/org_default/members/u-bob",
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-user": "u-other-only",
        },
        body: JSON.stringify({ role: "admin" }),
      },
    );
    expect(changeRole.status).toBe(403);

    const rename = await app.request("/api/organizations/org_default", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-user": "u-erin",
      },
      body: JSON.stringify({ name: "被篡改" }),
    });
    expect(rename.status).toBe(403);

    const ownOrg = await app.request("/api/organizations/org_other/members", {
      headers: { "x-user": "u-other-only" },
    });
    expect(ownOrg.status).toBe(200);
  });

  test("bots, conversations and credentials are isolated by organization", async () => {
    await db.$client.unsafe(
      `INSERT INTO organizations (id, name, slug) VALUES ('org_a', 'A', 'a'), ('org_b', 'B', 'b') ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES
        ('u-orga', 'orga@example.com', 'Org A Admin'),
        ('u-orgb', 'orgb@example.com', 'Org B Admin'),
        ('u-viewer', 'viewer@example.com', 'Org A Viewer')
       ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO organization_members (organization_id, user_id, role) VALUES
        ('org_a', 'u-orga', 'admin'),
        ('org_b', 'u-orgb', 'admin'),
        ('org_a', 'u-viewer', 'viewer')
       ON CONFLICT (organization_id, user_id) DO NOTHING`,
    );

    const profileStore = createAgentProfileStore(db, undefined);
    const actorA = {
      id: "u-orga",
      role: "user" as const,
      organizationId: "org_a",
      orgRole: "admin" as const,
      permissions: permissionsForRole("admin"),
    };
    const actorB = {
      id: "u-orgb",
      role: "user" as const,
      organizationId: "org_b",
      orgRole: "admin" as const,
      permissions: permissionsForRole("admin"),
    };
    const viewerA = {
      id: "u-viewer",
      role: "user" as const,
      organizationId: "org_a",
      orgRole: "viewer" as const,
      permissions: permissionsForRole("viewer"),
    };

    const botA = await profileStore.create(actorA, {
      name: "A Bot",
      title: "A",
      roleDescription: "A bot",
      visibility: "public",
      systemPrompt: "You are bot A.",
    });
    const botB = await profileStore.create(actorB, {
      name: "B Bot",
      title: "B",
      roleDescription: "B bot",
      visibility: "public",
      systemPrompt: "You are bot B.",
    });

    const listA = await profileStore.list(actorA);
    expect(listA.map((bot) => bot.id)).toContain(botA.id);
    expect(listA.map((bot) => bot.id)).not.toContain(botB.id);
    expect(await profileStore.get(actorA, botB.id)).toBeNull();
    expect(await profileStore.get(actorB, botA.id)).toBeNull();

    const viewerList = await profileStore.list(viewerA);
    expect(viewerList.some((bot) => bot.id === botA.id)).toBe(true);
    expect(canManageAgent(viewerA, botA)).toBe(false);
    expect(canDeleteAgent(viewerA, botA)).toBe(false);
    expect(canManageAgent(actorA, botA)).toBe(true);

    const threadStore = new ConversationStore(db);
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, organization_id, agent_id, name)
       VALUES
         ('thread-a', 'u-orga', 'org_a', $1, 'A thread'),
         ('thread-b', 'u-orgb', 'org_b', $2, 'B thread'),
         ('thread-a-in-b', 'u-orga', 'org_b', $2, 'Cross org thread')
       ON CONFLICT (id) DO NOTHING`,
      [botA.id, botB.id],
    );
    const ownedA = await threadStore.owned({
      threadId: "thread-a",
      userId: "u-orga",
    });
    expect(ownedA.id).toBe("thread-a");
    await expect(
      threadStore.owned({ threadId: "thread-b", userId: "u-orga" }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      threadStore.owned({ threadId: "thread-a-in-b", userId: "u-orga" }),
    ).rejects.toMatchObject({ status: 404 });

    const local = await createLocalConversations(db);
    const listResponse = await local.handle(
      new Request("http://chisabot.local/api/conversations/threads"),
      "u-orga",
    );
    expect(listResponse?.status).toBe(200);
    const listed = (await listResponse?.json()) as {
      threads: Array<{ id: string }>;
    };
    const ids = listed.threads.map((thread) => thread.id);
    expect(ids).toContain("thread-a");
    expect(ids).not.toContain("thread-b");
    expect(ids).not.toContain("thread-a-in-b");

    const credentialStore = createCredentialStore(db);
    const credentialA = await credentialStore.create({
      kind: "model",
      provider: "openai",
      keyId: "org-a-key",
      metadata: {},
      encryptedValue: "ciphertext",
      organizationId: "org_a",
    });
    const credentialB = await credentialStore.create({
      kind: "model",
      provider: "openai",
      keyId: "org-b-key",
      metadata: {},
      encryptedValue: "ciphertext",
      organizationId: "org_b",
    });
    const listedA = await credentialStore.list("org_a");
    expect(listedA.map((credential) => credential.id)).toContain(
      credentialA.id,
    );
    expect(listedA.map((credential) => credential.id)).not.toContain(
      credentialB.id,
    );
    const listedB = await credentialStore.list("org_b");
    expect(listedB.map((credential) => credential.id)).toContain(
      credentialB.id,
    );
    expect(listedB.map((credential) => credential.id)).not.toContain(
      credentialA.id,
    );
    await expect(
      credentialStore.revoke(credentialA.id, undefined, "org_b"),
    ).rejects.toBeInstanceOf(CredentialRefusedError);
    await expect(
      credentialStore.rotate({
        previousCredentialId: credentialA.id,
        kind: "model",
        provider: "openai",
        keyId: "org-a-key",
        metadata: {},
        encryptedValue: "new-ciphertext",
        organizationId: "org_b",
      }),
    ).rejects.toBeInstanceOf(CredentialRefusedError);
    await credentialStore.revoke(credentialA.id, undefined, "org_a");
  });
});

describe("Organization error type", () => {
  test("carries an HTTP status", () => {
    const error = new OrganizationError("nope", 403);
    expect(error.status).toBe(403);
    expect(error.name).toBe("OrganizationError");
  });
});
