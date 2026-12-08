import type { MiddlewareHandler } from "hono";
import type { AgentProfileStore } from "../agents/profile-store";
import { runtimeRun } from "../agents/runtime-path";
import type { AppVariables } from "../auth/guards";
import type { LocalConversationBackend } from "../local-conversations";
import {
  setVerifiedConversationContext,
  type VerifiedConversationContext,
} from "./request-context";

/**
 * Owner-scoped guard middleware for `/api/conversations/*` in local runtime mode.
 * Verifies actor ownership of target bot and thread before forwarding to the conversation handler.
 */
export function createLocalConversationGuardMiddleware(options: {
  localBackend: LocalConversationBackend;
  agentProfileStore?: AgentProfileStore;
}): MiddlewareHandler<{ Variables: AppVariables }> {
  const { localBackend, agentProfileStore } = options;

  return async (context, next) => {
    const actor = context.var.actor;
    const request = context.req.raw;
    const localResponse = await localBackend.handle(request, actor.id);
    if (localResponse) return localResponse;

    const verified: VerifiedConversationContext = {
      actor: { id: actor.id, role: actor.role },
    };
    setVerifiedConversationContext(request, verified);

    const action = runtimeRun(context.req.path);
    const segments = context.req.path.split("/").filter(Boolean);
    const count = segments.length;
    const stopAgentSegment = count >= 4 ? segments[count - 3] : undefined;
    const stopThreadSegment = count >= 4 ? segments[count - 1] : undefined;
    const stop =
      count >= 4 &&
      segments[count - 4] === "agent" &&
      segments[count - 2] === "stop" &&
      stopAgentSegment !== undefined &&
      stopThreadSegment !== undefined
        ? { agentId: stopAgentSegment, threadId: stopThreadSegment }
        : undefined;

    if (action || stop) {
      try {
        const agentId =
          action?.agentId ??
          (stop ? decodeURIComponent(stop.agentId) : undefined);
        if (agentId === undefined) {
          throw new Error("Expected action or stop route target.");
        }
        if (
          agentProfileStore &&
          !(await agentProfileStore.get(actor, agentId))
        ) {
          return context.json({ error: "That Bot is not available." }, 404);
        }
        let threadId: unknown;
        if (stop) {
          threadId = decodeURIComponent(stop.threadId);
        } else {
          const body = await request
            .clone()
            .json()
            .catch(() => null);
          verified.hasParsedBody = true;
          verified.parsedBody = body;
          threadId = body?.threadId;
        }
        if (
          typeof threadId !== "string" ||
          !threadId.trim() ||
          threadId.length > 256
        ) {
          return context.json({ error: "A valid threadId is required." }, 400);
        }
        if (action?.action === "run" || action?.action === "connect") {
          await localBackend.client.getOrCreateThread({
            threadId,
            userId: actor.id,
            agentId,
          });
          verified.ensuredThread = {
            threadId,
            userId: actor.id,
            agentId,
          };
        } else {
          const thread = await localBackend.client.getThread({
            threadId,
            userId: actor.id,
          });
          if (thread.agentId !== agentId) {
            return context.json({ error: "Thread access denied." }, 404);
          }
          if (stop) {
            verified.verifiedStopThread = {
              threadId,
              userId: actor.id,
              agentId,
            };
          }
        }
      } catch (error) {
        const status =
          error instanceof Error && "status" in error
            ? error.status
            : undefined;
        if (status !== 403 && status !== 404 && status !== 409) {
          return context.json(
            { error: "Local conversation storage is unavailable." },
            503,
          );
        }
        return context.json(
          { error: "Thread access denied." },
          status === 409 ? 409 : 404,
        );
      }
    }

    await next();
    if (context.req.path.endsWith("/info") && context.res.ok) {
      const info = await context.res.json();
      context.res = Response.json(
        {
          ...info,
          threadEndpoints: {
            list: true,
            inspect: true,
            mutations: false,
            realtimeMetadata: false,
          },
          telemetryDisabled: true,
        },
        { status: context.res.status, headers: context.res.headers },
      );
    }
  };
}
