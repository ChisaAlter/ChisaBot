import type { MiddlewareHandler } from "hono";
import { logger } from "../lib/logger";
import { normalizeRoute, recordHttpRequest } from "./metrics";
import {
  bindRequestId,
  currentRequestContext,
  newRequestId,
  type RequestContext,
  requestIdFor,
  runWithRequestContext,
} from "./request-context";

export type { RequestContext };
export { currentRequestContext, requestIdFor };

export function createRequestObservabilityMiddleware(options?: {
  log?: (line: string) => void;
  now?: () => number;
}): MiddlewareHandler {
  const now = options?.now ?? (() => performance.now());
  const log = options?.log ?? ((line: string) => logger.info(line));
  return async (context, next) => {
    const start = now();
    const incoming = context.req.header("x-request-id");
    const requestId =
      incoming && /^[A-Za-z0-9._-]{8,128}$/.test(incoming)
        ? incoming
        : newRequestId();
    bindRequestId(context.req.raw, requestId);
    context.header("x-request-id", requestId);
    const requestState: RequestContext = {
      requestId,
      method: context.req.method,
      path: context.req.path,
      route: "",
    };
    let failed = false;
    try {
      await runWithRequestContext(requestState, () => next());
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const durationMs = Math.max(0, Math.round(now() - start));
      const status = failed ? 500 : (context.res?.status ?? 200);
      const routePath = context.req.routePath;
      const route =
        routePath && routePath !== "/*"
          ? routePath
          : normalizeRoute(context.req.path);
      requestState.route = route;
      recordHttpRequest(context.req.method, status, durationMs, route);
      if (process.env.CHISABOT_ACCESS_LOG !== "off") {
        log(
          JSON.stringify({
            type: "http-access",
            requestId,
            method: context.req.method,
            path: context.req.path,
            route,
            status,
            durationMs,
          }),
        );
      }
    }
  };
}
