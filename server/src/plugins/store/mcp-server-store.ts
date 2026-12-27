import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { McpTransportMode } from "../../../../shared/app-packages";
import { CONFIRM_SKIP_REF_PREFIXES } from "../../../../shared/confirmations";
import type { CredentialStore } from "../../credentials";
import type { Database } from "../../db/client";
import {
  databaseComplaint,
  isQueryFailure,
  reasonWithoutStatement,
  withoutStatement,
} from "../../db/query-failure";
import {
  composioConnections,
  credentials as credentialRows,
  devices,
  mcpServers,
  mcpTools,
  pluginGrants,
} from "../../db/schema";
import { accessFor, type ServerAccess } from "../access";
import {
  type BrokerConnection,
  BrokerUnconfiguredError,
  type ComposioBroker,
  type Decides,
} from "../broker";
import {
  type CatalogueEntry,
  catalogueEntry,
  classifyTool,
  customUrlRefusal,
  resolveServerUrl,
  serverCredentialKind,
} from "../catalogue";
import { toolkitOf } from "../composio";
import type { ListedTool } from "../mcp";
import {
  type McpEnhancementStore,
  McpEnhancementValidationError,
  validateCustomHeaders,
  validateTransportMode,
} from "../mcp-enhancements";
import { transportFor } from "../transport";
import type { PluginAuditStore } from "./audit-store";
import type { BrokeredAppLookup } from "./brokered-store";
import {
  CatalogueEntryUnknownError,
  CustomServerRefusedError,
  DEPLOYMENT_ACTOR,
  effectiveUrl,
  isDeploymentFault,
  iso,
  PluginInvariantError,
  type ResolvedServer,
  type ServerAddress,
  type ServerRecord,
  schemeFor,
  storableTools,
  unlistedAdvertisedTools,
} from "./types";

export type McpServerStoreDeps = {
  database: Database;
  audit: PluginAuditStore;
  credentials: CredentialStore;
  broker?: ComposioBroker;
  enhancements?: McpEnhancementStore;
  lookup: BrokeredAppLookup;
  requireNotBrokered: (
    serverId: string,
    existing:
      | { provenance: string; url: string; authScheme: string | null }
      | undefined,
  ) => void;
  requireCredentialOfKind: (
    serverTitle: string,
    serverId: string,
    credentialId: string,
    kind: "mcp" | null,
  ) => Promise<void>;
  connectionTokenFor: (
    row: { id: string; title: string; credentialId: string | null },
    entry: CatalogueEntry | null,
    actorId: string,
    access: ServerAccess,
  ) => Promise<{ token?: string }>;
  globalAutoGrantServers: () => Promise<Set<string>>;
  mcpGrantsForServers: (serverIds: string[]) => Promise<Map<string, string[]>>;
  verifyPairedDevice?: (deviceId: string) => Promise<boolean>;
};

const SYNTHETIC_DEVICE_IDS = new Set(["paired-pc", "unknown"]);

/**
 * Manages MCP server lifecycle (`mcp_servers`) and advertised tool cache (`mcp_tools`).
 * Delegates policy checks, OAuth credentials, grant reads, and audit emission to their layers.
 */
export function createMcpServerStore(deps: McpServerStoreDeps) {
  const {
    database,
    audit,
    credentials,
    broker,
    enhancements,
    lookup,
    requireNotBrokered,
    requireCredentialOfKind,
    connectionTokenFor,
    globalAutoGrantServers,
    mcpGrantsForServers,
  } = deps;

  const verifyPairedDevice =
    deps.verifyPairedDevice ??
    (async (deviceId: string): Promise<boolean> => {
      const [row] = await database
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, deviceId), isNull(devices.revokedAt)))
        .limit(1);
      return Boolean(row);
    });

  async function requireServer(serverId: string): Promise<ResolvedServer> {
    const [row] = await database
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.id, serverId))
      .limit(1);
    if (!row) throw new CatalogueEntryUnknownError(serverId);

    const entry = catalogueEntry(row.id);
    if (row.provenance === "first-party" && !entry) {
      throw new CatalogueEntryUnknownError(row.id);
    }
    return { row, entry, access: accessFor(row, entry) };
  }

  async function listServers(): Promise<ServerRecord[]> {
    const rows = await database
      .select()
      .from(mcpServers)
      .orderBy(asc(mcpServers.title));
    if (rows.length === 0) return [];

    const serverIds = rows.map((row) => row.id);
    const brokeredUrls = rows
      .filter((row) => toolkitOf(row.url) !== null)
      .map((row) => row.url);

    const [autoGranted, tools, grants, brokeredApps] = await Promise.all([
      globalAutoGrantServers(),
      database
        .select()
        .from(mcpTools)
        .where(inArray(mcpTools.serverId, serverIds))
        .orderBy(asc(mcpTools.name)),
      mcpGrantsForServers(serverIds),
      lookup.brokeredAppRowsAt(brokeredUrls),
    ]);

    const advertised = new Set<string>();
    const toolsByServer = new Map<string, (typeof tools)[number][]>();
    for (const tool of tools) {
      advertised.add(`${tool.serverId}/${tool.name}`);
      const bucket = toolsByServer.get(tool.serverId);
      if (bucket) bucket.push(tool);
      else toolsByServer.set(tool.serverId, [tool]);
    }

    const withdrawnByServer = new Map<
      string,
      Array<{ ref: string; name: string; grantedTo: string[] }>
    >();
    for (const [ref, grantedTo] of grants.entries()) {
      if (advertised.has(ref)) continue;
      const slash = ref.indexOf("/");
      if (slash <= 0) continue;
      const serverId = ref.slice(0, slash);
      const item = { ref, name: ref.slice(slash + 1), grantedTo };
      const bucket = withdrawnByServer.get(serverId);
      if (bucket) bucket.push(item);
      else withdrawnByServer.set(serverId, [item]);
    }
    for (const bucket of withdrawnByServer.values()) {
      bucket.sort((left, right) => left.ref.localeCompare(right.ref));
    }

    return rows.map((row) => {
      const entry = catalogueEntry(row.id);
      const serverTools = toolsByServer.get(row.id) ?? [];
      return {
        id: row.id,
        title: row.title,
        logo: row.logo,
        vendor: row.vendor,
        url: effectiveUrl(row, entry),
        summary: entry?.summary ?? "",
        docsUrl: entry?.docsUrl ?? "",
        provenance: row.provenance,
        hasCredential: row.credentialId !== null,
        toolsRefreshedAt: iso(row.toolsRefreshedAt),
        lastError: row.lastError,
        addedBy: row.addedBy,
        dynamicClient:
          entry?.auth.kind === "user-oauth" &&
          entry.auth.clientRegistration === "dynamic",
        authScheme: toolkitOf(row.url)
          ? (brokeredApps.get(row.url)?.authScheme ?? null)
          : row.authScheme,
        autoGrantAll: autoGranted.has(row.id),
        tools: serverTools.map((tool) => {
          const ref = `${tool.serverId}/${tool.name}`;
          return {
            serverId: tool.serverId,
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema as Record<string, unknown>,
            ref,
            effect: classifyTool(entry, tool.name, true, tool.effect),
            destructive: tool.destructive,
            grantedTo: grants.get(ref) ?? [],
          };
        }),
        withdrawn: withdrawnByServer.get(row.id) ?? [],
      };
    });
  }

  async function refreshTools(
    serverId: string,
    actorId = "",
  ): Promise<{ tools: number; ok: boolean; error?: string }> {
    const { row, entry, access } = await requireServer(serverId);
    if (row.provenance === "device") {
      const held = await database
        .select({ name: mcpTools.name })
        .from(mcpTools)
        .where(eq(mcpTools.serverId, serverId));
      return { tools: held.length, ok: true };
    }

    const auditActor = actorId || DEPLOYMENT_ACTOR;
    const transport = transportFor(access.transport);

    if (access.credential === "brokered" && !access.toolkit) {
      throw new PluginInvariantError(
        `${row.id} resolves to a brokered credential with no app in its url, so there is nothing to ask what it offers.`,
      );
    }

    let listed: ListedTool[];
    try {
      const token = transport.listNeedsCredential
        ? (await connectionTokenFor(row, entry, actorId, access)).token
        : undefined;
      const overlay =
        access.transport === "mcp" && enhancements
          ? await enhancements.resolveConnectionOverlay(serverId)
          : undefined;

      listed = await transport.listTools({
        url: effectiveUrl(row, entry),
        token,
        keyParam: entry?.keyParam,
        keyHeader: entry?.keyHeader,
        ...(overlay ? { transport: overlay.transport } : {}),
        ...(overlay && Object.keys(overlay.extraHeaders).length > 0
          ? { extraHeaders: overlay.extraHeaders }
          : {}),
      });
    } catch (error) {
      if (isDeploymentFault(error)) {
        throw isQueryFailure(error)
          ? new PluginInvariantError(
              `${row.id}: asking this app what it offers failed on a query of this deployment's own, so nothing about the app was learned and nothing it holds was changed. ${databaseComplaint(error)}`,
            )
          : error;
      }

      const message = reasonWithoutStatement(error);
      await database
        .update(mcpServers)
        .set({
          lastError: message.slice(0, 400),
          updatedAt: new Date(),
        })
        .where(eq(mcpServers.id, serverId));
      if (enhancements) {
        await enhancements
          .recordProbeFailure(serverId, message)
          .catch(() => {});
      }
      return { tools: 0, ok: false, error: message };
    }

    // Empty-listing guard: preserve already-held tools rather than wiping them.
    if (listed.length === 0) {
      const held = await database
        .select({ name: mcpTools.name })
        .from(mcpTools)
        .where(eq(mcpTools.serverId, serverId));

      if (held.length > 0) {
        const emptyMsg = `This app was asked and answered with no actions at all, so the ${held.length} already recorded for it were kept rather than deleted. Check whether it still publishes them, then refresh again.`;
        await database
          .update(mcpServers)
          .set({ lastError: emptyMsg, updatedAt: new Date() })
          .where(eq(mcpServers.id, serverId));
        if (enhancements) {
          await enhancements
            .recordProbeFailure(serverId, emptyMsg)
            .catch(() => {});
        }
        return { tools: held.length, ok: false, error: emptyMsg };
      }
    }

    let storable: ReturnType<typeof storableTools>;
    try {
      storable = storableTools(serverId, listed);
    } catch (error) {
      const reason =
        error instanceof Error ? withoutStatement(error) : String(error);
      const schemaError =
        `This app answered with an action whose schema could not be stored as it arrived, so the actions already recorded for it were kept rather than replaced. ${reason}`.slice(
          0,
          400,
        );
      await database
        .update(mcpServers)
        .set({
          lastError: schemaError,
          updatedAt: new Date(),
        })
        .where(eq(mcpServers.id, serverId));
      return { tools: 0, ok: false, error: schemaError };
    }

    try {
      await database.transaction(async (transaction) => {
        await transaction
          .delete(mcpTools)
          .where(eq(mcpTools.serverId, serverId));
        if (storable.length > 0) {
          await transaction.insert(mcpTools).values(storable);
        }
      });
    } catch (error) {
      throw new PluginInvariantError(
        `${row.id}: the actions this app listed were not stored, so what it already had is unchanged. ${databaseComplaint(error)}`,
      );
    }

    await database
      .update(mcpServers)
      .set({
        toolsRefreshedAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(mcpServers.id, serverId));
    if (enhancements) {
      await enhancements.recordProbeSuccess(serverId, listed).catch(() => {});
    }

    const advertised = new Set(storable.map((tool) => tool.name));
    const stranded = [...(await mcpGrantsForServers([serverId])).entries()]
      .filter(([ref]) => !advertised.has(ref.slice(serverId.length + 1)))
      .sort(([left], [right]) => left.localeCompare(right));

    if (stranded.length > 0) {
      await audit.recordStrandedGrants({
        serverId,
        actor: auditActor,
        stranded,
      });
    }

    const unlisted = unlistedAdvertisedTools(entry, [...advertised]);
    if (unlisted.length > 0) {
      await audit.recordUnlistedTools({
        serverId,
        actor: auditActor,
        tools: unlisted,
      });
    }

    return { tools: storable.length, ok: true };
  }

  async function quarantineServer(
    serverId: string,
    by: string,
    reason: string,
  ): Promise<{ released: Array<{ ref: string; agentId: string }> }> {
    const released = await database.transaction(async (transaction) => {
      const removed = await transaction
        .delete(pluginGrants)
        .where(
          and(
            eq(pluginGrants.kind, "mcp"),
            eq(sql`split_part(${pluginGrants.ref}, '/', 1)`, serverId),
          ),
        )
        .returning({ ref: pluginGrants.ref, agentId: pluginGrants.agentId });
      await transaction
        .update(mcpServers)
        .set({ lastError: reason.slice(0, 400), updatedAt: new Date() })
        .where(eq(mcpServers.id, serverId));
      return removed.sort((left, right) => left.ref.localeCompare(right.ref));
    });
    await database.$client.unsafe(
      `UPDATE chisabot_mcp_global_grants
       SET enabled = false, updated_at = now()
       WHERE server_id = $1`,
      [serverId],
    );
    await audit.recordServerQuarantined({
      serverId,
      by,
      reason,
      released,
    });
    return { released };
  }

  return {
    requireServer,
    listServers,
    refreshTools,
    quarantineServer,

    async serverAddress(serverId: string): Promise<ServerAddress | undefined> {
      const [row] = await database
        .select({
          id: mcpServers.id,
          title: mcpServers.title,
          url: mcpServers.url,
          authScheme: mcpServers.authScheme,
        })
        .from(mcpServers)
        .where(eq(mcpServers.id, serverId))
        .limit(1);
      if (!row) return undefined;
      const toolkit = toolkitOf(row.url);
      if (!toolkit) return row;
      return { ...row, authScheme: await lookup.brokeredAppScheme(toolkit) };
    },

    async serverIds(): Promise<string[]> {
      const rows = await database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .orderBy(asc(mcpServers.title), asc(mcpServers.id));
      return rows.map((row) => row.id);
    },

    async serverUrls(): Promise<string[]> {
      const rows = await database
        .select({ url: mcpServers.url })
        .from(mcpServers)
        .orderBy(asc(mcpServers.id));
      return rows.map((row) => row.url);
    },

    async serverExists(serverId: string): Promise<boolean> {
      if (!serverId) return false;
      const [row] = await database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, serverId))
        .limit(1);
      return row !== undefined;
    },

    async addServer(input: {
      key: string;
      instanceHost?: string;
      credentialId?: string;
      by: string;
    }): Promise<ServerRecord> {
      const resolved = resolveServerUrl(input.key, input.instanceHost);
      if (!resolved) throw new CatalogueEntryUnknownError(input.key);

      const credentialId = input.credentialId?.trim() || undefined;
      if (credentialId) {
        await requireCredentialOfKind(
          resolved.entry.title,
          resolved.entry.key,
          credentialId,
          serverCredentialKind(resolved.entry),
        );
      }

      const [existing] = await database
        .select({
          provenance: mcpServers.provenance,
          url: mcpServers.url,
          authScheme: mcpServers.authScheme,
        })
        .from(mcpServers)
        .where(eq(mcpServers.id, resolved.entry.key));
      requireNotBrokered(resolved.entry.key, existing);

      await database
        .insert(mcpServers)
        .values({
          id: resolved.entry.key,
          title: resolved.entry.title,
          vendor: resolved.entry.vendor,
          url: resolved.url,
          credentialId: credentialId ?? null,
          addedBy: input.by,
        })
        .onConflictDoUpdate({
          target: mcpServers.id,
          set: {
            url: resolved.url,
            title: resolved.entry.title,
            vendor: resolved.entry.vendor,
            provenance: "first-party",
            ...(credentialId ? { credentialId } : {}),
            addedBy: input.by,
            updatedAt: new Date(),
          },
        });

      await audit.recordServerAdded({
        serverId: resolved.entry.key,
        url: resolved.url,
        by: input.by,
      });

      await refreshTools(resolved.entry.key);
      const servers = await listServers();
      const added = servers.find((server) => server.id === resolved.entry.key);
      if (!added) throw new CatalogueEntryUnknownError(input.key);
      return added;
    },

    async addCustomServer(input: {
      id: string;
      title: string;
      url: string;
      credentialId?: string;
      transport?: McpTransportMode;
      customHeaders?: Record<string, string>;
      by: string;
    }): Promise<ServerRecord> {
      const refusal = customUrlRefusal(input.url);
      if (refusal) throw new CustomServerRefusedError(refusal);

      if (catalogueEntry(input.id)) {
        throw new CustomServerRefusedError(
          `${input.id} is the name of a server this deployment already knows. Choose another.`,
        );
      }
      if (input.id === "composio") {
        throw new CustomServerRefusedError(
          "composio is the name of this deployment's own Composio screen, so a server added there could never be opened. Choose another.",
        );
      }
      if (input.id.startsWith("composio-")) {
        throw new CustomServerRefusedError(
          `Names beginning composio- belong to the Composio apps this deployment enables, so ${input.id} is not a name a server added by URL can take. Choose another.`,
        );
      }
      if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(input.id)) {
        throw new CustomServerRefusedError(
          "A server name is lower-case letters, numbers and hyphens.",
        );
      }

      let validatedTransport: McpTransportMode | undefined;
      let validatedHeaders: Record<string, string> | undefined;
      try {
        if (input.transport !== undefined) {
          validatedTransport = validateTransportMode(input.transport);
        }
        if (input.customHeaders !== undefined) {
          validatedHeaders = validateCustomHeaders(input.customHeaders);
        }
      } catch (error) {
        if (error instanceof McpEnhancementValidationError) {
          throw new CustomServerRefusedError(error.message);
        }
        throw error;
      }

      const credentialId = input.credentialId?.trim() || undefined;
      const hasNewHeaders = Boolean(
        validatedHeaders && Object.keys(validatedHeaders).length > 0,
      );
      const [existing] = await database
        .select({
          url: mcpServers.url,
          credentialId: mcpServers.credentialId,
          provenance: mcpServers.provenance,
          authScheme: mcpServers.authScheme,
        })
        .from(mcpServers)
        .where(eq(mcpServers.id, input.id));

      requireNotBrokered(input.id, existing);

      // 新增自定义服务器不得占用内置工具命名空间（只拦新注册：已存在同 id 的存量配置照常加载、可更新）。
      if (
        !existing &&
        (CONFIRM_SKIP_REF_PREFIXES as readonly string[]).includes(input.id)
      ) {
        throw new CustomServerRefusedError(
          `${input.id} is a ChisaBot builtin tool namespace, so a new MCP server cannot use it as its name. Choose another name.`,
        );
      }

      if (existing && existing.url !== input.url) {
        const hasEnhancementCreds =
          (await enhancements?.hasCredentials(input.id)) ?? false;
        if (
          existing.credentialId ||
          credentialId ||
          hasEnhancementCreds ||
          hasNewHeaders
        ) {
          throw new CustomServerRefusedError(
            `${input.id} is already here at a different address and holds a credential. Remove it and add it again, with the token the new address is meant to have.`,
          );
        }
        const prevOrigin = new URL(existing.url).origin;
        const nextOrigin = new URL(input.url).origin;
        if (prevOrigin !== nextOrigin) {
          await enhancements?.clearCredentials(input.id, input.by);
        }
      }

      if (credentialId) {
        await requireCredentialOfKind(
          input.title,
          input.id,
          credentialId,
          "mcp",
        );
      }

      await database
        .insert(mcpServers)
        .values({
          id: input.id,
          title: input.title,
          vendor: new URL(input.url).hostname,
          url: input.url,
          provenance: "custom",
          credentialId: credentialId ?? null,
          addedBy: input.by,
        })
        .onConflictDoUpdate({
          target: mcpServers.id,
          set: {
            title: input.title,
            url: input.url,
            vendor: new URL(input.url).hostname,
            provenance: "custom",
            ...(credentialId ? { credentialId } : {}),
            addedBy: input.by,
            updatedAt: new Date(),
          },
        });

      await audit.recordServerAdded({
        serverId: input.id,
        url: input.url,
        by: input.by,
        provenance: "custom",
      });

      if (enhancements && (validatedTransport !== undefined || hasNewHeaders)) {
        await enhancements.update(
          input.id,
          {
            ...(validatedTransport !== undefined
              ? { transport: validatedTransport }
              : {}),
            ...(hasNewHeaders && validatedHeaders
              ? { customHeaders: validatedHeaders }
              : {}),
          },
          input.by,
        );
      }

      await refreshTools(input.id);
      const added = (await listServers()).find(
        (server) => server.id === input.id,
      );
      if (!added) throw new CatalogueEntryUnknownError(input.id);
      return added;
    },

    /**
     * Updates an existing curated (`first-party`) or custom (`custom`) MCP server in place
     * without deleting `pluginGrants`. Enforces origin-change credential safety, revokes
     * superseded bearer credentials, records an audit event, and refreshes tools.
     */
    async updateServer(input: {
      serverId: string;
      title?: string;
      url?: string;
      instanceHost?: string;
      credentialId?: string;
      clearCredentials?: boolean;
      transport?: McpTransportMode;
      customHeaders?: Record<string, string>;
      by: string;
    }): Promise<ServerRecord> {
      const { row, entry } = await requireServer(input.serverId);
      requireNotBrokered(row.id, row);

      if (row.provenance === "device") {
        throw new CustomServerRefusedError(
          `${row.id} is a paired-PC device MCP entry and cannot be updated via this endpoint.`,
        );
      }
      if (entry?.auth.kind === "builtin") {
        throw new CustomServerRefusedError(
          "Built-in servers cannot be updated.",
        );
      }

      const revokeSupersededCredential = async (
        previousCredentialId: string | null,
        reason: string,
      ) => {
        if (!previousCredentialId) return;
        const [live] = await database
          .select({ id: credentialRows.id })
          .from(credentialRows)
          .where(
            and(
              eq(credentialRows.id, previousCredentialId),
              isNull(credentialRows.revokedAt),
            ),
          );
        if (live) {
          await credentials.revoke(live.id);
          await audit.recordCredentialRevoked({
            credentialId: live.id,
            serverId: row.id,
            by: input.by,
            reason,
          });
        }
      };

      const changedFields: string[] = [];
      const nextCredentialId = input.credentialId?.trim() || undefined;

      if (row.provenance === "first-party") {
        if (!entry) throw new CatalogueEntryUnknownError(row.id);
        if (
          input.title !== undefined ||
          input.url !== undefined ||
          input.transport !== undefined ||
          input.customHeaders !== undefined
        ) {
          throw new CustomServerRefusedError(
            "Curated servers only support updating credentialId and instanceHost.",
          );
        }

        let nextUrl = row.url;
        if (input.instanceHost !== undefined) {
          if (entry.host !== null) {
            throw new CustomServerRefusedError(
              `${entry.title} uses a pinned vendor host and does not accept a custom instance host.`,
            );
          }
          const resolved = resolveServerUrl(row.id, input.instanceHost.trim());
          if (!resolved) {
            throw new CustomServerRefusedError(
              `The instance host for ${entry.title} is not admissible.`,
            );
          }
          nextUrl = resolved.url;
          if (nextUrl !== row.url) {
            changedFields.push("instanceHost");
          }
        }

        if (nextCredentialId) {
          await requireCredentialOfKind(
            entry.title,
            row.id,
            nextCredentialId,
            serverCredentialKind(entry),
          );
        }

        const shouldClearCred = Boolean(
          input.clearCredentials && !nextCredentialId,
        );
        const resolvedCredentialId = nextCredentialId
          ? nextCredentialId
          : shouldClearCred
            ? null
            : row.credentialId;

        if (resolvedCredentialId !== row.credentialId) {
          changedFields.push("credentialId");
        }

        await database
          .update(mcpServers)
          .set({
            url: nextUrl,
            credentialId: resolvedCredentialId,
            updatedAt: new Date(),
          })
          .where(eq(mcpServers.id, row.id));

        if (row.credentialId && resolvedCredentialId !== row.credentialId) {
          await revokeSupersededCredential(
            row.credentialId,
            resolvedCredentialId
              ? "mcp_server_credential_rotated"
              : "mcp_server_credential_cleared",
          );
        }

        await audit.recordServerUpdated({
          serverId: row.id,
          url: nextUrl,
          by: input.by,
          provenance: row.provenance,
          changedFields,
        });

        await refreshTools(row.id, input.by);
        const updated = (await listServers()).find(
          (server) => server.id === row.id,
        );
        if (!updated) throw new CatalogueEntryUnknownError(row.id);
        return updated;
      }

      if (row.provenance !== "custom") {
        throw new CustomServerRefusedError(
          `${row.id} with provenance "${row.provenance}" cannot be updated in place.`,
        );
      }

      if (input.instanceHost !== undefined) {
        throw new CustomServerRefusedError(
          "Custom servers use url rather than instanceHost.",
        );
      }

      const nextTitle =
        input.title !== undefined ? input.title.trim() : row.title;
      if (!nextTitle) {
        throw new CustomServerRefusedError("A server title is required.");
      }
      if (nextTitle !== row.title) {
        changedFields.push("title");
      }

      const nextUrl = input.url !== undefined ? input.url.trim() : row.url;
      if (input.url !== undefined) {
        const refusal = customUrlRefusal(nextUrl);
        if (refusal) throw new CustomServerRefusedError(refusal);
      }
      if (nextUrl !== row.url) {
        changedFields.push("url");
      }

      let validatedTransport: McpTransportMode | undefined;
      let validatedHeaders: Record<string, string> | undefined;
      try {
        if (input.transport !== undefined) {
          validatedTransport = validateTransportMode(input.transport);
          changedFields.push("transport");
        }
        if (input.customHeaders !== undefined) {
          validatedHeaders = validateCustomHeaders(input.customHeaders);
          changedFields.push("customHeaders");
        }
      } catch (error) {
        if (error instanceof McpEnhancementValidationError) {
          throw new CustomServerRefusedError(error.message);
        }
        throw error;
      }

      const prevOrigin = new URL(row.url).origin;
      const nextOrigin = new URL(nextUrl).origin;
      const originChanged = prevOrigin !== nextOrigin;
      const hasExistingVaultCred = Boolean(row.credentialId);
      const hasExistingEnhancementCreds =
        (await enhancements?.hasCredentials(row.id)) ?? false;
      const isReplacementCredential = Boolean(
        nextCredentialId && nextCredentialId !== row.credentialId,
      );

      if (
        originChanged &&
        (hasExistingVaultCred || hasExistingEnhancementCreds) &&
        !input.clearCredentials &&
        !isReplacementCredential
      ) {
        throw new CustomServerRefusedError(
          `${row.id} holds stored credentials or custom headers. Changing its URL origin requires clearing stored credentials (clearCredentials: true) or supplying a new credentialId.`,
        );
      }

      if (nextCredentialId) {
        await requireCredentialOfKind(
          nextTitle,
          row.id,
          nextCredentialId,
          "mcp",
        );
      }

      const shouldClearVaultCred = Boolean(
        (input.clearCredentials || originChanged) && !nextCredentialId,
      );
      const resolvedCredentialId = nextCredentialId
        ? nextCredentialId
        : shouldClearVaultCred
          ? null
          : row.credentialId;

      if (resolvedCredentialId !== row.credentialId) {
        changedFields.push("credentialId");
      }

      await database
        .update(mcpServers)
        .set({
          title: nextTitle,
          url: nextUrl,
          vendor: new URL(nextUrl).hostname,
          credentialId: resolvedCredentialId,
          updatedAt: new Date(),
        })
        .where(eq(mcpServers.id, row.id));

      if (enhancements) {
        if (
          (originChanged || input.clearCredentials) &&
          hasExistingEnhancementCreds
        ) {
          await enhancements.clearCredentials(row.id, input.by);
          if (!changedFields.includes("customHeaders")) {
            changedFields.push("customHeaders");
          }
        }
        if (
          validatedTransport !== undefined ||
          validatedHeaders !== undefined
        ) {
          await enhancements.update(
            row.id,
            {
              ...(validatedTransport !== undefined
                ? { transport: validatedTransport }
                : {}),
              ...(validatedHeaders !== undefined
                ? { customHeaders: validatedHeaders }
                : {}),
            },
            input.by,
          );
        }
      }

      if (row.credentialId && resolvedCredentialId !== row.credentialId) {
        await revokeSupersededCredential(
          row.credentialId,
          resolvedCredentialId
            ? "mcp_server_credential_rotated"
            : "mcp_server_credential_cleared",
        );
      }

      await audit.recordServerUpdated({
        serverId: row.id,
        url: nextUrl,
        by: input.by,
        provenance: row.provenance,
        changedFields,
      });

      await refreshTools(row.id, input.by);
      const updated = (await listServers()).find(
        (server) => server.id === row.id,
      );
      if (!updated) throw new CatalogueEntryUnknownError(row.id);
      return updated;
    },

    /** 登记来自用户已配对电脑发现的本地 MCP 元数据（provenance = "device"）。 */
    async registerDeviceMcpServer(input: {
      id: string;
      title: string;
      deviceId: string;
      source: string;
      url?: string;
      tools?: ListedTool[];
      by: string;
    }): Promise<ServerRecord> {
      if (
        catalogueEntry(input.id) ||
        input.id === "composio" ||
        input.id.startsWith("composio-")
      ) {
        throw new CustomServerRefusedError(
          `${input.id} uses a reserved plugin namespace and cannot be overwritten by a device MCP entry.`,
        );
      }
      if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(input.id)) {
        throw new CustomServerRefusedError(
          "A server name is lower-case letters, numbers and hyphens.",
        );
      }

      const trimmedDeviceId = input.deviceId.trim();
      if (
        !trimmedDeviceId ||
        SYNTHETIC_DEVICE_IDS.has(trimmedDeviceId.toLowerCase()) ||
        !(await verifyPairedDevice(trimmedDeviceId))
      ) {
        throw new CustomServerRefusedError(
          "目标已配对电脑不存在或已撤销，请先在「设备」页面完成电脑配对。",
        );
      }

      const [existing] = await database
        .select({
          url: mcpServers.url,
          provenance: mcpServers.provenance,
          authScheme: mcpServers.authScheme,
        })
        .from(mcpServers)
        .where(eq(mcpServers.id, input.id));

      requireNotBrokered(input.id, existing);
      if (existing && existing.provenance !== "device") {
        throw new CustomServerRefusedError(
          `${input.id} already exists with provenance "${existing.provenance}" and cannot be overwritten as a device MCP entry.`,
        );
      }

      let storedUrl = `device://${encodeURIComponent(trimmedDeviceId)}/${encodeURIComponent(input.source.trim() || "stdio")}`;
      if (input.url?.trim()) {
        let parsed: URL;
        try {
          parsed = new URL(input.url.trim());
        } catch {
          throw new CustomServerRefusedError("Invalid device MCP URL.");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new CustomServerRefusedError(
            "Device MCP metadata URL must use http or https.",
          );
        }
        storedUrl = `${parsed.origin}${parsed.pathname}`;
      }

      const vendor = `device:${trimmedDeviceId.slice(0, 40)}`;
      const storable = input.tools
        ? storableTools(input.id, input.tools)
        : null;

      await database.transaction(async (transaction) => {
        await transaction
          .insert(mcpServers)
          .values({
            id: input.id,
            title: input.title,
            vendor,
            url: storedUrl,
            provenance: "device",
            credentialId: null,
            toolsRefreshedAt: storable ? new Date() : null,
            lastError: null,
            addedBy: input.by,
          })
          .onConflictDoUpdate({
            target: mcpServers.id,
            set: {
              title: input.title,
              vendor,
              url: storedUrl,
              provenance: "device",
              credentialId: null,
              ...(storable ? { toolsRefreshedAt: new Date() } : {}),
              lastError: null,
              addedBy: input.by,
              updatedAt: new Date(),
            },
          });

        if (storable) {
          await transaction
            .delete(mcpTools)
            .where(eq(mcpTools.serverId, input.id));
          if (storable.length > 0) {
            await transaction.insert(mcpTools).values(storable);
          }
        }
      });

      await audit.recordDeviceServerRegistered({
        serverId: input.id,
        deviceId: input.deviceId,
        source: input.source,
        url: storedUrl,
        by: input.by,
      });

      const added = (await listServers()).find(
        (server) => server.id === input.id,
      );
      if (!added) throw new CatalogueEntryUnknownError(input.id);
      return added;
    },

    async addBrokeredApp(input: {
      slug: string;
      title: string;
      logo?: string | null;
      by: string;
      connection: BrokerConnection;
    }): Promise<ServerRecord> {
      if (!broker) throw new BrokerUnconfiguredError();

      const url = `composio://${input.slug}`;
      if (toolkitOf(url) !== input.slug) {
        throw new CustomServerRefusedError(
          `${input.slug} is not a name a Composio app can have. An app is named in letters, numbers, underscores and hyphens, because that name is read back out of this row's url to decide which app a call is against.`,
        );
      }

      const recorded = await lookup.brokeredAppScheme(input.slug);
      const configured = await broker.ensureAuthConfig({
        toolkit: input.slug,
        name: input.title,
        connection: input.connection,
      });

      const scheme =
        configured === "standing"
          ? (recorded ?? schemeFor(input.connection))
          : schemeFor(input.connection);

      await database
        .insert(mcpServers)
        .values({
          id: `composio-${input.slug}`,
          title: input.title,
          logo: input.logo ?? null,
          vendor: "Composio",
          url,
          provenance: "composio",
          credentialId: null,
          authScheme: scheme,
          addedBy: input.by,
        })
        .onConflictDoUpdate({
          target: mcpServers.id,
          set: {
            title: input.title,
            logo: input.logo ?? null,
            url,
            provenance: "composio",
            vendor: "Composio",
            addedBy: input.by,
            updatedAt: new Date(),
          },
        });

      const answering =
        (await lookup.brokeredAppRow(input.slug))?.id ??
        `composio-${input.slug}`;

      type BrokeredEnableAct =
        | "upsert"
        | "scheme"
        | "actions"
        | "trail"
        | "answer";
      type _EnableNamesTheRow = Decides<
        BrokeredEnableAct,
        {
          upsert: "minted";
          scheme: "answering";
          actions: "answering";
          trail: "answering";
          answer: "answering";
        },
        "minted" | "answering"
      >;

      const connections = await database
        .select({ userId: composioConnections.userId })
        .from(composioConnections)
        .where(eq(composioConnections.toolkit, input.slug))
        .limit(1);

      if (configured !== "standing" && connections.length === 0) {
        await database
          .update(mcpServers)
          .set({ authScheme: scheme, updatedAt: new Date() })
          .where(eq(mcpServers.id, answering));
      }

      await audit.recordServerAdded({
        serverId: answering,
        url,
        by: input.by,
        provenance: "composio",
      });

      await refreshTools(answering);
      const added = (await listServers()).find(
        (server) => server.id === answering,
      );
      if (!added) throw new CatalogueEntryUnknownError(answering);
      return added;
    },

    async removeServer(serverId: string, by: string): Promise<void> {
      const [existing] = await database
        .select({
          credentialId: mcpServers.credentialId,
          provenance: mcpServers.provenance,
          url: mcpServers.url,
          authScheme: mcpServers.authScheme,
        })
        .from(mcpServers)
        .where(eq(mcpServers.id, serverId));

      const [live] = existing?.credentialId
        ? await database
            .select({ id: credentialRows.id })
            .from(credentialRows)
            .where(
              and(
                eq(credentialRows.id, existing.credentialId),
                isNull(credentialRows.revokedAt),
              ),
            )
        : [];

      if (live) {
        await credentials.revoke(live.id);
        await audit.recordCredentialRevoked({
          credentialId: live.id,
          serverId,
          by,
          reason: "mcp_server_removed",
        });
      }

      const held = await database
        .select({ id: credentialRows.id, keyId: credentialRows.keyId })
        .from(credentialRows)
        .where(
          and(
            eq(credentialRows.kind, "mcp_user_token"),
            eq(credentialRows.provider, serverId),
            isNull(credentialRows.revokedAt),
          ),
        )
        .orderBy(asc(credentialRows.keyId));

      for (const grant of held) {
        await credentials.revoke(grant.id);
        await audit.recordAccountDisconnected({
          serverId,
          actor: by,
          owner: grant.keyId,
          reason: "mcp_server_removed",
          vendorRevocationRequested: false,
        });
      }

      // Revoke brokered accounts BEFORE deleting rows, then delete auth config last.
      const toolkit = existing ? accessFor(existing, null).toolkit : null;
      if (toolkit) {
        const connected = await database
          .select({ userId: composioConnections.userId })
          .from(composioConnections)
          .where(eq(composioConnections.toolkit, toolkit))
          .orderBy(asc(composioConnections.userId));

        const vendorRevocationRequested = new Map<string, boolean>();
        for (const connection of connected) {
          vendorRevocationRequested.set(
            connection.userId,
            broker
              ? await broker.revoke({ userId: connection.userId, toolkit })
              : false,
          );
        }

        await database
          .delete(composioConnections)
          .where(eq(composioConnections.toolkit, toolkit));

        for (const connection of connected) {
          await audit.recordAccountDisconnected({
            serverId: toolkit,
            actor: by,
            owner: connection.userId,
            reason: "mcp_server_removed",
            vendorRevocationRequested:
              vendorRevocationRequested.get(connection.userId) ?? false,
          });
        }

        if (broker) await broker.deleteAuthConfig(toolkit);
      }

      const released = await database.transaction(async (transaction) => {
        const removed = await transaction
          .delete(pluginGrants)
          .where(
            and(
              eq(pluginGrants.kind, "mcp"),
              eq(sql`split_part(${pluginGrants.ref}, '/', 1)`, serverId),
            ),
          )
          .returning({ ref: pluginGrants.ref, agentId: pluginGrants.agentId });
        await transaction.delete(mcpServers).where(eq(mcpServers.id, serverId));
        return removed.sort((left, right) => left.ref.localeCompare(right.ref));
      });

      await enhancements?.remove(serverId);
      await audit.recordServerRemoved({ serverId, by, released });
    },
  };
}

export type McpServerStore = ReturnType<typeof createMcpServerStore>;
