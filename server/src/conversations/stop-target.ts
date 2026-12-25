import type { ConversationCommands } from "./commands";

type StopTarget =
  | { ok: true; runId?: string }
  | { ok: false; status: 400 | 409; error: string };

/** Only old clients send an empty request. Never turn an invalid or early ID into a thread-wide stop. */
export async function resolveStopTarget(
  request: Request,
  commands: Pick<ConversationCommands, "get" | "resolveExecutionRunId">,
  actorId: string,
  threadId: string,
): Promise<StopTarget> {
  const invalid = { ok: false, status: 400, error: "Invalid stop target." } as const;
  const raw = await request.text();
  if (!raw) return { ok: true };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return invalid;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid;
  if (!Object.keys(body).length) return { ok: true };
  if ("runId" in body && !("commandId" in body)) {
    if (typeof body.runId !== "string" || !body.runId.trim()) return invalid;
    // 客户端可能只拿到命令的 run_id；Stop 必须落到真正执行这一轮的进程上。
    const executionRunId = await commands
      .resolveExecutionRunId(threadId, body.runId)
      .catch(() => null);
    return { ok: true, runId: executionRunId ?? body.runId };
  }
  if (!("commandId" in body) || "runId" in body ||
    typeof body.commandId !== "string" || !body.commandId.trim()) return invalid;
  const command = await commands.get(actorId, threadId, body.commandId);
  if (!command) {
    return { ok: false, status: 409, error: "Command is not admitted yet." };
  }
  return { ok: true, runId: command.execution_run_id ?? command.run_id };
}
