import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client";
import {
  agentProfiles,
  agents,
  mcpTools,
  pluginGrants,
  skills,
  skillTools,
} from "../../db/schema";
import type { McpEnhancementStore } from "../mcp-enhancements";
import type { PluginAuditStore } from "./audit-store";
import {
  type GrantedPlugins,
  type PluginDecision,
  type PluginKind,
  PluginRefusedError,
  type ResolvedServer,
  type SkillActor,
  type SkillRecord,
  toolNameFor,
} from "./types";

const AUTO_GRANT_TTL_MS = 5_000;
const AUTO_GRANT_STALE_MS = 5 * 60_000;

const pushToGroupMap = (
  map: Map<string, string[]>,
  key: string,
  value: string,
): void => {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
};

export type PluginGrantStoreDeps = {
  database: Database;
  audit: PluginAuditStore;
  enhancements?: McpEnhancementStore;
  requireServer: (serverId: string) => Promise<ResolvedServer>;
};

/**
 * Grant layer (Layer 1): answers "is this Bot granted this tool/skill/bot at all?"
 * Owns `plugin_grants`, `skills`, `skill_tools`, and `chisabot_mcp_global_grants`.
 * Physically separated from policy evaluation and vendor execution.
 */
export function createPluginGrantStore(deps: PluginGrantStoreDeps) {
  const { database, audit, enhancements, requireServer } = deps;

  let globalGrantsEnsured = false;
  let autoGrantCache: { at: number; servers: Set<string> } | null = null;
  let autoGrantFailureLoggedAt = 0;

  async function ensureGlobalGrantsTable() {
    if (globalGrantsEnsured) return;
    await database.$client.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_mcp_global_grants (
        server_id text PRIMARY KEY,
        enabled boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE chisabot_mcp_global_grants ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false;
    `);
    globalGrantsEnsured = true;
  }

  /** Never throws: an unreadable switch serves last-known for up to 5m, then empty set. */
  async function globalAutoGrantServers(): Promise<Set<string>> {
    const cached = autoGrantCache;
    const now = Date.now();
    if (cached && now - cached.at < AUTO_GRANT_TTL_MS) return cached.servers;
    try {
      await ensureGlobalGrantsTable();
      const rows = await database.$client.unsafe<{ server_id: string }[]>(
        "SELECT server_id FROM chisabot_mcp_global_grants WHERE enabled = true",
      );
      autoGrantCache = {
        at: now,
        servers: new Set(rows.map((r) => r.server_id)),
      };
      return autoGrantCache.servers;
    } catch (error) {
      if (now - autoGrantFailureLoggedAt > 30_000) {
        autoGrantFailureLoggedAt = now;
        console.error(
          JSON.stringify({
            type: "mcp-auto-grant-unreadable",
            error: error instanceof Error ? error.name : "unknown",
            serving:
              cached && now - cached.at < AUTO_GRANT_STALE_MS
                ? "last-known"
                : "none",
          }),
        );
      }
      return cached && now - cached.at < AUTO_GRANT_STALE_MS
        ? cached.servers
        : new Set<string>();
    }
  }

  async function grantsFor(kind: PluginKind, refs: string[]) {
    if (refs.length === 0) return new Map<string, string[]>();
    const rows = await database
      .select()
      .from(pluginGrants)
      .where(and(eq(pluginGrants.kind, kind), inArray(pluginGrants.ref, refs)));
    const byRef = new Map<string, string[]>();
    for (const row of rows) {
      pushToGroupMap(byRef, row.ref, row.agentId);
    }
    return byRef;
  }

  /** Every MCP grant belonging to these servers, including withdrawn tools. */
  async function mcpGrantsForServers(serverIds: string[]) {
    if (serverIds.length === 0) return new Map<string, string[]>();
    const rows = await database
      .select({ ref: pluginGrants.ref, agentId: pluginGrants.agentId })
      .from(pluginGrants)
      .where(
        and(
          eq(pluginGrants.kind, "mcp"),
          inArray(sql`split_part(${pluginGrants.ref}, '/', 1)`, serverIds),
        ),
      );
    const byRef = new Map<string, string[]>();
    for (const row of rows) {
      pushToGroupMap(byRef, row.ref, row.agentId);
    }
    return byRef;
  }

  async function toolsDeclaredBy(skillIds: string[]) {
    if (skillIds.length === 0) return new Map<string, string[]>();
    const rows = await database
      .select()
      .from(skillTools)
      .where(inArray(skillTools.skillId, skillIds))
      .orderBy(asc(skillTools.ref));
    const bySkill = new Map<string, string[]>();
    for (const row of rows) {
      pushToGroupMap(bySkill, row.skillId, row.ref);
    }
    return bySkill;
  }

  async function knownToolRefs(refs: string[]) {
    if (refs.length === 0) return new Set<string>();
    const servers = [...new Set(refs.map((ref) => ref.split("/")[0] ?? ""))];
    const rows = await database
      .select({ serverId: mcpTools.serverId, name: mcpTools.name })
      .from(mcpTools)
      .where(inArray(mcpTools.serverId, servers));
    const known = new Set(rows.map((row) => `${row.serverId}/${row.name}`));
    return new Set(refs.filter((ref) => known.has(ref)));
  }

  return {
    globalAutoGrantServers,
    mcpGrantsForServers,

    async listSkills(
      actor?: SkillActor,
      options?: { scope?: "shared" },
    ): Promise<SkillRecord[]> {
      const visible =
        options?.scope === "shared"
          ? isNull(skills.ownerUserId)
          : !actor || actor.isAdmin
            ? undefined
            : or(isNull(skills.ownerUserId), eq(skills.ownerUserId, actor.id));
      const rows = await database
        .select()
        .from(skills)
        .where(visible)
        .orderBy(asc(skills.title));
      const grants = await grantsFor(
        "skill",
        rows.map((row) => row.slug),
      );
      const declared = await toolsDeclaredBy(rows.map((row) => row.id));
      return rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        ownerUserId: row.ownerUserId,
        title: row.title,
        summary: row.summary,
        instructions: row.instructions,
        origin: row.origin,
        installedBy: row.installedBy,
        grantedTo: grants.get(row.slug) ?? [],
        tools: declared.get(row.id) ?? [],
      }));
    },

    async skillOwner(slug: string): Promise<string | null | undefined> {
      const [row] = await database
        .select({ ownerUserId: skills.ownerUserId })
        .from(skills)
        .where(eq(skills.slug, slug))
        .limit(1);
      return row ? row.ownerUserId : undefined;
    },

    async agentCanHandOn(agentId: string): Promise<boolean | undefined> {
      const [row] = await database
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
        .where(and(eq(agents.id, agentId), isNull(agentProfiles.deletedAt)))
        .limit(1);
      return row ? true : undefined;
    },

    async agentIsRegistered(agentId: string): Promise<boolean> {
      const [row] = await database
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
        .where(and(eq(agents.id, agentId), isNull(agentProfiles.deletedAt)))
        .limit(1);
      return row !== undefined;
    },

    async agentOwner(agentId: string): Promise<string | null | undefined> {
      const [row] = await database
        .select({ ownerUserId: agentProfiles.ownerUserId })
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, agentId))
        .limit(1);
      return row ? row.ownerUserId : undefined;
    },

    async installSkill(
      input: {
        slug: string;
        title: string;
        summary: string;
        instructions: string;
        origin?: string;
        ownerUserId: string | null;
        tools?: string[];
        by: string;
        claimOwner?: boolean;
      },
      transaction?: {
        database: Pick<Database, "insert" | "delete">;
        afterCommit: (notify: () => void) => void;
      },
    ): Promise<void> {
      const declared =
        input.tools === undefined
          ? undefined
          : [...new Set(input.tools.map((ref) => ref.trim()).filter(Boolean))];
      if (declared !== undefined && declared.length > 0) {
        const known = await knownToolRefs(declared);
        const unknown = declared.filter((ref) => !known.has(ref));
        if (unknown.length > 0) {
          throw new PluginRefusedError(
            `No tool by that name has been seen here: ${unknown.join(", ")}. A skill names tools as serverId/toolName, and the server has to have been refreshed at least once.`,
            null,
          );
        }
      }

      const write = async (writer: Pick<Database, "insert" | "delete">) => {
        await writer
          .insert(skills)
          .values({
            id: input.slug,
            slug: input.slug,
            ownerUserId: input.ownerUserId,
            title: input.title,
            summary: input.summary,
            instructions: input.instructions,
            origin: input.origin ?? "yours",
            installedBy: input.by,
          })
          .onConflictDoUpdate({
            target: skills.slug,
            set: {
              title: input.title,
              summary: input.summary,
              instructions: input.instructions,
              ...(input.claimOwner ? { ownerUserId: input.ownerUserId } : {}),
              updatedAt: new Date(),
            },
          });

        if (declared !== undefined) {
          await writer
            .delete(skillTools)
            .where(eq(skillTools.skillId, input.slug));
          if (declared.length > 0) {
            await writer.insert(skillTools).values(
              declared.map((ref) => ({
                skillId: input.slug,
                ref,
                declaredBy: input.by,
              })),
            );
          }
        }
      };

      if (transaction) await write(transaction.database);
      else await database.transaction(write);

      await audit.recordSkillInstalled(
        { slug: input.slug, by: input.by, declared },
        transaction,
      );
    },

    async uninstallSkill(slug: string, by: string): Promise<void> {
      await database.transaction(async (transaction) => {
        await transaction
          .delete(pluginGrants)
          .where(
            and(eq(pluginGrants.kind, "skill"), eq(pluginGrants.ref, slug)),
          );
        await transaction.delete(skills).where(eq(skills.slug, slug));
      });
      await audit.recordSkillUninstalled(slug, by);
    },

    async botsReachableFrom(agentId: string): Promise<string[]> {
      const rows = await database
        .select({ ref: pluginGrants.ref })
        .from(pluginGrants)
        .innerJoin(agents, eq(agents.id, pluginGrants.agentId))
        .where(
          and(eq(pluginGrants.kind, "bot"), eq(pluginGrants.agentId, agentId)),
        );
      return rows.map((row) => row.ref);
    },

    async grant(
      kind: PluginKind,
      ref: string,
      agentId: string,
      by: string,
      executor?: Pick<Database, "insert">,
    ): Promise<void> {
      await (executor ?? database)
        .insert(pluginGrants)
        .values({ kind, ref, agentId, grantedBy: by })
        .onConflictDoUpdate({
          target: [pluginGrants.kind, pluginGrants.ref, pluginGrants.agentId],
          set: { grantedBy: by, updatedAt: new Date() },
        });

      await audit.recordGrantChanged(
        {
          change: "plugin_granted",
          kind,
          ref,
          agentId,
          by,
        },
        executor,
      );
    },

    async revoke(
      kind: PluginKind,
      ref: string,
      agentId: string,
      by: string,
      executor?: Pick<Database, "delete" | "insert">,
    ): Promise<void> {
      await (executor ?? database)
        .delete(pluginGrants)
        .where(
          and(
            eq(pluginGrants.kind, kind),
            eq(pluginGrants.ref, ref),
            eq(pluginGrants.agentId, agentId),
          ),
        );

      await audit.recordGrantChanged(
        {
          change: "plugin_revoked",
          kind,
          ref,
          agentId,
          by,
        },
        executor,
      );
    },

    async listForAgent(agentId: string): Promise<GrantedPlugins> {
      const [held, autoServers] = await Promise.all([
        database
          .select()
          .from(pluginGrants)
          .where(eq(pluginGrants.agentId, agentId)),
        globalAutoGrantServers(),
      ]);
      if (held.length === 0 && autoServers.size === 0)
        return { tools: [], skills: [] };

      const toolRefs = held
        .filter((row) => row.kind === "mcp")
        .map((row) => row.ref);
      const skillSlugs = held
        .filter((row) => row.kind === "skill")
        .map((row) => row.ref);

      const grantedServers = [
        ...new Set([
          ...toolRefs.map((ref) => ref.split("/")[0] ?? ""),
          ...autoServers,
        ]),
      ].filter(Boolean);
      const [toolRows, enhancementMeta, skillRows] = await Promise.all([
        grantedServers.length === 0
          ? Promise.resolve([])
          : database
              .select()
              .from(mcpTools)
              .where(inArray(mcpTools.serverId, grantedServers))
              .orderBy(asc(mcpTools.name)),
        enhancements && grantedServers.length > 0
          ? enhancements.metadataForServers(grantedServers)
          : Promise.resolve(
              new Map<
                string,
                {
                  disabledTools: ReadonlySet<string>;
                  customInstructions: string;
                }
              >(),
            ),
        skillSlugs.length === 0
          ? Promise.resolve([])
          : database
              .select()
              .from(skills)
              .where(inArray(skills.slug, skillSlugs)),
      ]);

      const granted = new Set(toolRefs);
      const grantedTools = toolRows
        .filter(
          (row) =>
            (autoServers.has(row.serverId) ||
              granted.has(`${row.serverId}/${row.name}`)) &&
            !enhancementMeta.get(row.serverId)?.disabledTools.has(row.name),
        )
        .map((row) => {
          const ref = `${row.serverId}/${row.name}`;
          return {
            ref,
            toolName: toolNameFor(ref),
            effect:
              row.effect === "read" && !row.destructive
                ? ("read" as const)
                : ("write" as const),
            description: row.description,
            inputSchema: row.inputSchema as Record<string, unknown>,
          };
        });

      const activeServerIds = [
        ...new Set(grantedTools.map((tool) => tool.ref.split("/")[0] ?? "")),
      ].filter(Boolean);
      const customInstructions: Array<{
        serverId: string;
        customInstructions: string;
      }> = [];
      for (const serverId of activeServerIds) {
        const text =
          enhancementMeta.get(serverId)?.customInstructions.trim() ?? "";
        if (text.length > 0) {
          customInstructions.push({ serverId, customInstructions: text });
        }
      }

      const declared =
        skillRows.length === 0
          ? new Map<string, string[]>()
          : await toolsDeclaredBy(skillRows.map((row) => row.id));

      return {
        tools: grantedTools,
        skills: skillRows.map((row) => ({
          slug: row.slug,
          title: row.title,
          summary: row.summary,
          instructions: row.instructions,
          tools: declared.get(row.id) ?? [],
        })),
        ...(customInstructions.length > 0 ? { customInstructions } : {}),
      };
    },

    async setServerAutoGrantAll(
      serverId: string,
      enabled: boolean,
      by: string,
    ): Promise<void> {
      if (enabled) {
        const { row, access } = await requireServer(serverId);
        if (access.credential === "deployment-token" && row.credentialId) {
          throw new PluginRefusedError(
            `${row.title} answers on a credential this deployment holds for everyone, so it cannot be switched on for every Bot at once. Grant it to the Bots that need it instead.`,
            null,
          );
        }
      }
      await ensureGlobalGrantsTable();
      await database.$client.unsafe(
        `INSERT INTO chisabot_mcp_global_grants (server_id, enabled, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (server_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [serverId, enabled],
      );
      autoGrantCache = null;
      await audit.recordAutoGrantChanged({ serverId, enabled, by });
    },

    async decide(
      kind: PluginKind,
      ref: string,
      agentId: string,
    ): Promise<PluginDecision> {
      const [row] = await database
        .select()
        .from(pluginGrants)
        .where(
          and(
            eq(pluginGrants.kind, kind),
            eq(pluginGrants.ref, ref),
            eq(pluginGrants.agentId, agentId),
          ),
        )
        .limit(1);

      if (!row) {
        if (kind === "mcp") {
          const serverId = ref.split("/")[0] ?? "";
          const autoServers = await globalAutoGrantServers();
          if (serverId && autoServers.has(serverId)) {
            return { allowed: true };
          }
        }
        return {
          allowed: false,
          reason:
            kind === "mcp"
              ? `This Bot has not been given the tool ${ref}.`
              : `This Bot has not been given the skill ${ref}.`,
        };
      }
      return { allowed: true };
    },
  };
}

export type PluginGrantStore = ReturnType<typeof createPluginGrantStore>;
