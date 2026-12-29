import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { pollingInterval } from "@/lib/polling";
import {
  canApprovalAllowAlways,
  canApprovalAllowSession,
  formatApprovalArgRows,
  formatApprovalScopeHint,
  formatApprovalToolLabel,
  isApprovalBatchEligible,
  isApprovalPaymentLike,
} from "../../../shared/approval-presentation";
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
    /** Server-owned answer lock: "submitting" survives switching chats and remounting. */
    answerState?: "open" | "submitting";
    /** When the server-side submission lock expires if the client never finishes. */
    submissionExpiresAt?: string | null;
    /** 后台并行任务触发提问时的来源归属（供 DecisionCard `.decision-origin-row` 展示）。 */
    originTaskId?: string | null;
    originTaskTitle?: string | null;
    replyToMessageId?: string | null;
    replyToExcerpt?: string | null;
  }[];
};
type ApprovalRequest = ApprovalInboxData["requests"][number];

function approvalReason(reason?: string) {
  if (!reason) return;
  if (/[\u4e00-\u9fff]/.test(reason)) return reason;
  if (/pay|purchas|money/i.test(reason)) return "付款、购买、转账要你亲自完成";
  if (/password|passcode|credential|two-factor|recovery/i.test(reason))
    return "改密码、验证码等登录凭据要你亲自完成";
  if (/security|sharing|access settings/i.test(reason))
    return "改安全、共享或权限设置要你亲自完成";
  if (/rule asks/i.test(reason)) return "你的规则要求先问你";
  if (/review changes|ask before changes/i.test(reason)) return "你设置了改动前先问你";
  return "这一步需要你确认";
}

/**
 * bot/ 审批卡的规格行：服务器把要建的东西放在 `action.target`，
 * 卡片据此画出名字、职责、完整提示词和模型（千咲 §9 的要求），不是一坨 args JSON。
 */
export function botFactoryApprovalSpec(
  toolRef: string,
  target: unknown,
) {
  if (!toolRef.startsWith("bot/")) return null;
  const spec =
    target && typeof target === "object"
      ? (target as Record<string, unknown>)
      : {};
  const s = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value : undefined;
  const who = s(spec.name) ?? s(spec.bot) ?? "";
  const subject = { label: toolRef === "bot/create_bot" ? "名字" : "机器人", value: who };
  const warning = s(spec.secretWarning);
  const warnings = warning ? [{ label: "提示词警告", value: warning }] : [];
  switch (toolRef) {
    case "bot/create_bot":
      return {
        verb: "创建机器人",
        subject,
        rows: [
          subject,
          ...warnings,
          { label: "职责", value: s(spec.title) ?? "" },
          {
            label: "提示词",
            value: s(spec.roleDescription) ?? s(spec.prompt) ?? "",
          },
          { label: "模型", value: s(spec.model) ?? "部署默认" },
        ],
      };
    case "bot/update_bot":
      return {
        verb: "修改机器人",
        subject,
        rows: [
          ...(who ? [subject] : []),
          ...warnings,
          ...(s(spec.title)
            ? [{ label: "职责", value: s(spec.title) ?? "" }]
            : []),
          ...(s(spec.prompt)
            ? [{ label: "提示词", value: s(spec.prompt) ?? "" }]
            : []),
          ...(s(spec.promptDiff)
            ? [{ label: "提示词差异", value: s(spec.promptDiff) ?? "" }]
            : []),
          ...(s(spec.model)
            ? [{ label: "模型", value: s(spec.model) ?? "" }]
            : []),
        ],
      };
    case "bot/delete_bot":
      return {
        verb: "删除机器人",
        subject,
        rows: [
          ...(who ? [subject] : []),
          {
            label: "后果",
            value:
              "不可撤销；私有对话、记忆、定时任务、授权和浏览器档案会被清除",
          },
        ],
      };
    case "bot/disable_bot":
      return {
        verb: "停用机器人",
        subject,
        rows: who ? [subject] : [],
      };
    default:
      return null;
  }
}

function describeTarget(value: unknown) {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of ["summary", "command", "url", "path", "label", "title"]) {
    const text = record[key];
    if (typeof text === "string" && text.trim()) return text.trim();
  }
}

/** Chat, inbox and island must ask about the same target and offer the same grant scopes. */
export function approvalReview({ action }: ApprovalRequest) {
  const handOff = action.policy?.behaviour === "hand_off";
  const scope = action.scope.trim();
  const payment = isApprovalPaymentLike(action);
  const factory = botFactoryApprovalSpec(action.toolRef, action.target);
  const what =
    factory?.verb ?? formatApprovalToolLabel(action.toolRef, action.args);
  const target =
    factory?.subject.value ||
    describeTarget(action.target) ||
    describeTarget(action.args) ||
    scope ||
    what;
  const reason = approvalReason(action.policy?.reason);
  const batchEligible = isApprovalBatchEligible(action);
  const canAllowAlways = canApprovalAllowAlways(action);
  const canAllowSession = canApprovalAllowSession(action);
  const scopeHint = canAllowAlways ? formatApprovalScopeHint(scope) : "";
  const primary: ApprovalDecision = handOff ? "handled" : "allow_once";
  const argRows = factory
    ? []
    : formatApprovalArgRows(action.args).filter(
        (row) => row.value !== target && row.value !== scope,
      );
  return {
    handOff,
    payment,
    what,
    target,
    batchEligible,
    primary,
    primaryLabel: handOff ? "我已自己完成" : "允许一次",
    denyLabel: handOff ? "不要执行" : "拒绝",
    canAllowAlways,
    canAllowSession,
    scopeHint,
    argRows,
    details: [
      ...(factory?.rows.filter((row) => row !== factory.subject && row.value) ??
        []),
      ...argRows,
      ...(scope && scope !== target ? [{ label: "范围", value: scope }] : []),
      ...(reason ? [{ label: "原因", value: reason }] : []),
    ],
  };
}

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
    queryFn: async ({ signal }): Promise<ApprovalInboxData> => {
      // One shared cache supplies the island, chat tools and the inbox. History never displaces
      // a pending tool. Follow owner-scoped keyset cursors even if a page changes during fetch.
      const requests = new Map<string, ApprovalRequest>();
      let cursor: string | null = null;
      let first: ApprovalInboxData | undefined;
      do {
        const params = new URLSearchParams({ view: "pending", limit: "100" });
        if (cursor) params.set("cursor", cursor);
        const response = await client(`/api/approvals?${params}`, {
          fallback: "您的审批无法加载。", signal,
        });
        const page: ApprovalInboxData & { nextCursor?: string | null } = await response.json();
        first ??= page;
        for (const request of page.requests ?? []) {
          if (request.status === "pending") requests.set(request.id, request);
        }
        cursor = page.nextCursor ?? null;
      } while (cursor);
      return { ...first, requests: [...requests.values()] };
    },
    refetchInterval: pollingInterval<ApprovalInboxData>({
      intervalMs: (query) =>
        hasPendingApprovals(query.state.data)
          ? APPROVALS_ACTIVE_POLL_MS
          : APPROVALS_IDLE_POLL_MS,
      enabled: poll,
    }),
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

export type QuestionSubmissionClaim = {
  id: string;
  token: string;
  expiresAt: string;
};

/**
 * Claim the server-side answer lock before an in-place chat answer. Every tab/device sees the
 * question as "submitting" until the answer is accepted, released, or the claim times out.
 */
export const claimQuestionSubmission = async (
  id: string,
): Promise<QuestionSubmissionClaim> => {
  const response = await client(
    `/api/approvals/questions/${encodeURIComponent(id)}/submission`,
    {
      method: "POST",
      body: {},
      fallback: "无法锁定这个问题。",
    },
  );
  return response.json();
};

/** Release the answer lock after a failed send so the person can retry immediately. */
export const releaseQuestionSubmission = async (id: string, token: string) => {
  const response = await client(
    `/api/approvals/questions/${encodeURIComponent(id)}/submission/release`,
    {
      method: "POST",
      body: { token },
      fallback: "无法释放问题锁。",
    },
  );
  return response.json();
};

/**
 * 关掉一个答不了的问题（它那段对话已经不在了）：不写回答、不恢复那一轮，只把这条记录结束掉。
 * 没有这个出口，侧栏那个数就永远清不掉（DESIGN.md §110）。
 */
export const dismissPersonQuestion = (id: string, token?: string) =>
  client(`/api/approvals/questions/${encodeURIComponent(id)}/dismiss`, {
    method: "POST",
    ...(token ? { body: { token } } : {}),
    fallback: "这个问题无法关闭。",
  });

/** Server refusal codes for question answers; callers show a specific sentence for each. */
export function questionAnswerErrorMessage(
  error: unknown,
  fallback: string,
): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === "QUESTION_ALREADY_ANSWERED") return "这个问题已经回答过了。";
  if (code === "QUESTION_ANSWER_IN_PROGRESS")
    return "答案正在提交中，请稍候。";
  if (code === "QUESTION_EXPIRED") return "这个问题已经过期了。";
  return fallback;
}
