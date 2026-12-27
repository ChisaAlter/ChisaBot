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
import {
  QUERY_RESULT_DESCRIPTION,
  QUERY_RESULT_TOOL_NAME,
  queryHeldResult,
} from "./mcp-shape";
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

const MAX_SCHEMA_REF_DEPTH = 32;

const SINGLE_SUBSCHEMA_KEYS = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

const ARRAY_SUBSCHEMA_KEYS = new Set([
  "prefixItems",
  "allOf",
  "anyOf",
  "oneOf",
]);

const MAP_SUBSCHEMA_KEYS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
]);

const ANNOTATION_ONLY_KEYS = new Set([
  "title",
  "description",
  "default",
  "examples",
  "readOnly",
  "writeOnly",
  "deprecated",
  "$comment",
  "$id",
  "id",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodePointerSegment(raw: string): string {
  return raw.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveLocalSchemaRef(
  root: Record<string, unknown>,
  ref: string,
): { canonicalRef: string; target: unknown } | null {
  if (!ref.startsWith("#")) return null;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return null;
  }
  if (pointer === "") {
    return { canonicalRef: "#", target: root };
  }
  if (!pointer.startsWith("/")) return null;

  let current: unknown = root;
  const canonicalSegments: string[] = [];
  for (const rawPart of pointer.slice(1).split("/")) {
    const part = decodePointerSegment(rawPart);
    canonicalSegments.push(part.replace(/~/g, "~0").replace(/\//g, "~1"));
    if (isPlainRecord(current)) {
      if (!Object.hasOwn(current, part)) return null;
      current = current[part];
    } else if (Array.isArray(current) && /^\d+$/.test(part)) {
      const idx = Number(part);
      if (idx < 0 || idx >= current.length) return null;
      current = current[idx];
    } else {
      return null;
    }
  }
  return {
    canonicalRef: `#/${canonicalSegments.join("/")}`,
    target: current,
  };
}

function isNullBranch(branch: unknown): boolean {
  if (!isPlainRecord(branch)) return false;
  const keys = Object.keys(branch).filter((k) => !ANNOTATION_ONLY_KEYS.has(k));
  if (keys.length !== 1) return false;
  if (branch.type === "null") return true;
  if (
    Array.isArray(branch.type) &&
    branch.type.length === 1 &&
    branch.type[0] === "null"
  ) {
    return true;
  }
  if (branch.const === null) return true;
  if (
    Array.isArray(branch.enum) &&
    branch.enum.length === 1 &&
    branch.enum[0] === null
  ) {
    return true;
  }
  return false;
}

function isUnconstrainedSchema(node: Record<string, unknown>): boolean {
  return Object.keys(node).every((k) => ANNOTATION_ONLY_KEYS.has(k));
}

function makeSchemaNullable(
  node: Record<string, unknown>,
): Record<string, unknown> {
  if (isUnconstrainedSchema(node)) return node;
  if (node.type === "null" || node.const === null) return node;

  if (Array.isArray(node.enum)) {
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "nullable") continue;
      next[k] = v;
    }
    next.enum = node.enum.includes(null)
      ? [...node.enum]
      : [...node.enum, null];
    return next;
  }

  if (node.const !== undefined) {
    const inner: Record<string, unknown> = {};
    const outer: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "nullable") continue;
      if (ANNOTATION_ONLY_KEYS.has(k)) outer[k] = v;
      else inner[k] = v;
    }
    return { ...outer, anyOf: [inner, { type: "null" }] };
  }

  const hasComposition =
    node.anyOf !== undefined ||
    node.oneOf !== undefined ||
    node.allOf !== undefined ||
    node.not !== undefined;

  if (!hasComposition) {
    if (typeof node.type === "string") {
      return { ...node, type: [node.type, "null"] };
    }
    if (Array.isArray(node.type)) {
      const types = node.type.filter((t): t is string => typeof t === "string");
      return {
        ...node,
        type: types.includes("null") ? types : [...types, "null"],
      };
    }
    if (
      isPlainRecord(node.properties) ||
      Array.isArray(node.required) ||
      node.additionalProperties !== undefined
    ) {
      return { ...node, type: ["object", "null"] };
    }
    if (node.items !== undefined || Array.isArray(node.prefixItems)) {
      return { ...node, type: ["array", "null"] };
    }
  }

  if (
    Array.isArray(node.anyOf) &&
    node.type === undefined &&
    node.oneOf === undefined &&
    node.allOf === undefined
  ) {
    if (node.anyOf.some(isNullBranch)) return node;
    return { ...node, anyOf: [...node.anyOf, { type: "null" }] };
  }

  const inner: Record<string, unknown> = {};
  const outer: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "nullable") continue;
    if (ANNOTATION_ONLY_KEYS.has(k)) outer[k] = v;
    else inner[k] = v;
  }
  return { ...outer, anyOf: [inner, { type: "null" }] };
}

function normalizeNullableAndImplicitType(
  raw: Record<string, unknown>,
  isRoot: boolean,
): Record<string, unknown> {
  let node: Record<string, unknown> = { ...raw };
  let wantsNull = node.nullable === true;
  if ("nullable" in node) {
    delete node.nullable;
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    const rawOptions = node[key];
    if (!Array.isArray(rawOptions)) continue;
    const sawNull = rawOptions.some(isNullBranch);
    if (!sawNull) continue;
    const nonNull = rawOptions.filter((opt) => !isNullBranch(opt));
    const otherUnionKey = key === "anyOf" ? "oneOf" : "anyOf";

    if (nonNull.length === 0) {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k !== key) rest[k] = v;
      }
      node = { ...rest, type: "null" };
      wantsNull = false;
      break;
    }

    if (
      nonNull.length === 1 &&
      isPlainRecord(nonNull[0]) &&
      node[otherUnionKey] === undefined
    ) {
      const branch = nonNull[0];
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === key) continue;
        if (k === "type" && (v === branch.type || branch.type !== undefined)) {
          continue;
        }
        rest[k] = v;
      }
      node = { ...branch, ...rest };
      wantsNull = true;
      break;
    }

    if (key === "oneOf" && node.anyOf === undefined) {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k !== "oneOf") rest[k] = v;
      }
      node = { ...rest, anyOf: [...nonNull, { type: "null" }] };
      wantsNull = false;
      break;
    }
  }

  if (
    Array.isArray(node.type) &&
    node.type.includes("null") &&
    Array.isArray(node.enum)
  ) {
    node = makeSchemaNullable(node);
    wantsNull = false;
  }

  const hasComposition =
    node.anyOf !== undefined ||
    node.oneOf !== undefined ||
    node.allOf !== undefined ||
    node.not !== undefined;

  if (
    node.type === undefined &&
    node.enum === undefined &&
    node.const === undefined &&
    !hasComposition
  ) {
    if (
      isPlainRecord(node.properties) ||
      Array.isArray(node.required) ||
      node.additionalProperties !== undefined
    ) {
      node = { ...node, type: "object" };
    } else if (node.items !== undefined || Array.isArray(node.prefixItems)) {
      node = { ...node, type: "array" };
    } else if (isRoot) {
      node = { ...node, type: "object", properties: {} };
    }
  }

  if (node.type === "object" && node.properties === undefined && isRoot) {
    node = { ...node, properties: {} };
  }

  if (wantsNull) {
    node = makeSchemaNullable(node);
  }

  return node;
}

/**
 * Normalize an external MCP tool JSON Schema before handing it to `z.fromJSONSchema`:
 * - Resolves and inlines local JSON Pointer `$ref` targets (`#/$defs/...`, `#/definitions/...`, nested paths),
 *   degrading self-referential cycles or unresolved refs to `{}` so the tool's parameter table never blows the
 *   stack or silently falls back to an empty catch-all object.
 * - Flattens/normalizes `anyOf` / `oneOf` nullable unions and OpenAPI `nullable: true` into Zod v4 compatible forms.
 * - Fills in a missing root `type: "object"` when omitted by an MCP server.
 */
export function normalizeMcpJsonSchema(
  schema: unknown,
): Record<string, unknown> {
  if (!isPlainRecord(schema)) {
    return { type: "object", properties: {} };
  }
  const root = schema;

  function transformValue(
    value: unknown,
    activeRefs: ReadonlySet<string>,
    depth: number,
    isRoot: boolean,
  ): unknown {
    if (typeof value === "boolean") return value;
    if (!isPlainRecord(value)) return value;

    let current: Record<string, unknown> = value;
    let nextActive = activeRefs;
    let nextDepth = depth;

    if (typeof current.$ref === "string") {
      if (depth >= MAX_SCHEMA_REF_DEPTH) return {};
      const resolved = resolveLocalSchemaRef(root, current.$ref);
      if (!resolved || activeRefs.has(resolved.canonicalRef)) {
        const siblings: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(current)) {
          if (k === "$ref" || k === "$defs" || k === "definitions") continue;
          siblings[k] = v;
        }
        // Circular `$ref`: degrade this sub-property cleanly to `{}` so outer fields stay validated.
        if (!resolved && !isUnconstrainedSchema(siblings)) {
          current = siblings;
        } else {
          return isRoot ? { type: "object", properties: {} } : {};
        }
      } else {
        const branchRefs = new Set(activeRefs);
        branchRefs.add(resolved.canonicalRef);
        nextActive = branchRefs;
        nextDepth = depth + 1;
        if (typeof resolved.target === "boolean") {
          return resolved.target ? {} : { not: {} };
        }
        if (!isPlainRecord(resolved.target)) {
          return isRoot ? { type: "object", properties: {} } : {};
        }
        const expandedTarget = transformValue(
          resolved.target,
          nextActive,
          nextDepth,
          false,
        );
        if (!isPlainRecord(expandedTarget)) {
          return isRoot ? { type: "object", properties: {} } : {};
        }
        if (
          Object.keys(expandedTarget).length === 0 &&
          typeof resolved.target.$ref === "string"
        ) {
          return isRoot ? { type: "object", properties: {} } : {};
        }
        const siblings: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(current)) {
          if (k === "$ref" || k === "$defs" || k === "definitions") continue;
          siblings[k] = v;
        }
        if (Object.keys(siblings).length === 0) {
          return isRoot
            ? normalizeNullableAndImplicitType(expandedTarget, true)
            : expandedTarget;
        }
        current = { ...expandedTarget, ...siblings };
      }
    }

    const out: Record<string, unknown> = {};
    for (const [key, rawChild] of Object.entries(current)) {
      if (key === "$defs" || key === "definitions") continue;
      if (SINGLE_SUBSCHEMA_KEYS.has(key)) {
        if (Array.isArray(rawChild)) {
          out[key] = rawChild.map((item) =>
            transformValue(item, nextActive, nextDepth, false),
          );
        } else if (isPlainRecord(rawChild) || typeof rawChild === "boolean") {
          out[key] = transformValue(rawChild, nextActive, nextDepth, false);
        } else {
          out[key] = rawChild;
        }
      } else if (ARRAY_SUBSCHEMA_KEYS.has(key) && Array.isArray(rawChild)) {
        out[key] = rawChild.map((item) =>
          transformValue(item, nextActive, nextDepth, false),
        );
      } else if (MAP_SUBSCHEMA_KEYS.has(key) && isPlainRecord(rawChild)) {
        const mapped: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(rawChild)) {
          mapped[propName] =
            isPlainRecord(propSchema) || typeof propSchema === "boolean"
              ? transformValue(propSchema, nextActive, nextDepth, false)
              : propSchema;
        }
        out[key] = mapped;
      } else {
        out[key] = rawChild;
      }
    }

    return normalizeNullableAndImplicitType(out, isRoot);
  }

  const normalized = transformValue(root, new Set(["#"]), 0, true);
  return isPlainRecord(normalized)
    ? normalized
    : { type: "object", properties: {} };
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
    const normalized = normalizeMcpJsonSchema(inputSchema);
    const converted = z.fromJSONSchema(normalized as never);
    if (converted instanceof z.ZodObject) return converted;
  } catch {
    /* ignore: unsupported JSON schema falls back to permissive object */
  }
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

export function parseExternalConnectorTool(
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
  options: {
    /** MCP 工具 schema 已按需折叠：目录按服务器排序、每服务器最多列 12 个并提示 mcp_search/mcp_call。 */
    mcpLazy?: boolean;
    maxToolsPerServer?: number;
  } = {},
): string {
  const mcpLazy = options.mcpLazy === true;
  const maxToolsPerServer = Math.max(
    1,
    Math.floor(options.maxToolsPerServer ?? 12),
  );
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

  const entries = [...bySystem.entries()];
  if (mcpLazy) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const catalogLines = entries.map(([system, rawNames]) => {
    const names = mcpLazy ? [...rawNames].sort() : rawNames;
    if (!mcpLazy || names.length <= maxToolsPerServer) {
      return `- ${system}: ${names.join(", ")}`;
    }
    const shown = names.slice(0, maxToolsPerServer).join(", ");
    return `- ${system}: ${shown} (+${names.length - maxToolsPerServer} more)`;
  });

  return [
    ...(externalTools.length > 0
      ? [
          "以下外部系统已通过用户授权连接，可直接调用对应连接器工具（以提问用户身份访问其自身权限）：",
          ...catalogLines,
          ...(mcpLazy
            ? [
                "已按需折叠 MCP 工具 schema：用 mcp_search 按服务器/关键词/精确名称查签名，用 mcp_call 调用；也可直接调用已记住的 mcp__<server>__<tool> 名称。",
              ]
            : []),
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
          if (isDeploymentFault(error))
            return `That tool could not be called (connector \`${serverId}\`).`;
          /*
           * 点名连接器（OpenBot #33550 同族）：模型在一轮里可能调多个服务器的工具，
           * 一句「That tool could not be called」不说清是谁失败，模型会把账记到错误的服务器上
           * 或干脆重试同一个。serverId 本身就是人类可读的 slug（目录键或管理员命名），
           * 不涉及任何机密。
           * 超时或网络中断时给出明确「不要自动重试，请先核查外部状态」警示，避免重复副作用。
           */
          return `That tool could not be called (connector \`${serverId}\`): ${formatMcpCallFailure(error)}`;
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
        const serverId =
          typeof obj.serverId === "string" ? obj.serverId.trim() : "";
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

  if (tools.length > 0 || remoteMcpServers.length > 0) {
    const taken = new Set(tools.map((tool) => tool.name));
    let queryToolName = QUERY_RESULT_TOOL_NAME;
    if (taken.has(queryToolName)) {
      queryToolName = "chisabot_query_result";
      for (let suffix = 2; taken.has(queryToolName); suffix += 1)
        queryToolName = `chisabot_query_result_${suffix}`;
    }
    tools.push({
      name: queryToolName,
      ref: "plugins/query_result",
      effect: "read",
      initiator,
      description:
        queryToolName === QUERY_RESULT_TOOL_NAME
          ? QUERY_RESULT_DESCRIPTION
          : `${QUERY_RESULT_DESCRIPTION} (This deployment exposes it as ${queryToolName} because another tool is already named ${QUERY_RESULT_TOOL_NAME}.)`,
      parameters: z.object({
        result: z
          .string()
          .min(1)
          .describe("大结果句柄，例如 r3（来自被整形的 MCP 工具结果）。"),
        query: z
          .string()
          .min(1)
          .describe("JMESPath 查询表达式，例如 items[0:5].name。"),
      }),
      execute: async (args: unknown, ctx?: ToolExecuteContext) => {
        const signal = ctx?.signal ?? currentToolAbort();
        if (signal?.aborted) return `${REFUSAL_MARKER} ${TOOL_STOPPED_ZH}`;
        const obj =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
        const handle = typeof obj.result === "string" ? obj.result.trim() : "";
        const query = typeof obj.query === "string" ? obj.query.trim() : "";
        if (!handle || !query) {
          return `${REFUSAL_MARKER} query_result 需要非空的 result 和 query。`;
        }
        const answer = queryHeldResult({ botId, actorId }, handle, query);
        if (!answer.ok) return `${REFUSAL_MARKER} ${answer.error}`;
        return vendorAnswer({ text: answer.text, isError: false });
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
