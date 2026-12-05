import { serverSkewBehindBundled } from "@/lib/version-skew";

/**
 * The one place the browser talks to the API server.
 *
 * WHAT THIS REPLACES. Every read opened with the same four lines — fetch with `credentials`, check
 * `ok`, throw a sentence, unwrap the envelope — and every entity that wrote more than once grew its
 * own private copy of the same request helper: `agentRequest`, `componentRequest`, and two others,
 * identical apart from the fallback sentence. Four copies of one function is four places for the
 * `body.error` extraction to be forgotten, and it had been, in more than one of them.
 *
 * WHAT IT DOES NOT DO. It owns the transport and nothing about meaning. The envelope key and the
 * sentence a person reads are per-endpoint facts, so they stay at the call site — a client that
 * guessed the envelope would be a client that had to be argued with.
 */

/**
 * Request body accepted by `client` / `tryClient`.
 * `string` is intentionally excluded: `client` serializes objects as JSON itself, so passing
 * `JSON.stringify(x)` would double-encode the payload.
 */
export type ClientRequestBody = FormData | Blob | object;

export type ClientOptions = {
  /** Absent means GET. */
  method?: string;
  /**
   * Serialised as JSON, which is also what sets the content type. A `FormData` or `Blob` is sent
   * as-is with no content type of ours — the browser writes the multipart boundary / blob type.
   */
  body?: ClientRequestBody;
  /** Extra request headers (CB-101: the computer activity attribution). */
  headers?: Record<string, string>;
  /**
   * What a person reads when the server sent no message of its own.
   *
   * Name the entity in it — "Could not load coworkers" rather than "Request failed" — because this
   * is the sentence that reaches the screen when the server is the one that broke.
   */
  fallback?: string;
  /**
   * For the calls a Bot makes on a person's behalf, which are abandoned when the turn is.
   *
   * Caller cancellation is combined with the request deadline, including body consumption.
   * A query's cancellation-only signal must not disable the timeout.
   */
  signal?: AbortSignal;
  /** Default 30s. Long actions set their own budget; 0 explicitly disables the deadline. */
  timeoutMs?: number;
  /** Passed to fetch for the few callers that bypass caches (e.g. /api/version's no-store). */
  cache?: RequestCache;
  /** Passed to fetch for a pagehide flush whose request must outlive the page. */
  keepalive?: boolean;
};

/** Default budget for ordinary requests, with or without caller cancellation. */
const DEFAULT_TIMEOUT_MS = 30_000;

function requestSignal(options: ClientOptions): AbortSignal | undefined {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)
    throw new RangeError("timeoutMs must be a non-negative integer.");
  if (timeoutMs === 0) return options.signal;
  const deadline = AbortSignal.timeout(timeoutMs);
  // Keep the native deadline alive after headers: callers may read the Response body later.
  return options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
}

/** Every request in this app is authenticated; bodies are JSON, or a FormData/Blob sent raw. */
async function send(path: string, options: ClientOptions): Promise<Response> {
  const body = options.body;
  if (typeof body === "string") {
    throw new TypeError(
      "client() serializes objects as JSON; pass an object, FormData, or Blob instead of a string.",
    );
  }
  const passthrough = body instanceof FormData || body instanceof Blob;
  return fetch(path, {
    method: options.method,
    credentials: "include",
    headers:
      body === undefined || passthrough
        ? options.headers
        : { ...options.headers, "content-type": "application/json" },
    body:
      body === undefined
        ? undefined
        : passthrough
          ? (body as BodyInit)
          : JSON.stringify(body),
    signal: requestSignal(options),
    ...(options.cache !== undefined ? { cache: options.cache } : {}),
    ...(options.keepalive !== undefined
      ? { keepalive: options.keepalive }
      : {}),
  });
}

/**
 * A request whose failure is a value rather than a throw.
 *
 * For the endpoints where a refusal is the answer: the gateway declining a component call, or the
 * catalogue announcement that is allowed to come back empty. Those callers read the status
 * themselves, and turning a refusal into an exception would make the boundary working look like the
 * boundary breaking.
 */
export function tryClient(
  path: string,
  options: ClientOptions = {},
): Promise<Response> {
  return send(path, options);
}

/**
 * What `client` throws when the server says no: the server's sentence, plus the HTTP status for the
 * few callers that branch on it (a 404 for a conversation this tab removed itself, `draft-channel.ts`).
 */
export class ClientError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly agentId?: string;
  constructor(
    message: string,
    status: number,
    details?: { code?: string; agentId?: string },
  ) {
    super(message);
    this.status = status;
    if (details?.code !== undefined) this.code = details.code;
    if (details?.agentId !== undefined) this.agentId = details.agentId;
  }
}

/**
 * A request that throws when the server says no, carrying the server's own message.
 *
 * With a `key`, the JSON body is parsed and that key unwrapped, so a caller receives the payload
 * rather than the envelope it arrived in. Without one, the `Response` is returned for a caller that
 * only needed to know it worked.
 */
export async function client<T>(
  path: string,
  key: string,
  options?: ClientOptions,
): Promise<T>;
export async function client(
  path: string,
  options?: ClientOptions,
): Promise<Response>;
export async function client<T>(
  path: string,
  keyOrOptions?: string | ClientOptions,
  maybeOptions?: ClientOptions,
): Promise<T | Response> {
  const key = typeof keyOrOptions === "string" ? keyOrOptions : undefined;
  const options =
    (typeof keyOrOptions === "string" ? maybeOptions : keyOrOptions) ?? {};

  const response = await send(path, options);

  if (!response.ok) {
    /*
     * The server's message is the useful one: it names the field or the permission that failed. The
     * fallback is only for the cases where it sent none, or sent something that is not JSON.
     */
    const errorBody = await response
      .json()
      .then((body: { error?: string; code?: string; agentId?: string }) => body)
      .catch(() => undefined);
    const skew =
      response.status === 404 && !errorBody?.error
        ? serverSkewBehindBundled()
        : null;
    const message = skew
      ? `${options.fallback ? `${options.fallback}：` : ""}当前服务端版本（v${skew.serverVersion}）低于桌面端（v${skew.uiVersion}），请在「设置 → 版本与更新」升级服务端。`
      : (errorBody?.error ?? options.fallback ?? "该请求失败。");
    throw new ClientError(message, response.status, {
      ...(typeof errorBody?.code === "string" ? { code: errorBody.code } : {}),
      ...(typeof errorBody?.agentId === "string"
        ? { agentId: errorBody.agentId }
        : {}),
    });
  }

  if (key === undefined) return response;

  // A 204 or a non-JSON body used to throw a bare SyntaxError, and `null` or an array body threw
  // a TypeError on property access. Malformed success is a failed request with the fallback.
  const body = (await response.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(options.fallback ?? "该请求失败。");
  }
  return (body as Record<string, T>)[key];
}
