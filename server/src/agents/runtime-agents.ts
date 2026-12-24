import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { managedAgentHeaders } from "../../../shared/protocol-headers";
import { hasPermission } from "../auth/permissions";
import type { ManagedAgentConfig } from "../config";
import {
  type RegisteredAgent,
  registeredAgentFromRow,
} from "../conversation-runtime";
import type { CredentialSecretReader } from "../credentials";
import type { Database } from "../db/client";
import {
  agentProfiles,
  agents,
  channelAgents,
  channelMemberships,
  channels,
} from "../db/schema";
import { agentAuthHeaders, authFromConfiguration } from "./auth-header";
import type { AgentActor } from "./profile-types";

type RuntimeAgentVault = {
  reader: CredentialSecretReader;
  encryptionKey: string;
};

type ActiveAgentRow = Awaited<ReturnType<typeof selectActiveAgents>>[number];

async function hydrateActiveAgentRow(
  row: ActiveAgentRow,
  vault?: RuntimeAgentVault,
  managedAgent?: ManagedAgentConfig,
): Promise<RegisteredAgent | null> {
  const agent = registeredAgentFromRow(row);
  if (!agent) return null;
  const isRemoteAgent = agent.type === "remote_ag_ui";
  // The key is resolved per load, rather than being cached on the row: revoking a
  // credential then takes effect on the next run rather than on the next restart.
  if (isRemoteAgent && vault) {
    const headers = await agentAuthHeaders({
      reader: vault.reader,
      encryptionKey: vault.encryptionKey,
      auth: authFromConfiguration(row.configuration),
    });
    if (headers) agent.headers = headers;
  }
  /*
   * Every endpoint this deployment runs gets the token, not just the first one.
   *
   * Matching a single endpoint left the harness picked during setup without it: registered,
   * addressable, routed to, and answering `401 unauthorised` to everything. Its container is
   * this deployment's own, started on a port this deployment chose with this token in its
   * environment, so it is the same relationship the Bot in the box has.
   */
  if (isRemoteAgent && managedAgent) {
    // Config parses URLs, while package rows retain their original spelling. Compare both
    // in canonical form so scheme/host case cannot silently drop the deployment token.
    const endpoint = managedEndpointIdentity(agent.endpoint);
    const ours =
      endpoint !== undefined &&
      [managedAgent.endpoint, managedAgent.alsoRun]
        .filter((url): url is URL => url !== undefined)
        .some((url) => endpoint === managedEndpointIdentity(url));
    if (ours) {
      agent.headers = {
        ...agent.headers,
        ...managedAgentHeaders(managedAgent.token),
      };
    }
  }
  return agent;
}

function tombstoneAgentFromRow(row: {
  id: string;
  name: string;
}): RegisteredAgent {
  return {
    id: row.id,
    name: row.name,
    type: "unavailable",
    reason: `${row.name} has been deleted and can no longer run. Its conversations remain readable.`,
  };
}

/**
 * Read the agents one person may run, on every request.
 *
 * The filtering is in the query, not in JavaScript afterwards: a private coworker must never be
 * read into the process for an actor who cannot see it, and "we fetched it but did not show it" is
 * the shape most accidental disclosures take.
 */
export function createRuntimeAgentLoader(
  database: Database,
  /** Resolves a customer agent's key at load time. Absent means no agent can carry one. */
  vault?: RuntimeAgentVault,
  /** Secret for the deployment-managed Bot. Never sent to customer-owned endpoints. */
  managedAgent?: ManagedAgentConfig,
) {
  return async (actor: AgentActor): Promise<RegisteredAgent[]> => {
    const [active, tombstones] = await Promise.all([
      selectActiveAgents(database, actor),
      selectTombstoneAgents(database, actor),
    ]);

    // A row whose configuration cannot be understood is skipped rather than mounted as a broken
    // agent. Tombstones are appended after, and never overwrite a live agent of the same id.
    const registered = new Map<string, RegisteredAgent>();
    for (const row of active) {
      const agent = await hydrateActiveAgentRow(row, vault, managedAgent);
      if (!agent) continue;
      registered.set(agent.id, agent);
    }
    for (const row of tombstones) {
      if (registered.has(row.id)) continue;
      registered.set(row.id, tombstoneAgentFromRow(row));
    }

    return [...registered.values()];
  };
}

/**
 * Primary-key filtered single-agent loader for active turns (`O(1)` DB & vault work).
 *
 * Keeps SQL-level RBAC enforcement identical to `createRuntimeAgentLoader`, skips the five-table
 * tombstone join whenever an active row matches `agentId`, and decrypts at most the target
 * `remote_ag_ui` agent's credential on demand.
 */
export function createRuntimeSingleAgentLoader(
  database: Database,
  vault?: RuntimeAgentVault,
  managedAgent?: ManagedAgentConfig,
) {
  return async (
    actor: AgentActor,
    agentId: string,
  ): Promise<RegisteredAgent | null> => {
    const [activeRow] = await selectActiveAgentById(database, actor, agentId);
    if (activeRow) {
      return hydrateActiveAgentRow(activeRow, vault, managedAgent);
    }
    const [tombstoneRow] = await selectTombstoneAgentById(
      database,
      actor,
      agentId,
    );
    return tombstoneRow ? tombstoneAgentFromRow(tombstoneRow) : null;
  };
}

/** Keep the existing pathname slash tolerance without erasing query or fragment differences. */
function managedEndpointIdentity(value: string | URL): string | undefined {
  try {
    const endpoint = new URL(value);
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, "");
    return endpoint.toString();
  } catch {
    // An invalid stored URL is not a managed endpoint; it must not abort another agent's load.
    return undefined;
  }
}

const activeAgentSelection = {
  id: agents.id,
  name: agents.name,
  type: agents.type,
  configuration: agents.configuration,
  override: agents.override,
  title: agentProfiles.title,
  roleDescription: agentProfiles.roleDescription,
};

function actorVisibilityPredicate(actor: AgentActor) {
  const org = actor.organizationId
    ? or(
        eq(agentProfiles.organizationId, actor.organizationId),
        isNull(agentProfiles.organizationId),
      )
    : undefined;
  if (hasPermission(actor, "admin.access")) return org;
  const visibility = or(
    eq(agentProfiles.visibility, "public"),
    eq(agentProfiles.ownerUserId, actor.id),
  );
  return org ? and(org, visibility) : visibility;
}

function selectActiveAgents(database: Database, actor: AgentActor) {
  return database
    .select(activeAgentSelection)
    .from(agents)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
    .where(and(isNull(agentProfiles.deletedAt), actorVisibilityPredicate(actor)));
}

function selectActiveAgentById(
  database: Database,
  actor: AgentActor,
  agentId: string,
) {
  return database
    .select(activeAgentSelection)
    .from(agents)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
    .where(
      and(
        eq(agents.id, agentId),
        isNull(agentProfiles.deletedAt),
        actorVisibilityPredicate(actor),
      ),
    )
    .limit(1);
}

/**
 * Deleted coworkers the caller still has history with.
 *
 * Registered so Intelligence can restore the thread the person is reading. Membership of a channel
 * the agent worked in is what authorizes this, not the profile's visibility, which is why deleting
 * a coworker leaves its conversations readable instead of erasing them.
 */
function selectTombstoneAgents(database: Database, actor: AgentActor) {
  return database
    .selectDistinct({ id: agents.id, name: agents.name })
    .from(agents)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
    .innerJoin(channelAgents, eq(channelAgents.agentId, agents.id))
    .innerJoin(
      channels,
      and(eq(channels.id, channelAgents.channelId), isNull(channels.deletedAt)),
    )
    .innerJoin(
      channelMemberships,
      and(
        eq(channelMemberships.channelId, channelAgents.channelId),
        eq(channelMemberships.userId, actor.id),
      ),
    )
    .where(isNotNull(agentProfiles.deletedAt));
}

function selectTombstoneAgentById(
  database: Database,
  actor: AgentActor,
  agentId: string,
) {
  return database
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
    .innerJoin(channelAgents, eq(channelAgents.agentId, agents.id))
    .innerJoin(
      channels,
      and(eq(channels.id, channelAgents.channelId), isNull(channels.deletedAt)),
    )
    .innerJoin(
      channelMemberships,
      and(
        eq(channelMemberships.channelId, channelAgents.channelId),
        eq(channelMemberships.userId, actor.id),
      ),
    )
    .where(and(eq(agents.id, agentId), isNotNull(agentProfiles.deletedAt)))
    .limit(1);
}
