/**
 * CB-150: the server-written sentence for a stopped turn that never produced an answer.
 *
 * It is an ordinary assistant row so every client and every reload has something to show; the id
 * prefix lets the web transcript treat it as the stop explanation rather than as the answer itself.
 */
export const STOPPED_EMPTY_REPLY_ID_PREFIX = "stopped-empty-reply:";
export const STOPPED_EMPTY_REPLY_TEXT =
  "抱歉，这一轮在形成完整回答前停止了，没有留下最终回答。已经完成的部分会保留；可以重试这一问题，或继续发新消息。";

export function stoppedEmptyReplyMessageId(runId: string): string {
  return `${STOPPED_EMPTY_REPLY_ID_PREFIX}${runId}`;
}

export function isStoppedEmptyReplyId(id: string): boolean {
  return id.startsWith(STOPPED_EMPTY_REPLY_ID_PREFIX);
}
