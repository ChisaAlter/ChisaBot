import { eq, sql } from "drizzle-orm";
import type { AgentActor } from "../agents/profile-types";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import { enterpriseSettings, users } from "../db/schema";
import { verifyDesktopLocalRequest } from "./desktop-local-guard";
import { DEV_ACTOR } from "./dev-actor";
import {
  GATEWAY_IDENTITY_HEADER,
  resolveGatewayRequest,
  verifyGatewayIdentity,
} from "./gateway-identity";
import {
  createGatewayRoleVersionCoordinator,
  parseGatewayRoleVersionEntry,
} from "./gateway-role-sync";
import type {
  AuthenticatedActor,
  AuthService,
  RoleRepository,
} from "./guards";
import {
  type OrgRole,
  type Permission,
  permissionsForRole,
} from "./permissions";
import {
  type ChisaBotRole,
  setRoleInTx,
  syncExistingUserRoleInTx,
} from "./roles";

export type GatewayProvisioner = ReturnType<typeof createGatewayProvisioner>;

/**
 * Coordinates gateway-signed user provisioning and monotonic role version sync across replicas.
 */
export function createGatewayProvisioner(database: Database) {
  const provisionedGatewayUsers = new Map<
    string,
    { role: ChisaBotRole; version: number | null; at: number }
  >();

  const gatewayRoleCoordinator = createGatewayRoleVersionCoordinator({
    store: {
      async withTransaction(userId, run) {
        const stateKey = `gateway_role_state:${userId}`;
        const postCommit: {
          invalidate: boolean;
          provisioned: AuthenticatedActor | null;
        } = {
          invalidate: false,
          provisioned: null,
        };
        let currentVersion: number | null = null;
        const result = await database.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtext(${stateKey}))`,
          );
          return run({
            async readState() {
              const [row] = await tx
                .select({ value: enterpriseSettings.value })
                .from(enterpriseSettings)
                .where(eq(enterpriseSettings.key, stateKey))
                .limit(1);
              const parsed = parseGatewayRoleVersionEntry(row?.value);
              currentVersion = parsed?.version ?? null;
              return parsed;
            },
            async writeState(entry) {
              currentVersion = entry.version;
              await tx
                .insert(enterpriseSettings)
                .values({
                  key: stateKey,
                  value: entry,
                  updatedBy: "gateway",
                  updatedAt: new Date(),
                })
                .onConflictDoUpdate({
                  target: enterpriseSettings.key,
                  set: {
                    value: entry,
                    updatedBy: "gateway",
                    updatedAt: new Date(),
                  },
                });
            },
            async syncRole(role) {
              await syncExistingUserRoleInTx(tx, userId, role);
              postCommit.invalidate = true;
            },
            async provisionUser(actor, provisionOptions) {
              if (actor.id === DEV_ACTOR.id) return;
              const seen = provisionedGatewayUsers.get(actor.id);
              if (
                !provisionOptions?.force &&
                seen &&
                seen.role === actor.role &&
                seen.version === currentVersion &&
                currentVersion !== null &&
                Date.now() - seen.at < 5 * 60_000
              ) {
                return;
              }
              await tx
                .insert(users)
                .values({
                  id: actor.id,
                  email: actor.email,
                  name: actor.name ?? actor.id,
                  emailVerified: false,
                })
                .onConflictDoNothing();
              await setRoleInTx(tx, actor.id, actor.role);
              postCommit.provisioned = actor;
            },
          });
        });

        if (postCommit.invalidate) provisionedGatewayUsers.delete(userId);
        if (postCommit.provisioned && !postCommit.invalidate) {
          if (provisionedGatewayUsers.size > 5000)
            provisionedGatewayUsers.clear();
          provisionedGatewayUsers.set(postCommit.provisioned.id, {
            role: postCommit.provisioned.role,
            version: currentVersion,
            at: Date.now(),
          });
        }
        return result;
      },
    },
  });

  function provisionGatewayUser(
    actor: AuthenticatedActor,
    meta?: { version?: number; issuedAt?: number },
  ): Promise<AuthenticatedActor | null> {
    return gatewayRoleCoordinator.applySignedRequest(actor, meta);
  }

  return {
    gatewayRoleCoordinator,
    provisionGatewayUser,
  };
}

const ANONYMOUS_ACTOR = { id: "", role: "user" } as const;

export function createActorIdentityResolvers(options: {
  config: DeploymentConfig;
  desktopLocalAllowedOrigins: ReadonlySet<string>;
  gatewaySecret: string | undefined;
  roleRepository: RoleRepository;
  getAuth: () => AuthService | undefined;
  provisionGatewayUser: GatewayProvisioner["provisionGatewayUser"];
}) {
  const {
    config,
    desktopLocalAllowedOrigins,
    gatewaySecret,
    roleRepository,
    getAuth,
    provisionGatewayUser,
  } = options;

  async function resolveRequestActor(request: Request): Promise<{
    id: string;
    name: string;
    role: ChisaBotRole;
    organizationId?: string;
    orgRole?: OrgRole;
    permissions?: readonly Permission[];
  }> {
    if (config.singleUser) {
      if (config.desktopLocal && config.desktopLocalToken) {
        const verdict = verifyDesktopLocalRequest(
          request,
          config.desktopLocalToken,
          desktopLocalAllowedOrigins,
        );
        if (!verdict.ok) {
          throw new Error(
            "A conversation runtime run requires a signed-in user.",
          );
        }
        return {
          id: DEV_ACTOR.id,
          name: DEV_ACTOR.email,
          role: DEV_ACTOR.role,
        };
      }
      if (gatewaySecret) {
        const resolved = resolveGatewayRequest(gatewaySecret, request.headers);
        if (resolved.kind === "refuse") {
          throw new Error(
            "A conversation runtime run requires a signed-in user.",
          );
        }
        const rawHeader = request.headers.get(GATEWAY_IDENTITY_HEADER);
        const issuedAt = rawHeader
          ? verifyGatewayIdentity(gatewaySecret, rawHeader)?.issuedAt
          : undefined;
        const actor = await provisionGatewayUser(resolved.actor, {
          ...(resolved.version !== undefined
            ? { version: resolved.version }
            : {}),
          ...(issuedAt !== undefined ? { issuedAt } : {}),
        });
        if (!actor) {
          throw new Error(
            "A conversation runtime run requires a signed-in user.",
          );
        }
        return {
          id: actor.id,
          name:
            actor.id === DEV_ACTOR.id
              ? DEV_ACTOR.email
              : (actor.name ?? actor.id),
          role: actor.role,
        };
      }
      return { id: DEV_ACTOR.id, name: DEV_ACTOR.email, role: DEV_ACTOR.role };
    }

    const session = await getAuth()?.api.getSession({
      headers: request.headers,
    });
    const user = session?.user;
    if (!user) {
      throw new Error("A conversation runtime run requires a signed-in user.");
    }
    const roles = user.role
      ? [user.role]
      : await roleRepository.rolesForUser(user.id);
    if (!roles.includes("admin") && !roles.includes("user")) {
      throw new Error(
        "A conversation runtime run requires an authorized user.",
      );
    }
    const role = roles.includes("admin") ? "admin" : "user";
    const membership =
      (await roleRepository.membershipForUser?.(user.id)) ??
      (await roleRepository.ensureMembership?.(user.id, role));
    return {
      id: user.id,
      name: user.name ?? user.email ?? user.id,
      role,
      ...(membership
        ? {
            organizationId: membership.organizationId,
            orgRole: membership.role,
            permissions: permissionsForRole(membership.role),
          }
        : {}),
    };
  }

  async function identifyUser(request: Request) {
    const { id, name } = await resolveRequestActor(request);
    return { id, name };
  }

  async function identifyActor(request: Request) {
    try {
      const { id, role } = await resolveRequestActor(request);
      return { id, role };
    } catch {
      return ANONYMOUS_ACTOR;
    }
  }

  async function actorFor(ownerUserId: string): Promise<AgentActor> {
    if (
      config.singleUser &&
      (!gatewaySecret || ownerUserId === DEV_ACTOR.id)
    ) {
      return { id: ownerUserId, role: DEV_ACTOR.role };
    }
    const roles = await roleRepository.rolesForUser(ownerUserId);
    if (!roles.includes("admin") && !roles.includes("user")) {
      throw new Error("A routine requires an authorized owner.");
    }
    const role = roles.includes("admin") ? "admin" : "user";
    if (config.singleUser) {
      return { id: ownerUserId, role };
    }
    const membership =
      (await roleRepository.membershipForUser?.(ownerUserId)) ??
      (await roleRepository.ensureMembership?.(ownerUserId, role));
    return {
      id: ownerUserId,
      role,
      ...(membership
        ? {
            organizationId: membership.organizationId,
            orgRole: membership.role,
            permissions: permissionsForRole(membership.role),
          }
        : {}),
    };
  }

  async function resolveOAuthSessionUserId(
    headers: Headers,
  ): Promise<string | null> {
    try {
      const actor = await resolveRequestActor(
        new Request("http://chisabot.local/oauth/callback", { headers }),
      );
      return actor.id;
    } catch {
      return null;
    }
  }

  return {
    resolveRequestActor,
    identifyUser,
    identifyActor,
    actorFor,
    resolveOAuthSessionUserId,
  };
}
