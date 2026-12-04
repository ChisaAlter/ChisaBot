import type { ChisaBotRole } from "../auth/roles";

export type VerifiedConversationContext = {
  actor: { id: string; role: ChisaBotRole };
  hasParsedBody?: boolean;
  parsedBody?: unknown;
  ensuredThread?: { threadId: string; userId: string; agentId: string };
  verifiedStopThread?: { threadId: string; userId: string; agentId: string };
};

const verifiedConversationRequests = new WeakMap<
  Request,
  VerifiedConversationContext
>();

export function setVerifiedConversationContext(
  request: Request,
  context: VerifiedConversationContext,
): void {
  verifiedConversationRequests.set(request, context);
}

export function getVerifiedConversationContext(
  request: Request,
): VerifiedConversationContext | undefined {
  return verifiedConversationRequests.get(request);
}
