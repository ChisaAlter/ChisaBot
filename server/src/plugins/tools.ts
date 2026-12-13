import { z } from "zod";
import { ApprovalRefusedError } from "../approvals/types";
import type { AuditInitiator } from "../audit";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import { currentToolAbort, TOOL_STOPPED_ZH } from "../confirmations/context";
import { emitToolImage } from "../conversations/tool-images";
import {
  type GrantedTool,
  REFUSAL_MARKER,
  type ToolExecuteContext,
} from "../tools/contract";
import { markUntrusted } from "../untrusted-content";
import { isMcpAbortError } from "./mcp";
import {
  formatConnectorCustomInstructions,
  formatMcpCallFailure,
} from "./mcp-enhancements";
import type { SelectableSkill } from "./selection";
import {
  isDeploymentFault,
  PluginRefusedError,
  type PluginStore,
} from "./store";

/**
 * The tools a Bot may call, as the runtime's own tool definitions, executed on the server.
 *
 * The loop used to run in the browser: every MCP tool was registered with `useFrontendTool` and its
 * handler posted back to `/api/plugins/call`. That made a browser a hard requirement for a Bot to do
 * anything, which rules out an embedded widget, a run nobody is watching, and any surface that is
 * not our own app.
 *
 * Nothing about governance moves with it. `callTool` is still the only path to a vendor: it checks
 * the grant, evaluates the policy, writes the audit row, and only then calls out. This module hands
 * the model a description of what it may call; the store remains what decides whether a call happens.
 *
 * Read at run time rather than captured, so a grant an administrator adds or revokes applies to the
 * next run rather than after a restart.
 */
export { type GrantedTool, REFUSAL_MARKER, type ToolExecuteContext };

/**
 * What a model is told a vendor answered: its result as written, or its error named as one.
 *
 * `isError` used to be dropped, and it cost a diagnosis. Google refused the Drive MCP server with
 * `isError: true` and the text "The caller does not have permission"; the model received that as an
 * ordinary result, believed it, and told the person it had no access to their Drive — which read as
 * the Bot being confused rather than as the vendor refusing.
 *
 * The prefix is the vendor's, and says so. It is deliberately NOT `REFUSAL_MARKER`: that one means
 * the local runtime declined, and the transcript draws it as a boundary holding. A vendor saying no is
 * a different fact with a different fix, and collapsing the two would make a misconfigured connector
 * look like a policy working correctly.
 *
 * One function for both doors to one store — {@link grantedTools} for a Bot running here, and
 * `/api/agent-tools/call` for a Bot running its own loop — because the second answered with the bare
 * text, and neither framework Bot words an `isError` answer on its way through. Which door a Bot
 * arrives at is a deployment topology decision, not a decision about what its model is told.
 */
export function vendorAnswer(result: { text: string; isError: boolean }) {
  /*
   * Marked as outside content either way. A vendor's answer is somebody else's data: an issue title,
   * an email body, a document, any of which can be written to read like an instruction. The error
   * text is the vendor's too. See untrusted-content.ts; the transcript unwraps the envelope to draw it.
   */
  return result.isError
    ? `The vendor reported an error:\n${markUntrusted(result.text, "connector error")}`
    : markUntrusted(result.text, "connector result");
}

/** The prompt text the offered tools carry ({@link GrantedTool.guidance}), each text once, in tool order. */
export function toolCarriedGuidance(tools: readonly GrantedTool[]): string[] {
  const seen = new Set<string>();
  for (const tool of tools) {
    const text = tool.guidance?.trim();
    if (text) seen.add(text);
  }
  return [...seen];
}

/**
 * A vendor's JSON Schema as something the model can be handed.
 *
 * Anything that is not an object schema describes something other than a tool's arguments, and a
 * schema we cannot read must not stop the tool being offered: an open object lets the model call it
 * and lets the vendor be the one to reject a bad argument, which is where that error belongs.
 */
export function parametersFor(inputSchema: Record<string, unknown>): z.ZodType {
  try {
    const converted = z.fromJSONSchema(inputSchema as never);
    if (converted instanceof z.ZodObject) return converted;
  } catch {}
  return z.object({}).catchall(z.unknown());
}

const BUILTIN_TOOL_REF_PREFIXES = new Set([
  "chisabot",
  "generative-ui",
  "live-panels",
  "memory",
  "skills",
  "web",
  "devices",
  "browser_companion",
  "chat-files",
  "media-pool",
  "audio",
  "bot",
  "lifecycle",
  "confirmations",
  "conversations",
  "personal-sources",
  "plugins",
  "responsibility",
  "sharing",
  "vault",
  "workflows",
  "system",
  "host",
  "desktop-browser",
  "computer",
  "app-builder",
]);

function parseExternalConnectorTool(
  tool: Pick<GrantedTool, "name" | "ref">,
): { system: string; toolName: string } | null {
  const ref = typeof tool.ref === "string" ? tool.ref : "";
  if (ref.startsWith("app:")) return null;
  const refPrefix = ref.split("/")[0] ?? "";
  if (BUILTIN_TOOL_REF_PREFIXES.has(refPrefix)) return null;

  const rawName = typeof tool.name === "string" ? tool.name : "";
  const stripped = rawName.startsWith("mcp__") ? rawName.slice(5) : rawName;
  const parts = stripped.split("__");
  if (parts.length < 2) return null;
  const system = parts[0] ?? "";
  if (!system || BUILTIN_TOOL_REF_PREFIXES.has(system)) return null;
  return { system, toolName: parts.slice(1).join("__") };
}

/**
 * 外部连接器 / MCP 工具投影说明：严格过滤无 `__` 或内置 `chisabot/*`、`generative-ui/*` 等工具；
 * 无外连且 `connectedButNotHeld` 为空时直接返回 `""`。
 */
export function grantedToolGuidance(
  tools: GrantedTool[],
  /** 当前部署已连接但该机器人未获授权的外部系统列表。 */
  connectedButNotHeld: readonly string[] = [],
): string {
  const bySystem = new Map<string, string[]>();
  const externalTools: GrantedTool[] = [];
  for (const tool of tools) {
    const parsed = parseExternalConnectorTool(tool);
    if (!parsed) continue;
    externalTools.push(tool);
    bySystem.set(parsed.system, [
      ...(bySystem.get(parsed.system) ?? []),
      parsed.toolName,
    ]);
  }

  const held = [...bySystem.keys()];
  const missing = connectedButNotHeld.filter(
    (system) => system && !held.includes(system),
  );
  if (externalTools.length === 0 && missing.length === 0) return "";

  const researchConnector = ["parallel-authenticated", "parallel"].find(
    (server) =>
      ["web_search", "web_fetch"].every((name) =>
        externalTools.some((tool) => tool.ref === `${server}/${name}`),
      ),
  );
  const researchTools = researchConnector
    ? externalTools.filter(
        (tool) =>
          tool.ref === `${researchConnector}/web_search` ||
          tool.ref === `${researchConnector}/web_fetch`,
      )
    : [];

  return [
    ...(externalTools.length > 0
      ? [
          "以下外部系统已通过用户授权连接，可直接调用对应连接器工具（以提问用户身份访问其自身权限）：",
          ...[...bySystem.entries()].map(
            ([system, names]) => `- ${system}: ${names.join(", ")}`,
          ),
          "涉及上述已连接系统时优先用这些工具，勿改用浏览器打开其登录页；若缺少所需具体操作，如实说明缺少该连接器授权（可由管理员补充），勿向用户索要密码。此约束仅针对上述连接器，不影响正常公网检索与网页查证。",
        ]
      : []),
    ...(researchConnector
      ? [
          `Parallel（${researchTools.map((tool) => tool.name).join(" / ")}）仅用于公网检索与页面提取（不连私人账号）：只传研究目标、检索词与 URL，复用同一 session_id，引用来源 URL 并如实报告错误；需要交互操作仍用计算机浏览器工具。`,
        ]
      : []),
    /*
     * 已连接但未授权给本机器人的外部系统，仅提示私有连接器边界，绝不阻塞常规公网查证。
     */
    ...(missing.length > 0
      ? [
          ...(externalTools.length > 0 ? [""] : []),
          `当前还连接了以下外部系统，但本机器人未获授权：${missing.join("、")}。若任务明确需要访问其私有数据，如实说明未获该连接器授权（可由管理员开启），勿用浏览器打开其登录页或向用户索要账号密码；常规公网查证不受影响。`,
        ]
      : []),
  ].join("\n");
}

/**
 * Every MCP tool granted to one Bot, ready to hand to the runtime.
 *
 * A refusal is returned as the tool's result rather than thrown. The model is mid-run and the person
 * is owed a sentence about what was blocked; an exception here ends the run with nothing said, and
 * the refusal is already in the audit trail either way.
 */
export async function grantedTools(options: {
  store: PluginStore;
  botId: string;
  actorId: string;
  initiator?: AuditInitiator;
  /** Whose account a call reaches, when not the asker's; see `callTool`'s `credentialActorId`. */
  credentialActorFor?: (ref: string) => Promise<string>;
}): Promise<GrantedTool[]> {
  const { store, botId, actorId, initiator, credentialActorFor } = options;
  const granted = await store.listForAgent(botId);
  const customInstructionsByServer = new Map<string, string>();
  for (const item of granted.customInstructions ?? []) {
    const formatted = formatConnectorCustomInstructions([item]);
    if (formatted) {
      customInstructionsByServer.set(item.serverId, formatted);
    }
  }

  const tools: GrantedTool[] = granted.tools.map((tool) => {
    const serverId = tool.ref.split("/")[0] ?? "";
    const serverGuidance = customInstructionsByServer.get(serverId);
    return {
      name: tool.toolName,
      ref: tool.ref,
      effect: tool.effect,
      initiator,
      description: tool.description,
      parameters: parametersFor(tool.inputSchema),
      ...(serverGuidance ? { guidance: serverGuidance } : {}),
      execute: async (args: unknown, ctx?: ToolExecuteContext) => {
        // FIX-04 residual: Stop must reach MCP / connector calls (ctx.signal from chat; ALS for headless).
        const signal = ctx?.signal ?? currentToolAbort();
        if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
        try {
          const result = await store.callTool({
            ref: tool.ref,
            // The runtime hands through whatever the model produced. Anything that is not an object
            // is not a set of arguments, and the vendor should be the one to say so.
            args:
              args && typeof args === "object" && !Array.isArray(args)
                ? (args as Record<string, unknown>)
                : {},
            botId,
            actorId,
            ...(initiator ? { initiator } : {}),
            ...(credentialActorFor
              ? { credentialActorId: await credentialActorFor(tool.ref) }
              : {}),
            ...(signal ? { signal } : {}),
          });
          // Stop raced the vendor: do not present a late success as if the user never cancelled.
          if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
          if (result.images && result.images.length > 0) {
            for (const img of result.images) {
              emitToolImage(img);
            }
          }
          return vendorAnswer(result);
        } catch (error) {
          if (error instanceof HeadlessToolSuspension) throw error;
          if (isMcpAbortError(error) || signal?.aborted) {
            return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
          }
          if (
            error instanceof PluginRefusedError ||
            error instanceof ApprovalRefusedError
          ) {
            return `${REFUSAL_MARKER} ${error.message}`;
          }
          if (isDeploymentFault(error)) return "That tool could not be called.";
          // 超时或网络中断时给出明确「不要自动重试，请先核查外部状态」警示，避免重复副作用。
          return `That tool could not be called: ${formatMcpCallFailure(error)}`;
        }
      },
    };
  });

  const candidateServerIds = [
    ...new Set(
      granted.tools
        .map((tool) => tool.ref.split("/")[0]?.trim() ?? "")
        .filter(Boolean),
    ),
  ];
  const remoteMcpServers =
    candidateServerIds.length > 0 &&
    typeof store.remoteMcpServerIds === "function" &&
    typeof store.readResource === "function"
      ? await store.remoteMcpServerIds(candidateServerIds)
      : [];

  if (
    remoteMcpServers.length > 0 &&
    !tools.some((tool) => tool.name === "read_mcp_resource")
  ) {
    const allowedServerList = remoteMcpServers.join(", ");
    tools.push({
      name: "read_mcp_resource",
      ref: "plugins/read_mcp_resource",
      effect: "read",
      initiator,
      description: `Read a read-only resource by URI from a granted remote MCP server (for example, dereferencing a resource_link returned by an MCP tool). Allowed serverId values: ${allowedServerList}.`,
      parameters: z.object({
        serverId: z
          .string()
          .min(1)
          .describe(
            `ID of the granted remote MCP server (${allowedServerList}).`,
          ),
        uri: z
          .string()
          .min(1)
          .describe("Resource URI returned by the MCP server to read."),
      }),
      execute: async (args: unknown, ctx?: ToolExecuteContext) => {
        const signal = ctx?.signal ?? currentToolAbort();
        if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
        const obj =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
        const serverId = typeof obj.serverId === "string" ? obj.serverId.trim() : "";
        const uri = typeof obj.uri === "string" ? obj.uri.trim() : "";
        if (!serverId || !uri) {
          return `${REFUSAL_MARKER} Both serverId and uri must be non-empty strings.`;
        }
        try {
          const result = await store.readResource({
            serverId,
            uri,
            botId,
            actorId,
            ...(initiator ? { initiator } : {}),
            ...(credentialActorFor
              ? {
                  credentialActorId: await credentialActorFor(
                    `${serverId}/__read_resource__`,
                  ),
                }
              : {}),
            ...(signal ? { signal } : {}),
          });
          if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
          if (result.images && result.images.length > 0) {
            for (const img of result.images) {
              emitToolImage(img);
            }
          }
          return vendorAnswer(result);
        } catch (error) {
          if (error instanceof HeadlessToolSuspension) throw error;
          if (isMcpAbortError(error) || signal?.aborted) {
            return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
          }
          if (
            error instanceof PluginRefusedError ||
            error instanceof ApprovalRefusedError
          ) {
            return `${REFUSAL_MARKER} ${error.message}`;
          }
          if (isDeploymentFault(error)) {
            return "That MCP resource could not be read.";
          }
          return `That MCP resource could not be read: ${formatMcpCallFailure(error)}`;
        }
      },
    });
  }

  return tools;
}

/**
 * The skills one Bot holds, as much of each as choosing between them needs.
 *
 * Read here rather than folded into `grantedTools` because the two answer different questions and
 * are wanted at different moments: the tools are what a Bot may call, asked once per request, and
 * the skills are the index a run is narrowed against. Both come from `listForAgent`, and both are
 * read fresh for the same reason: a grant added a minute ago has to count on the next run.
 */
export async function grantedSkills(options: {
  store: PluginStore;
  botId: string;
}): Promise<SelectableSkill[]> {
  const granted = await options.store.listForAgent(options.botId);
  return granted.skills.map((skill) => ({
    slug: skill.slug,
    title: skill.title,
    summary: skill.summary,
    tools: skill.tools,
  }));
}
