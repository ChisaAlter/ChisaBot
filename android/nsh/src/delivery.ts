import { type ChatMessage, messageInputShape, uuid } from "./messages";

type UserMessage = Extract<ChatMessage, { kind: "user" }>;

/** The serialized request, including both IDs, stays unchanged across lost receipts. */
export type Submission = {
  threadId: string;
  user: UserMessage;
  draftRevision: number | null;
  body: string;
};

export type Admission = { commandId: string; runId: string };
type Delivery =
  | { kind: "accepted"; admission: Admission; stream?: Response }
  | { kind: "rejected"; message: string }
  | { kind: "unknown" | "notFound" };

type RequestApi = (path: string, init: RequestInit) => Promise<Response>;

export function prepareSubmission(
  agentId: string,
  threadId: string,
  history: readonly ChatMessage[],
  text: string,
  draftRevision: number | null,
): Submission {
  const user: UserMessage = {
    kind: "user",
    id: uuid(),
    role: "user",
    text,
    mine: true,
    createdAt: new Date().toISOString(),
  };
  const messages = [user, ...history]
    .reverse()
    .map(messageInputShape)
    .filter((message) => message !== null);
  return {
    threadId,
    user,
    draftRevision,
    body: JSON.stringify({
      agentId,
      input: { threadId, runId: uuid(), messages, tools: [], context: [] },
    }),
  };
}

export function includeAccepted(
  history: readonly ChatMessage[],
  user: UserMessage,
): ChatMessage[] {
  return history.some((message) => message.id === user.id)
    ? [...history]
    : [user, ...history];
}

async function readReceipt(response: Response, commandId: string) {
  const receipt = await response.json().catch(() => null);
  if (
    receipt?.accepted === true &&
    receipt.commandId === commandId &&
    typeof receipt.runId === "string" &&
    receipt.runId
  ) {
    return { commandId, runId: receipt.runId as string };
  }
  return null;
}

/** An absent receipt isn't a rejection: an earlier request may still arrive. */
export async function deliver(
  submission: Submission,
  mode: "send" | "check" | "retry",
  request: RequestApi,
  signal: AbortSignal,
): Promise<Delivery> {
  const commandId = submission.user.id;
  const path = `/api/conversations/${encodeURIComponent(submission.threadId)}/commands`;
  const check = async (): Promise<Delivery> => {
    if (signal.aborted) return { kind: "unknown" };
    const response = await request(`${path}/${encodeURIComponent(commandId)}`, {
      signal,
    }).catch(() => null);
    if (response?.status === 404) return { kind: "notFound" };
    const admission = response?.ok && (await readReceipt(response, commandId));
    return admission ? { kind: "accepted", admission } : { kind: "unknown" };
  };

  if (mode !== "send") {
    const existing = await check();
    if (mode === "check" || existing.kind !== "notFound") return existing;
  }
  if (signal.aborted) return { kind: "unknown" };
  const response = await request(path, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    },
    body: submission.body,
  }).catch(() => null);
  if (!response || response.status >= 500 || response.status === 408) return check();
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    return {
      kind: "rejected",
      message:
        typeof failure?.error === "string" && failure.error
          ? failure.error
          : response.status === 401
            ? "登录已过期，请重新登录。"
            : `服务器拒收了这条消息（HTTP ${response.status}）。`,
    };
  }
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const runId = response.headers.get("x-chisabot-run-id");
    if (runId && response.headers.get("x-chisabot-command-id") === commandId) {
      return { kind: "accepted", admission: { commandId, runId }, stream: response };
    }
    await response.body?.cancel().catch(() => {});
    return check();
  }
  const admission = await readReceipt(response, commandId);
  return admission ? { kind: "accepted", admission } : check();
}
