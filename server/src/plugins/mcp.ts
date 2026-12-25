import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpTransportMode } from "../../../shared/app-packages";
import {
  BlockedUrlError,
  resolvePublic,
} from "../../../shared/net/guarded-fetch";
import {
  checkPublicUrl,
  isBlockedAddressAllowPrivate,
} from "../../../shared/net/ssrf";
import { cutAtCodeUnits } from "../channels/text";
import type { ToolImagePart } from "../conversations/tool-images";
import {
  createMcpClientTransport,
  extractValidatedMcpImages,
  formatMcpCallFailure,
  isMcpTimeoutOrNetworkError,
  listAllClientTools,
  MAX_MCP_IMAGES_PER_RESULT,
  shouldFallbackToSse,
  validateMcpImageBlock,
} from "./mcp-enhancements";
import { DEFAULT_RESULT_BUDGET, shapeMcpResult } from "./mcp-shape";
import { normalizeToolResultText } from "./tool-result-normalize";

/**
 * The only place in this deployment that speaks MCP to somebody else's server.
 *
 * One door. Every call out is a credential leaving the building and a result coming back
 * that a model will read, so both directions want a single place to be careful in. A second client
 * somewhere else would be a second place to forget the timeout, the credential handling or the size
 * cap, and nothing about the second one would look wrong in review.
 *
 * No connection is kept. A client is built, used and closed for every listing and every call.
 * Streamable HTTP makes that cheap, and a pooled session would mean one Bot's request could arrive
 * on a session another Bot's credential opened, which is a whole class of bug we simply decline to
 * have.
 */

/** How long a server gets before we give up on it, for a listing and for a call. */
const LIST_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;

/**
 * The most result text a call may return.
 *
 * A tool result goes straight into a model's context, so an unbounded one is somebody else's server
 * deciding how much of our context window to spend, and a truncation the model can see is far better
 * than a run that fails or a bill nobody expected. Truncated visibly, never silently.
 */
export const MAX_RESULT_CHARS = 20_000;

/**
 * What a vendor said, as the string a model will read.
 *
 * Its own function, and exported, because this is a decision rather than plumbing: it settles what a
 * model is told when a vendor answers with nothing, with something enormous, or with a part we
 * cannot render. Keeping it out of {@link callTool} means it can be asserted without a server to
 * talk to.
 *
 * The empty case is the one that earns the separation. A tool that matched nothing used to produce
 * an empty string, and an empty string is the worst thing to put in front of a model: it reads as
 * "the tool had nothing to say" rather than "there is nothing there", and the model closes the gap
 * from memory. For a knowledge connector that is precisely the failure the whole slice exists to
 * prevent — an answer with nothing behind it. So nothing is stated, in words.
 */
/**
 * How much of a resource link's title, name or description a model is shown.
 *
 * Long enough for a heading and a sentence, short enough that a link's own metadata cannot spend
 * the result cap its pointer has to fit in.
 */
const LINK_FIELD_CHARS = 400;

/**
 * A resource_link as the lines a model reads: the pointer first, then bounded metadata.
 *
 * The URI is the link's identity; the title or name and the description are metadata. The URI
 * therefore leads, whole, and the other two are cut, so that a server's long name cannot push its
 * own pointer past {@link MAX_RESULT_CHARS} below and leave the model holding a link with nowhere
 * to go. Truncation may lose what a resource was called, never where it is. Each line is labelled,
 * so the fields are told apart by name rather than by position.
 *
 * The spec's `title` is the name meant for people, `name` the one meant for programs; the title is
 * shown when a server gives one. Null when the link names nothing, so the caller names its type.
 */
function resourceLinkText(item: {
  uri?: unknown;
  name?: unknown;
  title?: unknown;
  description?: unknown;
}): string | null {
  const field = (value: unknown) =>
    typeof value === "string" && value.trim() !== "" ? value : null;
  const bounded = (value: string) =>
    value.length > LINK_FIELD_CHARS
      ? `${value.slice(0, LINK_FIELD_CHARS)}…`
      : value;
  const lines: string[] = [];
  const uri = field(item.uri);
  if (uri !== null) lines.push(`uri: ${uri}`);
  const title = field(item.title);
  const name = field(item.name);
  if (title !== null) lines.push(`title: ${bounded(title)}`);
  else if (name !== null) lines.push(`name: ${bounded(name)}`);
  const description = field(item.description);
  if (description !== null) {
    lines.push(`description: ${bounded(description)}`);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

export function resultText(
  content: unknown,
  structuredContent?: unknown,
  maxChars = MAX_RESULT_CHARS,
): {
  text: string;
  truncated: boolean;
} {
  const parts = Array.isArray(content) ? content : [];
  let joined = parts
    .map((part) => {
      if (!part || typeof part !== "object") return "[unknown]";
      const item = part as {
        type?: string;
        text?: string;
        uri?: unknown;
        name?: unknown;
        title?: unknown;
        description?: unknown;
        resource?: { text?: unknown } | null;
      };
      if (item.type === "text" && typeof item.text === "string") {
        return item.text;
      }
      // An embedded resource with text in it is text, and often the answer itself: GitHub's MCP
      // server returns a file it read as one, beside a line saying the download worked. A resource
      // carrying bytes (`blob`) has no text to read and is named below like any other part.
      if (item.type === "resource" && typeof item.resource?.text === "string") {
        return item.resource.text;
      }
      // A resource_link is a pointer, not the file: a URI, a name, sometimes a title, and often a
      // sentence of what it is. Named as "[resource_link]", the model was told a link arrived and
      // never shown where it went, so a search that answered with pages produced no page it could
      // open.
      if (item.type === "resource_link") {
        const shown = resourceLinkText(item);
        if (shown !== null) return shown;
      }
      // A non-text part is named rather than dropped. A model told "[image]" can say the tool
      // returned an image; a model handed nothing concludes the tool returned nothing.
      return `[${item.type ?? "unknown"}]`;
    })
    .join("\n");

  // Trimmed only to decide emptiness, never to alter a result that has something in it. A vendor
  // that sent one newline has said nothing, and which shape of nothing arrived should not change
  // what the model is told.
  if (joined.trim() === "") {
    /*
     * MCP tools with an output schema often put the answer in `structuredContent` and leave
     * `content` empty. Treating that as "nothing was found" is the same lie an empty string was:
     * the tool answered, and the model fills the gap from memory. Read only when `content` had
     * nothing; a text part already present is the representation the server chose to show.
     */
    const structured =
      structuredContent !== null &&
      structuredContent !== undefined &&
      typeof structuredContent === "object"
        ? JSON.stringify(structuredContent)
        : "";
    if (structured === "") {
      return {
        text: "The tool returned no content. Nothing was found, so there is nothing here to answer from.",
        truncated: false,
      };
    }
    joined = structured;
  }

  if (joined.length <= maxChars) {
    return { text: joined, truncated: false };
  }
  return {
    text: `${cutAtCodeUnits(joined, maxChars)}\n\n[truncated: the tool returned ${joined.length} characters]`,
    truncated: true,
  };
}

export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

/**
 * A tool as a transport listed it, including anything that transport happens to know about it.
 *
 * Three optional fields rather than a separate type per transport, so `refreshTools` reads
 * `tool.effect` with no cast and no `"effect" in tool` sniffing. Optional because a transport may
 * know none of it for a given tool, and a field always left undefined would be an invitation to
 * read it as meaning something.
 *
 * AN MCP SERVER CAN PUBLISH AN EFFECT, and this docblock used to say it could not. That sentence
 * was not a stale comment, it was load bearing: the argument that surfacing a recorded effect could
 * not disturb any existing curated read rested on MCP listings never carrying one, which was true
 * only because {@link listTools} was discarding `annotations`. The specification defines
 * `annotations.destructiveHint`, servers publish it, and a tool a vendor declared destructive was
 * classifying as a read for any curated entry whose hand-written `writeTools` happened to omit the
 * name. Version is the field MCP genuinely has no concept of; effect and destructive are not.
 *
 * `McpTool` stays exactly what a `tools/list` answer contains, because that is what it is for.
 */
export type ListedTool = McpTool & {
  /** What the vendor said this action does, when it said anything. */
  effect?: "read" | "write";
  /** Whether the vendor marked it as destroying something. */
  destructive?: boolean;
  /** The vendor's version string, when calling the action requires one. */
  version?: string;
};

export class McpServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServerError";
  }
}

type Connection = {
  url: string;
  /** The bearer token for this server, already decrypted. Absent for a server that needs none. */
  token?: string;
  /**
   * Where the token is presented, copied from the reviewed catalogue entry by the store.
   *
   * `keyParam` appends `?name=<token>` to the dialled URL; `keyHeader` sends it as a named
   * header; both absent means the Authorization header as before. A caller never supplies
   * these — they are how vendors whose credential travels in the query string keep the
   * secret out of the stored URL. Both are ignored when `token` is absent.
   */
  keyParam?: string;
  keyHeader?: string;
  /** 传输协议：默认 Streamable HTTP，支持 SSE（仍走 DNS 钉死 + 同源边界 + 禁重定向）。 */
  transport?: McpTransportMode;
  /** 解密后的自定义加密 Header 或自定义 OAuth2 认证头。 */
  extraHeaders?: Record<string, string>;
  /**
   * Test harness only (MCPMock on 127.0.0.1). Production call sites never set this — CR-P2-08
   * still resolves and refuses private / metadata addresses for every real vendor URL.
   */
  allowPrivateHost?: boolean;
  /** 调用归属（由 store 传入），用于把大结果句柄限定到该 Bot/用户。 */
  botId?: string;
  actorId?: string;
  scopeActorId?: string;
};

/**
 * The URL and headers one dial is made with, by the connection's reviewed credential placement.
 *
 * Its own exported function because it is a decision rather than plumbing: this is the one place
 * a vault-held key may be interpolated into a URL, and the string it lands in exists only for this
 * call's lifetime — the stored `mcp_servers.url` and the audit row keep carrying the bare address.
 * Asserted as `{url, headers}` so a regression is caught without a server to talk to.
 */
export function dialAddress(connection: Connection): {
  url: URL;
  headers?: Record<string, string>;
} {
  const target = new URL(connection.url);
  const baseHeaders: Record<string, string> = {};
  const setHeaderCaseInsensitive = (name: string, value: string) => {
    const lower = name.toLowerCase();
    for (const existingKey of Object.keys(baseHeaders)) {
      if (existingKey.toLowerCase() === lower) {
        delete baseHeaders[existingKey];
      }
    }
    baseHeaders[name] = value;
  };
  if (connection.extraHeaders) {
    for (const [k, v] of Object.entries(connection.extraHeaders)) {
      setHeaderCaseInsensitive(k, v);
    }
  }
  if (connection.token) {
    if (connection.keyParam) {
      target.searchParams.set(connection.keyParam, connection.token);
    } else if (connection.keyHeader) {
      setHeaderCaseInsensitive(connection.keyHeader, connection.token);
    } else {
      setHeaderCaseInsensitive(
        "Authorization",
        authorizationHeader(connection.token),
      );
    }
  }
  return Object.keys(baseHeaders).length > 0
    ? { url: target, headers: baseHeaders }
    : { url: target };
}

/**
 * The vendor's own sentence out of a failure, when there is one worth reading.
 *
 * The transport puts the response body in the message, after a fixed prefix. Two shapes turn up: a
 * plain error object, and — from Google's Workspace servers — a JSON-RPC result whose `content` holds
 * the explanation as text under `isError`. Both are worth surfacing; the tool list, which arrives in
 * the same position under a 403, is not.
 */
function reasonFrom(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const body = message.slice(message.indexOf("{"));
  if (!body.startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }

  const asRecord = (value: unknown) =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};

  // `{"error": {"message": "..."}}` — how Google's REST APIs refuse.
  const restMessage = asRecord(asRecord(parsed).error).message;
  if (typeof restMessage === "string" && restMessage) {
    return trimmed(restMessage);
  }

  // `{"result": {"content": [{"text": "..."}], "isError": true}}` — how its MCP servers refuse.
  const result = asRecord(asRecord(parsed).result);
  if (result.isError === true && Array.isArray(result.content)) {
    const text = result.content
      .map((part) => asRecord(part).text)
      .find((value): value is string => typeof value === "string" && !!value);
    if (text) return trimmed(text);
  }

  return null;
}

/** Long enough for a sentence and a URL, short enough not to be the wall of JSON this replaced. */
const trimmed = (value: string) =>
  value.length > 400 ? `${value.slice(0, 400)}…` : value;

/**
 * A vendor's failure, as one sentence an operator can act on.
 *
 * WHAT THIS REPLACES. The transport throws `Error POSTing to endpoint: <the whole response body>`,
 * and the status lives on the error object rather than in the message — so rewrapping by `.message`
 * alone threw away the only part that says what went wrong and kept the part that does not.
 *
 * Google's Workspace MCP servers make that worse than it sounds. Asked for a tool list with a token
 * they will not accept, they answer **401, or 403, with a complete and valid tool list in the body** —
 * verified against the live endpoint. So the message was a wall of successful-looking JSON attached
 * to a failure, which reads as a parsing bug here rather than as a refusal there.
 *
 * The status leads, and the well-known ones are named. A 403 also keeps the vendor's own sentence
 * where there is one, because that is where Google says which API is not enabled — and each Workspace
 * product is two APIs, so nothing else can tell "I enabled it" from "it is enabled".
 */
function vendorFailure(error: unknown): string {
  const status =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;

  if (status === 401) {
    return "The vendor rejected this credential (401). For a connector reached as the person asking, reconnecting the account is the usual fix; if it persists, the scopes it was granted may not cover this server.";
  }
  if (status === 403) {
    /*
     * A 403 keeps its reason, unlike a 401.
     *
     * This cost a diagnosis. Google refuses a Workspace MCP server with 403 when the API behind it is
     * not enabled for the project — and the sentence saying so, with the console URL to fix it, is in
     * the response body. Dropping the body left "the account may lack access, or the API may not be
     * enabled", which is a guess between two very different problems when the vendor had already
     * answered the question.
     *
     * Worse, each Workspace product is TWO APIs: enabling `drive.googleapis.com` does not enable
     * `drivemcp.googleapis.com`, so "I enabled it" and "it is enabled" are not the same claim and
     * only the body can tell them apart.
     *
     * Trimmed, because the body may instead be the tool list — the same server answers `tools/list`
     * with a full, valid list under a 403 — and a wall of JSON is what made the original error
     * unreadable.
     */
    const detail = reasonFrom(error);
    return detail
      ? `The vendor accepted the credential and refused the request (403). It said: ${detail}`
      : "The vendor accepted the credential and refused the request (403). The account may lack access, or the API may not be enabled for this project.";
  }
  if (typeof status === "number") {
    return `The vendor answered ${status}.`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Authorization header a stored token becomes.
 *
 * Bearer by default, which is what an MCP server's own token usually is. A token that already
 * names its scheme is sent as written, because some vendors forward the header straight to an API
 * that only speaks Basic: DataForSEO's hosted server answers the handshake and the tool listing to
 * anything, then returns 401 on every real call made with Bearer, so a deployment that could only
 * say Bearer looked connected and never worked. The scheme travels with the credential rather than
 * as a setting on the server row, so rotating a token can change how it is presented and nothing
 * else has to know.
 */
export function authorizationHeader(token: string): string {
  const trimmed = token.trim();
  return /^(basic|bearer)\s+\S/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

/**
 * Build, use and close a client.
 *
 * The `finally` closes the transport whatever happened, because a thrown error is the case where a
 * leaked connection is most likely and least noticed.
 */
/**
 * True when a throw means the caller cancelled (Stop / AbortSignal), not a vendor failure.
 * Exported so granted-tool wrappers can answer TOOL_STOPPED rather than "vendor broke".
 */
export function isMcpAbortError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = String((error as { name?: unknown }).name ?? "");
    if (name === "AbortError" || name === "TimeoutError")
      return name === "AbortError";
  }
  const message = error instanceof Error ? error.message : String(error);
  return /abort(ed)?|The operation was aborted|user has aborted/i.test(message);
}

/** Stream the SDK's HTTP/SSE requests over the address that passed the public-IP check. */
export function pinnedMcpFetch(
  target: URL,
  pinned: { address: string; family: number },
  options?: { allowSameOriginPath?: boolean },
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const allowSameOriginPath = options?.allowSameOriginPath === true;
  return async (input, init = {}) => {
    const url = new URL(input);
    // Streamable HTTP 锁定精确端点；SSE 传输允许服务端下发同源 session 消息路径，但严禁跨域。
    if (allowSameOriginPath) {
      if (url.origin !== target.origin) {
        throw new McpServerError(
          "The MCP SSE endpoint attempted a cross-origin request.",
        );
      }
    } else if (url.href !== target.href) {
      throw new McpServerError("The MCP endpoint changed during the request.");
    }
    if (init.body != null && typeof init.body !== "string")
      throw new McpServerError("The MCP request body must be JSON text.");
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("host", url.host);
    // Node's HTTP client streams compressed bytes unchanged; request the SSE/JSON body as-is.
    headers.set("accept-encoding", "identity");
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return new Promise<Response>((resolve, reject) => {
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        {
          protocol: url.protocol,
          hostname,
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          method: init.method ?? "GET",
          headers: Object.fromEntries(headers),
          // A pooled socket could have been opened before this DNS verdict.
          agent: false,
          servername: isIP(hostname) ? undefined : hostname,
          lookup: ((
            _host: string,
            opts: { all?: boolean },
            cb: (...args: unknown[]) => void,
          ) => {
            if (opts?.all) cb(null, [pinned]);
            else cb(null, pinned.address, pinned.family);
          }) as never,
          signal: init.signal ?? undefined,
        },
        (res) => {
          const status = res.statusCode ?? 500;
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) {
              for (const part of value) responseHeaders.append(name, part);
            } else if (value !== undefined) responseHeaders.set(name, value);
          }
          if (status >= 300 && status < 400) {
            res.destroy();
            reject(
              new McpServerError(
                "The MCP endpoint redirected the request. Configure its final address instead.",
              ),
            );
            return;
          }
          const empty =
            init.method === "HEAD" ||
            status === 204 ||
            status === 205 ||
            status === 304;
          if (empty) res.resume();
          resolve(
            new Response(
              empty
                ? null
                : (Readable.toWeb(
                    res,
                  ) as unknown as ReadableStream<Uint8Array>),
              {
                status,
                headers: responseHeaders,
              },
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(init.body ?? undefined);
    });
  };
}

async function withClient<T>(
  connection: Connection,
  use: (
    client: Client,
    resolvedTransport: "streamable-http" | "sse",
  ) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    const err = new Error("The MCP call was aborted.");
    err.name = "AbortError";
    throw err;
  }
  // CR-P2-08：名字形状检查不够；连接前解析并拒绝内网 / 元数据地址。
  // Placement is applied first: the credential lands in the query string only for a reviewed
  // entry that names the parameter, and the host check reads the host, which is unaffected.
  const { url: target, headers } = dialAddress(connection);
  const verdict = checkPublicUrl(target.href, {
    allowPrivate: connection.allowPrivateHost,
  });
  if (!verdict.ok) throw new McpServerError(verdict.reason);
  let pinned: Awaited<ReturnType<typeof resolvePublic>>;
  try {
    pinned = await resolvePublic(
      target.hostname,
      connection.allowPrivateHost
        ? { isBlocked: isBlockedAddressAllowPrivate }
        : {},
    );
  } catch (error) {
    if (error instanceof BlockedUrlError) {
      throw new McpServerError(
        error.message ||
          "That MCP address is not reachable from outside this network.",
      );
    }
    throw new McpServerError(
      error instanceof Error
        ? error.message
        : "That MCP address could not be resolved.",
    );
  }
  const active: {
    client: Client | null;
    transport: ReturnType<typeof createMcpClientTransport> | null;
  } = { client: null, transport: null };

  const connectWithMode = async (mode: "streamable-http" | "sse") => {
    const transport = createMcpClientTransport({
      target,
      pinned,
      transport: mode,
      headers,
      makePinnedFetch: pinnedMcpFetch,
    });
    const client = new Client({ name: "chisabot", version: "1.0.0" });
    active.transport = transport;
    active.client = client;
    // SDK RequestOptions.signal cancels connect / in-flight JSON-RPC (FIX-04 residual).
    await client.connect(transport, signal ? { signal } : undefined);
    return client;
  };

  try {
    let client: Client;
    let resolvedTransport: "streamable-http" | "sse";
    if (connection.transport === "auto") {
      try {
        client = await connectWithMode("streamable-http");
        resolvedTransport = "streamable-http";
      } catch (connectError) {
        if (
          isMcpAbortError(connectError) ||
          signal?.aborted ||
          !shouldFallbackToSse(connectError)
        ) {
          throw connectError;
        }
        await active.client?.close().catch(() => {});
        await active.transport?.close().catch(() => {});
        active.client = null;
        active.transport = null;
        if (signal?.aborted) {
          throw connectError;
        }
        // 复用同一个已校验的 pinned 公网 IP 钉死连接降级为 SSE，绝不绕过 pinnedMcpFetch。
        client = await connectWithMode("sse");
        resolvedTransport = "sse";
      }
    } else {
      resolvedTransport =
        connection.transport === "sse" ? "sse" : "streamable-http";
      client = await connectWithMode(resolvedTransport);
    }
    return await use(client, resolvedTransport);
  } catch (error) {
    // Abort must stay AbortError so callers can distinguish Stop from vendor failure.
    if (isMcpAbortError(error) || signal?.aborted) {
      const err = new Error("The MCP call was aborted.");
      err.name = "AbortError";
      throw err;
    }
    if (isMcpTimeoutOrNetworkError(error)) {
      throw new McpServerError(formatMcpCallFailure(error));
    }
    // Rewrapped so a caller never has to care whether the failure came from the transport, the
    // handshake or the call, and so the message that reaches an audit row and an admin page is one
    // sentence rather than a stack.
    throw new McpServerError(vendorFailure(error));
  } finally {
    await active.client?.close().catch(() => {
      // A server that will not say goodbye is not a failure of the work that just succeeded.
    });
    await active.transport?.close().catch(() => {});
  }
}

/**
 * A remote server will not list its tools to nobody, so a credential is required to ask.
 *
 * Declared rather than assumed, because the other transport in this deployment answers differently
 * and the difference is the whole shape of an administrator's setup flow. See {@link ./transport}.
 */
export const listNeedsCredential = true;

export type ProbeToolsResult = {
  tools: ListedTool[];
  transport: "streamable-http" | "sse";
};

/** 探测远端 MCP 工具列表并返回实际协商成功的传输协议（复用完整 SSRF 钉死与禁用重定向链）。 */
export async function probeTools(
  connection: Connection,
  signal?: AbortSignal,
): Promise<ProbeToolsResult> {
  return withClient(
    connection,
    async (client, resolvedTransport) => ({
      tools: await listAllClientTools(client, {
        timeout: LIST_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      }),
      transport: resolvedTransport,
    }),
    signal,
  );
}

/** What this server says it offers, right now（支持 nextCursor 有界完整分页）。 */
export async function listTools(
  connection: Connection,
  signal?: AbortSignal,
): Promise<ListedTool[]> {
  const { tools } = await probeTools(connection, signal);
  return tools;
}

export type McpCallResult = {
  /** The result as text, which is what a model reads. Truncated visibly if it was enormous. */
  text: string;
  /** True when the server itself reported the call as an error rather than failing to answer. */
  isError: boolean;
  truncated: boolean;
  /** 经二进制魔数、分辨率与字节上限校验通过的 MCP 图像内容块，可直接透传给视觉模型。 */
  images?: ToolImagePart[];
};

/**
 * Call one tool.
 *
 * Whether the call was permitted is not decided here. This function's only job is to speak the
 * protocol; the grant and the policy are settled before anything reaches it. Keeping the two apart
 * means the permission check cannot be accidentally satisfied by a code path that also happens to
 * make the call.
 *
 * Optional `signal` is the Stop / turn-abort path (FIX-04 residual). The MCP SDK cancels the
 * in-flight JSON-RPC when the signal fires; we also refuse to start when already aborted.
 * Composio / Drive transports accept the same optional argument on the shared seam — see
 * `transport.ts`. Mid-flight cancel for brokered SDKs that ignore AbortSignal is documented there.
 */
export async function callTool(
  connection: Connection,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<McpCallResult> {
  return withClient(
    connection,
    async (client) => {
      const result = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      );

      const full = resultText(
        result.content,
        "structuredContent" in result ? result.structuredContent : undefined,
        Number.POSITIVE_INFINITY,
      );
      const normalized = normalizeToolResultText(full.text);
      let text = normalized;
      let truncated = false;
      if (normalized.length > DEFAULT_RESULT_BUDGET) {
        const shaped = shapeMcpResult(normalized, {
          botId: connection.botId ?? "",
          actorId: connection.scopeActorId ?? connection.actorId ?? "",
        });
        if (shaped.held) {
          text = shaped.text;
          truncated = true;
        } else if (normalized.length > MAX_RESULT_CHARS) {
          text = `${cutAtCodeUnits(normalized, MAX_RESULT_CHARS)}\n\n[truncated: the tool returned ${normalized.length} characters]`;
          truncated = true;
        }
      }
      const { images, rejected } = extractValidatedMcpImages(result.content);
      const finalText =
        rejected.length > 0
          ? `${text}\n[部分 MCP 返回图像未通过安全校验已略过：${rejected[0]}]`
          : text;
      return {
        text: finalText,
        isError: result.isError === true,
        truncated,
        ...(images.length > 0 ? { images } : {}),
      };
    },
    signal,
  );
}

export type McpResourceResult = {
  text: string;
  truncated: boolean;
  images: ToolImagePart[];
};

/**
 * Formats an MCP `resources/read` `contents` array for model consumption:
 * text parts are concatenated and visibly truncated at {@link MAX_RESULT_CHARS},
 * image blobs are validated via {@link validateMcpImageBlock}, and non-image
 * binary blobs are summarized without dumping raw base64 into context.
 */
export function formatResourceContents(contents: unknown): McpResourceResult {
  const items = Array.isArray(contents) ? contents : [];
  const textParts: string[] = [];
  const images: ToolImagePart[] = [];
  const rejectedImages: string[] = [];

  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as {
      uri?: unknown;
      mimeType?: unknown;
      text?: unknown;
      blob?: unknown;
    };
    const mimeType =
      typeof item.mimeType === "string" ? item.mimeType.trim() : "";

    if (typeof item.text === "string") {
      textParts.push(item.text);
      continue;
    }

    if (typeof item.blob === "string") {
      const looksLikeImage = mimeType.toLowerCase().startsWith("image/");
      if (images.length < MAX_MCP_IMAGES_PER_RESULT) {
        const checked = validateMcpImageBlock(item.blob, mimeType || undefined);
        if (checked.ok) {
          images.push(checked.part);
          textParts.push("[image]");
          continue;
        }
        if (looksLikeImage) {
          rejectedImages.push(checked.reason);
          textParts.push("[image]");
          continue;
        }
      } else if (looksLikeImage) {
        rejectedImages.push(
          `单次资源读取最多透传 ${MAX_MCP_IMAGES_PER_RESULT} 张图片，其余已略过。`,
        );
        textParts.push("[image]");
        continue;
      }
      textParts.push(
        mimeType ? `[binary resource: ${mimeType}]` : "[binary resource]",
      );
    }
  }

  let joined = textParts.join("\n");
  if (joined.trim() === "") {
    joined =
      images.length > 0 ? "[image]" : "The resource returned no content.";
  }

  let truncated = false;
  if (joined.length > MAX_RESULT_CHARS) {
    joined = `${cutAtCodeUnits(joined, MAX_RESULT_CHARS)}\n\n[truncated: the resource returned ${joined.length} characters]`;
    truncated = true;
  }

  if (rejectedImages.length > 0) {
    joined = `${joined}\n[部分 MCP 返回图像未通过安全校验已略过：${rejectedImages[0]}]`;
  }

  return { text: joined, truncated, images };
}

/**
 * Read one MCP resource URI over the existing SSRF-pinned {@link withClient} transport.
 *
 * Grant, transport, and policy governance are enforced upstream in `plugins/store.ts`.
 */
export async function readResource(
  connection: Connection,
  uri: string,
  signal?: AbortSignal,
): Promise<McpCallResult> {
  return withClient(
    connection,
    async (client) => {
      const result = await client.readResource(
        { uri },
        { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      );
      const formatted = formatResourceContents(result.contents);
      return {
        text: formatted.text,
        isError: false,
        truncated: formatted.truncated,
        ...(formatted.images.length > 0 ? { images: formatted.images } : {}),
      };
    },
    signal,
  );
}
