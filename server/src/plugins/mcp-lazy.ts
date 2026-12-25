import { NoSuchToolError } from "ai";
import { z } from "zod";
import { currentToolAbort, TOOL_STOPPED_ZH } from "../confirmations/context";
import { type GrantedTool, REFUSAL_MARKER } from "../tools/contract";
import { compactToolSchema } from "./tool-schema-compact";
import { parseExternalConnectorTool } from "./tools";

/**
 * MCP tool schema lazy loading.
 *
 * Every granted `mcp__<server>__<tool>` schema used to be sent to the model on every
 * request. Large MCP servers can add tens of thousands of prompt tokens and make the
 * tool prefix change whenever a slow server reconnects. This module folds those schemas
 * out of the model-facing tool list by default, keeps a compact deterministic catalog in
 * the stable system prompt, and exposes two lightweight tools:
 *
 * - `mcp_search`: find MCP tools by server, keyword, or exact names and return their
 *   compacted JSON Schemas.
 * - `mcp_call`: invoke any folded MCP tool through its original governed executor, so
 *   grants, policy, confirmations, audit rows, and result shaping are unchanged.
 *
 * Direct calls stay compatible: the underlying tools remain executable in the runtime
 * (classic runtime repairs a remembered `mcp__*` call into `mcp_call`; DSH keeps every
 * tool registered and only folds the provider request; remote AG-UI keeps hidden client
 * tools). The catalog and tool order are deterministic so the KV prefix stays stable.
 */

export const MCP_SEARCH_TOOL_NAME = "mcp_search";
export const MCP_CALL_TOOL_NAME = "mcp_call";
export const MCP_SEARCH_TOOL_REF = "plugins/mcp_search";
export const MCP_CALL_TOOL_REF = "plugins/mcp_call";
export const MCP_CATALOG_MAX_TOOLS_PER_SERVER = 12;
export const MCP_SEARCH_MAX_RESULTS = 8;
export const MCP_SEARCH_MAX_CHARS = 6_000;

export type McpCatalogEntry = {
  server: string;
  toolName: string;
  name: string;
  ref: string;
};

export type FoldedMcpTools = {
  /** True when at least one foldable MCP tool was found and folded. */
  active: boolean;
  /** Model-facing tools: non-MCP tools plus `mcp_search` / `mcp_call` when active. */
  offered: GrantedTool[];
  /** MCP tools removed from the model-facing list, still executable through `mcp_call`. */
  folded: GrantedTool[];
  /** Compact deterministic catalog for the stable system prompt. */
  catalog: string;
  searchTool?: GrantedTool;
  callTool?: GrantedTool;
  foldedNames: ReadonlySet<string>;
  resolve: (name: string) => GrantedTool | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isCanonicalLazyTool(tool: Pick<GrantedTool, "name" | "ref">): boolean {
  return (
    (tool.name === MCP_SEARCH_TOOL_NAME && tool.ref === MCP_SEARCH_TOOL_REF) ||
    (tool.name === MCP_CALL_TOOL_NAME && tool.ref === MCP_CALL_TOOL_REF)
  );
}

export function isFoldableMcpTool(
  tool: Pick<GrantedTool, "name" | "ref">,
): boolean {
  if (!tool.name.startsWith("mcp__")) return false;
  return parseExternalConnectorTool(tool) !== null;
}

export function mcpCatalogEntries(
  tools: readonly GrantedTool[],
): McpCatalogEntry[] {
  const entries: McpCatalogEntry[] = [];
  for (const tool of tools) {
    if (!isFoldableMcpTool(tool)) continue;
    const parsed = parseExternalConnectorTool(tool);
    if (!parsed) continue;
    entries.push({
      server: parsed.system,
      toolName: parsed.toolName,
      name: tool.name,
      ref: tool.ref,
    });
  }
  return entries.sort(
    (a, b) =>
      compareText(a.server, b.server) ||
      compareText(a.toolName, b.toolName) ||
      compareText(a.name, b.name),
  );
}

export function buildMcpCatalog(tools: readonly GrantedTool[]): string {
  const entries = mcpCatalogEntries(tools);
  if (entries.length === 0) return "";
  const byServer = new Map<string, string[]>();
  for (const entry of entries) {
    byServer.set(entry.server, [
      ...(byServer.get(entry.server) ?? []),
      entry.toolName,
    ]);
  }
  const lines: string[] = [
    "已授权 MCP 工具目录（schema 按需加载；用 mcp_search 查签名，用 mcp_call 调用，也可直接调用已记住的 mcp__<server>__<tool> 名称）：",
  ];
  for (const [server, names] of byServer) {
    const shown = names.slice(0, MCP_CATALOG_MAX_TOOLS_PER_SERVER);
    const rest = names.length - shown.length;
    lines.push(
      `- ${server}: ${shown.join(", ")}${rest > 0 ? ` (+${rest} more)` : ""}`,
    );
  }
  return lines.join("\n");
}

function schemaForTool(tool: GrantedTool): Record<string, unknown> {
  try {
    const schema = z.toJSONSchema(tool.parameters, { io: "input" });
    const compacted = compactToolSchema(schema);
    return isRecord(compacted) ? compacted : { type: "object", properties: {} };
  } catch {
    return { type: "object", properties: {} };
  }
}

function resolveFoldedTool(
  folded: readonly GrantedTool[],
  rawName: string,
): GrantedTool | undefined {
  const name = rawName.trim();
  if (!name) return undefined;
  const lower = name.toLowerCase();
  const byName = new Map<string, GrantedTool>();
  const byRef = new Map<string, GrantedTool>();
  const byShort = new Map<string, GrantedTool[]>();
  for (const tool of folded) {
    byName.set(tool.name, tool);
    byRef.set(tool.ref, tool);
    const parsed = parseExternalConnectorTool(tool);
    if (parsed) {
      byShort.set(parsed.toolName, [
        ...(byShort.get(parsed.toolName) ?? []),
        tool,
      ]);
    }
  }
  const exact =
    byName.get(name) ??
    byRef.get(name) ??
    (byShort.get(name)?.length === 1 ? byShort.get(name)?.[0] : undefined);
  if (exact) return exact;
  const bare = name.startsWith("mcp__") ? name : `mcp__${name}`;
  const bareMatch = byName.get(bare);
  if (bareMatch) return bareMatch;
  for (const tool of folded) {
    if (tool.name.toLowerCase() === lower || tool.ref.toLowerCase() === lower) {
      return tool;
    }
  }
  const shortMatches = byShort.get(name) ?? [];
  if (shortMatches.length === 1) return shortMatches[0];
  for (const [short, matches] of byShort) {
    if (short.toLowerCase() === lower && matches.length === 1) {
      return matches[0];
    }
  }
  return undefined;
}

function availableServers(folded: readonly GrantedTool[]): string {
  return [...new Set(mcpCatalogEntries(folded).map((entry) => entry.server))]
    .sort()
    .join(", ");
}

function createMcpSearchTool(
  folded: readonly GrantedTool[],
  callToolName: string,
): GrantedTool {
  return {
    name: MCP_SEARCH_TOOL_NAME,
    ref: MCP_SEARCH_TOOL_REF,
    effect: "read",
    description:
      "按服务器、关键词或精确名称查找已授权的 MCP 工具，并返回紧凑参数 schema。先用它确认工具名与参数，再用 mcp_call 调用。",
    parameters: z.object({
      server: z
        .string()
        .min(1)
        .optional()
        .describe("MCP 服务器 ID，例如 github。"),
      query: z
        .string()
        .min(1)
        .optional()
        .describe("在工具名、描述与服务器名中匹配的关键词。"),
      names: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe(
          "精确工具名列表，可用完整名 mcp__server__tool、server/tool 或唯一短名。",
        ),
    }),
    execute: async (args: unknown, ctx?: { signal?: AbortSignal }) => {
      const signal = ctx?.signal ?? currentToolAbort();
      if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
      const input = isRecord(args) ? args : {};
      const server =
        typeof input.server === "string"
          ? input.server.trim().toLowerCase()
          : "";
      const query =
        typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
      const names = Array.isArray(input.names)
        ? input.names.filter((item): item is string => typeof item === "string")
        : [];
      const entries = mcpCatalogEntries(folded);
      if (entries.length === 0) {
        return "Error: 当前没有已授权的 MCP 工具。";
      }
      if (!server && !query && names.length === 0) {
        return buildMcpCatalog(folded);
      }

      const matched = new Map<string, GrantedTool>();
      const missingNames: string[] = [];
      if (names.length > 0) {
        for (const raw of names) {
          const tool = resolveFoldedTool(folded, raw);
          if (tool) matched.set(tool.name, tool);
          else missingNames.push(raw);
        }
      } else {
        for (const tool of folded) {
          const parsed = parseExternalConnectorTool(tool);
          if (!parsed) continue;
          if (server && parsed.system.toLowerCase() !== server) continue;
          if (query) {
            const haystack =
              `${tool.name} ${tool.ref} ${parsed.system} ${tool.description}`.toLowerCase();
            if (!haystack.includes(query)) continue;
          }
          matched.set(tool.name, tool);
        }
      }

      const sorted = [...matched.values()].sort((a, b) => {
        const pa = parseExternalConnectorTool(a);
        const pb = parseExternalConnectorTool(b);
        return (
          compareText(pa?.system ?? "", pb?.system ?? "") ||
          compareText(pa?.toolName ?? a.name, pb?.toolName ?? b.name)
        );
      });
      if (sorted.length === 0) {
        return `Error: 未找到匹配的 MCP 工具。可用服务器：${availableServers(folded)}。用 mcp_search({server:"..."}) 列出该服务器工具。`;
      }

      const lines: string[] = [
        `匹配 ${sorted.length} 个 MCP 工具（用 ${callToolName} 调用）：`,
      ];
      let used = lines[0]?.length ?? 0;
      let shown = 0;
      const remaining: string[] = [];
      for (const tool of sorted) {
        const parsed = parseExternalConnectorTool(tool);
        const description = tool.description.trim().slice(0, 300);
        const schema = JSON.stringify(schemaForTool(tool));
        const block = [
          `- ${tool.name}（${tool.ref}）: ${description}`,
          `  schema: ${schema}`,
        ].join("\n");
        const canInline =
          shown < MCP_SEARCH_MAX_RESULTS &&
          used + block.length <= MCP_SEARCH_MAX_CHARS;
        if (canInline) {
          lines.push(block);
          used += block.length + 1;
          shown += 1;
        } else {
          remaining.push(
            `- ${tool.name}（${parsed?.system ?? "external"}/${parsed?.toolName ?? tool.name}）`,
          );
        }
      }
      if (remaining.length > 0) {
        lines.push(
          `还有 ${remaining.length} 个匹配未展开 schema（用 names 精确查询或缩小 query）：`,
          ...remaining.slice(0, 20),
        );
      }
      if (missingNames.length > 0) {
        lines.push(`未找到这些名称：${missingNames.join(", ")}。`);
      }
      return lines.join("\n");
    },
  };
}

function createMcpCallTool(
  folded: readonly GrantedTool[],
  resolve: (name: string) => GrantedTool | undefined,
): GrantedTool {
  return {
    name: MCP_CALL_TOOL_NAME,
    ref: MCP_CALL_TOOL_REF,
    effect: "write",
    description:
      "调用已授权的 MCP 工具。name 可用完整名 mcp__server__tool、server/tool 或唯一短名；arguments 为参数对象。参数不符时会返回期望 schema 供一次修正。",
    parameters: z.object({
      name: z
        .string()
        .min(1)
        .describe("要调用的 MCP 工具名（完整名、server/tool 或唯一短名）。"),
      arguments: z
        .union([z.record(z.string(), z.unknown()), z.string()])
        .optional()
        .describe("传给该 MCP 工具的参数对象（或 JSON 字符串）。"),
    }),
    execute: async (args: unknown, ctx?: { signal?: AbortSignal }) => {
      const signal = ctx?.signal ?? currentToolAbort();
      if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
      const input = isRecord(args) ? args : {};
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name) return "Error: mcp_call 需要非空的 name。";
      const target = resolve(name);
      if (!target) {
        return `Error: 未找到 MCP 工具 "${name}"。可用服务器：${availableServers(folded)}。先用 mcp_search 查工具名与签名。`;
      }
      let rawArgs: unknown = input.arguments ?? input.args ?? {};
      if (typeof rawArgs === "string") {
        const text = rawArgs.trim();
        if (!text) rawArgs = {};
        else {
          try {
            rawArgs = JSON.parse(text);
          } catch {
            return `Error: arguments 不是合法 JSON。期望 schema：${JSON.stringify(schemaForTool(target))}`;
          }
        }
      }
      if (!isRecord(rawArgs)) {
        return `Error: arguments 必须是对象。期望 schema：${JSON.stringify(schemaForTool(target))}`;
      }
      const parsed = await target.parameters.safeParseAsync(rawArgs);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map(
            (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          )
          .join("; ");
        return `Error: 参数不符合 ${target.name} 的 schema：${issues}。期望 schema：${JSON.stringify(schemaForTool(target))}`;
      }
      return target.execute(parsed.data, ctx);
    },
  };
}

export function foldMcpToolsForModel(
  tools: readonly GrantedTool[],
): FoldedMcpTools {
  const folded = tools.filter(isFoldableMcpTool);
  const existingLazy = tools.filter(isCanonicalLazyTool);
  const base = tools.filter(
    (tool) => !isFoldableMcpTool(tool) && !isCanonicalLazyTool(tool),
  );
  const conflict = base.some(
    (tool) =>
      tool.name === MCP_SEARCH_TOOL_NAME || tool.name === MCP_CALL_TOOL_NAME,
  );
  if (folded.length === 0 || conflict) {
    if (folded.length === 0 && existingLazy.length > 0 && !conflict) {
      return {
        active: true,
        offered: [...tools],
        folded: [],
        catalog: "",
        searchTool: existingLazy.find(
          (tool) => tool.name === MCP_SEARCH_TOOL_NAME,
        ),
        callTool: existingLazy.find((tool) => tool.name === MCP_CALL_TOOL_NAME),
        foldedNames: new Set(),
        resolve: () => undefined,
      };
    }
    return {
      active: false,
      offered: [...tools],
      folded: [],
      catalog: "",
      foldedNames: new Set(),
      resolve: () => undefined,
    };
  }
  const resolve = (name: string) => resolveFoldedTool(folded, name);
  const searchTool = createMcpSearchTool(folded, MCP_CALL_TOOL_NAME);
  const callTool = createMcpCallTool(folded, resolve);
  return {
    active: true,
    offered: [...base, searchTool, callTool],
    folded,
    catalog: buildMcpCatalog(folded),
    searchTool,
    callTool,
    foldedNames: new Set(folded.map((tool) => tool.name)),
    resolve,
  };
}

type RepairToolCall = {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  input: string;
};

/**
 * AI SDK `experimental_repairToolCall` hook: a model that remembers a folded
 * `mcp__server__tool` name and calls it directly is transparently routed through
 * `mcp_call` with the same arguments.
 */
export function createMcpDirectCallRepair(folded: FoldedMcpTools) {
  return async ({
    toolCall,
    error,
  }: {
    toolCall: { toolCallId: string; toolName: string; input: string };
    error: unknown;
  }): Promise<RepairToolCall | null> => {
    if (!folded.active || !folded.callTool) return null;
    if (!NoSuchToolError.isInstance(error)) return null;
    const target = folded.resolve(toolCall.toolName);
    if (!target) return null;
    let parsedArgs: unknown;
    try {
      parsedArgs = toolCall.input ? JSON.parse(toolCall.input) : {};
    } catch {
      return null;
    }
    if (!isRecord(parsedArgs)) return null;
    return {
      type: "tool-call",
      toolCallId: toolCall.toolCallId,
      toolName: folded.callTool.name,
      input: JSON.stringify({
        name: toolCall.toolName,
        arguments: parsedArgs,
      }),
    };
  };
}

function lazyToolDefinition(tool: GrantedTool): {
  name: string;
  description: string;
  schema: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description,
    schema: schemaForTool(tool),
  };
}

/**
 * Transform a provider request body (OpenAI chat/completions or Anthropic messages)
 * so folded MCP schemas are not sent, while `mcp_search` / `mcp_call` are present.
 * Used by the DSH model proxy: the DSH host still registers every tool, so direct
 * `mcp__*` calls remain executable.
 */
export function createMcpLazyRequestTransform(folded: FoldedMcpTools) {
  return (body: Record<string, unknown>): Record<string, unknown> => {
    if (!folded.active || !folded.searchTool || !folded.callTool) return body;
    if (!Array.isArray(body.tools)) return body;
    const lazyNames = new Set([
      ...folded.foldedNames,
      folded.searchTool.name,
      folded.callTool.name,
    ]);
    const search = lazyToolDefinition(folded.searchTool);
    const call = lazyToolDefinition(folded.callTool);
    const first = body.tools[0];
    const openAiFormat =
      isRecord(first) &&
      (first.type === "function" || isRecord(first.function));
    const nextTools = body.tools.filter((entry) => {
      if (!isRecord(entry)) return true;
      const name = openAiFormat
        ? isRecord(entry.function) && typeof entry.function.name === "string"
          ? entry.function.name
          : ""
        : typeof entry.name === "string"
          ? entry.name
          : "";
      return !lazyNames.has(name);
    });
    if (openAiFormat) {
      nextTools.push(
        {
          type: "function",
          function: {
            name: search.name,
            description: search.description,
            parameters: search.schema,
          },
        },
        {
          type: "function",
          function: {
            name: call.name,
            description: call.description,
            parameters: call.schema,
          },
        },
      );
    } else {
      nextTools.push(
        {
          name: search.name,
          description: search.description,
          input_schema: search.schema,
        },
        {
          name: call.name,
          description: call.description,
          input_schema: call.schema,
        },
      );
    }
    return { ...body, tools: nextTools };
  };
}
