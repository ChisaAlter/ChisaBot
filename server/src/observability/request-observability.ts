import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { recordHttpRequest } from "./metrics";

const requestIds = new WeakMap<Request, string>();

export function requestIdFor(request: Request): string | undefined {
  return requestIds.get(request);
}

export function createRequestObservabilityMiddleware(options?: {
  log?: (line: string) => void;
  now?: () => number;
}): MiddlewareHandler {
  const now = options?.now ?? (() => performance.now());
  const log = options?.log ?? ((line: string) => console.info(line));
  return async (context, next) => {
    const start = now();
    const incoming = context.req.header("x-request-id");
    const requestId =
      incoming && /^[A-Za-z0-9._-]{8,128}$/.test(incoming)
        ? incoming
        : randomUUID();
    requestIds.set(context.req.raw, requestId);
    context.header("x-request-id", requestId);
    let failed = false;
    try {
      await next();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const durationMs = Math.max(0, Math.round(now() - start));
      const status = failed ? 500 : (context.res?.status ?? 200);
      recordHttpRequest(context.req.method, status, durationMs);
      if (process.env.CHISABOT_ACCESS_LOG !== "off") {
        log(
          JSON.stringify({
            type: "http-access",
            requestId,
            method: context.req.method,
            path: context.req.path,
            status,
            durationMs,
          }),
        );
      }
    }
  };
}
