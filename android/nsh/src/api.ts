import { host } from "nsh";

export type HostSession = { origin: string; cookie: string };
export type JsonRecord = Record<string, unknown>;

export type AuthHostBridge = {
  call(
    name: string,
    data?: unknown,
    options?: { timeout?: number },
  ): Promise<unknown>;
  post(name: string, data?: unknown): void;
};

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type ApiClientOptions = {
  hostBridge?: AuthHostBridge;
  fetchImpl?: FetchLike;
};

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function isUnauthorizedError(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 401;
}

function asJsonRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function asSession(value: unknown): HostSession {
  const record = asJsonRecord(value);
  const origin =
    typeof record.origin === "string" ? normalizeOrigin(record.origin) : "";
  const cookie = typeof record.cookie === "string" ? record.cookie : "";
  if (!origin) throw new Error("Android 壳没有提供服务器地址。");
  return { origin, cookie };
}

function readSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  return typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : [];
}

export function createApiClient(options: ApiClientOptions = {}) {
  const hostBridge: AuthHostBridge = options.hostBridge ?? host;
  const fetchImpl: FetchLike = options.fetchImpl ?? fetch;
  let inFlightRefresh: {
    origin: string;
    promise: Promise<HostSession | null>;
  } | null = null;

  const safePost = (name: string, payload: unknown) => {
    try {
      hostBridge.post(name, payload);
    } catch {
      // Older shells without newly added host channels safely degrade instead of crashing.
    }
  };

  const session = async (): Promise<HostSession> =>
    asSession(
      await hostBridge.call("chisabot.auth.session", {}, { timeout: 8000 }),
    );

  const parseRefreshedSession = async (
    result: unknown,
    previous: HostSession,
  ): Promise<HostSession | null> => {
    if (result === null || result === undefined || result === false) {
      return null;
    }
    if (result === true) {
      return session().catch(() => null);
    }
    if (typeof result !== "object" || Array.isArray(result)) {
      return null;
    }
    const record = result as JsonRecord;
    if (
      record.ok === false ||
      record.refreshed === false ||
      record.renewed === false
    ) {
      return null;
    }
    const origin =
      typeof record.origin === "string" && normalizeOrigin(record.origin)
        ? normalizeOrigin(record.origin)
        : previous.origin;
    if (typeof record.cookie === "string") {
      if (record.cookie.length > 0 || typeof record.origin === "string") {
        return { origin, cookie: record.cookie };
      }
    }
    if (
      record.ok === true ||
      record.refreshed === true ||
      record.renewed === true
    ) {
      return session().catch(() => null);
    }
    return null;
  };

  const refreshSession = (
    previous: HostSession,
  ): Promise<HostSession | null> => {
    if (inFlightRefresh && inFlightRefresh.origin === previous.origin) {
      return inFlightRefresh.promise;
    }
    let currentPromise: Promise<HostSession | null> | null = null;
    currentPromise = (async (): Promise<HostSession | null> => {
      try {
        const result = await hostBridge.call(
          "chisabot.auth.refresh",
          { origin: previous.origin },
          { timeout: 12000 },
        );
        return await parseRefreshedSession(result, previous);
      } catch {
        // Unmounted host handler (ERR_NSH_HOST_ERROR / ERR_FEATURE_UNAVAILABLE_ON_PLATFORM) or renewal failure.
        return null;
      } finally {
        if (inFlightRefresh?.promise === currentPromise) {
          inFlightRefresh = null;
        }
      }
    })();
    inFlightRefresh = { origin: previous.origin, promise: currentPromise };
    return currentPromise;
  };

  const notifyAuthExpired = (
    origin: string,
    path: string,
    reason: "refresh_failed" | "retry_unauthorized",
  ) => {
    safePost("chisabot.auth.expired", {
      origin,
      path,
      status: 401,
      reason,
    });
  };

  const executeFetch = async (
    auth: HostSession,
    path: string,
    init: RequestInit,
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (auth.cookie) {
      headers.set("Cookie", auth.cookie);
    } else {
      headers.delete("Cookie");
    }
    const response = await fetchImpl(`${auth.origin}${path}`, {
      ...init,
      headers,
    });
    const setCookies = readSetCookies(response);
    if (setCookies.length > 0) {
      safePost("chisabot.auth.setCookies", {
        origin: auth.origin,
        cookies: setCookies,
      });
    }
    return response;
  };

  /**
   * Fetch through NSH's native stack, explicitly carrying the Android shell's session cookie.
   * On HTTP 401, attempts a single host-mediated refresh (`chisabot.auth.refresh`) and 1 retry,
   * then signals `chisabot.auth.expired` if refresh fails or the retry is still unauthorized.
   */
  const apiFetch = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const auth = await session();
    const first = await executeFetch(auth, path, init);
    if (first.status !== 401 || init.signal?.aborted) {
      return first;
    }

    const refreshed = await refreshSession(auth);
    if (!refreshed) {
      notifyAuthExpired(auth.origin, path, "refresh_failed");
      return first;
    }
    if (init.signal?.aborted) {
      return first;
    }

    const retried = await executeFetch(refreshed, path, init);
    if (retried.status === 401) {
      notifyAuthExpired(refreshed.origin, path, "retry_unauthorized");
    }
    return retried;
  };

  const apiJson = async (
    path: string,
    init: Omit<RequestInit, "body"> & { body?: unknown } = {},
  ): Promise<JsonRecord> => {
    const headers = new Headers(init.headers);
    let body = init.body;
    if (body !== undefined && typeof body !== "string") {
      headers.set("content-type", "application/json");
      body = JSON.stringify(body);
    }
    const response = await apiFetch(path, {
      ...init,
      headers,
      body: body as BodyInit | null | undefined,
    });
    const text = await response.text();
    let json: JsonRecord = {};
    try {
      json = text ? asJsonRecord(JSON.parse(text)) : {};
    } catch {
      json = {};
    }
    if (!response.ok) {
      const fallback =
        response.status === 401
          ? "登录已过期，请重新登录。"
          : `HTTP ${response.status}`;
      throw new ApiError(
        response.status,
        typeof json.error === "string" && json.error ? json.error : fallback,
      );
    }
    return json;
  };

  return { session, apiFetch, apiJson };
}

const defaultApi = createApiClient();

export const session = defaultApi.session;
export const apiFetch = defaultApi.apiFetch;
export const apiJson = defaultApi.apiJson;
