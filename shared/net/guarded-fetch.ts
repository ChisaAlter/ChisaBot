import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { OPS_CODES } from "../ops-codes";
import { bumpOps } from "../ops-counters";
import {
  checkPublicUrl,
  isBlockedAddress,
  isBlockedAddressAllowPrivate,
  isBlockedHostname,
  isBlockedHostnameAllowPrivate,
} from "./ssrf";

/**
 * 只连公网的 GET（链接预览卡和预览截图共用，2026-10-13）。
 *
 * 和普通 fetch 的区别：
 * - 先自己解析 DNS，所有解析结果都必须是公网地址（`ssrf.ts`），然后把连接**钉死在刚检查过的那个 IP 上**
 *   （node:http 的 `lookup` 钩子，Bun 实测会用它），所以不存在「检查时是公网、连接时变内网」的 DNS 重绑定窗口；
 *   HTTPS 仍按原主机名校验证书（SNI / servername 不变）。
 * - 重定向不自动跟：每一跳都重新走一遍上面的检查，最多 {@link GuardedFetchOptions.maxRedirects} 跳。
 * - 有总时限、有字节上限（解压后计），超了就截断并标 `truncated`，不会把大文件读进内存。
 * - 只允许 http / https，网址里不能带账号密码。
 */

export class BlockedUrlError extends Error {
  constructor(message = "不能访问内网地址") {
    super(message);
    this.name = "BlockedUrlError";
  }
}

function denySsrf(message?: string): never {
  bumpOps(OPS_CODES.SSRF_DENIED, {
    fields: message ? { reason: message.slice(0, 80) } : {},
  });
  throw new BlockedUrlError(message);
}

export type GuardedResponse = {
  /** 最后一跳的网址（跟完重定向之后）。 */
  url: string;
  status: number;
  headers: Record<string, string>;
  contentType: string;
  body: Buffer;
  /** 超过 maxBytes 被截断。 */
  truncated: boolean;
};

export type GuardedFetchOptions = {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  /** Return 3xx responses directly without following the Location hop. */
  manualRedirect?: boolean;
  /**
   * 显式指定重定向策略：
   * - `"error"`：OAuth token 交换、联邦签名信封等敏感请求强制拒接一切 3xx 重定向并抛错（透传 `redirect: "error"`）；
   * - `"manual"`：同 `manualRedirect: true`，原样返回 3xx；
   * - `"follow"`（默认）：按 `maxRedirects` 逐跳执行 SSRF 校验后跟随。
   */
  redirectMode?: "follow" | "manual" | "error";
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** 读到这么多字节就够了（例如 HTML 只要 <head>），可以提前停；默认 = maxBytes。 */
  stopAfterBytes?: number;
  /** 默认 GET。vault api_request 等需要 POST/PUT 时传入（CR #215 残留）。 */
  method?: string;
  /** 与 method 一起用；只在非 GET/HEAD 时发送。 */
  body?: string | Buffer | Uint8Array;
  /** 可选自定义 fetch 实现（例如测试注入的 mock fetch）；默认走内置 DNS 钉死连接。 */
  fetchImpl?: typeof fetch;
  /** 测试用：替换 DNS 解析。 */
  resolve?: (
    hostname: string,
  ) => Promise<{ address: string; family: number }[]>;
  /** 测试用：替换「这个 IP 能不能连」。 */
  isBlocked?: (address: string) => boolean;
  /**
   * 自托管 IM 协议端的内网放行（管理员显式开关）：本机 / RFC1918 可以连，
   * 云元数据等地址仍拦（`ssrf.ts` 的 ALLOW_PRIVATE 名单）；只对第一跳生效——重定向目标一律回到普通政策。
   * 用户 / 模型给的网址永远不传这个。
   */
  allowPrivate?: boolean;
};

const defaultFetch = globalThis.fetch;

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 ChisaBot-LinkPreview/0.1";

async function defaultResolve(hostname: string) {
  return (await dnsLookup(hostname, { all: true, verbatim: true })).map(
    (a) => ({ address: a.address, family: a.family }),
  );
}

/** 解析并检查一个主机名，返回钉死要连的地址；任何一个解析结果是内网都整体拒绝。 */
export async function resolvePublic(
  hostname: string,
  options: Pick<GuardedFetchOptions, "resolve" | "isBlocked"> = {},
): Promise<{ address: string; family: number }> {
  const blocked = options.isBlocked ?? isBlockedAddress;
  const bare = hostname.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const literal = isIP(bare);
  const addresses = literal
    ? [{ address: bare, family: literal }]
    : await (options.resolve ?? defaultResolve)(bare);
  if (addresses.some((a) => blocked(a.address))) denySsrf();
  const primary = addresses[0];
  if (!primary) return denySsrf("域名解析不到地址");
  return primary;
}

/** DNS shares the request's deadline and cancellation; a late result must not start a connection. */
function resolveForRequest(
  hostname: string,
  options: GuardedFetchOptions,
  deadline: number,
): Promise<{ address: string; family: number }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new Error("已取消"));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error("请求超时"));
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("已取消"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("请求超时"));
    }, remaining);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    resolvePublic(hostname, options).then(
      (address) => {
        cleanup();
        resolve(address);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function decoderFor(encoding: string | undefined) {
  const e = (encoding ?? "").trim().toLowerCase();
  if (e === "gzip" || e === "x-gzip") return createGunzip();
  if (e === "deflate") return createInflate();
  if (e === "br") return createBrotliDecompress();
  return null;
}

type Hop = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  truncated: boolean;
  location?: string;
};

function flatHeaders(message: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(message.headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : String(value);
  }
  return out;
}

function oneHop(
  url: URL,
  pinned: { address: string; family: number },
  options: GuardedFetchOptions,
  deadline: number,
): Promise<Hop> {
  return new Promise<Hop>((resolve, reject) => {
    if (options.signal?.aborted) return reject(new Error("已取消"));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error("请求超时"));
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    let settled = false;
    let activeRes: import("node:http").IncomingMessage | undefined;
    let activeDecoder: ReturnType<typeof decoderFor> | undefined;
    const teardownStream = () => {
      if (activeRes && activeDecoder) {
        activeRes.unpipe(activeDecoder);
      }
      activeDecoder?.destroy();
      activeRes?.destroy();
      activeDecoder = undefined;
      activeRes = undefined;
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const req = send(
      {
        protocol: url.protocol,
        hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: (options.method ?? "GET").toUpperCase(),
        servername: isIP(hostname) ? undefined : hostname,
        headers: {
          "user-agent": DEFAULT_UA,
          accept:
            "text/html,application/xhtml+xml;q=0.9,image/*;q=0.8,*/*;q=0.5",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          "accept-encoding": "gzip, deflate, br",
          ...options.headers,
          host: url.host,
        },
        // 钉死：不管系统 DNS 现在说什么，只连刚才检查过的地址。
        lookup: ((
          _host: string,
          opts: { all?: boolean } | undefined,
          cb: (...args: unknown[]) => void,
        ) => {
          const callback =
            typeof opts === "function"
              ? (opts as (...args: unknown[]) => void)
              : cb;
          if (typeof opts === "object" && opts?.all)
            callback(null, [
              { address: pinned.address, family: pinned.family },
            ]);
          else callback(null, pinned.address, pinned.family);
        }) as never,
      },
      (res) => {
        const headers = flatHeaders(res);
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && headers.location) {
          res.destroy();
          return finish(() =>
            resolve({
              status,
              headers,
              body: Buffer.alloc(0),
              truncated: false,
              location: headers.location,
            }),
          );
        }
        const decoder = decoderFor(headers["content-encoding"]);
        activeRes = res;
        activeDecoder = decoder;
        const stream = decoder ? res.pipe(decoder) : res;
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const stopAt = Math.min(
          options.stopAfterBytes ?? options.maxBytes,
          options.maxBytes,
        );
        const onStreamError = (error: Error) => {
          teardownStream();
          req.destroy();
          finish(() =>
            chunks.length
              ? resolve({
                  status,
                  headers,
                  body: Buffer.concat(chunks),
                  truncated: true,
                })
              : reject(error),
          );
        };
        if (decoder) {
          res.on("error", onStreamError);
        }
        stream.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > stopAt) {
            chunks.push(
              chunk.subarray(0, Math.max(0, chunk.length - (size - stopAt))),
            );
            truncated = size > options.maxBytes || stopAt < options.maxBytes;
            teardownStream();
            req.destroy();
            return finish(() =>
              resolve({
                status,
                headers,
                body: Buffer.concat(chunks),
                truncated,
              }),
            );
          }
          chunks.push(chunk);
        });
        stream.on("end", () =>
          finish(() =>
            resolve({
              status,
              headers,
              body: Buffer.concat(chunks),
              truncated,
            }),
          ),
        );
        stream.on("error", onStreamError);
      },
    );
    const timer = setTimeout(() => {
      teardownStream();
      req.destroy();
      finish(() => reject(new Error("请求超时")));
    }, remaining);
    const onAbort = () => {
      teardownStream();
      req.destroy();
      finish(() => reject(new Error("已取消")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => finish(() => reject(error)));
    const method = (options.method ?? "GET").toUpperCase();
    if (options.body !== undefined && method !== "GET" && method !== "HEAD") {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

async function oneHopViaFetch(
  url: URL,
  customFetch: typeof fetch,
  options: GuardedFetchOptions,
  deadline: number,
): Promise<Hop> {
  const remaining = deadline - Date.now();
  if (options.signal?.aborted) throw new Error("已取消");
  if (remaining <= 0) throw new Error("请求超时");
  const timeoutSignal = AbortSignal.timeout(remaining);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  const method = (options.method ?? "GET").toUpperCase();
  const redirectInit: RequestRedirect =
    options.redirectMode === "error" ? "error" : "manual";
  const res = await customFetch(url.toString(), {
    method,
    headers: options.headers,
    body:
      options.body !== undefined && method !== "GET" && method !== "HEAD"
        ? (options.body as BodyInit)
        : undefined,
    redirect: redirectInit,
    signal,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const status = res.status;
  if (options.redirectMode === "error" && status >= 300 && status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Redirect refused by redirectMode=error (HTTP ${status})`);
  }
  if (status >= 300 && status < 400 && headers.location) {
    await res.body?.cancel().catch(() => {});
    return {
      status,
      headers,
      body: Buffer.alloc(0),
      truncated: false,
      location: headers.location,
    };
  }
  const stopAt = Math.min(
    options.stopAfterBytes ?? options.maxBytes,
    options.maxBytes,
  );
  let body: Buffer;
  let truncated = false;
  if (!res.body) {
    body = Buffer.alloc(0);
  } else {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > stopAt) {
          const keep = chunk.length - (total - stopAt);
          if (keep > 0) chunks.push(chunk.subarray(0, keep));
          truncated = true;
          break;
        }
        chunks.push(chunk);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    body = Buffer.concat(chunks, Math.min(total, stopAt));
  }
  return {
    status,
    headers,
    body,
    truncated,
  };
}

function stripHeadersCaseInsensitive(
  headers: Record<string, string> | undefined,
  namesLower: readonly string[],
) {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    if (namesLower.includes(key.toLowerCase())) {
      delete headers[key];
    }
  }
}

/** 只连公网、钉死 IP、逐跳检查重定向。默认 GET；可传 method/body。被拦时抛 {@link BlockedUrlError}。 */
export async function guardedFetch(
  raw: string,
  options: GuardedFetchOptions,
): Promise<GuardedResponse> {
  const deadline = Date.now() + options.timeoutMs;
  const maxRedirects = options.maxRedirects ?? 4;
  let current = raw;
  let currentMethod = (options.method ?? "GET").toUpperCase();
  let currentBody = options.body;
  const currentHeaders: Record<string, string> | undefined = options.headers
    ? { ...options.headers }
    : undefined;
  const effectiveFetch = options.fetchImpl ?? globalThis.fetch;
  const useCustomFetch =
    effectiveFetch !== defaultFetch && !options.resolve && !options.isBlocked;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // 内网放行只抵自己配的那一跳：一旦重定向，目标回到普通（纯公网）政策重新判——
    // 否则内网端点 302 一下就能把请求带进任意内网地址（审计 #467 r2）。
    const hopPrivate = options.allowPrivate === true && hop === 0;
    const verdict = checkPublicUrl(current, {
      allowPrivate: hopPrivate,
    });
    if (!verdict.ok) denySsrf(verdict.reason);
    const isBlocked =
      options.isBlocked ??
      (hopPrivate ? isBlockedAddressAllowPrivate : isBlockedAddress);
    const hopOptions: GuardedFetchOptions = {
      ...options,
      method: currentMethod,
      body: currentBody,
      headers: currentHeaders,
    };
    const result = useCustomFetch
      ? await oneHopViaFetch(verdict.url, effectiveFetch, hopOptions, deadline)
      : await oneHop(
          verdict.url,
          await resolveForRequest(
            verdict.url.hostname,
            {
              ...options,
              isBlocked,
            },
            deadline,
          ),
          hopOptions,
          deadline,
        );
    if (
      options.redirectMode === "error" &&
      result.status >= 300 &&
      result.status < 400
    ) {
      throw new Error(
        `Redirect refused by redirectMode=error (HTTP ${result.status})`,
      );
    }
    if (result.location) {
      if (options.manualRedirect || options.redirectMode === "manual") {
        return {
          url: verdict.url.toString(),
          status: result.status,
          headers: result.headers,
          contentType: (result.headers["content-type"] ?? "").toLowerCase(),
          body: result.body,
          truncated: result.truncated,
        };
      }
      const nextUrl = new URL(result.location, verdict.url);
      if (nextUrl.origin !== verdict.url.origin) {
        stripHeadersCaseInsensitive(currentHeaders, [
          "authorization",
          "cookie",
          "proxy-authorization",
          "x-api-key",
          "x-subscription-token",
        ]);
      }
      if (
        (result.status === 303 && currentMethod !== "HEAD") ||
        ((result.status === 301 || result.status === 302) &&
          currentMethod === "POST")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
        stripHeadersCaseInsensitive(currentHeaders, [
          "content-type",
          "content-length",
          "transfer-encoding",
        ]);
      }
      current = nextUrl.toString();
      continue;
    }
    return {
      url: verdict.url.toString(),
      status: result.status,
      headers: result.headers,
      contentType: (result.headers["content-type"] ?? "").toLowerCase(),
      body: result.body,
      truncated: result.truncated,
    };
  }
  throw new Error("重定向次数太多");
}

function toStandardResponse(
  method: string | undefined,
  res: GuardedResponse,
): Response {
  const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
  const noBody =
    method?.toUpperCase() === "HEAD" ||
    status === 204 ||
    status === 205 ||
    status === 304;
  const bodyView = noBody
    ? null
    : res.body.buffer instanceof ArrayBuffer
      ? new Uint8Array(
          res.body.buffer,
          res.body.byteOffset,
          res.body.byteLength,
        )
      : new Uint8Array(res.body);
  const response = new Response(bodyView, {
    status,
    headers: res.headers,
  });
  Object.defineProperty(response, "url", { value: res.url });
  return response;
}

/**
 * 执行一次 {@link guardedFetch} 并返回标准 `Response`；保留 `AbortError` / `TimeoutError` 语义，
 * 供需要 `Response` 接口的 OAuth、云盘等外部适配器复用（`maxRedirects` / `manualRedirect` 由调用方传入）。
 */
export async function guardedFetchResponse(
  raw: string,
  options: GuardedFetchOptions,
): Promise<Response> {
  try {
    const res = await guardedFetch(raw, options);
    return toStandardResponse(options.method, res);
  } catch (error) {
    if (
      options.signal?.aborted ||
      (error instanceof Error &&
        (error.name === "AbortError" || error.message === "已取消"))
    ) {
      const aborted = new Error("The operation was aborted");
      aborted.name = "AbortError";
      throw aborted;
    }
    if (error instanceof Error && error.message === "请求超时") {
      const timeout = new Error(error.message);
      timeout.name = "TimeoutError";
      throw timeout;
    }
    throw error;
  }
}

async function normalizeRequestBody(
  rawBody: unknown,
): Promise<string | Buffer | Uint8Array | undefined> {
  if (typeof rawBody === "string") return rawBody;
  if (rawBody instanceof URLSearchParams) return rawBody.toString();
  if (rawBody instanceof Uint8Array) {
    return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  }
  if (rawBody instanceof ArrayBuffer) return Buffer.from(rawBody);
  if (rawBody instanceof Blob) return Buffer.from(await rawBody.arrayBuffer());
  if (rawBody != null) {
    throw new TypeError("guarded fetch 不支持这种请求体");
  }
  return undefined;
}

function signalAbortError(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const aborted = new Error("The operation was aborted");
  aborted.name = "AbortError";
  return aborted;
}

function timeoutError(message = "请求超时"): Error {
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

export type GuardedStreamFetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  signal?: AbortSignal;
  /** Optional deadline covering DNS resolution and response headers (not the stream body lifetime). */
  connectTimeoutMs?: number;
  allowPrivate?: boolean;
  resolve?: GuardedFetchOptions["resolve"];
  isBlocked?: (address: string) => boolean;
};

/**
 * 发起单跳 DNS 钉死的流式 HTTP/HTTPS 请求，返回标准 `Response`（`body` 为实时 `ReadableStream`），
 * 供 SSE / AG-UI 等流式消费方使用。不自动跟随重定向（3xx 原样返回，由调用方逐跳检查）。
 * URL 或解析出的任意 IP 被拦时抛 {@link BlockedUrlError}。
 */
export async function guardedFetchStream(
  raw: string,
  options: GuardedStreamFetchOptions = {},
): Promise<Response> {
  if (options.signal?.aborted) throw signalAbortError(options.signal);

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    denySsrf("不是有效的网址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    denySsrf("只支持 http / https 网址");
  }
  if (url.username || url.password) {
    denySsrf("网址里不能带账号密码");
  }

  const allowPrivate = options.allowPrivate === true;
  const isBlocked =
    options.isBlocked ??
    (allowPrivate ? isBlockedAddressAllowPrivate : isBlockedAddress);
  const bare = url.hostname.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (isIP(bare)) {
    if (isBlocked(bare)) denySsrf("不能访问内网地址");
  } else {
    const blockedHost = allowPrivate
      ? isBlockedHostnameAllowPrivate(url.hostname)
      : isBlockedHostname(url.hostname);
    if (blockedHost) denySsrf("不能访问内网地址");
  }

  const method = (options.method ?? "GET").toUpperCase();
  const body =
    options.body !== undefined &&
    options.body !== null &&
    method !== "GET" &&
    method !== "HEAD"
      ? await normalizeRequestBody(options.body)
      : undefined;

  const deadline =
    options.connectTimeoutMs !== undefined
      ? Date.now() + options.connectTimeoutMs
      : undefined;

  const pinned = await new Promise<{ address: string; family: number }>(
    (resolve, reject) => {
      if (options.signal?.aborted) {
        return reject(signalAbortError(options.signal));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(signalAbortError(options.signal));
      };
      if (deadline !== undefined) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          cleanup();
          return reject(timeoutError());
        }
        timer = setTimeout(() => {
          cleanup();
          reject(timeoutError());
        }, remaining);
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      resolvePublic(url.hostname, {
        ...(options.resolve ? { resolve: options.resolve } : {}),
        isBlocked,
      }).then(
        (address) => {
          cleanup();
          resolve(address);
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    },
  );

  if (options.signal?.aborted) throw signalAbortError(options.signal);

  const reqHeaders: Record<string, string> = {};
  let hasAcceptEncoding = false;
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      const lower = key.toLowerCase();
      if (lower === "host" || lower === "connection") continue;
      if (lower === "accept-encoding") hasAcceptEncoding = true;
      reqHeaders[key] = value;
    }
  }
  if (!hasAcceptEncoding) reqHeaders["accept-encoding"] = "identity";
  reqHeaders.host = url.host;
  // agent: false never pools sockets, so request connection close to avoid hanging sockets.
  reqHeaders.connection = "close";

  return new Promise<Response>((resolve, reject) => {
    if (options.signal?.aborted) {
      return reject(signalAbortError(options.signal));
    }
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearConnectWait = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onPreResponseAbort);
    };

    const failBeforeResponse = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearConnectWait();
      reject(error);
    };

    const req = send(
      {
        protocol: url.protocol,
        hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        // Never reuse a pooled socket that could predate this DNS verdict.
        agent: false,
        servername: isIP(bare) ? undefined : bare,
        lookup: ((
          _host: string,
          opts: { all?: boolean } | undefined,
          cb: (...args: unknown[]) => void,
        ) => {
          const callback =
            typeof opts === "function"
              ? (opts as (...args: unknown[]) => void)
              : cb;
          if (typeof opts === "object" && opts?.all) {
            callback(null, [
              { address: pinned.address, family: pinned.family },
            ]);
          } else {
            callback(null, pinned.address, pinned.family);
          }
        }) as never,
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        clearConnectWait();

        const rawStatus = res.statusCode ?? 502;
        const status = rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const part of value) responseHeaders.append(name, part);
          } else if (value !== undefined) {
            responseHeaders.set(name, value);
          }
        }

        const empty =
          method === "HEAD" ||
          status === 204 ||
          status === 205 ||
          status === 304;
        if (empty) {
          res.resume();
          const response = new Response(null, {
            status,
            headers: responseHeaders,
          });
          Object.defineProperty(response, "url", { value: url.toString() });
          resolve(response);
          return;
        }

        const decoder = decoderFor(
          typeof res.headers["content-encoding"] === "string"
            ? res.headers["content-encoding"]
            : undefined,
        );
        if (decoder) {
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
        }
        const stream = decoder ? res.pipe(decoder) : res;
        let streamClosed = false;
        let detachAbort = () => {};

        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            const onStreamAbort = () => {
              if (streamClosed) return;
              streamClosed = true;
              detachAbort();
              stream.destroy();
              res.destroy();
              req.destroy();
              try {
                controller.error(signalAbortError(options.signal));
              } catch {
                // Controller already closed or errored.
              }
            };
            detachAbort = () => {
              options.signal?.removeEventListener("abort", onStreamAbort);
            };
            if (options.signal?.aborted) {
              onStreamAbort();
              return;
            }
            options.signal?.addEventListener("abort", onStreamAbort, {
              once: true,
            });
            stream.on("data", (chunk: Buffer) => {
              if (streamClosed) return;
              try {
                controller.enqueue(
                  new Uint8Array(
                    chunk.buffer,
                    chunk.byteOffset,
                    chunk.byteLength,
                  ),
                );
                if (
                  controller.desiredSize !== null &&
                  controller.desiredSize <= 0
                ) {
                  stream.pause();
                }
              } catch {
                streamClosed = true;
                detachAbort();
                stream.destroy();
                res.destroy();
                req.destroy();
              }
            });
            stream.on("end", () => {
              if (streamClosed) return;
              streamClosed = true;
              detachAbort();
              try {
                controller.close();
              } catch {
                // Controller already closed.
              }
            });
            stream.on("error", (error: Error) => {
              if (streamClosed) return;
              streamClosed = true;
              detachAbort();
              try {
                controller.error(error);
              } catch {
                // Controller already errored.
              }
            });
          },
          pull() {
            if (!streamClosed) stream.resume();
          },
          cancel() {
            streamClosed = true;
            detachAbort();
            stream.destroy();
            res.destroy();
            req.destroy();
          },
        });

        const response = new Response(readable, {
          status,
          headers: responseHeaders,
        });
        Object.defineProperty(response, "url", { value: url.toString() });
        resolve(response);
      },
    );

    const onPreResponseAbort = () => {
      req.destroy();
      failBeforeResponse(signalAbortError(options.signal));
    };

    if (deadline !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        req.destroy();
        return failBeforeResponse(timeoutError());
      }
      timer = setTimeout(() => {
        req.destroy();
        failBeforeResponse(timeoutError());
      }, remaining);
    }

    options.signal?.addEventListener("abort", onPreResponseAbort, {
      once: true,
    });
    req.on("error", (error) => failBeforeResponse(error));
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

/**
 * 把 {@link guardedFetch} 包成标准 fetch 的形状（`(url, init) => Promise<Response>`），给 IM 适配器、
 * 扫码登录这类「本来就该用 fetch」的调用方换底（RV-01）：DNS 解析 → 全部公网 → 钉死 IP → 逐跳检查
 * 重定向，和裸 fetch 的行为差异只剩「连不出去的内网地址直接拒」。
 *
 * `timeoutMs` 是兜底上限——调用方自己的 `init.signal`（AbortSignal.timeout 之类）决定真实时限；
 * 因 init.signal 中止时抛 `AbortError`，和长轮询适配器靠 abort 结束一轮等待的用法兼容。
 */
export function createGuardedFetchLike(defaults: {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects?: number;
  resolve?: GuardedFetchOptions["resolve"];
  isBlocked?: (address: string) => boolean;
  allowPrivate?: boolean;
}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    const body = await normalizeRequestBody(init.body);
    return guardedFetchResponse(String(input), {
      method: init.method ?? "GET",
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      signal: init.signal ?? undefined,
      timeoutMs: defaults.timeoutMs,
      maxBytes: defaults.maxBytes,
      maxRedirects: defaults.maxRedirects,
      ...(defaults.resolve ? { resolve: defaults.resolve } : {}),
      ...(defaults.isBlocked ? { isBlocked: defaults.isBlocked } : {}),
      ...(defaults.allowPrivate ? { allowPrivate: true } : {}),
    });
  };
}
