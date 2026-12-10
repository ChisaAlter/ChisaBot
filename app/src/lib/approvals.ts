import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
export type ApprovalDecision =
  | "allow_once"
  | "allow_session"
  | "allow_always"
  | "deny"
  | "handled";
export type BulkApprovalDecision = Exclude<ApprovalDecision, "handled">;
export type BulkApprovalDecisionItem = {
  id: string;
  ok: boolean;
  status?: string;
  error?: string;
};
export type BulkApprovalDecisionResult = {
  results: BulkApprovalDecisionItem[];
  succeeded: number;
  failed: number;
};
export type RuleBehaviour = "allow" | "pre_approved" | "ask" | "hand_off";
export type HostCommandPolicy = "ask" | "allow" | "never";
export type ApprovalRuleInput = {
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
};
type ApprovalRuleRow = ApprovalRuleInput & { id: string };
export type ApprovalInboxData = {
  enabled: boolean;
  requests: {
    id: string;
    status: string;
    createdAt: string;
    /** 后台并行任务触发审批时的来源归属（供 DecisionCard `.decision-origin-row` 展示）。 */
    originTaskId?: string | null;
    originTaskTitle?: string | null;
    replyToMessageId?: string | null;
    replyToExcerpt?: string | null;
    action: {
      botId: string;
      toolRef: string;
      effect: string;
      scope: string;
      threadId: string;
      toolCallId?: string;
      args: unknown;
      target: unknown;
      policy?: {
        behaviour: "allow" | "ask" | "hand_off" | "deny";
        source: string;
        reason: string;
      };
    };
  }[];
  rules: ApprovalRuleRow[];
  teamRules: ApprovalRuleRow[];
  preferences?: {
    enabled: boolean;
    autoReview: boolean;
    hostCommands: HostCommandPolicy;
  };
  team?: {
    enforceAutoReview: boolean;
    customRulesEnabled: boolean;
    hostCommandsCap: HostCommandPolicy;
  };
  /** The member's command policy after the team cap. */
  hostCommands?: HostCommandPolicy;
  questions: {
    id: string;
    botId: string;
    threadId: string;
    /** The conversation the question was asked in; null on rows saved before it was recorded. */
    channelId?: string | null;
    question: string;
    why?: string;
    initiatorKind?: string;
    createdAt: string;
    /** CB-147：结构化表单字段；非空时回答须按 schema 提交键值对。 */
    fields?: import("../../../shared/user-form").UserFormField[] | null;
    /** CB-147：超时终态——过期问题不可答，UI 呈「已过期」。 */
    expiresAt?: string | null;
    /** 后台并行任务触发提问时的来源归属（供 DecisionCard `.decision-origin-row` 展示）。 */
    originTaskId?: string | null;
    originTaskTitle?: string | null;
    replyToMessageId?: string | null;
    replyToExcerpt?: string | null;
  }[];
};
export const APPROVALS_ACTIVE_POLL_MS = 10_000;
export const APPROVALS_IDLE_POLL_MS = 60_000;

export function hasPendingApprovals(
  data: ApprovalInboxData | undefined,
): boolean {
  if (!data) return false;
  if (Array.isArray(data.questions) && data.questions.length > 0) return true;
  return (
    Array.isArray(data.requests) &&
    data.requests.some((request) => request.status === "pending")
  );
}

export const approvalInboxOptions = (options?: {
  poll?: boolean | (() => boolean);
}) => {
  const poll = options?.poll ?? true;
  return queryOptions({
    queryKey: ["approvals"],
    queryFn: async (): Promise<ApprovalInboxData> => {
      const response = await client("/api/approvals", {
        fallback: "您的审批无法加载。",
      });
      return response.json();
    },
    refetchInterval:
      poll === false
        ? false
        : (query) => {
            if (typeof poll === "function" && !poll()) return false;
            return hasPendingApprovals(query.state.data)
              ? APPROVALS_ACTIVE_POLL_MS
              : APPROVALS_IDLE_POLL_MS;
          },
    refetchIntervalInBackground: false,
  });
};
export const decideApproval = (id: string, decision: ApprovalDecision) =>
  client(`/api/approvals/${encodeURIComponent(id)}/decision`, {
    method: "POST",
    body: { decision },
    fallback: "您的决定无法保存。",
  });
export const bulkDecideApprovals = async (
  ids: string[],
  decision: BulkApprovalDecision,
): Promise<BulkApprovalDecisionResult> => {
  const response = await client("/api/approvals/bulk-decision", {
    method: "POST",
    body: { ids, decision },
    fallback: "批量审批提交失败。",
  });
  return response.json();
};
export const answerPersonQuestion = (
  id: string,
  response: string,
  answers?: Record<string, unknown>,
) =>
  client(`/api/approvals/questions/${encodeURIComponent(id)}/respond`, {
    method: "POST",
    body: answers ? { response, answers } : { response },
    fallback: "您的回答无法保存。",
  });
/**
 * 关掉一个答不了的问题（它那段对话已经不在了）：不写回答、不恢复那一轮，只把这条记录结束掉。
 * 没有这个出口，侧栏那个数就永远清不掉（DESIGN.md §110）。
 */
export const dismissPersonQuestion = (id: string) =>
  client(`/api/approvals/questions/${encodeURIComponent(id)}/dismiss`, {
    method: "POST",
    fallback: "这个问题无法关闭。",
  });
