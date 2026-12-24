import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { z } from "zod";
import {
  type ExternalApiScope,
  hasExternalApiScope,
} from "../../../shared/external-api";
import type { AuthenticatedActor } from "../auth/guards";
import { readRunningBuild } from "../build-info";
import { logger } from "../lib/logger";
import type { PrincipalRateLimiter } from "../security/http-hardening";
import { createExternalApiAuth, type ExternalApiEnv } from "./auth";
import {
  type ConversationOpsDeps,
  createConversationForActor,
  ExternalApiError,
  getConversationEventsForActor,
  getConversationForActor,
  listBotsForActor,
  listConversationsForActor,
  sendMessageForActor,
} from "./conversation-ops";
import { type ApiTokenRecord, createApiTokenStore } from "./token-store";

export type ExternalMcpRouteDeps = ConversationOpsDeps & {
  config: import("../config").DeploymentConfig;
  database: import("../db/client").Database | undefined;
  tokenStore?: import("./token-store").ApiTokenStore;
  auditStore?: import("../audit").AuditStore;
  roleRepository?: import("../auth/guards").RoleRepository;
  limiter?: PrincipalRateLimiter | null;
};

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function okResult(data: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown): ToolResult {
  if (error instanceof ExternalApiError) {
    return {
      isError: true,
      content: [{ type: "text", text: `${error.code}: ${error.message}` }],
    };
  }
  logger.error({
    type: "external-mcp-tool-failed",
    error: String(error),
  });
  return {
    isError: true,
    content: [{ type: "text", text: "internal_error: Tool call failed." }],
  };
}

function requireScopeResult(
  token: ApiTokenRecord,
  scope: ExternalApiScope,
): ToolResult | null {
  if (hasExternalApiScope(token.scopes, scope)) return null;
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `insufficient_scope: This API token lacks the required scope: ${scope}.`,
      },
    ],
  };
}

function registerTools(
  server: McpServer,
  deps: ConversationOpsDeps,
  token: ApiTokenRecord,
  actor: AuthenticatedActor,
): void {
  server.registerTool(
    "list_bots",
    {
      title: "List bots",
      description:
        "List the bots available to the token owner. Requires the bots:read scope.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const denied = requireScopeResult(token, "bots:read");
      if (denied) return denied;
      try {
        return okResult({
          bots: await listBotsForActor(deps.agentProfileStore, actor),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_conversations",
    {
      title: "List conversations",
      description:
        "List the token owner's conversations, newest first. Requires the conversations:read scope.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().optional(),
        agentId: z.string().optional(),
        includeArchived: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const denied = requireScopeResult(token, "conversations:read");
      if (denied) return denied;
      try {
        return okResult(
          await listConversationsForActor(deps, actor, {
            limit: args.limit !== undefined ? String(args.limit) : null,
            cursor: args.cursor ?? null,
            agentId: args.agentId ?? null,
            includeArchived: args.includeArchived === true,
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_conversation",
    {
      title: "Get conversation",
      description:
        "Read one conversation and its messages. Requires the conversations:read scope.",
      inputSchema: z.object({
        threadId: z.string().min(1),
        limit: z.number().int().min(1).max(500).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const denied = requireScopeResult(token, "conversations:read");
      if (denied) return denied;
      try {
        return okResult(
          await getConversationForActor(deps, actor, args.threadId, args.limit),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_conversation_events",
    {
      title: "Get conversation events",
      description:
        "Read the stored event history of one conversation. Requires the events:read scope.",
      inputSchema: z.object({
        threadId: z.string().min(1),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const denied = requireScopeResult(token, "events:read");
      if (denied) return denied;
      try {
        return okResult(
          await getConversationEventsForActor(deps, actor, args.threadId),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "create_conversation",
    {
      title: "Create conversation",
      description:
        "Create a conversation with a bot. Requires the conversations:write scope.",
      inputSchema: z.object({
        agentId: z.string().min(1),
        threadId: z.string().optional(),
        name: z.string().max(200).optional(),
      }),
    },
    async (args) => {
      const denied = requireScopeResult(token, "conversations:write");
      if (denied) return denied;
      try {
        return okResult({
          conversation: await createConversationForActor(deps, actor, args),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "Send message",
      description:
        "Send a user message to a conversation, creating it when threadId is omitted and agentId is given. Requires the conversations:write scope.",
      inputSchema: z.object({
        threadId: z.string().min(1).optional(),
        agentId: z.string().min(1).optional(),
        text: z.string().min(1),
        messageId: z.string().optional(),
      }),
    },
    async (args) => {
      const denied = requireScopeResult(token, "conversations:write");
      if (denied) return denied;
      try {
        const threadId = args.threadId ?? `ext-${randomUUID()}`;
        return okResult(
          await sendMessageForActor(deps, actor, threadId, {
            text: args.text,
            ...(args.agentId ? { agentId: args.agentId } : {}),
            ...(args.messageId ? { messageId: args.messageId } : {}),
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

export function createExternalMcpRoutes(deps: ExternalMcpRouteDeps) {
  const routes = new Hono<ExternalApiEnv>();
  const tokenStore =
    deps.tokenStore ??
    (deps.database ? createApiTokenStore(deps.database) : undefined);
  const auth = createExternalApiAuth({
    config: deps.config,
    database: deps.database,
    tokenStore,
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.roleRepository ? { roleRepository: deps.roleRepository } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.limiter !== undefined ? { limiter: deps.limiter } : {}),
  });
  const ops: ConversationOpsDeps = {
    ...(deps.localBackend ? { localBackend: deps.localBackend } : {}),
    ...(deps.conversationHandler
      ? { conversationHandler: deps.conversationHandler }
      : {}),
    ...(deps.agentProfileStore
      ? { agentProfileStore: deps.agentProfileStore }
      : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };

  routes.use("*", auth.middleware);
  routes.all("*", async (context) => {
    const { token, actor } = context.var.externalApi;
    const server = new McpServer(
      { name: "chisabot", version: readRunningBuild().version },
      { capabilities: { tools: {} } },
    );
    registerTools(server, ops, token, actor);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: 1024 * 1024,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(context.req.raw, {
        authInfo: {
          token: token.id,
          clientId: actor.id,
          scopes: token.scopes,
          extra: { userId: actor.id },
        },
      });
    } finally {
      await server.close().catch((error) => {
        logger.warn({
          type: "external-mcp-close-failed",
          error: String(error),
        });
      });
    }
  });

  return routes;
}
