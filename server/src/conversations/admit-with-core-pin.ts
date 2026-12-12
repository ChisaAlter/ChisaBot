import { randomUUID } from "node:crypto";
import type { AbstractAgent, RunAgentInput } from "@ag-ui/client";
import { conversationCommandId } from "../../../shared/conversation-command";
import type { LocalConversationBackend } from "../local-conversations";

type SqlTx = {
  unsafe: <T = unknown[]>(sql: string, params?: unknown[]) => Promise<T>;
};

/**
 * 统一的「入队即原子固定执行核心」助手：
 * 1. 先检查幂等命令是否已受理；
 * 2. 若未受理且需固定核心，在事务外以服务端唯一 `runId` 预解析固定快照（`preparePin`）；
 * 3. 在 `commands.accept()` 同一数据库事务内原子提交核心绑定（`commitPin`），杜绝 `runId` 错位或无绑定命令。
 */
export async function admitCommandWithCorePin<TPrepared>(input: {
  commands: LocalConversationBackend["commands"];
  actorId: string;
  agentId: string;
  agent: AbstractAgent;
  runInput: RunAgentInput;
  skipCorePin?: boolean;
  existingCommand?: Awaited<
    ReturnType<LocalConversationBackend["commands"]["get"]>
  >;
  preparePin?: (ctx: {
    actorId: string;
    agentId: string;
    agent: AbstractAgent;
    threadId: string;
    runId: string;
  }) => Promise<TPrepared | null | undefined>;
  commitPin?: (prepared: TPrepared, tx: SqlTx) => Promise<unknown>;
}) {
  const {
    commands,
    actorId,
    agentId,
    agent,
    runInput,
    skipCorePin,
    preparePin,
    commitPin,
  } = input;

  const messageId = runInput.messages.findLast((m) => m.role === "user")?.id;
  const accepted =
    input.existingCommand !== undefined
      ? input.existingCommand
      : !skipCorePin && messageId && preparePin && commitPin
        ? await commands.get(
            actorId,
            runInput.threadId,
            conversationCommandId(messageId, runInput.forwardedProps),
          )
        : undefined;

  if (!skipCorePin && !accepted && preparePin && commitPin) {
    const serverRunId = randomUUID();
    const prepared = await preparePin({
      actorId,
      agentId,
      agent,
      threadId: runInput.threadId,
      runId: serverRunId,
    });
    return commands.accept(
      actorId,
      agentId,
      runInput,
      prepared
        ? {
            runId: serverRunId,
            onAcceptedInTx: async (_record, tx) => {
              await commitPin(prepared, tx);
            },
          }
        : { runId: serverRunId },
    );
  }

  return commands.accept(actorId, agentId, runInput);
}
