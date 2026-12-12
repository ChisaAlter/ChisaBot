export type ApprovalDecision =
  | "allow_once"
  | "allow_always"
  | "deny"
  | "handled";

export type ApprovalRequest = {
  id: string;
  status: "pending" | "approved" | "denied" | "consumed" | "completed";
  action: {
    botId: string;
    toolRef: string;
    effect: string;
    scope: string;
    threadId: string;
    toolCallId: string;
    args?: unknown;
    target?: unknown;
    policy?: {
      behaviour: "allow" | "ask" | "hand_off" | "deny";
      source: string;
      reason: string;
    };
  };
};

export type PersonQuestion = {
  id: string;
  botId: string;
  threadId: string;
  channelId?: string | null;
  question: string;
  why?: string;
  fields?: unknown[] | null;
  expiresAt?: string | null;
};

export type ApprovalInbox = {
  requests: ApprovalRequest[];
  questions: PersonQuestion[];
};

export function emptyInbox(): ApprovalInbox {
  return { requests: [], questions: [] };
}

export function pendingApprovalFor(
  requests: readonly ApprovalRequest[],
  toolCallId: string,
  threadId: string,
): ApprovalRequest | undefined {
  return requests.find(
    (request) =>
      request.status === "pending" &&
      request.action.threadId === threadId &&
      request.action.toolCallId === toolCallId,
  );
}

export function questionForThread(
  questions: readonly PersonQuestion[],
  threadId: string,
): PersonQuestion | undefined {
  return questions.find((question) => question.threadId === threadId);
}

export function approvalIsHandOff(request: ApprovalRequest): boolean {
  return request.action.policy?.behaviour === "hand_off";
}

export function approvalCanAllowAlways(request: ApprovalRequest): boolean {
  const { toolRef, policy, scope } = request.action;
  return (
    !approvalIsHandOff(request) &&
    policy?.source !== "team_rule" &&
    scope.trim().length > 0 &&
    !/pay|checkout|purchas|付款|支付|下单/i.test(`${policy?.reason ?? ""} ${scope} ${toolRef}`)
  );
}

export function approvalTitle(request: ApprovalRequest): string {
  const what = request.action.toolRef
    .replace(/^computer_|^host\//, "")
    .replaceAll("_", " ");
  return approvalIsHandOff(request)
    ? `需要你亲自完成：${what}`
    : `批准操作：${what}`;
}

export function preview(value: unknown, limit = 240): string {
  if (value === undefined || value === null || value === "") return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
