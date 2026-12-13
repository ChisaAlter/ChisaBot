import { and, eq } from "drizzle-orm";
import type { AuditInitiator } from "../audit";
import type { ToolImagePart } from "../conversations/tool-images";
import { withoutStatement } from "../db/query-failure";
import { mcpTools } from "../db/schema";
import type { CatalogueEntry } from "./catalogue";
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
  };
}

export type PluginStore = ReturnType<typeof createPluginStore>;
