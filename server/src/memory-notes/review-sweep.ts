import type {
  MemoryReviewAction,
  MemoryReviewBatchView,
} from "../../../shared/memory-notes";
import { backgroundCognitionInputBudgetTokens } from "../../../shared/model-scenario-routing";
import { estimateTokens } from "../../../shared/workflows";
import {
  applyMemoryReview,
  buildMemoryReviewPrompt,
  buildReviewTranscript,
  fitMemoryReviewPrompt,
  getMemoryReviewThreadState,
  getStoredInstructionFingerprint,
  INSTRUCTION_DRIFT_TRANSCRIPT,
  listEnabledMemoryReviewOwners,
  loadReviewInstructionContext,
  loadReviewNotes,
  mergeSignalCarry,
  nextSignalCarry,
  type OwnerInstructionSnapshot,
  parseMemoryReviewActions,
  type ReviewMessage,
  readOwnerInstructionSnapshot,
  recordMemoryReviewFailure,
  recordMemoryReviewSuccess,
  setStoredInstructionFingerprint,
  transcriptSignals,
} from "./review";
import type { TidySql } from "./tidy";

export const MEMORY_REVIEW_RETRY_MS = 30 * 60_000;
export const MEMORY_REVIEW_TIMEOUT_MS = 30_000;
export const MEMORY_REVIEW_MAX_THREADS_PER_SWEEP = 2;

export type MemoryReviewIdleThread = {
  id: string;
  agentId: string;
  messages: unknown;
  updatedAt: string | Date;
};

export type MemoryReviewSweepOptions = {
  sql: TidySql;
  listIdleThreads: (
    ownerUserId: string,
    idleMinutes: number,
  ) => Promise<MemoryReviewIdleThread[]>;
  complete: (
    prompt: string,
    context: { ownerUserId: string; signal: AbortSignal },
  ) => Promise<string>;
  applyReview?: (
    owner: string,
    input: {
      agentId: string | null;
      threadId: string | null;
      actions: readonly MemoryReviewAction[];
    },
  ) => Promise<MemoryReviewBatchView | null>;
  now?: () => number;
  maxThreadsPerSweep?: number;
  timeoutMs?: number;
  retryMs?: number;
  /**
   * 后台认知窗口预算：解析 keeper 预算、辅助模型上下文窗口与输入硬上限。
   * 提供后每次复盘按 min(keeper, auxiliary) 封顶 ceiling 装 prompt，超预算先 shrink 转录窗口，
   * 仍放不下就 abort（不调用模型、不推进水位线）。未提供时保持旧行为。
   */
  resolveInputBudget?: () => Promise<{
    keeperTokens: number;
    auxiliaryContextWindowTokens?: number | null;
    inputCeilingTokens?: number;
  } | null>;
  /**
   * 共享模型 provider 是否处于 idle（已释放/休眠）。后台复盘不应为了它把共享 provider 重新拉起：
   * 提供 shortLivedComplete 时改用独立短期实例；否则跳过本次复盘（不调用模型、不推进水位线）。
   */
  providerIdle?: () => Promise<boolean> | boolean;
  /** 独立短期复盘实例：provider idle 时使用，调用结束即释放。 */
  shortLivedComplete?: (
    prompt: string,
    context: { ownerUserId: string; signal: AbortSignal },
  ) => Promise<string>;
  log?: (line: string) => void;
};

export type MemoryReviewSweepReport = {
  owners: number;
  reviewed: string[];
  applied: string[];
  failed: string[];
  /** 零 token 门禁拦下的窗口（无新信号直接跳过 LLM 调用，DS-Bot #4184）。 */
  gated: string[];
  /** 常驻指令/角色指纹变化、触发了一次对照复盘的 owner（DS-Bot #4183 漂移触发 tidy）。 */
  drifted: string[];
  /** 窗口预算不足而 abort（未调用模型、未推进水位线）的线程。 */
  aborted: string[];
  /** provider 处于 idle 且没有独立短期实例而跳过的线程。 */
  skippedIdleProvider: string[];
};

export function createMemoryReviewSweep(options: MemoryReviewSweepOptions) {
  const now = options.now ?? Date.now;
  const maxThreads =
    options.maxThreadsPerSweep ?? MEMORY_REVIEW_MAX_THREADS_PER_SWEEP;
  const timeoutMs = options.timeoutMs ?? MEMORY_REVIEW_TIMEOUT_MS;
  const retryMs = options.retryMs ?? MEMORY_REVIEW_RETRY_MS;
  const applyReview =
    options.applyReview ??
    ((
      owner: string,
      input: Parameters<
        NonNullable<MemoryReviewSweepOptions["applyReview"]>
      >[1],
    ) => applyMemoryReview(options.sql, owner, input));

  async function runOnce(): Promise<MemoryReviewSweepReport> {
    const owners = await listEnabledMemoryReviewOwners(options.sql);
    const report: MemoryReviewSweepReport = {
      owners: owners.length,
      reviewed: [],
      applied: [],
      failed: [],
      gated: [],
      drifted: [],
      aborted: [],
      skippedIdleProvider: [],
    };
    let processed = 0;
    for (const owner of owners) {
      if (processed >= maxThreads) break;
      const threads = await options.listIdleThreads(
        owner.ownerUserId,
        owner.idleMinutes,
      );
      for (const thread of threads) {
        if (processed >= maxThreads) break;
        const messages = Array.isArray(thread.messages)
          ? (thread.messages as ReviewMessage[])
          : [];
        if (messages.length === 0) continue;
        const state = await getMemoryReviewThreadState(
          options.sql,
          owner.ownerUserId,
          thread.id,
        );
        const fromIndex =
          state && state.reviewedMessageCount <= messages.length
            ? state.reviewedMessageCount
            : 0;
        if (messages.length <= fromIndex) continue;
        const nowMs = now();
        if (state?.lastError && state.lastAttemptAt) {
          const lastAttempt = Date.parse(state.lastAttemptAt);
          if (!Number.isNaN(lastAttempt) && nowMs - lastAttempt < retryMs) {
            continue;
          }
        }
        const { transcript: rawTranscript, nextIndex } = buildReviewTranscript(
          messages,
          fromIndex,
        );
        if (!rawTranscript) {
          await recordMemoryReviewSuccess(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            reviewedMessageCount: nextIndex,
            at: new Date(nowMs),
            signalCarry: state?.signalCarry ?? null,
          });
          continue;
        }
        /*
         * 零 token 门禁（DS-Bot #4184「无信号不学习」）：新增窗口里没有任何摩擦/纠正/失败/
         * 可复用指令信号，且没有上一窗口携带下来的未消费证据时，直接推进水位线跳过 LLM 调用——
         * 一次纯闲聊不值得一次模型调用。有携带证据时并进来一起复盘（signalCarry 跨窗口携带）。
         */
        const merged = mergeSignalCarry({
          transcript: rawTranscript,
          signals: transcriptSignals(rawTranscript),
          carry: state?.signalCarry ?? null,
        });
        if (merged.signals.length === 0) {
          await recordMemoryReviewSuccess(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            reviewedMessageCount: nextIndex,
            at: new Date(nowMs),
            signalCarry: null,
          });
          report.gated.push(thread.id);
          options.log?.(
            JSON.stringify({
              type: "memory-review-gated",
              threadId: thread.id,
              reason: "no_signal",
            }),
          );
          continue;
        }
        const providerIdle = await Promise.resolve(
          options.providerIdle?.() ?? false,
        ).catch(() => false);
        const complete = providerIdle
          ? options.shortLivedComplete
          : options.complete;
        if (!complete) {
          report.skippedIdleProvider.push(thread.id);
          options.log?.(
            JSON.stringify({
              type: "memory-review-skipped-idle-provider",
              threadId: thread.id,
            }),
          );
          continue;
        }
        processed += 1;
        const notes = await loadReviewNotes(
          options.sql,
          owner.ownerUserId,
          thread.agentId,
        );
        const instructions = await loadReviewInstructionContext(
          options.sql,
          owner.ownerUserId,
          thread.agentId,
        ).catch(() => ({ userInstructions: null, botRole: null }));
        let fitted: ReturnType<typeof fitMemoryReviewPrompt> = null;
        const budgetInput = options.resolveInputBudget
          ? await options.resolveInputBudget().catch(() => null)
          : null;
        if (budgetInput) {
          const budgetTokens =
            backgroundCognitionInputBudgetTokens(budgetInput);
          fitted = fitMemoryReviewPrompt({
            messages,
            fromIndex,
            carry: state?.signalCarry ?? null,
            notes,
            instructions,
            budgetTokens,
          });
          if (!fitted) {
            report.aborted.push(thread.id);
            options.log?.(
              JSON.stringify({
                type: "memory-review-aborted",
                threadId: thread.id,
                reason: "insufficient_input_budget",
                budgetTokens,
              }),
            );
            continue;
          }
        }
        const prompt = fitted
          ? fitted.prompt
          : buildMemoryReviewPrompt({
              notes,
              transcript: merged.transcript,
              instructions,
            });
        const effectiveTranscript = fitted
          ? fitted.transcript
          : merged.transcript;
        const effectiveSignals = fitted ? fitted.signals : merged.signals;
        const effectiveNextIndex = fitted ? fitted.nextIndex : nextIndex;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const raw = await complete(prompt, {
            ownerUserId: owner.ownerUserId,
            signal: controller.signal,
          });
          const { actions, skipped } = parseMemoryReviewActions(
            raw,
            notes,
            instructions,
          );
          if (
            actions.length === 0 &&
            skipped.length > 0 &&
            skipped[0]?.includes("JSON")
          ) {
            throw new Error(skipped[0]);
          }
          let batch: MemoryReviewBatchView | null = null;
          if (actions.length > 0) {
            batch = await applyReview(owner.ownerUserId, {
              agentId: thread.agentId,
              threadId: thread.id,
              actions,
            });
          }
          // signalCarry：本窗口有信号但没产出任何动作时把证据攒到下一窗口（最多滚 3 窗）；
          // 产出了动作 = 证据已消费，清空。
          const carry = nextSignalCarry({
            signals: effectiveSignals,
            transcript: effectiveTranscript,
            producedActions: actions.length > 0,
            prior: null,
          });
          await recordMemoryReviewSuccess(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            reviewedMessageCount: effectiveNextIndex,
            at: new Date(now()),
            signalCarry: carry,
          });
          report.reviewed.push(thread.id);
          if (batch) report.applied.push(batch.batchId);
          if (skipped.length > 0) {
            options.log?.(
              JSON.stringify({
                type: "memory-review-skipped",
                threadId: thread.id,
                skipped: skipped.slice(0, 5),
              }),
            );
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          await recordMemoryReviewFailure(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            error: message,
            at: new Date(now()),
          });
          report.failed.push(thread.id);
        } finally {
          clearTimeout(timer);
        }
      }
      await runDriftReviewIfChanged(owner.ownerUserId, report);
    }
    return report;
  }

  async function runDriftReviewIfChanged(
    ownerUserId: string,
    report: MemoryReviewSweepReport,
  ): Promise<void> {
    let snapshot: OwnerInstructionSnapshot;
    let stored: string | null;
    try {
      snapshot = await readOwnerInstructionSnapshot(options.sql, ownerUserId);
      stored = await getStoredInstructionFingerprint(options.sql, ownerUserId);
    } catch {
      return;
    }
    if (stored === null) {
      await setStoredInstructionFingerprint(
        options.sql,
        ownerUserId,
        snapshot.fingerprint,
      ).catch(() => undefined);
      return;
    }
    if (stored === snapshot.fingerprint) return;
    report.drifted.push(ownerUserId);
    const instructions = {
      userInstructions: snapshot.userInstructions,
      botRole: snapshot.botRole,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let notes = await loadReviewNotes(options.sql, ownerUserId, null);
      const budgetInput = options.resolveInputBudget
        ? await options.resolveInputBudget().catch(() => null)
        : null;
      let prompt = buildMemoryReviewPrompt({
        notes,
        transcript: INSTRUCTION_DRIFT_TRANSCRIPT,
        instructions,
      });
      if (budgetInput) {
        const budgetTokens = backgroundCognitionInputBudgetTokens(budgetInput);
        // 预算不足时先 shrink 现有记忆条数；仍放不下就跳过这次漂移复盘。
        while (estimateTokens(prompt) > budgetTokens && notes.length > 0) {
          notes = notes.slice(0, Math.floor(notes.length / 2));
          prompt = buildMemoryReviewPrompt({
            notes,
            transcript: INSTRUCTION_DRIFT_TRANSCRIPT,
            instructions,
          });
        }
        if (estimateTokens(prompt) > budgetTokens) {
          options.log?.(
            JSON.stringify({
              type: "memory-review-aborted",
              ownerUserId,
              reason: "insufficient_input_budget",
              budgetTokens,
            }),
          );
          return;
        }
      }
      const providerIdle = await Promise.resolve(
        options.providerIdle?.() ?? false,
      ).catch(() => false);
      const complete = providerIdle
        ? options.shortLivedComplete
        : options.complete;
      if (!complete) {
        options.log?.(
          JSON.stringify({
            type: "memory-review-drift-skipped-idle-provider",
            ownerUserId,
          }),
        );
        return;
      }
      const raw = await complete(prompt, {
        ownerUserId,
        signal: controller.signal,
      });
      const { actions } = parseMemoryReviewActions(raw, notes, instructions);
      if (actions.length > 0) {
        const batch = await applyReview(ownerUserId, {
          agentId: null,
          threadId: null,
          actions,
        });
        if (batch) report.applied.push(batch.batchId);
      }
      report.reviewed.push(`drift:${ownerUserId}`);
      await setStoredInstructionFingerprint(
        options.sql,
        ownerUserId,
        snapshot.fingerprint,
      );
    } catch (error) {
      options.log?.(
        JSON.stringify({
          type: "memory-review-drift-failed",
          ownerUserId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return { runOnce };
}

export type MemoryReviewSweep = ReturnType<typeof createMemoryReviewSweep>;
