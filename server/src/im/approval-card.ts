import type {
  ImActionOutcome,
  ImApprovalCard,
  ImApprovalDecision,
} from "./types";

const APPROVAL_CB_PREFIX = "ca:";
const APPROVE_CODE = "a";
const DENY_CODE = "d";

/** Telegram `callback_data` 上限 64 字节；Discord `custom_id` 上限 100 字符。 */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
export const DISCORD_CUSTOM_ID_MAX_CHARS = 100;

/** 紧凑编码审批按钮回调载荷：`ca:a:<approvalId>` / `ca:d:<approvalId>`（前缀仅 5 字节）。 */
export function encodeApprovalCallback(
  decision: ImApprovalDecision,
  approvalId: string,
): string {
  const id = approvalId.trim();
  const code = decision === "approve" ? APPROVE_CODE : DENY_CODE;
  return `${APPROVAL_CB_PREFIX}${code}:${id}`;
}

/** 解码紧凑审批按钮回调载荷；不匹配或缺少 approvalId 时返回 null。 */
export function decodeApprovalCallback(
  raw: string,
): { decision: ImApprovalDecision; approvalId: string } | null {
  if (!raw.startsWith(APPROVAL_CB_PREFIX)) return null;
  const rest = raw.slice(APPROVAL_CB_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const code = rest.slice(0, sep);
  const approvalId = rest.slice(sep + 1).trim();
  if (!approvalId) return null;
  if (code === APPROVE_CODE) return { decision: "approve", approvalId };
  if (code === DENY_CODE) return { decision: "deny", approvalId };
  return null;
}

export function buildApprovalCard(input: {
  approvalId: string;
  threadId: string;
  title?: string | null;
  summary?: string | null;
}): ImApprovalCard {
  const title = input.title?.trim() || "操作确认";
  const summary =
    input.summary?.trim() || "这一步需要你的确认后才能继续执行。";
  return {
    approvalId: input.approvalId.trim(),
    threadId: input.threadId.trim(),
    title,
    summary,
    approve: { decision: "approve", label: "允许" },
    deny: { decision: "deny", label: "拒绝" },
  };
}

/** 将审批处理结果附加到原卡片/消息正文末尾（避免重复拼接）。 */
export function appendApprovalOutcomeText(
  originalText: string | undefined,
  outcome: ImActionOutcome,
  maxLength = 4000,
): string {
  const base = (originalText ?? "").trim();
  const statusLine = outcome.notice.trim();
  if (!base) return statusLine.slice(0, maxLength);
  if (base.includes(statusLine)) return base.slice(0, maxLength);
  const combined = `${base}\n\n${statusLine}`;
  if (combined.length <= maxLength) return combined;
  const keepBase = Math.max(0, maxLength - statusLine.length - 5);
  return `${base.slice(0, keepBase)}…\n\n${statusLine}`;
}
