import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const requestIds = new WeakMap<Request, string>();

export type RequestContext = {
  requestId: string;
  method: string;
  path: string;
  route: string;
};

const requestContext = new AsyncLocalStorage<RequestContext>();

export function requestIdFor(request: Request): string | undefined {
  return requestIds.get(request);
}

export function bindRequestId(request: Request, requestId: string): void {
  requestIds.set(request, requestId);
}

export function newRequestId(): string {
  return randomUUID();
}

export function currentRequestContext(): RequestContext | undefined {
  return requestContext.getStore();
}

export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T,
): T {
  return requestContext.run(context, fn);
}
