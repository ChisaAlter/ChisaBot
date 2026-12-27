import { z } from "zod";

export const SUPPRESSION_SCOPE_KINDS = [
  "source",
  "topic",
  "repo",
  "fingerprint",
] as const;
export type TaskSuppressionScopeKind = (typeof SUPPRESSION_SCOPE_KINDS)[number];

export const SUPPRESSION_ACTIONS = ["resolved", "snoozed", "muted"] as const;
export type TaskSuppressionAction = (typeof SUPPRESSION_ACTIONS)[number];

export const TRIAGE_DECISIONS = ["surface", "watch", "silent_drop"] as const;
export type TaskTriageDecision = (typeof TRIAGE_DECISIONS)[number];

export const TRIAGE_LOG_DECISIONS = [
  "surface",
  "watch",
  "silent_drop",
  "suppressed",
  "budget_blocked",
] as const;
export type TaskTriageLogDecision = (typeof TRIAGE_LOG_DECISIONS)[number];

export const WATCH_ITEM_STATUSES = [
  "watching",
  "promoted",
  "resolved",
  "dismissed",
  /**
   * Pushed out of the active set because the capacity filled up: never checked, never lost.
   *
   * THE OVERFLOW STATUS. Capacity has to mean something, and what it used to mean was the hundredth
   * item existing and the hundred-and-first being refused — silent loss for everything after,
   * exactly the failure a bounded queue exists to prevent becoming invisible. An overflowed item is
   * the degradation instead: out of the checking loop but still on record, still listed, and one
   * click from watching again once something else closes. It never comes back on its own — quiet
   * re-promotion would refill the capacity the overflow was meant to relieve.
   */
  "overflowed",
] as const;
export type TaskWatchItemStatus = (typeof WATCH_ITEM_STATUSES)[number];

export type TaskWatchItem = {
  id: string;
  ownerUserId: string;
  sourceId: string | null;
  sourceRef: string | null;
  title: string;
  topicKey: string;
  reason: string;
  status: TaskWatchItemStatus;
  checkCount: number;
  nextCheckAt: string | null;
  lastCheckedAt: string | null;
  promotedTaskId: string | null;
  createdAt: string;
  updatedAt: string;
};

export const taskWatchItemCreateSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  topicKey: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().min(1).max(400),
  nextCheckAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type TaskWatchItemCreateInput = z.input<
  typeof taskWatchItemCreateSchema
>;

export const taskWatchItemResolveSchema = z.strictObject({
  outcome: z.enum(["resolved", "dismissed"]).default("resolved"),
  suppress: z.boolean().optional(),
  reason: z.string().trim().max(300).optional(),
});
export type TaskWatchItemResolveInput = z.input<
  typeof taskWatchItemResolveSchema
>;

export type TaskMorningBriefProactiveDigest = {
  inboxCount: number;
  inboxHighlights: string[];
  pendingApprovalCount: number;
  pendingApprovalHighlights: string[];
  watchCount: number;
  watchHighlights: string[];
  todaySurfaced: number;
  todaySilentDrops: number;
  todaySuppressedHits: number;
};

export type TaskSuppression = {
  id: string;
  ownerUserId: string;
  scopeKind: TaskSuppressionScopeKind;
  scopeKey: string;
  label: string;
  action: TaskSuppressionAction;
  reason: string | null;
  untilAt: string | null;
  hitCount: number;
  createdAt: string;
  updatedAt: string;
};

export const taskDismissInputSchema = z.strictObject({
  action: z.enum(SUPPRESSION_ACTIONS),
  scopeKind: z.enum(SUPPRESSION_SCOPE_KINDS).optional(),
  snoozeDays: z.number().int().min(1).max(90).optional(),
  reason: z.string().trim().max(300).optional(),
});
export type TaskDismissInput = z.infer<typeof taskDismissInputSchema>;

export const taskSuppressionCreateSchema = z.strictObject({
  scopeKind: z.enum(SUPPRESSION_SCOPE_KINDS),
  scopeKey: z.string().trim().min(1).max(1000),
  label: z.string().trim().min(1).max(200),
  action: z.enum(SUPPRESSION_ACTIONS),
  untilAt: z.iso.datetime({ offset: true }).nullable().optional(),
  reason: z.string().trim().max(300).nullable().optional(),
});
export type TaskSuppressionCreateInput = z.infer<
  typeof taskSuppressionCreateSchema
>;

export const taskTriageOutcomeSchema = z.strictObject({
  decision: z.enum(TRIAGE_DECISIONS),
  reason: z.string().trim().min(1).max(400),
  topicKey: z.string().trim().min(1).max(120),
  confidence: z.number().min(0).max(1),
  cooldownMinutes: z.number().int().min(15).max(10080).optional(),
});
export type TaskTriageOutcome = z.infer<typeof taskTriageOutcomeSchema>;

export type TaskTriageAuditEntry = {
  id: string;
  ownerUserId: string;
  sourceId: string | null;
  sourceRef: string;
  title: string;
  topicKey: string;
  decision: TaskTriageLogDecision;
  reason: string;
  confidence: number | null;
  tokensUsed: number;
  suppressionId: string | null;
  untilAt: string | null;
  createdAt: string;
};

export const proactiveBudgetPolicySchema = z.strictObject({
  triageEnabled: z.boolean(),
  maxTriageCallsPerDay: z.number().int().min(0).max(500),
  maxTokensPerDay: z.number().int().min(0).max(2_000_000),
  maxSurfacedPerDay: z.number().int().min(0).max(100),
  /**
   * 机器人延时唤醒（schedule_follow_up）的额度，与任务中心 surface/triage 共用同一本账：
   * 同一个主人、同一个机器人一天的唤醒与待触发上限在这里，不再另设互不可见的第二套。
   */
  maxWakeUpsPerDay: z.number().int().min(0).max(200),
  maxWakeUpsPending: z.number().int().min(0).max(50),
});
export type TaskProactiveBudgetPolicy = z.infer<
  typeof proactiveBudgetPolicySchema
>;

export const proactiveBudgetPolicyPatchSchema =
  proactiveBudgetPolicySchema.partial();
export type TaskProactiveBudgetPolicyPatch = z.infer<
  typeof proactiveBudgetPolicyPatchSchema
>;

/**
 * 默认值与原散落在 wake-up.ts 的硬编码一致（每日 20、待触发 5），行为不变，
 * 只是从现在起与 surface/triage 同在一本 policy 里可见、可配。
 */
export const DEFAULT_PROACTIVE_BUDGET_POLICY: TaskProactiveBudgetPolicy = {
  triageEnabled: true,
  maxTriageCallsPerDay: 40,
  maxTokensPerDay: 120_000,
  maxSurfacedPerDay: 12,
  maxWakeUpsPerDay: 20,
  maxWakeUpsPending: 5,
};

export type TaskProactiveBudgetUsage = {
  dayKey: string;
  triageCalls: number;
  tokensUsed: number;
  surfacedCount: number;
  silentDrops: number;
  suppressedHits: number;
};

/**
 * 延时唤醒的用量。不从 budget_usage 表读——唤醒的账本就是 work_items 行本身
 * （排一个一行、跑完一行仍在），实时 count 出来，永远与队列一致，不存在两套账对不上的窗口。
 */
export type TaskWakeUpBudgetUsage = {
  pending: number;
  today: number;
};

export type TaskProactiveBudgetStatus = {
  policy: TaskProactiveBudgetPolicy;
  usage: TaskProactiveBudgetUsage;
  remainingTriageCalls: number;
  remainingTokens: number;
  remainingSurfaced: number;
  wakeUps: TaskWakeUpBudgetUsage;
  remainingWakeUpsToday: number;
  remainingWakeUpsPending: number;
};

export type ProactiveBudgetBlockReason =
  | "triage_calls_exhausted"
  | "tokens_exhausted"
  | "surfaced_exhausted"
  | "wakeups_today_exhausted"
  | "wakeups_pending_exhausted";

export type BudgetCheckResult =
  | { allowed: true }
  | { allowed: false; reason: ProactiveBudgetBlockReason };

const DISCOVERY_PREFIX_RE =
  /^(?:整理邮件|准备|跟进消息|跟进|梳理未闭环事项|整理文档待办|处理任务异常)\s*[:：]\s*/u;
const GITHUB_REF_RE = /^github:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?::|$)/i;
const PUNCT_AND_SPACE_RE = /[\p{P}\p{S}\s]+/gu;
const DAY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function proactiveDayKey(now: Date = new Date()): string {
  const parts = DAY_FORMATTER.formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

export function normalizeTopicKey(title: string, category?: string): string {
  const stripped = String(title ?? "")
    .trim()
    .replace(DISCOVERY_PREFIX_RE, "");
  const normalized = stripped
    .replace(PUNCT_AND_SPACE_RE, " ")
    .trim()
    .toLowerCase()
    .slice(0, 80);
  const base = normalized || "untitled";
  const cat = category?.trim().toLowerCase();
  return cat ? `${cat}:${base}`.slice(0, 120) : base;
}

export function extractRepoScopeKey(input: {
  workspace?: string | null;
  sourceRef?: string | null;
}): string | null {
  const workspace = input.workspace?.trim();
  if (workspace) return workspace.toLowerCase();
  const ref = input.sourceRef?.trim();
  if (!ref) return null;
  const match = GITHUB_REF_RE.exec(ref);
  return match?.[1] ? `github:${match[1].toLowerCase()}` : null;
}

export function normalizeFingerprintKey(sourceRef: string): string {
  const trimmed = String(sourceRef ?? "").trim();
  if (trimmed.length <= 1000) return trimmed;
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x01000193) >>> 0;
  }
  return `fp:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${trimmed.slice(0, 200)}`;
}

export function deriveTaskSuppressionTarget(
  task: {
    title: string;
    category: string;
    sourceId?: string | null;
    sourceRef?: string | null;
    workspace?: string | null;
  },
  input: TaskDismissInput,
  now: Date = new Date(),
): TaskSuppressionCreateInput {
  const requestedScope: TaskSuppressionScopeKind =
    input.scopeKind ?? (input.action === "resolved" ? "fingerprint" : "topic");

  const sourceId = task.sourceId?.trim() || null;
  const sourceRef = task.sourceRef?.trim() || null;
  const repoKey = extractRepoScopeKey(task);
  const topicKey = normalizeTopicKey(task.title, task.category);
  const cleanTitle = task.title.trim().slice(0, 120);

  let scopeKind: TaskSuppressionScopeKind = "topic";
  let scopeKey = topicKey;
  let label = cleanTitle || topicKey;

  if (requestedScope === "source" && sourceId) {
    scopeKind = "source";
    scopeKey = sourceId;
    label = cleanTitle ? `来源规则 · ${cleanTitle.slice(0, 80)}` : sourceId;
  } else if (requestedScope === "repo" && repoKey) {
    scopeKind = "repo";
    scopeKey = repoKey;
    label = `仓库 · ${repoKey}`;
  } else if (requestedScope === "fingerprint" && sourceRef) {
    scopeKind = "fingerprint";
    scopeKey = normalizeFingerprintKey(sourceRef);
    label = cleanTitle || sourceRef.slice(0, 120);
  }

  const untilAt =
    input.action === "snoozed"
      ? new Date(
          now.getTime() + (input.snoozeDays ?? 7) * 86_400_000,
        ).toISOString()
      : null;

  return {
    scopeKind,
    scopeKey,
    label: label.slice(0, 200),
    action: input.action,
    untilAt,
    reason: input.reason?.trim() ? input.reason.trim().slice(0, 300) : null,
  };
}

export function isSuppressionActive(
  suppression: Pick<TaskSuppression, "untilAt">,
  nowMs: number,
): boolean {
  if (suppression.untilAt === null) return true;
  const parsed = Date.parse(suppression.untilAt);
  return Number.isFinite(parsed) && parsed > nowMs;
}

export function matchActiveSuppression(
  candidate: {
    sourceId?: string | null;
    sourceRef?: string | null;
    title: string;
    category?: string;
    workspace?: string | null;
  },
  suppressions: readonly TaskSuppression[],
  nowMs: number,
): TaskSuppression | null {
  const active = suppressions.filter((item) =>
    isSuppressionActive(item, nowMs),
  );
  if (!active.length) return null;

  const rawSourceRef = candidate.sourceRef?.trim();
  const keys: Record<TaskSuppressionScopeKind, string | null> = {
    fingerprint: rawSourceRef ? normalizeFingerprintKey(rawSourceRef) : null,
    topic: normalizeTopicKey(candidate.title, candidate.category),
    repo: extractRepoScopeKey(candidate),
    source: candidate.sourceId?.trim() || null,
  };

  for (const scope of ["fingerprint", "topic", "repo", "source"] as const) {
    const key = keys[scope];
    if (!key) continue;
    const hit = active.find(
      (item) => item.scopeKind === scope && item.scopeKey === key,
    );
    if (hit) return hit;
  }
  return null;
}

export function parseTriageOutcome(
  raw: unknown,
  fallbackTopicKey: string,
): TaskTriageOutcome {
  const fallback: TaskTriageOutcome = {
    decision: "surface",
    reason: "研判输出无法解析，保留进入收件箱。",
    topicKey: fallbackTopicKey.trim().slice(0, 120) || "untitled",
    confidence: 0.5,
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  const reason =
    typeof obj.reason === "string" ? obj.reason.trim().slice(0, 400) : "";
  const topicRaw =
    typeof obj.topicKey === "string" ? obj.topicKey.trim().slice(0, 120) : "";
  const confidenceRaw =
    typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
      ? Math.max(0, Math.min(1, obj.confidence))
      : undefined;
  const cooldownRaw =
    typeof obj.cooldownMinutes === "number" &&
    Number.isFinite(obj.cooldownMinutes)
      ? Math.max(15, Math.min(10080, Math.round(obj.cooldownMinutes)))
      : undefined;

  const candidate = {
    decision: obj.decision,
    reason,
    topicKey: topicRaw || fallback.topicKey,
    confidence: confidenceRaw ?? 0.5,
    ...(cooldownRaw !== undefined ? { cooldownMinutes: cooldownRaw } : {}),
  };
  const parsed = taskTriageOutcomeSchema.safeParse(candidate);
  return parsed.success ? parsed.data : fallback;
}

export function evaluateProactiveBudget(
  policy: TaskProactiveBudgetPolicy,
  usage: Pick<
    TaskProactiveBudgetUsage,
    "triageCalls" | "tokensUsed" | "surfacedCount"
  >,
  kind: "triage" | "surface",
): BudgetCheckResult {
  if (kind === "triage") {
    if (usage.triageCalls >= policy.maxTriageCallsPerDay) {
      return { allowed: false, reason: "triage_calls_exhausted" };
    }
    if (usage.tokensUsed >= policy.maxTokensPerDay) {
      return { allowed: false, reason: "tokens_exhausted" };
    }
    return { allowed: true };
  }
  if (usage.surfacedCount >= policy.maxSurfacedPerDay) {
    return { allowed: false, reason: "surfaced_exhausted" };
  }
  return { allowed: true };
}

export function buildBudgetStatus(
  policy: TaskProactiveBudgetPolicy,
  usage: TaskProactiveBudgetUsage,
  wakeUps: TaskWakeUpBudgetUsage = { pending: 0, today: 0 },
): TaskProactiveBudgetStatus {
  return {
    policy,
    usage,
    remainingTriageCalls: Math.max(
      0,
      policy.maxTriageCallsPerDay - usage.triageCalls,
    ),
    remainingTokens: Math.max(0, policy.maxTokensPerDay - usage.tokensUsed),
    remainingSurfaced: Math.max(
      0,
      policy.maxSurfacedPerDay - usage.surfacedCount,
    ),
    wakeUps,
    remainingWakeUpsToday: Math.max(
      0,
      policy.maxWakeUpsPerDay - wakeUps.today,
    ),
    remainingWakeUpsPending: Math.max(
      0,
      policy.maxWakeUpsPending - wakeUps.pending,
    ),
  };
}

/**
 * 判定一次延时唤醒是否还在额度内。pending/today 必须是在持锁的同一事务里数出来的，
 * 否则并发 schedule 会各自拿着锁前的计数双双通过上限。
 */
export function evaluateWakeUpBudget(
  policy: TaskProactiveBudgetPolicy,
  usage: TaskWakeUpBudgetUsage,
): BudgetCheckResult {
  if (usage.pending >= policy.maxWakeUpsPending) {
    return { allowed: false, reason: "wakeups_pending_exhausted" };
  }
  if (usage.today >= policy.maxWakeUpsPerDay) {
    return { allowed: false, reason: "wakeups_today_exhausted" };
  }
  return { allowed: true };
}
