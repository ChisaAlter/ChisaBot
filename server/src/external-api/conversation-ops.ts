import { randomUUID } from "node:crypto";
import type { Hono as HonoApp } from "hono";
import type {
  ExternalApiBotView,
  ExternalApiConversationListResponse,
  ExternalApiConversationResponse,
  ExternalApiConversationView,
  ExternalApiSendMessageResponse,
} from "../../../shared/external-api";
import { isPlainRecord } from "../../../shared/record-guards";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AuthenticatedActor } from "../auth/guards";
import { setVerifiedConversationContext } from "../conversations/request-context";
import type { LocalConversationBackend } from "../local-conversations";

export const MAX_MESSAGE_CHARS = 100_000;
const THREAD_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export class ExternalApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ExternalApiError";
  }
}

export type ConversationOpsDeps = {
  localBackend?: LocalConversationBackend;
  conversationHandler?: HonoApp;
  agentProfileStore?: AgentProfileStore;
  now?: () => number;
};

function errorStatus(error: unknown): number | null {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status <= 599) {
      return status;
    }
  }
  return null;
}

function requireBackend(deps: ConversationOpsDeps): LocalConversationBackend {
  if (!deps.localBackend) {
    throw new ExternalApiError(
      503,
      "conversations_unavailable",
      "Conversations are unavailable.",
    );
  }
  return deps.localBackend;
}

function requireHandler(deps: ConversationOpsDeps): HonoApp {
  if (!deps.conversationHandler) {
    throw new ExternalApiError(
      503,
      "conversations_unavailable",
      "Conversations are unavailable.",
    );
  }
  return deps.conversationHandler;
}

export function conversationView(thread: {
  id: string;
  name: string | null;
  agentId: string;
  createdById: string;
  organizationId: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}): ExternalApiConversationView {
  return {
    id: thread.id,
    name: thread.name,
    agentId: thread.agentId,
    createdById: thread.createdById,
    organizationId: thread.organizationId,
    archived: thread.archived,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

export async function listBotsForActor(
  agentProfileStore: AgentProfileStore | undefined,
  actor: AuthenticatedActor,
): Promise<ExternalApiBotView[]> {
  const bots = agentProfileStore ? await agentProfileStore.list(actor) : [];
  return bots.map((bot) => ({
    id: bot.id,
    name: bot.name,
    title: bot.title,
    roleDescription: bot.roleDescription,
    visibility: bot.visibility,
    systemOwned: bot.systemOwned,
    hidden: bot.hidden,
    pinned: bot.pinned,
    endpoint: bot.endpoint,
    hasAuth: bot.hasAuth,
  }));
}

export async function listConversationsForActor(
  deps: ConversationOpsDeps,
  actor: AuthenticatedActor,
  query: {
    limit?: string | null;
    cursor?: string | null;
    agentId?: string | null;
    includeArchived?: boolean;
  } = {},
): Promise<ExternalApiConversationListResponse> {
  const backend = requireBackend(deps);
  const target = new URL("http://localhost/api/conversations/threads");
  if (query.limit) target.searchParams.set("limit", query.limit);
  if (query.cursor) target.searchParams.set("cursor", query.cursor);
  if (query.agentId) target.searchParams.set("agentId", query.agentId);
  if (query.includeArchived) target.searchParams.set("includeArchived", "true");
  const response = await backend.handle(
    new Request(target, { method: "GET" }),
    actor.id,
  );
  if (!response) {
    throw new ExternalApiError(
      503,
      "conversations_unavailable",
      "Conversations are unavailable.",
    );
  }
  const body = (await response.json().catch(() => null)) as {
    threads?: unknown;
    nextCursor?: unknown;
    error?: unknown;
    code?: unknown;
  } | null;
  if (!response.ok) {
    throw new ExternalApiError(
      response.status,
      typeof body?.code === "string" ? body.code : "conversation_list_failed",
      typeof body?.error === "string"
        ? body.error
        : "Could not list conversations.",
    );
  }
  return {
    conversations: Array.isArray(body?.threads)
      ? (body.threads as ExternalApiConversationView[])
      : [],
    nextCursor: typeof body?.nextCursor === "string" ? body.nextCursor : null,
  };
}

export async function getConversationForActor(
  deps: ConversationOpsDeps,
  actor: AuthenticatedActor,
  threadId: string,
  limit?: number,
): Promise<ExternalApiConversationResponse> {
  const backend = requireBackend(deps);
  let thread: Awaited<
    ReturnType<LocalConversationBackend["client"]["getThread"]>
  >;
  try {
    thread = await backend.client.getThread({ threadId, userId: actor.id });
  } catch (error) {
    if (errorStatus(error) === 404) {
      throw new ExternalApiError(
        404,
        "conversation_not_found",
        "Conversation not found.",
      );
    }
    throw error;
  }
  const { messages } = await backend.client.getThreadMessages({
    threadId,
    userId: actor.id,
  });
  const bounded =
    limit !== undefined && messages.length > limit
      ? messages.slice(-limit)
      : messages;
  return { conversation: conversationView(thread), messages: bounded };
}

export async function createConversationForActor(
  deps: ConversationOpsDeps,
  actor: AuthenticatedActor,
  rawBody: unknown,
): Promise<ExternalApiConversationView> {
  const backend = requireBackend(deps);
  if (!isPlainRecord(rawBody)) {
    throw new ExternalApiError(400, "invalid_body", "A JSON body is required.");
  }
  const agentId =
    typeof rawBody.agentId === "string" ? rawBody.agentId.trim() : "";
  if (!agentId || agentId.length > 256) {
    throw new ExternalApiError(400, "invalid_agent", "agentId is required.");
  }
  if (deps.agentProfileStore) {
    const bot = await deps.agentProfileStore.get(actor, agentId);
    if (!bot) {
      throw new ExternalApiError(404, "bot_not_found", "Bot not found.");
    }
  }
  let threadId: string;
  if (rawBody.threadId !== undefined) {
    if (
      typeof rawBody.threadId !== "string" ||
      !THREAD_ID_PATTERN.test(rawBody.threadId)
    ) {
      throw new ExternalApiError(
        400,
        "invalid_thread_id",
        "threadId must be 1-128 characters of letters, digits, '.', '_', ':' or '-'.",
      );
    }
    threadId = rawBody.threadId;
  } else {
    threadId = `ext-${randomUUID()}`;
  }
  if (
    rawBody.name !== undefined &&
    rawBody.name !== null &&
    (typeof rawBody.name !== "string" || rawBody.name.length > 200)
  ) {
    throw new ExternalApiError(
      400,
      "invalid_name",
      "name must be text of at most 200 characters.",
    );
  }
  let thread: Awaited<
    ReturnType<LocalConversationBackend["client"]["getOrCreateThread"]>
  >;
  try {
    thread = await backend.client.getOrCreateThread({
      threadId,
      userId: actor.id,
      agentId,
    });
  } catch (error) {
    if (errorStatus(error) === 404) {
      throw new ExternalApiError(
        404,
        "conversation_not_found",
        "Conversation not found.",
      );
    }
    throw error;
  }
  if (typeof rawBody.name === "string") {
    const patch = await backend.handle(
      new Request(
        `http://localhost/api/conversations/threads/${encodeURIComponent(threadId)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: rawBody.name }),
        },
      ),
      actor.id,
    );
    if (patch) {
      const patched = (await patch.json().catch(() => null)) as {
        thread?: typeof thread;
        error?: unknown;
        code?: unknown;
      } | null;
      if (!patch.ok) {
        throw new ExternalApiError(
          patch.status,
          typeof patched?.code === "string"
            ? patched.code
            : "conversation_rename_failed",
          typeof patched?.error === "string"
            ? patched.error
            : "Could not name the conversation.",
        );
      }
      if (patched?.thread) thread = patched.thread;
    }
  }
  return conversationView(thread);
}

export async function sendMessageForActor(
  deps: ConversationOpsDeps,
  actor: AuthenticatedActor,
  threadId: string,
  rawBody: unknown,
): Promise<ExternalApiSendMessageResponse> {
  const backend = requireBackend(deps);
  const handler = requireHandler(deps);
  if (!isPlainRecord(rawBody)) {
    throw new ExternalApiError(400, "invalid_body", "A JSON body is required.");
  }
  const text = typeof rawBody.text === "string" ? rawBody.text : "";
  if (!text.trim()) {
    throw new ExternalApiError(400, "invalid_text", "text is required.");
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new ExternalApiError(
      400,
      "text_too_long",
      `text must be at most ${MAX_MESSAGE_CHARS} characters.`,
    );
  }
  const requestedAgent =
    typeof rawBody.agentId === "string" ? rawBody.agentId.trim() : undefined;
  const messageId =
    typeof rawBody.messageId === "string" && rawBody.messageId.trim()
      ? rawBody.messageId.trim()
      : `ext-${randomUUID()}`;
  if (!MESSAGE_ID_PATTERN.test(messageId)) {
    throw new ExternalApiError(
      400,
      "invalid_message_id",
      "messageId must be 1-128 characters of letters, digits, '.', '_', ':' or '-'.",
    );
  }
  let thread: Awaited<
    ReturnType<LocalConversationBackend["client"]["getThread"]>
  > | null = null;
  try {
    thread = await backend.client.getThread({ threadId, userId: actor.id });
  } catch (error) {
    if (errorStatus(error) !== 404) throw error;
  }
  if (!thread) {
    if (!requestedAgent) {
      throw new ExternalApiError(
        404,
        "conversation_not_found",
        "Conversation not found. Provide agentId to create it on first send.",
      );
    }
    if (deps.agentProfileStore) {
      const bot = await deps.agentProfileStore.get(actor, requestedAgent);
      if (!bot) {
        throw new ExternalApiError(404, "bot_not_found", "Bot not found.");
      }
    }
    thread = await backend.client.getOrCreateThread({
      threadId,
      userId: actor.id,
      agentId: requestedAgent,
    });
  } else if (requestedAgent && requestedAgent !== thread.agentId) {
    throw new ExternalApiError(
      400,
      "agent_mismatch",
      "agentId does not match the conversation's bot.",
    );
  }
  const runId = randomUUID();
  const forward = new Request(
    `http://localhost/api/conversations/${encodeURIComponent(threadId)}/commands`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        agentId: thread.agentId,
        input: {
          threadId,
          runId,
          messages: [{ id: messageId, role: "user", content: text }],
          tools: [],
          context: [],
        },
      }),
    },
  );
  setVerifiedConversationContext(forward, {
    actor: { id: actor.id, role: actor.role },
  });
  const response = await handler.fetch(forward);
  const result = (await response.json().catch(() => null)) as {
    commandId?: unknown;
    runId?: unknown;
    status?: unknown;
    error?: unknown;
    code?: unknown;
  } | null;
  if (!response.ok) {
    throw new ExternalApiError(
      response.status,
      typeof result?.code === "string" ? result.code : "send_failed",
      typeof result?.error === "string"
        ? result.error
        : "Conversation request failed.",
    );
  }
  return {
    accepted: true,
    threadId,
    commandId:
      typeof result?.commandId === "string" ? result.commandId : messageId,
    runId: typeof result?.runId === "string" ? result.runId : runId,
    status: typeof result?.status === "string" ? result.status : "accepted",
  };
}

export async function getConversationEventsForActor(
  deps: ConversationOpsDeps,
  actor: AuthenticatedActor,
  threadId: string,
): Promise<{ events: unknown[] }> {
  const backend = requireBackend(deps);
  try {
    await backend.client.getThread({ threadId, userId: actor.id });
  } catch (error) {
    if (errorStatus(error) === 404) {
      throw new ExternalApiError(
        404,
        "conversation_not_found",
        "Conversation not found.",
      );
    }
    throw error;
  }
  const response = await backend.handle(
    new Request(
      `http://localhost/api/conversations/threads/${encodeURIComponent(threadId)}/events`,
      { method: "GET" },
    ),
    actor.id,
  );
  if (!response) {
    throw new ExternalApiError(
      503,
      "conversations_unavailable",
      "Conversations are unavailable.",
    );
  }
  const body = (await response.json().catch(() => null)) as {
    events?: unknown;
    error?: unknown;
    code?: unknown;
  } | null;
  if (!response.ok) {
    throw new ExternalApiError(
      response.status,
      typeof body?.code === "string" ? body.code : "events_unavailable",
      typeof body?.error === "string"
        ? body.error
        : "Could not read conversation events.",
    );
  }
  return { events: Array.isArray(body?.events) ? body.events : [] };
}

export async function conversationEventsResponse(
  deps: ConversationOpsDeps,
  actor: AuthenticatedActor,
  threadId: string,
  options: { commandId?: string; lastEventId?: string } = {},
): Promise<Response> {
  const backend = requireBackend(deps);
  const handler = requireHandler(deps);
  let thread: Awaited<
    ReturnType<LocalConversationBackend["client"]["getThread"]>
  >;
  try {
    thread = await backend.client.getThread({ threadId, userId: actor.id });
  } catch (error) {
    if (errorStatus(error) === 404) {
      throw new ExternalApiError(
        404,
        "conversation_not_found",
        "Conversation not found.",
      );
    }
    throw error;
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (options.lastEventId) headers["last-event-id"] = options.lastEventId;
  const forward = options.commandId
    ? new Request(
        `http://localhost/api/conversations/${encodeURIComponent(threadId)}/events`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            commandId: options.commandId,
            ...(options.lastEventId
              ? { lastEventId: options.lastEventId }
              : {}),
          }),
        },
      )
    : new Request(
        `http://localhost/api/conversations/agent/${encodeURIComponent(thread.agentId)}/connect`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            threadId,
            ...(options.lastEventId
              ? { lastEventId: options.lastEventId }
              : {}),
          }),
        },
      );
  setVerifiedConversationContext(forward, {
    actor: { id: actor.id, role: actor.role },
  });
  return handler.fetch(forward);
}
