import {
  type AuditEventInput,
  type AuditInitiator,
  type AuditStore,
  insertTransactionalAuditEvent,
  recordAuditEvent,
} from "../../audit";
import type { Database } from "../../db/client";
import { grantTargetType, type OAuthClient, type PluginKind } from "./types";

/**
 * Audit layer (Layer 3): single owner of all plugin/tool/connector audit events.
 * Depends only on `../audit` and `./types`; never touches grants or policy evaluation.
 */
export function createPluginAuditStore(auditStore: AuditStore) {
  return {
    async recordOAuthClientRegistered(
      input: { serverId: string; client: OAuthClient; by: string },
      replaced: boolean,
    ): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "mcp.oauth_client_registered",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          server: input.serverId,
          clientId: input.client.clientId,
          replaced,
        },
      });
    },

    async recordServerAdded(input: {
      serverId: string;
      url: string;
      by: string;
      provenance?: "custom" | "composio";
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          change: "mcp_server_added",
          server: input.serverId,
          url: input.url,
          ...(input.provenance ? { provenance: input.provenance } : {}),
        },
      });
    },

    async recordServerUpdated(input: {
      serverId: string;
      url: string;
      by: string;
      provenance: string;
      changedFields: string[];
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          change: "mcp_server_updated",
          server: input.serverId,
          url: input.url,
          provenance: input.provenance,
          changedFields: input.changedFields,
        },
      });
    },

    async recordDeviceServerRegistered(input: {
      serverId: string;
      deviceId: string;
      source: string;
      url: string;
      by: string;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          change: "mcp_device_server_registered",
          server: input.serverId,
          deviceId: input.deviceId,
          source: input.source,
          url: input.url,
          provenance: "device",
        },
      });
    },

    async recordCredentialRevoked(input: {
      credentialId: string;
      serverId: string;
      by: string;
      reason: string;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "credential.revoked",
        targetType: "credential",
        targetId: input.credentialId,
        payload: {
          actor: input.by,
          reason: input.reason,
          server: input.serverId,
        },
      });
    },

    async recordServerRemoved(input: {
      serverId: string;
      by: string;
      released: Array<{ ref: string; agentId: string }>;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          change: "mcp_server_removed",
          server: input.serverId,
          ...(input.released.length > 0
            ? {
                releasedGrants: input.released.map((grant) => grant.ref),
                bots: [
                  ...new Set(input.released.map((grant) => grant.agentId)),
                ],
              }
            : {}),
        },
      });
    },

    async recordServerQuarantined(input: {
      serverId: string;
      by: string;
      reason: string;
      released: Array<{ ref: string; agentId: string }>;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          change: "mcp_server_quarantined",
          server: input.serverId,
          reason: input.reason.slice(0, 400),
          ...(input.released.length > 0
            ? {
                releasedGrants: input.released.map((grant) => grant.ref),
                bots: [
                  ...new Set(input.released.map((grant) => grant.agentId)),
                ],
              }
            : {}),
        },
      });
    },

    async recordStrandedGrants(input: {
      serverId: string;
      actor: string;
      stranded: Array<[string, string[]]>;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.actor,
          change: "grants_not_advertised",
          server: input.serverId,
          refs: input.stranded.map(([ref]) => ref),
          bots: [...new Set(input.stranded.flatMap(([, agents]) => agents))],
          note: "Held by a Bot and not offered to any model, because this server no longer advertises the tool. Offered again if it starts.",
        },
      });
    },

    async recordUnlistedTools(input: {
      serverId: string;
      actor: string;
      tools: string[];
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.actor,
          change: "unlisted_tools_advertised",
          server: input.serverId,
          tools: input.tools,
          note: "Advertised by this server and not named in its reviewed write list, so each is offered to models as a read. This vendor has no read-only scope behind that list, so anything here that writes should be added to the entry.",
        },
      });
    },

    async recordSkillInstalled(
      input: {
        slug: string;
        by: string;
        declared: string[] | undefined;
      },
      transaction?: {
        database: Pick<Database, "insert" | "delete">;
        afterCommit: (notify: () => void) => void;
      },
    ): Promise<void> {
      const audit: AuditEventInput = {
        eventType: "configuration.changed",
        targetType: "skill",
        targetId: input.slug,
        payload: {
          actor: input.by,
          change: "skill_installed",
          skill: input.slug,
          ...(input.declared === undefined ? {} : { declares: input.declared }),
        },
      };
      if (transaction) {
        transaction.afterCommit(
          await insertTransactionalAuditEvent(transaction.database, audit),
        );
      } else {
        await recordAuditEvent(auditStore, audit);
      }
    },

    async recordSkillUninstalled(slug: string, by: string): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "skill",
        targetId: slug,
        payload: { actor: by, change: "skill_uninstalled", skill: slug },
      });
    },

    async recordGrantChanged(
      input: {
        change: "plugin_granted" | "plugin_revoked";
        kind: PluginKind;
        ref: string;
        agentId: string;
        by: string;
      },
      executor?: Pick<Database, "insert">,
    ): Promise<void> {
      const event: AuditEventInput = {
        eventType: "configuration.changed",
        targetType: grantTargetType(input.kind),
        targetId: input.ref,
        payload: {
          actor: input.by,
          change: input.change,
          kind: input.kind,
          ref: input.ref,
          bot: input.agentId,
        },
      };
      if (executor) {
        await insertTransactionalAuditEvent(executor, event);
      } else {
        await recordAuditEvent(auditStore, event);
      }
    },

    async recordAutoGrantChanged(input: {
      serverId: string;
      enabled: boolean;
      by: string;
    }): Promise<void> {
      if (!auditStore) return;
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.by,
          change: input.enabled
            ? "mcp_auto_grant_enabled"
            : "mcp_auto_grant_disabled",
          server: input.serverId,
        },
      });
    },

    async recordAccountConnected(input: {
      serverId: string;
      actor: string;
      scope: string;
      reconnected: boolean;
      fields?: string[];
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "mcp.account_connected",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.actor,
          server: input.serverId,
          scope: input.scope,
          reconnected: input.reconnected,
          ...(input.fields ? { fields: input.fields } : {}),
        },
      });
    },

    async recordAccountDisconnected(input: {
      serverId: string;
      actor: string;
      owner: string;
      reason: "self" | "person_removed" | "mcp_server_removed";
      vendorRevocationRequested: boolean;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "mcp.account_disconnected",
        targetType: "mcp_server",
        targetId: input.serverId,
        payload: {
          actor: input.actor,
          server: input.serverId,
          owner: input.owner,
          reason: input.reason,
          vendorRevocationRequested: input.vendorRevocationRequested,
        },
      });
    },

    async recordConnectionVerified(input: {
      toolkit: string;
      actor: string;
      action: string | null;
      verified: boolean;
      unreachable?: string;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "mcp.connection_verified",
        targetType: "mcp_server",
        targetId: input.toolkit,
        payload: {
          actor: input.actor,
          action: input.action,
          verified: input.verified,
          ...(input.unreachable !== undefined
            ? { unreachable: input.unreachable.slice(0, 400) }
            : {}),
        },
      });
    },

    async recordCallRejected(input: {
      ref: string;
      initiator?: AuditInitiator;
      payload: Record<string, unknown>;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: "mcp.call_rejected",
        targetType: "mcp_tool",
        targetId: input.ref,
        ...(input.initiator ? { initiator: input.initiator } : {}),
        payload: input.payload,
      });
    },

    async recordCallOutcome(input: {
      ref: string;
      initiator?: AuditInitiator;
      succeeded: boolean;
      decided: Record<string, unknown>;
      failure?: string;
    }): Promise<void> {
      await recordAuditEvent(auditStore, {
        eventType: input.succeeded ? "mcp.call_succeeded" : "mcp.call_failed",
        targetType: "mcp_tool",
        targetId: input.ref,
        ...(input.initiator ? { initiator: input.initiator } : {}),
        payload: input.succeeded
          ? input.decided
          : {
              ...input.decided,
              failure:
                input.failure?.slice(0, 400) || "the tool reported an error",
            },
      });
    },

    async recordAdminToolTested(input: {
      serverId: string;
      toolName: string;
      actor: string;
      initiator?: AuditInitiator;
      succeeded: boolean;
      latencyMs: number;
      failure?: string;
    }): Promise<void> {
      const ref = `${input.serverId}/${input.toolName}`;
      await recordAuditEvent(auditStore, {
        eventType: "mcp.admin_tool_tested",
        targetType: "mcp_tool",
        targetId: ref,
        ...(input.initiator ? { initiator: input.initiator } : {}),
        payload: {
          actor: input.actor,
          server: input.serverId,
          tool: input.toolName,
          outcome: input.succeeded ? "succeeded" : "failed",
          latencyMs: input.latencyMs,
          ...(input.failure ? { failure: input.failure.slice(0, 400) } : {}),
        },
      });
    },
  };
}

export type PluginAuditStore = ReturnType<typeof createPluginAuditStore>;
