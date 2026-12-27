import { Hono, type MiddlewareHandler } from "hono";
import type { AuditInitiator, AuditStore } from "../audit";
import { DEPLOYMENT_INITIATOR, recordAuditEvent } from "../audit";
import { withoutStatement } from "../db/query-failure";
import { formatMcpCallFailure } from "../plugins/mcp-enhancements";
import {
  isDeploymentFault,
  PluginRefusedError,
  type PluginStore,
} from "../plugins/store";
import { REFUSAL_MARKER, vendorAnswer } from "../plugins/tools";
import {
  authoriseAgentCall,
  parseAgentToolCallInput,
  type RunAssertion,
} from "./callback-token";
import type { AgentProfileStore } from "./profile-store";

export type DeploymentToolCallInput = {
  name: string;
  args: Record<string, unknown>;
  botId: string;
  actorId: string;
  initiator?: AuditInitiator;
  /** Full verified scope. A caller cannot choose a different source thread, depth or lease. */
  run: RunAssertion;
};

export type DeploymentToolCaller = (
  input: DeploymentToolCallInput,
) => Promise<{ text: string; isError: boolean } | null>;

/**
 * Signed callback endpoint (`POST /api/agent-tools/call`) for framework Bots.
 * Preserves dual-credential verification (agent callback token + signed run assertion),
 * refusal audit logging, and strict error sanitization via `isDeploymentFault` + `withoutStatement`.
 */
export function createAgentToolCallRoute(options: {
  agentToolBodyLimit: MiddlewareHandler;
  encryptionKey: string;
  legacyToken: string;
  agentProfileStore?: AgentProfileStore;
  auditStore?: AuditStore;
  pluginStore?: PluginStore;
  deploymentToolCaller?: DeploymentToolCaller;
}) {
  const {
    agentToolBodyLimit,
    encryptionKey,
    legacyToken,
    agentProfileStore,
    auditStore,
    pluginStore,
    deploymentToolCaller,
  } = options;
  const routes = new Hono();

  routes.post("/call", agentToolBodyLimit, async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      name?: string;
      args?: Record<string, unknown>;
      run?: unknown;
    } | null;

    const verdict = await authoriseAgentCall({
      presented: context.req.raw.headers.get("x-chisabot-agent-token") ?? "",
      run: body?.run,
      encryptionKey,
      legacyToken,
      lookup: async (hash) =>
        (await agentProfileStore?.agentForCallbackToken(hash)) ?? null,
    });
    if (!verdict.ok) {
      if (auditStore) {
        await recordAuditEvent(auditStore, {
          eventType: "mcp.callback_refused",
          targetType: "mcp_tool",
          initiator: DEPLOYMENT_INITIATOR,
          targetId:
            typeof body?.name === "string"
              ? body.name.slice(0, 120)
              : "unknown",
          payload: {
            refusal: verdict.reason,
            status: verdict.status,
            note: "A caller could not prove which Bot it was, so no grant was consulted.",
          },
        });
      }
      return context.json({ error: verdict.reason }, verdict.status);
    }

    const parsedCall = parseAgentToolCallInput(body);
    if (!parsedCall.ok) {
      return context.json({ error: parsedCall.error }, 400);
    }

    try {
      const deploymentResult = await deploymentToolCaller?.({
        name: parsedCall.value.ref,
        args: parsedCall.value.args,
        botId: verdict.botId,
        actorId: verdict.actorId,
        initiator: verdict.initiator,
        run: verdict.run,
      });
      if (deploymentResult) return context.json(deploymentResult);

      if (!pluginStore) {
        return context.json({
          text: `${REFUSAL_MARKER} That tool is not registered in this deployment.`,
          isError: true,
        });
      }

      const result = await pluginStore.callTool({
        ref: parsedCall.value.ref,
        args: parsedCall.value.args,
        botId: verdict.botId,
        actorId: verdict.actorId,
        ...(verdict.initiator ? { initiator: verdict.initiator } : {}),
      });
      return context.json({
        text: vendorAnswer(result),
        isError: result.isError,
      });
    } catch (error) {
      if (error instanceof PluginRefusedError) {
        return context.json({
          text: `${REFUSAL_MARKER} ${withoutStatement(error)}`,
          isError: true,
        });
      }
      let safeMessage: string | null = null;
      if (error instanceof Error) {
        const stripped = withoutStatement(error);
        const candidate =
          stripped === error.message ? error : new Error(stripped);
        if (!isDeploymentFault(error)) {
          safeMessage = formatMcpCallFailure(candidate);
        }
      }
      // 点名连接器（OpenBot #33550 同族）：与 grantedTools 的本地调用路径同一口径，
      // 否则自定义循环的框架 Bot 只看到「That tool could not be called」而不知道是哪个 app。
      const connector = parsedCall.value.ref.split("/")[0] ?? "";
      const named = connector
        ? ` (connector \`${connector}\`)`
        : "";
      return context.json({
        text:
          safeMessage !== null
            ? `That tool could not be called${named}: ${safeMessage}`
            : `That tool could not be called${named}.`,
        isError: true,
      });
    }
  });

  return routes;
}
