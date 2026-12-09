import {
  type GuardedFetchOptions,
  guardedFetchResponse,
} from "../../../shared/net/guarded-fetch";

const DEFAULT_MODEL_PROVIDER_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MODEL_PROVIDER_TIMEOUT_MS = 180_000;

export type ModelProviderFetchOptions = {
  /** Whether hop-0 allows private loopback / RFC1918 addresses (defaults to true; always blocks metadata & link-local). */
  allowPrivate?: boolean;
  /** Optional injected fetch implementation for tests; guardedFetchResponse still enforces URL & redirect checks. */
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
  resolve?: GuardedFetchOptions["resolve"];
  isBlocked?: GuardedFetchOptions["isBlocked"];
};

async function normalizeModelRequestBody(
  rawBody: RequestInit["body"],
  headers: Record<string, string>,
): Promise<string | Buffer | Uint8Array | undefined> {
  if (rawBody === undefined || rawBody === null) return undefined;
  if (typeof rawBody === "string") return rawBody;
  if (rawBody instanceof URLSearchParams) {
    if (!("content-type" in headers)) {
      headers["content-type"] =
        "application/x-www-form-urlencoded;charset=UTF-8";
    }
    return rawBody.toString();
  }
  if (rawBody instanceof Uint8Array) {
    return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  }
  if (rawBody instanceof ArrayBuffer) return Buffer.from(rawBody);
  if (rawBody instanceof Blob) return Buffer.from(await rawBody.arrayBuffer());
  if (rawBody instanceof FormData) {
    const req = new Request("http://localhost/", {
      method: "POST",
      body: rawBody,
    });
    const contentType = req.headers.get("content-type");
    if (contentType && !("content-type" in headers)) {
      headers["content-type"] = contentType;
    }
    return Buffer.from(await req.arrayBuffer());
  }
  throw new TypeError("modelProviderFetch 不支持该请求体类型");
}

/**
 * 面向模型端点的共享 `fetch` 包装（统一覆盖管理员端 `allowPrivate: true` 与个人模型端 `allowPrivate: false`）：
 * - 始终拦截云元数据（`169.254.169.254` 等）、链路本地与 DNS 重绑定；
 * - 强制 `redirectMode: "error"`，防止 3xx 重定向泄露 Bearer 密钥或穿透到元数据/内网目标；
 * - 保留测试注入 `fetchImpl`、`resolve`、`isBlocked` 钩子。
 */
export function createModelProviderFetch(
  options: ModelProviderFetchOptions = {},
): typeof fetch {
  const maxBytes = options.maxBytes ?? DEFAULT_MODEL_PROVIDER_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_PROVIDER_TIMEOUT_MS;
  const allowPrivate = options.allowPrivate ?? true;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (req) {
      req.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const rawBody =
      init?.body !== undefined
        ? init.body
        : req && method !== "GET" && method !== "HEAD"
          ? new Uint8Array(await req.arrayBuffer())
          : undefined;
    const body =
      method !== "GET" && method !== "HEAD"
        ? await normalizeModelRequestBody(rawBody, headers)
        : undefined;
    const signal = init?.signal ?? req?.signal ?? undefined;

    return guardedFetchResponse(url, {
      method,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
      maxBytes,
      timeoutMs,
      allowPrivate,
      redirectMode: "error",
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.resolve ? { resolve: options.resolve } : {}),
      ...(options.isBlocked ? { isBlocked: options.isBlocked } : {}),
    });
  }) as typeof fetch;
}

export const modelProviderFetch: typeof fetch = createModelProviderFetch();
