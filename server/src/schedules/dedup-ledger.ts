import type { ScheduleRunStatus } from "../../../shared/schedules";

export type ScheduleDedupEntry = {
  scheduleId: string;
  runId: string;
  scheduledForIso: string;
  state: "running" | "completed" | "interrupted";
  updatedAt: number;
};

const MAX_TRACKED_SLOTS_PER_SCHEDULE = 32;

/**
 * 定时任务去重账本（Wave 10 §6.3 #9）：
 * - 持久化与 DB `chisabot_schedule_runs` 状态联动：启动恢复时从 DB 灌入遗留运行态与近期已触发槽位；
 * - 触发前在 `sweep()` / `runNow()` / `fire()` 读取账本，拦阻同槽位重复触发与并发重叠执行；
 * - 启动恢复时把上次遗留 `running` 条目显式转为 `interrupted`（绝不自动重放）；
 * - 只有在调用方确认定时任务记录已真实删除后（`confirmDeleted(id) === true`）才允许清理去重账本；
 *   临时枚举缺失/查询错误绝不误删防重放保护。
 */
export class ScheduleDedupLedger {
  private readonly entries = new Map<string, ScheduleDedupEntry>();
  private readonly claimedSlots = new Map<string, Set<string>>();

  private rememberSlot(scheduleId: string, scheduledForIso: string): void {
    if (!scheduledForIso) return;
    let slots = this.claimedSlots.get(scheduleId);
    if (!slots) {
      slots = new Set<string>();
      this.claimedSlots.set(scheduleId, slots);
    }
    slots.add(scheduledForIso);
    while (slots.size > MAX_TRACKED_SLOTS_PER_SCHEDULE) {
      const oldest = slots.values().next().value;
      if (oldest === undefined) break;
      slots.delete(oldest);
    }
  }

  recordClaim(
    scheduleId: string,
    runId: string,
    scheduledForIso: string,
    nowMs = Date.now(),
  ): ScheduleDedupEntry {
    const entry: ScheduleDedupEntry = {
      scheduleId,
      runId,
      scheduledForIso,
      state: "running",
      updatedAt: nowMs,
    };
    this.entries.set(scheduleId, entry);
    this.rememberSlot(scheduleId, scheduledForIso);
    return { ...entry };
  }

  /** 启动时从 DB 运行记录回填账本，使重启后仍能识别遗留 `running` 与已触发槽位。 */
  hydrateFromRuns(
    runs: ReadonlyArray<{
      scheduleId: string;
      runId: string;
      scheduledForIso: string;
      status: ScheduleRunStatus;
      updatedAt?: number;
    }>,
    nowMs = Date.now(),
  ): void {
    for (const run of runs) {
      if (run.status === "skipped") continue;
      this.rememberSlot(run.scheduleId, run.scheduledForIso);
      const existing = this.entries.get(run.scheduleId);
      const nextState: ScheduleDedupEntry["state"] =
        run.status === "running"
          ? "running"
          : run.status === "interrupted"
            ? "interrupted"
            : "completed";
      if (!existing || nextState === "running") {
        this.entries.set(run.scheduleId, {
          scheduleId: run.scheduleId,
          runId: run.runId,
          scheduledForIso: run.scheduledForIso,
          state: nextState,
          updatedAt: run.updatedAt ?? nowMs,
        });
      }
    }
  }

  /** 该任务在账本中是否仍处于活跃运行态。 */
  isRunning(scheduleId: string): boolean {
    return this.entries.get(scheduleId)?.state === "running";
  }

  /** 该定时任务的指定计划时间槽是否已触发（含已完成或重启中断），防止重复触发副作用。 */
  isSlotClaimed(scheduleId: string, scheduledForIso: string): boolean {
    if (!scheduledForIso) return false;
    if (this.claimedSlots.get(scheduleId)?.has(scheduledForIso)) return true;
    return this.entries.get(scheduleId)?.scheduledForIso === scheduledForIso;
  }

  /** 在真正执行 `fire()` 前再次核对：若本次 run 已被标中断/结束或同任务另有活跃 run，则拦阻执行。 */
  shouldBlockFire(scheduleId: string, runId: string): boolean {
    const current = this.entries.get(scheduleId);
    if (!current) return false;
    if (current.runId === runId) {
      return current.state !== "running";
    }
    return current.state === "running";
  }

  markFinished(
    scheduleId: string,
    runId: string,
    state: "completed" | "interrupted" = "completed",
    nowMs = Date.now(),
  ): void {
    const current = this.entries.get(scheduleId);
    if (!current || current.runId !== runId) return;
    current.state = state;
    current.updatedAt = nowMs;
  }

  /** 启动恢复：将所有遗留 `running` 显式转为 `interrupted`，返回受影响的任务 ID 列表。 */
  markRunningInterruptedOnBoot(nowMs = Date.now()): string[] {
    const interrupted: string[] = [];
    for (const [scheduleId, entry] of this.entries) {
      if (entry.state === "running") {
        entry.state = "interrupted";
        entry.updatedAt = nowMs;
        interrupted.push(scheduleId);
      }
    }
    return interrupted;
  }

  /**
   * 仅在 `isConfirmedDeleted(scheduleId)` 明确返回 `true` 时清理去重条目；
   * 若检测函数抛错或返回 `false`，保留条目防误清去重保护。
   */
  async pruneConfirmedDeleted(
    scheduleIds: readonly string[],
    isConfirmedDeleted: (scheduleId: string) => Promise<boolean> | boolean,
  ): Promise<string[]> {
    const pruned: string[] = [];
    for (const scheduleId of scheduleIds) {
      if (!this.entries.has(scheduleId) && !this.claimedSlots.has(scheduleId)) {
        continue;
      }
      let confirmed = false;
      try {
        confirmed = (await isConfirmedDeleted(scheduleId)) === true;
      } catch {
        confirmed = false;
      }
      if (confirmed) {
        this.entries.delete(scheduleId);
        this.claimedSlots.delete(scheduleId);
        pruned.push(scheduleId);
      }
    }
    return pruned;
  }

  get(scheduleId: string): ScheduleDedupEntry | null {
    const hit = this.entries.get(scheduleId);
    return hit ? { ...hit } : null;
  }

  size(): number {
    return this.entries.size;
  }
}
