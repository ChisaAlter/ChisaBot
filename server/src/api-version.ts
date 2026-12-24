import type { MiddlewareHandler } from "hono";
import {
  API_VERSION_POLICY,
  type ApiVersionPolicy,
  negotiateApiVersion,
} from "../../shared/api-version";

function mergeVary(existing: string | null, required: string): string {
  const values = new Set<string>();
  for (const part of `${existing ?? ""},${required}`.split(",")) {
    const trimmed = part.trim();
    if (trimmed) values.add(trimmed);
  }
  return [...values].join(", ");
}

/**
 * Applies API version negotiation to every `/api/*` request (docs/api-versioning.md).
 * Successful responses advertise the negotiated version; malformed or unsupported requests are
 * rejected before reaching route handlers.
 */
export function createApiVersionMiddleware(
  policy: ApiVersionPolicy = API_VERSION_POLICY,
): MiddlewareHandler {
  return async (context, next) => {
    const result = negotiateApiVersion(
      {
        header: (name) => context.req.header(name) ?? null,
        query: (name) => context.req.query(name) ?? null,
      },
      policy,
    );
    if (!result.ok) {
      const response = context.json(
        {
          error: result.error,
          code: result.reason,
          apiVersion: policy.currentVersion,
          supportedApiVersions: [...policy.supportedVersions],
        },
        result.status,
      );
      for (const [name, value] of Object.entries(result.headers)) {
        if (name === "vary") continue;
        response.headers.set(name, value);
      }
      response.headers.set(
        "vary",
        mergeVary(response.headers.get("vary"), result.headers.vary ?? ""),
      );
      return response;
    }
    for (const [name, value] of Object.entries(result.headers)) {
      if (name === "vary") continue;
      context.header(name, value);
    }
    await next();
    const response = context.res;
    if (!response) return;
    try {
      response.headers.set(
        "vary",
        mergeVary(response.headers.get("vary"), result.headers.vary ?? ""),
      );
    } catch {
      /* immutable response headers: the negotiated version header is still set */
    }
  };
}
