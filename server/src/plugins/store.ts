import { and, eq, inArray } from "drizzle-orm";
import type {
  AdminToolTestContentBlock,
  AdminToolTestResult,
} from "../../../shared/app-packages";
import type { AuditInitiator } from "../audit";
import type { ToolImagePart } from "../conversations/tool-images";
import { withoutStatement } from "../db/query-failure";
import { mcpServers, mcpTools } from "../db/schema";
import { accessFor } from "./access";
import {
  type CatalogueEntry,
  catalogueEntry,
  customUrlRefusal,
} from "./catalogue";
import { readResource as readMcpResource } from "./mcp";
import type { McpEnhancementStore } from "./mcp-enhancements";
import { createPluginAuditStore } from "./store/audit-store";
import {
  createBrokeredAppLookup,
  createBrokeredConnectionStore,
} from "./store/brokered-store";
import { createPluginGrantStore } from "./store/grant-store";
import { createMcpServerStore } from "./store/mcp-server-store";
import {
  createOAuthClientStore,
  exchangeRefreshTokenOverHttp,
} from "./store/oauth-client-store";
import { createPluginPolicyStore } from "./store/policy-store";
import {
  CatalogueEntryUnknownError,
  CustomServerRefusedError,
  effectiveUrl,
  PluginRefusedError,
  type PluginStoreOptions,
  type ResolvedServer,
  UNATTRIBUTED_ACTOR,
} from "./store/types";
import { transportFor } from "./transport";

export {
  type AccessToken,
  BROKERED_PROBE_OUTCOMES,
  type BrokeredProbe,
  CatalogueEntryUnknownError,
  CustomServerRefusedError,
  deploymentFaultSentence,
  type GrantedPlugins,
  INVALID_CLIENT,
  isDeploymentFault,
  type OAuthClient,
  type PairedDeviceCheck,
  type PluginDecision,
  PluginInvariantError,
  type PluginKind,
  PluginRefusedError,
  type PluginStoreOptions,
  type ServerAddress,
  type ServerRecord,
  type SkillActor,
  type SkillRecord,
  TokenRefusedError,
  type ToolRecord,
  toolNameFor,
  unlistedAdvertisedTools,
  type WithdrawnGrant,
} from "./store/types";
export type { CatalogueEntry };
export { exchangeRefreshTokenOverHttp };

/**
 * Plugin store composition root.
 *
 * Strictly preserves physical 3-layer separation (`grant` → `policy` → `audit`):
 * - Grant layer (`store/grant-store.ts`): bot/skill/tool grant CRUD & `decide`
 * - Policy layer (`store/policy-store.ts`): action policy, content governance, private-share & approval gates
 * - Audit layer (`store/audit-store.ts`): append-only audit trail writers
 * Supported by `store/oauth-client-store.ts`, `store/brokered-store.ts`, and `store/mcp-server-store.ts`.
 */
export function createPluginStore(options: PluginStoreOptions) {
  const { database, credentials, encryptionKey, broker, enhancements } =
    options;
  const injectedVendor = options.callVendor;

  // Layer 3: Audit (leaf)
  const audit = createPluginAuditStore(options.auditStore);

  // Layer 2: Policy (depends only on policy engines + audit)
  const policyLayer = createPluginPolicyStore({
    policy: options.policy,
    audit,
    privateShareCheck: options.privateShareCheck,
    approvalGate: options.approvalGate,
  });

  // Shared read-only brokered app lookup
  const brokeredLookup = createBrokeredAppLookup(database);

  // Late-bound reference for `requireServer` so layers stay acyclic without duplicating the query.
  let requireServerRef: (serverId: string) => Promise<ResolvedServer> = () => {
    throw new Error("Plugin server store is not initialized.");
  };

  // OAuth & credential resolution
  const oauthLayer = createOAuthClientStore({
    database,
    audit,
    credentials,
    encryptionKey,
    redirectUri: options.redirectUri,
    exchangeRefreshToken: options.exchangeRefreshToken,
    registerClient: options.registerClient,
    requireServer: (serverId) => requireServerRef(serverId),
    brokeredAppKind: brokeredLookup.brokeredAppKind,
  });

  // Layer 1: Grant (depends on DB + audit; never touches policy/transport)
  const grantLayer = createPluginGrantStore({
    database,
    audit,
    enhancements,
    requireServer: (serverId) => requireServerRef(serverId),
  });

  // MCP server & tool cache
  const serverLayer = createMcpServerStore({
    database,
    audit,
    credentials,
    broker,
    enhancements,
    lookup: brokeredLookup,
    requireNotBrokered: policyLayer.requireNotBrokered,
    requireCredentialOfKind: oauthLayer.requireCredentialOfKind,
    connectionTokenFor: oauthLayer.connectionTokenFor,
    globalAutoGrantServers: grantLayer.globalAutoGrantServers,
    mcpGrantsForServers: grantLayer.mcpGrantsForServers,
    verifyPairedDevice: options.verifyPairedDevice,
  });
  requireServerRef = serverLayer.requireServer;

  // Composio brokered user connections
  const brokeredLayer = createBrokeredConnectionStore({
    database,
    audit,
    credentials,
    broker,
    lookup: brokeredLookup,
  });

  return {
    // --- Server & tool catalogue ---
    addServer: serverLayer.addServer,
    addCustomServer: serverLayer.addCustomServer,
    updateServer: serverLayer.updateServer,
    registerDeviceMcpServer: serverLayer.registerDeviceMcpServer,
    addBrokeredApp: serverLayer.addBrokeredApp,
    removeServer: serverLayer.removeServer,
    refreshTools: serverLayer.refreshTools,
    quarantineServer: serverLayer.quarantineServer,
    listServers: serverLayer.listServers,
    serverIds: serverLayer.serverIds,
    serverAddress: serverLayer.serverAddress,
    serverUrls: serverLayer.serverUrls,
    serverExists: serverLayer.serverExists,

    // --- Layer 1: Grants & skills ---
    listSkills: grantLayer.listSkills,
    skillOwner: grantLayer.skillOwner,
    agentCanHandOn: grantLayer.agentCanHandOn,
    agentIsRegistered: grantLayer.agentIsRegistered,
    agentOwner: grantLayer.agentOwner,
    installSkill: grantLayer.installSkill,
    uninstallSkill: grantLayer.uninstallSkill,
    botsReachableFrom: grantLayer.botsReachableFrom,
    grant: grantLayer.grant,
    revoke: grantLayer.revoke,
    listForAgent: grantLayer.listForAgent,
    setServerAutoGrantAll: grantLayer.setServerAutoGrantAll,
    decide: grantLayer.decide,

    // --- OAuth clients & user connections ---
    registerOAuthClient: oauthLayer.registerOAuthClient,
    ensureOAuthClient: oauthLayer.ensureOAuthClient,
    recordConnection: oauthLayer.recordConnection,
    oauthClientFor: oauthLayer.oauthClientFor,
    connectionsFor: oauthLayer.connectionsFor,

    // --- Brokered (Composio) connections ---
    brokeredConnectionsFor: brokeredLayer.brokeredConnectionsFor,
    brokeredConnection: brokeredLayer.brokeredConnection,
    probeActionFor: brokeredLayer.probeActionFor,
    recordBrokeredConnection: brokeredLayer.recordBrokeredConnection,
    probeBrokeredConnection: brokeredLayer.probeBrokeredConnection,
    confirmBrokeredConnection: brokeredLayer.confirmBrokeredConnection,
    connectBrokeredWithFields: brokeredLayer.connectBrokeredWithFields,
    recheckBrokeredConnection: brokeredLayer.recheckBrokeredConnection,
    disconnectBrokered: brokeredLayer.disconnectBrokered,
    retireConnectionsFor: brokeredLayer.retireConnectionsFor,

    /**
     * Filters candidate server IDs down to active remote MCP servers (excluding device-scoped
     * rows and non-MCP transports such as Composio/Google Drive).
     */
    async remoteMcpServerIds(serverIds: readonly string[]): Promise<string[]> {
      const unique = [
        ...new Set(serverIds.map((id) => id.trim()).filter(Boolean)),
      ];
      if (unique.length === 0) return [];
      const rows = await database
        .select({
          id: mcpServers.id,
          vendor: mcpServers.vendor,
          url: mcpServers.url,
          authScheme: mcpServers.authScheme,
          provenance: mcpServers.provenance,
        })
        .from(mcpServers)
        .where(inArray(mcpServers.id, unique));
      return rows
        .filter((row) => {
          if (row.provenance === "device") return false;
          const entry = catalogueEntry(row.vendor);
          const access = accessFor(row, entry);
          return access.transport === "mcp";
        })
        .map((row) => row.id);
    },

    /**
     * Reads one MCP resource URI strictly through Grant (Layer 1) → Policy (Layer 2) → Execution + Audit (Layer 3).
     * Requires the Bot to hold at least one active grant on the target remote MCP server.
     */
    async readResource(input: {
      serverId: string;
      uri: string;
      botId: string;
      actorId: string;
      initiator?: AuditInitiator;
      credentialActorId?: string;
      signal?: AbortSignal;
      /** Test seam for injecting a stub MCP resource reader without touching VendorTransport. */
      readVendorResource?: typeof readMcpResource;
    }): Promise<{ text: string; isError: boolean; images?: ToolImagePart[] }> {
      const serverId = input.serverId.trim();
      const uri = input.uri.trim();
      const auditActor = input.actorId || UNATTRIBUTED_ACTOR;
      const syntheticRef = `${serverId || "unknown"}/__read_resource__`;

      if (!serverId || !uri) {
        const reason =
          "Both serverId and uri are required to read an MCP resource.";
        await audit.recordCallRejected({
          ref: syntheticRef,
          initiator: input.initiator,
          payload: {
            actor: auditActor,
            bot: input.botId,
            server: serverId || "unknown",
            tool: "__read_resource__",
            refusal: "invalid_args",
            reason,
          },
        });
        throw new PluginRefusedError(reason, null);
      }

      // Layer 1: Grant check — Bot must hold at least one active grant on this MCP server
      const granted = await grantLayer.listForAgent(input.botId);
      const hasServerGrant = granted.tools.some(
        (tool) => tool.ref.split("/")[0] === serverId,
      );
      if (!hasServerGrant) {
        const reason = `This Bot does not hold any granted tools on MCP server ${serverId}.`;
        await audit.recordCallRejected({
          ref: syntheticRef,
          initiator: input.initiator,
          payload: {
            actor: auditActor,
            bot: input.botId,
            server: serverId,
            tool: "__read_resource__",
            refusal: "not_granted",
            reason,
          },
        });
        throw new PluginRefusedError(reason, null);
      }

      const { row, entry, access } = await serverLayer.requireServer(serverId);
      if (row.provenance === "device") {
        const reason =
          "Device-scoped MCP resources cannot be read over HTTP; invoke tools through device_mcp_call.";
        await audit.recordCallRejected({
          ref: syntheticRef,
          initiator: input.initiator,
          payload: {
            actor: auditActor,
            bot: input.botId,
            server: serverId,
            tool: "__read_resource__",
            refusal: "device_mcp_unsupported",
            reason,
          },
        });
        throw new PluginRefusedError(reason, null);
      }
      if (access.transport !== "mcp") {
        const reason = `Server ${serverId} uses ${access.transport} transport and does not support MCP resource reads.`;
        await audit.recordCallRejected({
          ref: syntheticRef,
          initiator: input.initiator,
          payload: {
            actor: auditActor,
            bot: input.botId,
            server: serverId,
            tool: "__read_resource__",
            refusal: "unsupported_transport",
            reason,
          },
        });
        throw new PluginRefusedError(reason, null);
      }

      // Layer 2: Policy, content governance, private-share & approval gates (always read-only)
      const evaluated = await policyLayer.evaluateToolCall({
        ref: syntheticRef,
        serverId,
        toolName: "__read_resource__",
        args: { uri },
        botId: input.botId,
        actorId: input.actorId,
        auditActor,
        credentialActorId: input.credentialActorId,
        initiator: input.initiator,
        row,
        entry,
        access,
        advertised: [
          {
            name: "__read_resource__",
            inputSchema: {
              type: "object",
              properties: { uri: { type: "string" } },
              required: ["uri"],
            },
            effect: "read",
            destructive: false,
            version: null,
          },
        ],
      });
      if ("replay" in evaluated) return evaluated.replay;

      const { decided, approval } = evaluated;

      // Layer 3: Credential resolution + SSRF-pinned MCP resource read + outcome audit
      try {
        const needOverlay = Boolean(enhancements);
        const canParallelOverlay =
          needOverlay && entry?.auth.kind !== "user-oauth";
        let token: string | undefined;
        let overlay:
          | Awaited<ReturnType<McpEnhancementStore["resolveConnectionOverlay"]>>
          | undefined;
        if (canParallelOverlay && enhancements) {
          const [tokenResult, resolvedOverlay] = await Promise.all([
            oauthLayer.connectionTokenFor(
              row,
              entry,
              input.credentialActorId ?? input.actorId,
              access,
            ),
            enhancements.resolveConnectionOverlay(serverId),
          ]);
          token = tokenResult.token;
          overlay = resolvedOverlay;
        } else {
          const tokenResult = await oauthLayer.connectionTokenFor(
            row,
            entry,
            input.credentialActorId ?? input.actorId,
            access,
          );
          token = tokenResult.token;
          if (needOverlay && enhancements) {
            overlay = await enhancements.resolveConnectionOverlay(serverId);
          }
        }
        if (input.signal?.aborted) {
          const err = new Error("The MCP resource read was aborted.");
          err.name = "AbortError";
          throw err;
        }
        const reader = input.readVendorResource ?? readMcpResource;
        const result = await reader(
          {
            url: effectiveUrl(row, entry),
            token,
            keyParam: entry?.keyParam,
            keyHeader: entry?.keyHeader,
            ...(overlay ? { transport: overlay.transport } : {}),
            ...(overlay && Object.keys(overlay.extraHeaders).length > 0
              ? { extraHeaders: overlay.extraHeaders }
              : {}),
          },
          uri,
          input.signal,
        );
        await audit.recordCallOutcome({
          ref: syntheticRef,
          initiator: input.initiator,
          succeeded: !result.isError,
          decided,
          ...(result.isError ? { failure: result.text } : {}),
        });
        const answer = {
          text: result.text,
          isError: result.isError,
          ...(result.images && result.images.length > 0
            ? { images: result.images }
            : {}),
        };
        await approval?.complete(answer);
        return answer;
      } catch (error) {
        await audit.recordCallOutcome({
          ref: syntheticRef,
          initiator: input.initiator,
          succeeded: false,
          decided,
          failure:
            error instanceof Error ? withoutStatement(error) : String(error),
        });
        throw error;
      }
    },

    /**
     * Executes a tool call strictly through Grant (Layer 1) → Policy (Layer 2) → Execution + Audit (Layer 3).
     */
    async callTool(input: {
      ref: string;
      args: Record<string, unknown>;
      botId: string;
      actorId: string;
      initiator?: AuditInitiator;
      credentialActorId?: string;
      signal?: AbortSignal;
    }): Promise<{ text: string; isError: boolean; images?: ToolImagePart[] }> {
      const [serverId, ...rest] = input.ref.split("/");
      const toolName = rest.join("/");
      if (!serverId || !toolName) {
        throw new PluginRefusedError(`${input.ref} is not a tool.`, null);
      }

      const auditActor = input.actorId || UNATTRIBUTED_ACTOR;

      // Layer 1: Grant check
      const decision = await grantLayer.decide("mcp", input.ref, input.botId);
      if (!decision.allowed) {
        await audit.recordCallRejected({
          ref: input.ref,
          initiator: input.initiator,
          payload: {
            actor: auditActor,
            bot: input.botId,
            server: serverId,
            tool: toolName,
            refusal: "not_granted",
            reason: decision.reason,
          },
        });
        throw new PluginRefusedError(decision.reason, null);
      }

      if (
        enhancements &&
        (await enhancements.isToolDisabled(serverId, toolName))
      ) {
        const disabledReason = `工具 ${input.ref} 已被管理员单工具停用。`;
        await audit.recordCallRejected({
          ref: input.ref,
          initiator: input.initiator,
          payload: {
            actor: auditActor,
            bot: input.botId,
            server: serverId,
            tool: toolName,
            refusal: "tool_disabled",
            reason: disabledReason,
          },
        });
        throw new PluginRefusedError(disabledReason, null);
      }

      const [{ row, entry, access }, advertised] = await Promise.all([
        serverLayer.requireServer(serverId),
        database
          .select({
            name: mcpTools.name,
            inputSchema: mcpTools.inputSchema,
            effect: mcpTools.effect,
            destructive: mcpTools.destructive,
            version: mcpTools.version,
          })
          .from(mcpTools)
          .where(
            and(eq(mcpTools.serverId, serverId), eq(mcpTools.name, toolName)),
          )
          .limit(1),
      ]);

      // Layer 2: Policy, content governance, private-share & approval gates
      const evaluated = await policyLayer.evaluateToolCall({
        ref: input.ref,
        serverId,
        toolName,
        args: input.args,
        botId: input.botId,
        actorId: input.actorId,
        auditActor,
        credentialActorId: input.credentialActorId,
        initiator: input.initiator,
        row,
        entry,
        access,
        advertised,
      });
      if ("replay" in evaluated) return evaluated.replay;

      const { vendorArgs, decided, approval } = evaluated;

      // Layer 3: Vendor execution + outcome audit
      try {
        if (row.provenance === "device") {
          throw new PluginRefusedError(
            "Device-scoped MCP metadata cannot be called over HTTP; invoke it through device_mcp_call.",
            null,
          );
        }
        const needOverlay = access.transport === "mcp" && Boolean(enhancements);
        const canParallelOverlay =
          needOverlay && entry?.auth.kind !== "user-oauth";
        let token: string | undefined;
        let overlay:
          | Awaited<ReturnType<McpEnhancementStore["resolveConnectionOverlay"]>>
          | undefined;
        if (canParallelOverlay && enhancements) {
          const [tokenResult, resolvedOverlay] = await Promise.all([
            oauthLayer.connectionTokenFor(
              row,
              entry,
              input.credentialActorId ?? input.actorId,
              access,
            ),
            enhancements.resolveConnectionOverlay(serverId),
          ]);
          token = tokenResult.token;
          overlay = resolvedOverlay;
        } else {
          const tokenResult = await oauthLayer.connectionTokenFor(
            row,
            entry,
            input.credentialActorId ?? input.actorId,
            access,
          );
          token = tokenResult.token;
          if (needOverlay && enhancements) {
            overlay = await enhancements.resolveConnectionOverlay(serverId);
          }
        }
        const vendor =
          injectedVendor ?? transportFor(access.transport).callTool;
        if (input.signal?.aborted) {
          const err = new Error("The MCP call was aborted.");
          err.name = "AbortError";
          throw err;
        }
        const result = await vendor(
          {
            url: effectiveUrl(row, entry),
            token,
            keyParam: entry?.keyParam,
            keyHeader: entry?.keyHeader,
            ...(overlay ? { transport: overlay.transport } : {}),
            ...(overlay && Object.keys(overlay.extraHeaders).length > 0
              ? { extraHeaders: overlay.extraHeaders }
              : {}),
            actorId: input.credentialActorId ?? input.actorId,
            scopeActorId: input.actorId,
            botId: input.botId,
          },
          toolName,
          vendorArgs,
          input.signal,
        );
        await audit.recordCallOutcome({
          ref: input.ref,
          initiator: input.initiator,
          succeeded: !result.isError,
          decided,
          ...(result.isError ? { failure: result.text } : {}),
        });
        const resultImages =
          "images" in result && Array.isArray(result.images)
            ? result.images
            : undefined;
        const answer = {
          text: result.text,
          isError: result.isError,
          ...(resultImages && resultImages.length > 0
            ? { images: resultImages }
            : {}),
        };
        await approval?.complete(answer);
        return answer;
      } catch (error) {
        await audit.recordCallOutcome({
          ref: input.ref,
          initiator: input.initiator,
          succeeded: false,
          decided,
          failure:
            error instanceof Error ? withoutStatement(error) : String(error),
        });
        throw error;
      }
    },

    /**
     * Direct admin single-tool test invocation without requiring a Bot grant.
     * Enforces URL admission, SSRF DNS pinning / redirect blocking (inside MCP transport),
     * fail-closed OAuth2 connection overlay resolution, secret scrubbing, and Layer 3 audit logging.
     */
    async testToolAsAdmin(input: {
      serverId: string;
      toolName: string;
      args: Record<string, unknown>;
      actorId: string;
      actorLabel: string;
      initiator?: AuditInitiator;
      signal?: AbortSignal;
    }): Promise<AdminToolTestResult> {
      const serverId = input.serverId.trim();
      const toolName = input.toolName.trim();
      const auditActor =
        input.actorLabel || input.actorId || UNATTRIBUTED_ACTOR;
      const startedAt = performance.now();

      const { row, entry, access } = await serverLayer.requireServer(serverId);
      if (row.provenance === "device") {
        throw new CustomServerRefusedError(
          "Device-scoped MCP tools cannot be invoked over HTTP from the admin tester.",
        );
      }

      const [advertised] = await database
        .select({ name: mcpTools.name })
        .from(mcpTools)
        .where(
          and(eq(mcpTools.serverId, serverId), eq(mcpTools.name, toolName)),
        )
        .limit(1);
      if (!advertised) {
        throw new CatalogueEntryUnknownError(`${serverId}/${toolName}`);
      }

      const targetUrl = effectiveUrl(row, entry);
      if (row.provenance === "custom") {
        const refusal = customUrlRefusal(targetUrl);
        if (refusal) {
          throw new CustomServerRefusedError(refusal);
        }
      }

      let resolvedToken: string | undefined;
      let resolvedHeaders: Record<string, string> | undefined;
      const scrubSecrets = (raw: string): string => {
        let safe = raw;
        const secrets: string[] = [];
        if (resolvedToken && resolvedToken.length >= 4) {
          secrets.push(resolvedToken);
        }
        if (resolvedHeaders) {
          for (const val of Object.values(resolvedHeaders)) {
            if (val.length >= 6) secrets.push(val);
            const bearerMatch = /^Bearer\s+(.+)$/i.exec(val);
            if (bearerMatch?.[1] && bearerMatch[1].length >= 4) {
              secrets.push(bearerMatch[1]);
            }
          }
        }
        for (const secret of secrets) {
          if (safe.includes(secret)) {
            safe = safe.split(secret).join("[REDACTED]");
          }
        }
        return safe.slice(0, 400);
      };

      try {
        const needOverlay = access.transport === "mcp" && Boolean(enhancements);
        const tokenResult = await oauthLayer.connectionTokenFor(
          row,
          entry,
          input.actorId,
          access,
        );
        resolvedToken = tokenResult.token;
        const overlay =
          needOverlay && enhancements
            ? await enhancements.resolveConnectionOverlay(serverId)
            : undefined;
        resolvedHeaders = overlay?.extraHeaders;

        const vendor =
          injectedVendor ?? transportFor(access.transport).callTool;
        if (input.signal?.aborted) {
          const err = new Error("The MCP call was aborted.");
          err.name = "AbortError";
          throw err;
        }
        const result = await vendor(
          {
            url: targetUrl,
            token: resolvedToken,
            keyParam: entry?.keyParam,
            keyHeader: entry?.keyHeader,
            ...(overlay ? { transport: overlay.transport } : {}),
            ...(overlay && Object.keys(overlay.extraHeaders).length > 0
              ? { extraHeaders: overlay.extraHeaders }
              : {}),
            actorId: input.actorId,
          },
          toolName,
          input.args,
          input.signal,
        );
        const latencyMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        );
        const images =
          "images" in result && Array.isArray(result.images)
            ? result.images
            : [];
        const safeText = result.isError
          ? scrubSecrets(result.text)
          : result.text;
        const content: AdminToolTestContentBlock[] = [];
        if (safeText.length > 0) {
          content.push({ type: "text", text: safeText });
        }
        for (const image of images) {
          content.push({
            type: "image",
            mediaType: image.mediaType,
            data: image.data,
          });
        }
        await audit.recordAdminToolTested({
          serverId,
          toolName,
          actor: auditActor,
          initiator: input.initiator,
          succeeded: !result.isError,
          latencyMs,
          ...(result.isError ? { failure: safeText } : {}),
        });
        return {
          ok: !result.isError,
          latencyMs,
          isError: result.isError,
          text: safeText,
          content,
          images,
          ...(result.isError ? { error: safeText } : {}),
        };
      } catch (error) {
        const latencyMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        );
        const rawMessage =
          error instanceof Error ? withoutStatement(error) : String(error);
        const safeMessage = scrubSecrets(rawMessage);
        await audit.recordAdminToolTested({
          serverId,
          toolName,
          actor: auditActor,
          initiator: input.initiator,
          succeeded: false,
          latencyMs,
          failure: safeMessage,
        });
        return {
          ok: false,
          latencyMs,
          isError: true,
          text: "",
          content: [],
          images: [],
          error: safeMessage,
        };
      }
    },
  };
}

export type PluginStore = ReturnType<typeof createPluginStore>;
