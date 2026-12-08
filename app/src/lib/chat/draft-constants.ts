const DAY = 24 * 60 * 60 * 1000;

/** 聊天输入框草稿与草稿附件在本地存储中的保留时长（7 天）。 */
export const DRAFT_TTL_MS = 7 * DAY;

/** 附件草稿提交态追踪信息（由发送链路写入，草稿恢复与 IndexedDB 持久化共用）。 */
export type DraftFileSubmission = {
  threadId: string;
  commandId?: string;
};
