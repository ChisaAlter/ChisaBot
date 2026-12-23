import type { UsageKind } from "../../../shared/admin-workbench";
import type { QuotaReservation, QuotaService } from "./service";
import type { UsageBreakdownService } from "./usage-breakdown";

export type ModelCallContext = {
  userId?: string;
  isAdmin?: boolean;
  kind: UsageKind;
  scenario?: string;
  agentId?: string;
  model?: string;
  requestChars?: number;
  maxOutputTokens?: number;
};

export type ModelCallUsage = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  status?: "ok" | "error";
  errorKind?: string;
  durationMs?: number;
  ttftMs?: number | null;
  generationMs?: number | null;
};

export type ModelCallMeter = {
  admit(context: ModelCallContext): Promise<QuotaReservation | null>;
  record(
    context: ModelCallContext,
    usage: ModelCallUsage,
    reservation?: QuotaReservation | null,
  ): Promise<void>;
  release(
    context: ModelCallContext,
    reservation: QuotaReservation | null,
  ): Promise<void>;
};

/**
 * PERF-04: 辅助 LLM 调用（composer 建议/补全、midTurnTriage、chooseSkills、review、classifier、
 * builtin kernel）统一经过配额预留与用量账本，不再绕过主对话的 quota/usage_events。
 */
export function createModelCallMeter(deps: {
  quota?: Pick<QuotaService, "admit" | "recordUsage">;
  usageBreakdown?: Pick<UsageBreakdownService, "record">;
  resolveIsAdmin?: (userId: string) => Promise<boolean>;
  now?: () => number;
}): ModelCallMeter {
  const now = deps.now ?? Date.now;
  return {
    async admit(context) {
      const userId = context.userId?.trim();
      if (!userId || !deps.quota) return null;
      const isAdmin =
        context.isAdmin ??
        (await deps.resolveIsAdmin?.(userId).catch(() => false)) ??
        false;
      return deps.quota.admit({
        userId,
        isAdmin,
        model: context.model?.trim() || "unknown",
        ...(context.requestChars !== undefined
          ? { requestChars: context.requestChars }
          : {}),
        ...(context.maxOutputTokens !== undefined
          ? { maxOutputTokens: context.maxOutputTokens }
          : {}),
        now: now(),
      });
    },
    async record(context, usage, reservation) {
      const userId = context.userId?.trim();
      if (!userId) return;
      const model = context.model?.trim() || reservation?.model || "unknown";
      const settledAt = now();
      if (deps.quota) {
        await deps.quota
          .recordUsage({
            userId,
            model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            requests: 1,
            now: settledAt,
            ...(reservation ? { reservation } : {}),
          })
          .catch(() => {});
      }
      if (deps.usageBreakdown) {
        await deps.usageBreakdown
          .record({
            ownerUserId: userId,
            kind: context.kind,
            modelId: model,
            effort: "default",
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            reasoningTokens: usage.reasoningTokens ?? 0,
            createdAt: settledAt,
            ...(context.scenario ? { scenario: context.scenario } : {}),
            ...(context.agentId ? { agentId: context.agentId } : {}),
            ...(usage.status ? { status: usage.status } : {}),
            ...(usage.errorKind ? { errorKind: usage.errorKind } : {}),
            ...(usage.durationMs !== undefined
              ? { durationMs: usage.durationMs }
              : {}),
            ...(usage.cacheReadTokens !== undefined
              ? { cacheReadTokens: usage.cacheReadTokens }
              : {}),
            ...(usage.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: usage.cacheWriteTokens }
              : {}),
            ...(usage.ttftMs !== undefined ? { ttftMs: usage.ttftMs } : {}),
            ...(usage.generationMs !== undefined
              ? { generationMs: usage.generationMs }
              : {}),
          })
          .catch(() => {});
      }
    },
    async release(context, reservation) {
      if (!reservation || !deps.quota) return;
      const userId = context.userId?.trim();
      if (!userId) return;
      await deps.quota
        .recordUsage({
          userId,
          model: reservation.model,
          inputTokens: 0,
          outputTokens: 0,
          requests: 0,
          now: now(),
          reservation,
        })
        .catch(() => {});
    },
  };
}
