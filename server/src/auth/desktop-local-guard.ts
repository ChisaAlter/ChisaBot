import { timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { DEV_ACTOR } from "./dev-actor";
import type { AppVariables } from "./guards";

export const DESKTOP_LOCAL_COOKIE_NAME = "chisabot_local_token";
export const DESKTOP_LOCAL_HEADER_NAME = "x-chisabot-local-token";

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Builds the normalized allowlist of loopback origins allowed to talk to the embedded desktop local server.
 */
export function buildDesktopLocalAllowedOrigins(
  port: number,
  extraOrigins: readonly string[] = [],
): ReadonlySet<string> {
  const allowed = new Set<string>();
  const defaults = [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ];
  for (const candidate of [...defaults, ...extraOrigins]) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) allowed.add(normalized);
  }
  return allowed;
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key !== name) continue;
    const rawValue = trimmed.slice(eqIdx + 1).trim();
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}

/** Constant-time UTF-8 token comparison using `node:crypto.timingSafeEqual`. */
export function constantTimeTokenEqual(
  expected: string,
  actual: string,
): boolean {
  if (!expected || !actual) return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.byteLength !== actualBuf.byteLength) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Verifies the desktop-local session token from either `X-ChisaBot-Local-Token` header or
 * `chisabot_local_token` cookie. When the explicit header is provided, it takes precedence.
 */
export function verifyDesktopLocalToken(
  headers: Headers,
  expectedToken: string,
): boolean {
  if (!expectedToken) return false;
  const headerToken = headers.get(DESKTOP_LOCAL_HEADER_NAME)?.trim();
  if (headerToken !== undefined && headerToken !== "") {
    return constantTimeTokenEqual(expectedToken, headerToken);
  }
  const cookieToken = readCookie(
    headers.get("cookie"),
    DESKTOP_LOCAL_COOKIE_NAME,
  );
  if (!cookieToken) return false;
  return constantTimeTokenEqual(expectedToken, cookieToken);
}

/**
 * Verifies the `Origin` header against the allowed loopback origins set.
 * Returns `true` when `Origin` is absent (non-browser callers like Electron main process / device agent)
 * or when it matches an allowed loopback origin.
 */
export function verifyDesktopLocalOrigin(
  headers: Headers,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const rawOrigin = headers.get("origin");
  if (rawOrigin === null || rawOrigin.trim() === "") return true;
  const normalized = normalizeOrigin(rawOrigin);
  if (!normalized) return false;
  return allowedOrigins.has(normalized);
}

export type DesktopLocalCheckResult =
  | { ok: true }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Full desktop-local request guard: verifies Origin on state-changing HTTP methods and verifies
 * the per-launch session token via constant-time comparison.
 */
export function verifyDesktopLocalRequest(
  request: Pick<Request, "method" | "headers">,
  expectedToken: string,
  allowedOrigins: ReadonlySet<string>,
): DesktopLocalCheckResult {
  if (
    STATE_CHANGING_METHODS.has(request.method.toUpperCase()) &&
    !verifyDesktopLocalOrigin(request.headers, allowedOrigins)
  ) {
    return {
      ok: false,
      status: 403,
      error: "跨源请求被本地安全策略拒绝。",
    };
  }
  if (!verifyDesktopLocalToken(request.headers, expectedToken)) {
    return {
      ok: false,
      status: 401,
      error: "本地会话未授权。",
    };
  }
  return { ok: true };
}

/**
 * Hono `requireUser` middleware for embedded Electron desktop-local mode:
 * - Constant-time check on `chisabot_local_token` cookie or `X-ChisaBot-Local-Token` header;
 * - Rejects missing/invalid tokens with `401 { error: "本地会话未授权。" }`;
 * - Rejects cross-origin state-changing requests (`POST`/`PUT`/`PATCH`/`DELETE`) whose `Origin`
 *   is present and not in `allowedOrigins`;
 * - Sets `actor = DEV_ACTOR`.
 */
export function createDesktopLocalRequireUser(
  token: string,
  allowedOrigins: ReadonlySet<string> | readonly string[],
): MiddlewareHandler<{ Variables: AppVariables }> {
  const originSet: ReadonlySet<string> = Array.isArray(allowedOrigins)
    ? new Set(
        (allowedOrigins as readonly string[])
          .map((entry) => normalizeOrigin(entry))
          .filter((entry): entry is string => entry !== null),
      )
    : (allowedOrigins as ReadonlySet<string>);

  return async (context, next) => {
    const verdict = verifyDesktopLocalRequest(
      context.req.raw,
      token,
      originSet,
    );
    if (!verdict.ok) {
      return context.json({ error: verdict.error }, verdict.status);
    }
    context.set("actor", DEV_ACTOR);
    await next();
  };
}
