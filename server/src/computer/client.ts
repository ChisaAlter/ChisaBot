import type { HandoffRequest } from "../../../shared/computer-control";
import {
  guardedFetchResponse,
  guardedFetchStream,
} from "../../../shared/net/guarded-fetch";
import { computerHeaders } from "../../../shared/protocol-headers";
import type { ExecutionNodeDnsResolver } from "./execution-node-net";
import type { NavigateResult } from "./schema";
import { checkNavigationTargetResolved } from "./target";

/** The computer did not accept or answer a request. */
export class ComputerUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ComputerUnavailableError";
  }
}

/**
 * HTTP `/screenshot` refused because LiveScreen is casting or another capture is in flight
 * (0.1.41 / DOG-05 root). Subclass of unavailable so tool outcomes still catch it; the flags tell
 * the web UI this is intentional busy, not a dead computer.
 */
export class CaptureBusyError extends ComputerUnavailableError {
  readonly captureBusy = true as const;
  constructor(
    reason: string,
    readonly liveCast = false,
    /** CB-103：让路是因为用户正接管着这台电脑（预期内），路由回 409 + reason=user_control。 */
    readonly userControl = false,
  ) {
    super(reason);
    this.name = "CaptureBusyError";
  }
}

/**
 * A person pressed Stop and the action was aborted mid-flight.
 *
 * A subclass of `ComputerUnavailableError` on purpose: everything downstream that catches an
 * unavailable computer to tell the model still catches this unchanged. What it adds is a type the
 * gateway can see, so the audit row it writes is `computer.action_stopped` rather than
 * `computer.action_failed` -- a stop is not an outage, and a count of failures that includes every
 * Stop reports one where there was none.
 */
export class ComputerStoppedError extends ComputerUnavailableError {
  constructor(reason: string) {
    super(reason);
    this.name = "ComputerStoppedError";
  }
}

/** The requested element is not on the current page. */
export class ElementNotFoundError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ElementNotFoundError";
  }
}

/** The page did not answer in time; nothing points at a missing element (§101.12). */
export class PageTimeoutError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "PageTimeoutError";
  }
}

/** The navigation target is not permitted. */
export class NavigationRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "NavigationRefusedError";
  }
}

/** The computer refused access to a path outside its workspace. */
export class WorkspaceRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkspaceRefusedError";
  }
}

/** The workspace request names a path or value that cannot be used. */
export class WorkspaceRequestError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkspaceRequestError";
  }
}

/** The workspace has no file at the requested path. */
export class WorkspaceNotFoundError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkspaceNotFoundError";
  }
}

/** The requested workspace file is larger than the download limit. */
export class WorkspaceTooLargeError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkspaceTooLargeError";
  }
}

/** Raw bytes and their size, kept as a stream until the caller sends them onward. */
export type ComputerDownload = {
  body: ReadableStream<Uint8Array>;
  bytes: number;
};

/** The page changed after the caller received its element references. */
export class StaleSnapshotError extends Error {
  constructor(
    reason: string,
    readonly snapshotRequired = false,
  ) {
    super(reason);
    this.name = "StaleSnapshotError";
  }
}

/**
 * A person has the wheel, so the Bot's action was not carried out.
 *
 * Its own condition rather than a stale snapshot, though both arrive as 409, because what the caller
 * should do next is the opposite in each case. Stale refs mean take a fresh snapshot and go again;
 * this means stop and leave the browser to the person holding it. Told apart by the flag the computer
 * puts on the body, which is the only thing in the response that distinguishes them.
 */
export class HumanHasControlError extends Error {
  constructor(
    reason: string,
    readonly requestId?: string,
    readonly handoff?: HandoffRequest,
  ) {
    super(reason);
    this.name = "HumanHasControlError";
  }
}

/** Invalid, unknown, or superseded handoff identity is distinct from page freshness. */
export class HandoffRequestError extends Error {
  constructor(
    reason: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(reason);
    this.name = "HandoffRequestError";
  }
}

/**
 * Transport options used inside the computer gateway.
 *
 * This is an internal seam. Application code uses ComputerGateway and does not
 * use this interface directly.
 */
export type ComputerTransportOptions = {
  /** 支持静态令牌或热切换动态令牌读取函数。 */
  token?: string | (() => string | undefined);
  /** 支持静态布尔或热切换节点动态私网开关。 */
  allowPrivateHosts?: boolean | (() => boolean | undefined);
  /** 控制与 agent-computer 节点建立 HTTP 连接时是否允许私网/环回地址；缺省沿用 allowPrivateHosts。 */
  allowPrivateTransport?: boolean | (() => boolean | undefined);
  /** 可选自定义 DNS 解析器（用于测试 IP pinning）。 */
  resolveDns?: ExecutionNodeDnsResolver;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/** Internal HTTP interface used only by ComputerGateway. */
export interface ComputerTransport {
  call<T>(
    baseUrl: string,
    botId: string,
    path: string,
    init?: RequestInit,
    caller?: AbortSignal,
    /** Overrides the transport's own deadline for this one call. */
    timeoutMs?: number,
  ): Promise<T>;
  post<T>(
    baseUrl: string,
    botId: string,
    path: string,
    payload: unknown,
    caller?: AbortSignal,
    /** Overrides the transport's own deadline for this one call. */
    timeoutMs?: number,
  ): Promise<T>;
  navigate(
    baseUrl: string,
    botId: string,
    url: string,
    toolCallId?: string,
  ): Promise<NavigateResult>;
  download(
    baseUrl: string,
    botId: string,
    path: string,
    caller?: AbortSignal,
    timeoutMs?: number,
  ): Promise<ComputerDownload>;
}

const COMPUTER_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;

function headersToRecord(
  headers: HeadersInit | undefined,
): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  return { ...headers };
}

async function normalizeGuardedBody(
  rawBody: BodyInit | null | undefined,
): Promise<string | Buffer | Uint8Array | undefined> {
  if (rawBody === undefined || rawBody === null) return undefined;
  if (typeof rawBody === "string") return rawBody;
  if (rawBody instanceof URLSearchParams) return rawBody.toString();
  if (rawBody instanceof Uint8Array) return rawBody;
  if (rawBody instanceof ArrayBuffer) return Buffer.from(rawBody);
  if (rawBody instanceof Blob) return Buffer.from(await rawBody.arrayBuffer());
  throw new TypeError("Unsupported computer transport request body");
}

/**
 * Send authenticated HTTP requests to one located agent-computer process.
 *
 * Lifecycle and location are deliberately absent. ComputerGateway owns those
 * operations through ComputerProvider.
 */
export function createComputerTransport(
  options: ComputerTransportOptions,
): ComputerTransport {
  const defaultTimeoutMs = options.timeoutMs ?? 45_000;

  function resolveAllowPrivateTransport(): boolean {
    if (options.allowPrivateTransport !== undefined) {
      const value =
        typeof options.allowPrivateTransport === "function"
          ? options.allowPrivateTransport()
          : options.allowPrivateTransport;
      return value === true;
    }
    const hostsValue =
      typeof options.allowPrivateHosts === "function"
        ? options.allowPrivateHosts()
        : options.allowPrivateHosts;
    return hostsValue === true;
  }

  function buildHeaders(
    botId: string,
    extra?: HeadersInit,
  ): Record<string, string> {
    return {
      ...headersToRecord(extra),
      ...computerHeaders(
        botId,
        typeof options.token === "function" ? options.token() : options.token,
      ),
    };
  }

  async function request(
    baseUrl: string,
    botId: string,
    path: string,
    init?: RequestInit,
    caller?: AbortSignal,
    timeoutMsOverride?: number,
    stream = false,
  ): Promise<Response> {
    if (caller?.aborted) {
      throw new ComputerStoppedError("The action was stopped.");
    }

    /*
     * A browser action either happens in seconds or has gone wrong, so 45s is the right deadline for
     * it. A command is not that: the shell's own budget is 120s by default and up to 600s, and the
     * tool description tells the model to install packages. Giving up here first reported failure to
     * the person while the command carried on running to completion inside the container, and made
     * the shell's own limit unreachable. A caller with a longer limit of its own passes it in, and
     * this becomes the backstop rather than the limit.
     */
    const timeoutMs = timeoutMsOverride ?? defaultTimeoutMs;
    const target = baseUrl.replace(/\/$/, "");
    const url = `${target}${path}`;
    const mergedHeaders = buildHeaders(botId, init?.headers);
    const allowPrivate = resolveAllowPrivateTransport();
    let response: Response;
    try {
      if (options.fetchImpl) {
        response = await options.fetchImpl(url, {
          ...init,
          headers: mergedHeaders,
          redirect: "error",
          signal: caller
            ? AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
          ...(timeoutMsOverride !== undefined ? { timeout: false } : {}),
        } as RequestInit);
      } else if (stream) {
        response = await guardedFetchStream(url, {
          method: init?.method ?? "GET",
          headers: mergedHeaders,
          ...(init?.body !== undefined ? { body: init.body } : {}),
          connectTimeoutMs: timeoutMs,
          allowPrivate,
          ...(caller ? { signal: caller } : {}),
          ...(options.resolveDns ? { resolve: options.resolveDns } : {}),
        });
      } else {
        const body = await normalizeGuardedBody(init?.body);
        response = await guardedFetchResponse(url, {
          method: init?.method ?? "GET",
          headers: mergedHeaders,
          ...(body !== undefined ? { body } : {}),
          redirectMode: "error",
          allowPrivate,
          maxBytes: COMPUTER_RESPONSE_MAX_BYTES,
          timeoutMs,
          ...(caller ? { signal: caller } : {}),
          ...(options.resolveDns ? { resolve: options.resolveDns } : {}),
        });
      }
    } catch (error) {
      /*
       * The caller's own abort is answered first, and says what the check above the fetch says.
       *
       * The signal is handed to fetch precisely so a Stop can land mid-flight, and a fetch aborted
       * that way rejects with an AbortError, which is neither a TimeoutError nor a computer that is
       * not running. Both of the other answers are statements about the infrastructure, and this
       * message is not only read by the model: the gateway writes it into the action's audit row,
       * and the type below is what keeps that row a stop rather than an outage.
       */
      if (caller?.aborted) {
        throw new ComputerStoppedError("The action was stopped.");
      }
      throw new ComputerUnavailableError(
        error instanceof Error && error.name === "TimeoutError"
          ? "The assistant's computer did not respond in time."
          : "The assistant's computer is not running.",
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new ComputerUnavailableError(
        `The assistant's computer returned an unexpected redirect (HTTP ${response.status}).`,
      );
    }
    return response;
  }

  async function call<T>(
    baseUrl: string,
    botId: string,
    path: string,
    init?: RequestInit,
    caller?: AbortSignal,
    timeoutMsOverride?: number,
  ): Promise<T> {
    const response = await request(
      baseUrl,
      botId,
      path,
      init,
      caller,
      timeoutMsOverride,
    );
    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok) {
      throwMappedError(response.status, body);
    }
    return body as T;
  }

  async function download(
    baseUrl: string,
    botId: string,
    path: string,
    caller?: AbortSignal,
    timeoutMs?: number,
  ): Promise<ComputerDownload> {
    const response = await request(
      baseUrl,
      botId,
      path,
      { method: "GET" },
      caller,
      timeoutMs,
      true,
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      throwMappedError(response.status, body);
    }

    const length = response.headers.get("content-length");
    const bytes =
      length !== null && /^\d+$/.test(length) ? Number(length) : Number.NaN;
    if (!response.body || !Number.isSafeInteger(bytes) || bytes < 0) {
      // Nothing else will ever read this body, so release it here rather than
      // leaving the whole download budget checked out of the pool. A cancel that
      // fails must not replace the refusal the caller is told about.
      await response.body?.cancel().catch(() => undefined);
      throw new ComputerUnavailableError(
        "The assistant's computer returned an invalid file download.",
      );
    }
    return { body: response.body, bytes };
  }

  function post<T>(
    baseUrl: string,
    botId: string,
    path: string,
    payload: unknown,
    caller?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    return call<T>(
      baseUrl,
      botId,
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      caller,
      timeoutMs,
    );
  }

  async function navigate(
    baseUrl: string,
    botId: string,
    url: string,
    toolCallId?: string,
  ): Promise<NavigateResult> {
    const allowPrivateHosts =
      typeof options.allowPrivateHosts === "function"
        ? options.allowPrivateHosts()
        : options.allowPrivateHosts;
    const verdict = await checkNavigationTargetResolved(url, {
      allowPrivateHosts,
    });
    if (!verdict.allowed) {
      throw new NavigationRefusedError(verdict.reason);
    }
    return post<NavigateResult>(baseUrl, botId, "/navigate", {
      url: verdict.url,
      ...(toolCallId ? { toolCallId } : {}),
    });
  }

  return { call, post, navigate, download };
}

/** Map agent-computer responses to errors that a caller can act on. */
function throwMappedError(
  status: number,
  body: Record<string, unknown> | null,
): never {
  const detail =
    typeof body?.error === "string" ? body.error : `HTTP ${status}`;
  if (
    body?.controlRequestError === true &&
    (status === 400 || status === 404 || status === 409)
  )
    throw new HandoffRequestError(detail, status);
  if (status === 409) {
    // The computer says which kind of 409 this is. Absent, it is the ordinary one.
    if (body?.humanHasControl === true) {
      throw new HumanHasControlError(
        detail,
        typeof body.requestId === "string" ? body.requestId : undefined,
        body.handoff && typeof body.handoff === "object"
          ? (body.handoff as HandoffRequest)
          : undefined,
      );
    }
    throw new StaleSnapshotError(detail, body?.snapshotRequired === true);
  }
  if (status === 403) {
    throw new WorkspaceRefusedError(detail);
  }
  if (status === 400) {
    throw new WorkspaceRequestError(detail);
  }
  if (status === 404) {
    throw new WorkspaceNotFoundError(detail);
  }
  if (status === 413) {
    throw new WorkspaceTooLargeError(detail);
  }
  if (/waiting for locator|aria-ref=/i.test(detail)) {
    const ref = detail.match(/aria-ref=([A-Za-z0-9_-]+)/)?.[1];
    throw new ElementNotFoundError(
      `${ref ? `Element ${ref} is` : "That element is"} not on the page any more. Take a fresh snapshot and use the refs from it.`,
    );
  }
  /*
   * 一个没有指向任何元素的超时（截图、读快照、打开网页时页面一直在忙）不是「元素不在了」（DESIGN.md §101.12）。
   * 以前同一条正则把它也说成「元素不在了，重新快照」，机器人就一直快照 → 又超时 → 又快照，十来步原地打转
   * （2026-10-18 实测 hark.com 登录页：WebGL 壁纸在软件渲染下把页面拖住，截图 / 快照全部超时）。
   */
  if (/Timeout \d+\s*ms exceeded|timed out/i.test(detail)) {
    throw new PageTimeoutError(
      "The page did not respond in time (it may still be loading or busy drawing). Do not repeat the same call in a loop: wait a few seconds and try once more, use computer_read to get the page text, or tell the person the page is not responding.",
    );
  }
  // agent-computer /screenshot: page busy drawing (bounded timeout), not "computer down".
  if (status === 422 || body?.pageTimeout === true) {
    throw new PageTimeoutError(
      detail ||
        "The page did not respond in time (it may still be loading or busy drawing). Do not repeat the same call in a loop: wait a few seconds and try once more, use computer_read to get the page text, or tell the person the page is not responding.",
    );
  }
  // LiveScreen casting or another HTTP capture in flight — clear busy, not an outage.
  if (body?.captureBusy === true) {
    throw new CaptureBusyError(
      detail,
      body.liveCast === true,
      body.userControl === true || body.reason === "user_control",
    );
  }
  throw new ComputerUnavailableError(detail);
}
