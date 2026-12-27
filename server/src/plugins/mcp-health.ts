import type { Database } from "../db/client";
import { ensureMcpHealthTable } from "../db/runtime-tables/mcp-health";
import { isMcpTimeoutOrNetworkError } from "./mcp-enhancements";

/**
 * MCP 健康检查与自动摘除（借鉴 DoroBot HOME-362-05 思路）。
 *
 * 状态机：
 * - 探测成功：healthy，6 小时后复查；
 * - 探测失败：degraded，30 分钟后重试；
 * - 连续 3 次超时：failed，停止自动探测，自动摘除该服务器的全部工具授权并告警一次；
 * - 之后管理员手动刷新成功会恢复 healthy 并重新开始 6 小时复查。
 */
export const MCP_HEALTH_RETRY_MS = 30 * 60_000;
export const MCP_HEALTH_RECHECK_MS = 6 * 60 * 60_000;
export const MCP_HEALTH_MAX_CONSECUTIVE_TIMEOUTS = 3;
export const MCP_HEALTH_ACTOR = "mcp-health";

export type McpHealthStatus = "healthy" | "degraded" | "failed";

export type McpHealthState = {
  serverId: string;
  status: McpHealthStatus;
  consecutiveFailures: number;
  consecutiveTimeouts: number;
  lastCheckAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  nextCheckAt: string | null;
  removedAt: string | null;
  alertSentAt: string | null;
};

export type McpHealthProbeOutcome =
  | { ok: true; at: number }
  | { ok: false; at: number; error: string; timeout: boolean };

export type McpHealthTransition = {
  state: McpHealthState;
  shouldRemove: boolean;
  shouldAlert: boolean;
  changed: boolean;
};

export function initialMcpHealthState(serverId: string): McpHealthState {
  return {
    serverId,
    status: "healthy",
    consecutiveFailures: 0,
    consecutiveTimeouts: 0,
    lastCheckAt: null,
    lastOkAt: null,
    lastError: null,
    nextCheckAt: null,
    removedAt: null,
    alertSentAt: null,
  };
}

function sameState(a: McpHealthState, b: McpHealthState): boolean {
  return (
    a.serverId === b.serverId &&
    a.status === b.status &&
    a.consecutiveFailures === b.consecutiveFailures &&
    a.consecutiveTimeouts === b.consecutiveTimeouts &&
    a.lastCheckAt === b.lastCheckAt &&
    a.lastOkAt === b.lastOkAt &&
    a.lastError === b.lastError &&
    a.nextCheckAt === b.nextCheckAt &&
    a.removedAt === b.removedAt &&
    a.alertSentAt === b.alertSentAt
  );
}

export function isMcpHealthCheckDue(
  state: McpHealthState,
  now: number,
): boolean {
  if (state.status === "failed") return false;
  if (!state.nextCheckAt) return true;
  const next = Date.parse(state.nextCheckAt);
  return Number.isNaN(next) ? true : now >= next;
}

export function applyMcpHealthProbe(
  state: McpHealthState,
  outcome: McpHealthProbeOutcome,
): McpHealthTransition {
  const atIso = new Date(outcome.at).toISOString();
  if (outcome.ok) {
    const next: McpHealthState = {
      ...state,
      status: "healthy",
      consecutiveFailures: 0,
      consecutiveTimeouts: 0,
      lastCheckAt: atIso,
      lastOkAt: atIso,
      lastError: null,
      nextCheckAt: new Date(outcome.at + MCP_HEALTH_RECHECK_MS).toISOString(),
      removedAt: null,
      alertSentAt: null,
    };
    return {
      state: next,
      shouldRemove: false,
      shouldAlert: false,
      changed: !sameState(state, next),
    };
  }
  const consecutiveFailures = state.consecutiveFailures + 1;
  const consecutiveTimeouts = outcome.timeout
    ? state.consecutiveTimeouts + 1
    : 0;
  const failed =
    consecutiveTimeouts >= MCP_HEALTH_MAX_CONSECUTIVE_TIMEOUTS ||
    state.status === "failed";
  const next: McpHealthState = {
    ...state,
    status: failed ? "failed" : "degraded",
    consecutiveFailures,
    consecutiveTimeouts,
    lastCheckAt: atIso,
    lastError: outcome.error.slice(0, 400),
    nextCheckAt: failed
      ? null
      : new Date(outcome.at + MCP_HEALTH_RETRY_MS).toISOString(),
    removedAt: failed ? state.removedAt : null,
    alertSentAt: failed ? state.alertSentAt : null,
  };
  return {
    state: next,
    shouldRemove: failed && !state.removedAt,
    shouldAlert: failed && !state.alertSentAt,
    changed: !sameState(state, next),
  };
}

export type McpHealthDatabase = {
  $client: Pick<Database["$client"], "unsafe">;
};

type HealthRow = {
  server_id: string;
  status: string;
  consecutive_failures: number;
  consecutive_timeouts: number;
  last_check_at: Date | string | null;
  last_ok_at: Date | string | null;
  last_error: string | null;
  next_check_at: Date | string | null;
  removed_at: Date | string | null;
  alert_sent_at: Date | string | null;
};

function toIso(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function mapRow(row: HealthRow): McpHealthState {
  return {
    serverId: row.server_id,
    status:
      row.status === "failed" || row.status === "degraded"
        ? row.status
        : "healthy",
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    consecutiveTimeouts: Number(row.consecutive_timeouts ?? 0),
    lastCheckAt: toIso(row.last_check_at),
    lastOkAt: toIso(row.last_ok_at),
    lastError: row.last_error ?? null,
    nextCheckAt: toIso(row.next_check_at),
    removedAt: toIso(row.removed_at),
    alertSentAt: toIso(row.alert_sent_at),
  };
}

export type McpHealthStore = {
  ensure(): Promise<void>;
  get(serverId: string): Promise<McpHealthState>;
  list(): Promise<McpHealthState[]>;
  upsert(state: McpHealthState): Promise<void>;
  recordProbe(
    serverId: string,
    outcome: McpHealthProbeOutcome,
  ): Promise<McpHealthTransition>;
  markRemoved(serverId: string, at: number): Promise<McpHealthState>;
  markAlertSent(serverId: string, at: number): Promise<McpHealthState>;
  delete(serverId: string): Promise<void>;
};

export function createMcpHealthStore(
  database: McpHealthDatabase,
): McpHealthStore {
  const sql = database.$client;

  async function get(serverId: string): Promise<McpHealthState> {
    const rows = await sql.unsafe<HealthRow[]>(
      `SELECT server_id, status, consecutive_failures, consecutive_timeouts,
              last_check_at, last_ok_at, last_error, next_check_at,
              removed_at, alert_sent_at
       FROM chisabot_mcp_health WHERE server_id = $1`,
      [serverId],
    );
    return rows[0] ? mapRow(rows[0]) : initialMcpHealthState(serverId);
  }

  async function upsert(state: McpHealthState): Promise<void> {
    await sql.unsafe(
      `INSERT INTO chisabot_mcp_health (
         server_id, status, consecutive_failures, consecutive_timeouts,
         last_check_at, last_ok_at, last_error, next_check_at,
         removed_at, alert_sent_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       ON CONFLICT (server_id) DO UPDATE SET
         status = $2,
         consecutive_failures = $3,
         consecutive_timeouts = $4,
         last_check_at = $5,
         last_ok_at = $6,
         last_error = $7,
         next_check_at = $8,
         removed_at = $9,
         alert_sent_at = $10,
         updated_at = now()`,
      [
        state.serverId,
        state.status,
        state.consecutiveFailures,
        state.consecutiveTimeouts,
        state.lastCheckAt,
        state.lastOkAt,
        state.lastError,
        state.nextCheckAt,
        state.removedAt,
        state.alertSentAt,
      ],
    );
  }

  return {
    async ensure() {
      await ensureMcpHealthTable(sql);
    },

    get,

    async list() {
      const rows = await sql.unsafe<HealthRow[]>(
        `SELECT server_id, status, consecutive_failures, consecutive_timeouts,
                last_check_at, last_ok_at, last_error, next_check_at,
                removed_at, alert_sent_at
         FROM chisabot_mcp_health ORDER BY server_id ASC`,
      );
      return rows.map(mapRow);
    },

    upsert,

    async recordProbe(serverId, outcome) {
      const current = await get(serverId);
      const transition = applyMcpHealthProbe(current, outcome);
      if (transition.changed) await upsert(transition.state);
      return transition;
    },

    async markRemoved(serverId, at) {
      const current = await get(serverId);
      const next: McpHealthState = {
        ...current,
        removedAt: current.removedAt ?? new Date(at).toISOString(),
      };
      await upsert(next);
      return next;
    },

    async markAlertSent(serverId, at) {
      const current = await get(serverId);
      const next: McpHealthState = {
        ...current,
        alertSentAt: current.alertSentAt ?? new Date(at).toISOString(),
      };
      await upsert(next);
      return next;
    },

    async delete(serverId) {
      await sql.unsafe("DELETE FROM chisabot_mcp_health WHERE server_id = $1", [
        serverId,
      ]);
    },
  };
}

export type McpHealthSweepServer = {
  id: string;
  title: string;
  provenance: string;
  lastError: string | null;
  /**
   * 最近一次工具列表刷新成功的时间（ISO）。
   *
   * 手动 `/servers/:id/refresh` 与自动探测共用同一个 `refreshTools`：管理员修好服务器后手动刷新成功时，
   * 该行 `lastError` 清空、`toolsRefreshedAt` 晚于健康状态的 `lastCheckAt`——这就是「人工已成功介入」的信号，
   * sweep 据此把 failed/degraded 状态恢复成 healthy，否则 failed 服务器永远不会再被自动探测（死信）。
   */
  toolsRefreshedAt?: string | null;
};

export type McpHealthProbeResult = {
  ok: boolean;
  error?: string;
};

export type McpHealthAlertInput = {
  serverId: string;
  title: string;
  error: string;
  consecutiveTimeouts: number;
  at: string;
};

export type McpHealthSweepOptions = {
  store: McpHealthStore;
  listServers: () => Promise<readonly McpHealthSweepServer[]>;
  probeServer: (serverId: string) => Promise<McpHealthProbeResult>;
  quarantineServer?: (
    serverId: string,
    by: string,
    reason: string,
  ) => Promise<void>;
  alert?: (input: McpHealthAlertInput) => Promise<void>;
  now?: () => number;
  limit?: number;
};

export type McpHealthSweepReport = {
  checked: string[];
  failed: string[];
  quarantined: string[];
  alerted: string[];
};

export function createMcpHealthSweep(options: McpHealthSweepOptions) {
  const now = options.now ?? Date.now;
  const limit = options.limit ?? 5;

  async function handleFailed(
    server: McpHealthSweepServer,
    state: McpHealthState,
  ): Promise<{ quarantined: boolean; alerted: boolean }> {
    let quarantined = false;
    let alerted = false;
    const at = now();
    if (!state.removedAt && options.quarantineServer) {
      const reason = `连续 ${state.consecutiveTimeouts} 次超时，已自动摘除工具授权。最后错误：${state.lastError ?? "未知"}`;
      await options.quarantineServer(server.id, MCP_HEALTH_ACTOR, reason);
      await options.store.markRemoved(server.id, at);
      quarantined = true;
    }
    if (!state.alertSentAt && options.alert) {
      await options.alert({
        serverId: server.id,
        title: server.title,
        error: state.lastError ?? "未知错误",
        consecutiveTimeouts: state.consecutiveTimeouts,
        at: new Date(at).toISOString(),
      });
      await options.store.markAlertSent(server.id, at);
      alerted = true;
    }
    return { quarantined, alerted };
  }

  async function runOnce(): Promise<McpHealthSweepReport> {
    const servers = await options.listServers();
    const eligible = servers.filter(
      (server) =>
        server.provenance !== "device" && server.provenance !== "composio",
    );
    const eligibleIds = new Set(eligible.map((server) => server.id));
    for (const state of await options.store.list()) {
      if (!eligibleIds.has(state.serverId)) {
        await options.store.delete(state.serverId);
      }
    }

    const report: McpHealthSweepReport = {
      checked: [],
      failed: [],
      quarantined: [],
      alerted: [],
    };

    for (const server of eligible) {
      let state = await options.store.get(server.id);
      /*
       * 手动刷新成功是一条恢复通道：管理员修好后在设置里点「刷新」，`refreshTools` 成功会清空
       * 服务器行的 `lastError` 并推进 `toolsRefreshedAt`，但它不经过健康账本——没有这一步，
       * failed 服务器永远停在 failed（`isMcpHealthCheckDue` 对 failed 恒 false），自动探测再也不碰它，
       * 与文件头承诺的「手动刷新成功会恢复 healthy」相反。判定口径：刷新时间晚于上次探测、
       * 且服务器行已无错误——两个条件同框才说明那次刷新确实成功了。
       */
      if (state.status !== "healthy") {
        const refreshedAtMs = server.toolsRefreshedAt
          ? Date.parse(server.toolsRefreshedAt)
          : Number.NaN;
        const lastCheckAtMs = state.lastCheckAt
          ? Date.parse(state.lastCheckAt)
          : 0;
        if (
          !server.lastError &&
          Number.isFinite(refreshedAtMs) &&
          refreshedAtMs > lastCheckAtMs
        ) {
          const recovered = await options.store.recordProbe(server.id, {
            ok: true,
            at: now(),
          });
          state = recovered.state;
        }
      }
      if (state.status === "failed") {
        const handled = await handleFailed(server, state);
        if (handled.quarantined) report.quarantined.push(server.id);
        if (handled.alerted) report.alerted.push(server.id);
        continue;
      }
      if (report.checked.length >= limit) continue;
      if (!isMcpHealthCheckDue(state, now())) continue;

      report.checked.push(server.id);
      let outcome: McpHealthProbeResult;
      try {
        outcome = await options.probeServer(server.id);
      } catch (error) {
        outcome = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const at = now();
      const timeout =
        !outcome.ok &&
        isMcpTimeoutOrNetworkError(new Error(outcome.error ?? ""));
      const transition = await options.store.recordProbe(
        server.id,
        outcome.ok
          ? { ok: true, at }
          : {
              ok: false,
              at,
              error: outcome.error ?? "探测失败",
              timeout,
            },
      );
      state = transition.state;
      if (state.status === "failed") {
        report.failed.push(server.id);
        const handled = await handleFailed(server, state);
        if (handled.quarantined) report.quarantined.push(server.id);
        if (handled.alerted) report.alerted.push(server.id);
      }
    }

    return report;
  }

  return { runOnce };
}

export type McpHealthSweep = ReturnType<typeof createMcpHealthSweep>;
