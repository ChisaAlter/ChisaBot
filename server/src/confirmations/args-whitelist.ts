import { z } from "zod";

/**
 * 审批参数 Schema 白名单（Wave 10 §2.2）：
 *
 * 所有审批/远端审批决策入口严格按方法名匹配 `z.strictObject`，
 * 绝不透传任意 `args` bag，也绝不允许远端或决策参数注入 `scope: "always"` / 提权字段。
 */

const SAFE_ID = z.string().trim().min(1).max(128);
const SHORT_NOTE = z.string().trim().max(500);

export const APPROVAL_METHOD_SCHEMAS = {
  confirm_decision: z.strictObject({
    requestId: SAFE_ID,
    decision: z.enum(["approve", "deny"]),
    note: SHORT_NOTE.optional(),
  }),
  approval_resolve: z.strictObject({
    requestId: SAFE_ID,
    decision: z.enum(["allow_once", "deny"]),
    reason: SHORT_NOTE.optional(),
  }),
  question_respond: z.strictObject({
    questionId: SAFE_ID,
    response: z.string().trim().min(1).max(6000),
  }),
  device_approval_decision: z.strictObject({
    approvalId: SAFE_ID,
    decision: z.enum(["allow_once", "deny"]),
  }),
  computer_takeover_release: z.strictObject({
    botId: SAFE_ID,
    resume: z.boolean(),
  }),
} as const;

export type ApprovalMethodName = keyof typeof APPROVAL_METHOD_SCHEMAS;

export type ApprovalMethodArgsMap = {
  [K in ApprovalMethodName]: z.infer<(typeof APPROVAL_METHOD_SCHEMAS)[K]>;
};

/** 远端通道（联邦/外部桥接）永久禁止调用的本地高权限审批方法。 */
export const REMOTE_FORBIDDEN_APPROVAL_METHODS: ReadonlySet<string> = new Set([
  "resolve_approval",
  "approval_resolve",
  "confirm_decision",
  "device_approval_decision",
  "create_rule",
  "update_rule",
  "set_preferences",
  "set_team_settings",
]);

const FORBIDDEN_ESCALATION_KEYS: ReadonlySet<string> = new Set([
  "scope",
  "allowalways",
  "autoapprove",
  "bypass",
  "bypassapproval",
  "alwaysallow",
  "args",
  "rawargs",
]);

export type ApprovalArgsRejectionCode =
  | "UNKNOWN_METHOD"
  | "REMOTE_APPROVAL_FORBIDDEN"
  | "FORBIDDEN_ESCALATION"
  | "INVALID_ARGS";

export class ApprovalArgsRejectedError extends Error {
  readonly status: 400 | 403;
  constructor(
    readonly code: ApprovalArgsRejectionCode,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalArgsRejectedError";
    this.status =
      code === "REMOTE_APPROVAL_FORBIDDEN" || code === "FORBIDDEN_ESCALATION"
        ? 403
        : 400;
  }
}

function detectEscalationAttempt(value: unknown, depth = 0): string | null {
  if (depth > 5 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = detectEscalationAttempt(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.toLowerCase().replace(/[_-]/g, "");
    if (FORBIDDEN_ESCALATION_KEYS.has(normalizedKey)) {
      if (
        normalizedKey === "scope" &&
        typeof entry === "string" &&
        entry.trim().toLowerCase() === "always"
      ) {
        return "禁止在审批参数中注入 scope: 'always'";
      }
      return `审批参数包含禁止字段：${key}`;
    }
    const nested = detectEscalationAttempt(entry, depth + 1);
    if (nested) return nested;
  }
  return null;
}

/**
 * 校验审批方法名与参数是否严格命中白名单：
 * - 远端来源（`source: "remote"`）硬禁止代批任何本地审批或提权；
 * - 任何未知方法名一律拒绝；
 * - 任何含 `scope: "always"` 或未声明透传字段的 `args` 一律拒绝。
 */
export function validateApprovalMethodArgs<M extends ApprovalMethodName>(
  method: M,
  rawArgs: unknown,
  options?: { source?: "local" | "remote" },
): ApprovalMethodArgsMap[M];
export function validateApprovalMethodArgs(
  method: string,
  rawArgs: unknown,
  options?: { source?: "local" | "remote" },
): ApprovalMethodArgsMap[ApprovalMethodName];
export function validateApprovalMethodArgs(
  method: string,
  rawArgs: unknown,
  options: { source?: "local" | "remote" } = {},
): ApprovalMethodArgsMap[ApprovalMethodName] {
  const source = options.source ?? "local";
  const normalizedMethod = method.trim();

  if (
    source === "remote" &&
    REMOTE_FORBIDDEN_APPROVAL_METHODS.has(normalizedMethod)
  ) {
    throw new ApprovalArgsRejectedError(
      "REMOTE_APPROVAL_FORBIDDEN",
      `远端通道禁止代批或篡改本地审批方法：${normalizedMethod}`,
    );
  }

  const escalationReason = detectEscalationAttempt(rawArgs);
  if (escalationReason) {
    throw new ApprovalArgsRejectedError(
      "FORBIDDEN_ESCALATION",
      escalationReason,
    );
  }

  if (!Object.hasOwn(APPROVAL_METHOD_SCHEMAS, normalizedMethod)) {
    throw new ApprovalArgsRejectedError(
      "UNKNOWN_METHOD",
      `未在审批白名单中注册的方法：${normalizedMethod}`,
    );
  }

  const schema =
    APPROVAL_METHOD_SCHEMAS[normalizedMethod as ApprovalMethodName];
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApprovalArgsRejectedError(
      "INVALID_ARGS",
      `审批参数校验失败（${normalizedMethod}）：${issue?.path.join(".") ?? ""} ${issue?.message ?? "参数无效"}`.trim(),
    );
  }

  return parsed.data;
}
