import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type {
  TaskCenterDecision,
  TaskCenterTask,
} from "../../shared/task-center";
import {
  buildBudgetStatus,
  DEFAULT_PROACTIVE_BUDGET_POLICY,
  deriveTaskSuppressionTarget,
  evaluateProactiveBudget,
  extractRepoScopeKey,
  matchActiveSuppression,
  normalizeFingerprintKey,
  normalizeTopicKey,
  parseTriageOutcome,
  proactiveDayKey,
  type TaskDismissInput,
  type TaskProactiveBudgetPolicy,
  type TaskSuppression,
  type TaskTriageDecision,
  type TaskTriageLogDecision,
  type TaskWatchItem,
  type TaskWatchItemResolveInput,
} from "../../shared/task-center-proactive";
import type { AppVariables } from "../src/auth/guards";
import type { Database } from "../src/db/client";
import {
  createTaskCenterProactiveGate,
  type TaskCenterProactiveGate,
} from "../src/task-center/proactive-gate";
import { createTaskCenterRoutes } from "../src/task-center/routes";
import { createTaskCenterRuntime } from "../src/task-center/runtime";
import {
  createTaskCenter,
  type TaskCenterService,
} from "../src/task-center/service";

type StoredSuppression = {
  id: string;
  owner_user_id: string;
  scope_kind: TaskSuppression["scopeKind"];
  scope_key: string;
  label: string;
  action: TaskSuppression["action"];
  reason: string | null;
  until_at: string | null;
  hit_count: number;
  created_at: string;
  updated_at: string;
};

type StoredUsage = {
  owner_user_id: string;
  day_key: string;
  triage_calls: number;
  tokens_used: number;
  surfaced_count: number;
  silent_drops: number;
  suppressed_hits: number;
  updated_at: string;
};

type StoredTriage = {
  id: string;
  owner_user_id: string;
  source_id: string | null;
  source_ref: string;
  title: string;
  topic_key: string;
  decision: TaskTriageLogDecision;
  reason: string;
  confidence: number | null;
  tokens_used: number;
  suppression_id: string | null;
  until_at: string | null;
  created_at: string;
};

type StoredTask = {
  id: string;
  owner_user_id: string;
  payload: Record<string, unknown>;
  status: TaskCenterTask["status"];
  parent_id: string | null;
  source_id: string | null;
  source_ref: string | null;
  source_url: string | null;
  dependencies: string[];
  priority: number;
  attempts: number;
  plan_prepared: boolean;
  summary: string | null;
  artifacts: unknown[];
  usage: Record<string, unknown>;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  next_attempt_at: string;
  lease_expires_at: string | null;
  version: number;
};

type StoredSource = {
  id: string;
  owner_user_id: string;
  payload: Record<string, unknown>;
  config: Record<string, unknown>;
  enabled: boolean;
  next_run_at: string;
  last_run_at: string | null;
  last_status: "idle" | "running" | "succeeded" | "failed";
  last_error: string | null;
  failures: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
};

type StoredDecision = {
  id: string;
  task_id: string;
  owner_user_id: string;
  task_version: number;
  summary: string;
  proposed_action: Record<string, unknown>;
  status: TaskCenterDecision["status"];
  created_at: string;
  decided_at: string | null;
  notification_error: string | null;
};

type StoredEvent = {
  id: string;
  owner_user_id: string;
  task_id: string;
  type: string;
  message: string;
  data: Record<string, unknown>;
  created_at: string;
};

type StoredWatchItem = {
  id: string;
  owner_user_id: string;
  source_id: string | null;
  source_ref: string | null;
  title: string;
  topic_key: string;
  reason: string;
  status: TaskWatchItem["status"];
  check_count: number;
  next_check_at: string | null;
  last_checked_at: string | null;
  promoted_task_id: string | null;
  created_at: string;
  updated_at: string;
};

function createMockProactiveDb(clock: () => number) {
  const suppressions: StoredSuppression[] = [];
  const policies = new Map<string, TaskProactiveBudgetPolicy>();
  const usages = new Map<string, StoredUsage>();
  const triageLogs: StoredTriage[] = [];
  const tasks: StoredTask[] = [];
  const sources: StoredSource[] = [];
  const decisions: StoredDecision[] = [];
  const events: StoredEvent[] = [];
  const watchItems: StoredWatchItem[] = [];
  let seq = 0;

  const compareWatchItems = (
    a: StoredWatchItem,
    b: StoredWatchItem,
    includeClosed: boolean,
  ) => {
    if (includeClosed) {
      const aRank = a.status === "watching" ? 0 : 1;
      const bRank = b.status === "watching" ? 0 : 1;
      if (aRank !== bRank) return aRank - bRank;
    }
    if (a.next_check_at !== b.next_check_at) {
      if (a.next_check_at === null) return 1;
      if (b.next_check_at === null) return -1;
      const cmp = a.next_check_at.localeCompare(b.next_check_at);
      if (cmp !== 0) return cmp;
    }
    const updatedCmp = b.updated_at.localeCompare(a.updated_at);
    if (updatedCmp !== 0) return updatedCmp;
    return b.id.localeCompare(a.id);
  };

  const nowIso = () => new Date(clock()).toISOString();

  const unsafe = async (text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, " ").trim();
    if (
      sql.startsWith("CREATE TABLE") ||
      sql.startsWith("CREATE INDEX") ||
      sql.startsWith("CREATE UNIQUE INDEX") ||
      sql.startsWith("ALTER TABLE")
    ) {
      return [];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_suppressions")) {
      const [owner] = params as [string];
      return suppressions
        .filter((r) => r.owner_user_id === owner)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    }

    if (sql.startsWith("SELECT id FROM chisabot_task_center_suppressions")) {
      const [owner, scopeKind, scopeKey] = params as [string, string, string];
      return suppressions
        .filter(
          (r) =>
            r.owner_user_id === owner &&
            r.scope_kind === scopeKind &&
            r.scope_key === scopeKey,
        )
        .map((r) => ({ id: r.id }));
    }

    if (
      sql.startsWith(
        "SELECT count(*)::int AS count FROM chisabot_task_center_suppressions",
      )
    ) {
      const [owner, cutoff] = params as [string, string | undefined];
      const cutoffMs = cutoff ? Date.parse(cutoff) : clock();
      return [
        {
          count: suppressions.filter(
            (r) =>
              r.owner_user_id === owner &&
              (r.until_at === null || Date.parse(r.until_at) > cutoffMs),
          ).length,
        },
      ];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_suppressions")) {
      const [id, owner, scopeKind, scopeKey, label, action, reason, untilAt] =
        params as [
          string,
          string,
          TaskSuppression["scopeKind"],
          string,
          string,
          TaskSuppression["action"],
          string | null,
          string | null,
        ];
      const ts = nowIso();
      const existing = suppressions.find(
        (r) =>
          r.owner_user_id === owner &&
          r.scope_kind === scopeKind &&
          r.scope_key === scopeKey,
      );
      if (existing) {
        existing.label = label;
        existing.action = action;
        existing.reason = reason;
        existing.until_at = untilAt;
        existing.updated_at = ts;
        return [{ ...existing }];
      }
      const created: StoredSuppression = {
        id,
        owner_user_id: owner,
        scope_kind: scopeKind,
        scope_key: scopeKey,
        label,
        action,
        reason,
        until_at: untilAt,
        hit_count: 0,
        created_at: ts,
        updated_at: ts,
      };
      suppressions.push(created);
      return [{ ...created }];
    }

    if (sql.startsWith("DELETE FROM chisabot_task_center_suppressions")) {
      const [owner, id] = params as [string, string];
      const idx = suppressions.findIndex(
        (r) => r.owner_user_id === owner && r.id === id,
      );
      if (idx >= 0) suppressions.splice(idx, 1);
      return [];
    }

    if (sql.startsWith("UPDATE chisabot_task_center_suppressions")) {
      const [owner, id] = params as [string, string];
      const row = suppressions.find(
        (r) => r.owner_user_id === owner && r.id === id,
      );
      if (row) {
        row.hit_count += 1;
        row.updated_at = nowIso();
      }
      return [];
    }

    if (
      sql.startsWith(
        "SELECT decision, until_at FROM chisabot_task_center_triage_log",
      )
    ) {
      const [owner, sourceId, sourceRef] = params as [string, string, string];
      const matching = triageLogs
        .filter(
          (r) =>
            r.owner_user_id === owner &&
            r.source_id === sourceId &&
            r.source_ref === sourceRef,
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return matching.slice(0, 1);
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_budget_policies")) {
      const [owner] = params as [string];
      const p = policies.get(owner);
      return p
        ? [{ owner_user_id: owner, policy: p, updated_at: nowIso() }]
        : [];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_budget_policies")) {
      const [owner, policyStr] = params as [string, string];
      if (sql.includes("DO NOTHING") && policies.has(owner)) {
        return [];
      }
      const policy = JSON.parse(policyStr) as TaskProactiveBudgetPolicy;
      policies.set(owner, policy);
      return [{ owner_user_id: owner, policy, updated_at: nowIso() }];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_budget_usage")) {
      const [owner, dayKey] = params as [string, string];
      const row = usages.get(`${owner}\x1f${dayKey}`);
      return row ? [{ ...row }] : [];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_budget_usage")) {
      const [owner, dayKey] = params as [string, string];
      const key = `${owner}\x1f${dayKey}`;
      if (!usages.has(key)) {
        usages.set(key, {
          owner_user_id: owner,
          day_key: dayKey,
          triage_calls: 0,
          tokens_used: 0,
          surfaced_count: 0,
          silent_drops: 0,
          suppressed_hits: 0,
          updated_at: nowIso(),
        });
      }
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_budget_usage SET suppressed_hits=suppressed_hits+1",
      )
    ) {
      const [owner, dayKey] = params as [string, string];
      const row = usages.get(`${owner}\x1f${dayKey}`);
      if (row) row.suppressed_hits += 1;
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_budget_usage SET triage_calls=triage_calls+1",
      )
    ) {
      const [owner, dayKey, maxCalls, maxTokens] = params as [
        string,
        string,
        number,
        number,
      ];
      const row = usages.get(`${owner}\x1f${dayKey}`);
      if (row && row.triage_calls < maxCalls && row.tokens_used < maxTokens) {
        row.triage_calls += 1;
        return [{ ...row }];
      }
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_budget_usage SET tokens_used=tokens_used+$3",
      )
    ) {
      const [owner, dayKey, delta] = params as [string, string, number];
      const row = usages.get(`${owner}\x1f${dayKey}`);
      if (row) row.tokens_used += delta;
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_budget_usage SET surfaced_count=surfaced_count+1",
      )
    ) {
      const [owner, dayKey, maxSurfaced] = params as [string, string, number];
      const row = usages.get(`${owner}\x1f${dayKey}`);
      if (row && row.surfaced_count < maxSurfaced) {
        row.surfaced_count += 1;
        return [{ ...row }];
      }
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_budget_usage SET silent_drops=silent_drops+1",
      )
    ) {
      const [owner, dayKey] = params as [string, string];
      const row = usages.get(`${owner}\x1f${dayKey}`);
      if (row) row.silent_drops += 1;
      return [];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_triage_log")) {
      const [
        id,
        owner,
        sourceId,
        sourceRef,
        title,
        topicKey,
        decision,
        reason,
        confidence,
        tokensUsed,
        suppressionId,
        untilAt,
        createdAt,
      ] = params as [
        string,
        string,
        string | null,
        string,
        string,
        string,
        TaskTriageLogDecision,
        string,
        number | null,
        number,
        string | null,
        string | null,
        string | undefined,
      ];
      seq += 1;
      const entry: StoredTriage = {
        id,
        owner_user_id: owner,
        source_id: sourceId,
        source_ref: sourceRef,
        title,
        topic_key: topicKey,
        decision,
        reason,
        confidence,
        tokens_used: tokensUsed,
        suppression_id: suppressionId,
        until_at: untilAt,
        created_at: createdAt ?? new Date(clock() + seq).toISOString(),
      };
      triageLogs.push(entry);
      return [{ ...entry }];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_triage_log")) {
      const [owner, limit] = params as [string, number];
      return triageLogs
        .filter((r) => r.owner_user_id === owner)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, limit);
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_context")) {
      return [];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_sources")) {
      const [id, owner, payloadStr, configStr, enabled] = params as [
        string,
        string,
        string,
        string,
        boolean,
      ];
      const ts = nowIso();
      const row: StoredSource = {
        id,
        owner_user_id: owner,
        payload: JSON.parse(payloadStr) as Record<string, unknown>,
        config: JSON.parse(configStr) as Record<string, unknown>,
        enabled,
        next_run_at: ts,
        last_run_at: null,
        last_status: "idle",
        last_error: null,
        failures: 0,
        lease_owner: null,
        lease_expires_at: null,
        created_at: ts,
        updated_at: ts,
      };
      sources.push(row);
      return [{ ...row }];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_sources")) {
      const [owner] = params as [string];
      return sources.filter((r) => r.owner_user_id === owner);
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_sources SET next_run_at=now(),updated_at=now()",
      )
    ) {
      const [owner, id] = params as [string, string];
      const src = sources.find(
        (r) =>
          r.owner_user_id === owner &&
          r.id === id &&
          r.last_status !== "running",
      );
      if (!src) return [];
      src.next_run_at = nowIso();
      src.updated_at = nowIso();
      return [{ ...src }];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_sources SET last_status='running'",
      )
    ) {
      const [owner, id, instance] = params as [string, string, string, boolean];
      const src = sources.find((r) => r.owner_user_id === owner && r.id === id);
      if (!src) return [];
      src.last_status = "running";
      src.last_run_at = nowIso();
      src.lease_owner = instance;
      return [{ ...src }];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_sources SET last_status='succeeded'",
      )
    ) {
      const [owner, id] = params as [string, string];
      const src = sources.find((r) => r.owner_user_id === owner && r.id === id);
      if (src) {
        src.last_status = "succeeded";
        src.last_error = null;
        src.failures = 0;
        src.lease_owner = null;
      }
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_sources SET last_status='failed'",
      )
    ) {
      const [owner, id, , err] = params as [string, string, string, string];
      const src = sources.find((r) => r.owner_user_id === owner && r.id === id);
      if (src) {
        src.last_status = "failed";
        src.last_error = err;
        src.failures += 1;
        src.lease_owner = null;
      }
      return [];
    }

    if (
      sql.startsWith(
        "SELECT source_ref FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND source_id=$2",
      )
    ) {
      const [owner, sourceId] = params as [string, string];
      return tasks
        .filter(
          (r) =>
            r.owner_user_id === owner &&
            r.source_id === sourceId &&
            r.source_ref !== null,
        )
        .map((r) => ({ source_ref: r.source_ref }));
    }

    if (
      sql.startsWith(
        "SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND source_id=$2 AND source_ref=$3",
      )
    ) {
      const [owner, sourceId, sourceRef] = params as [string, string, string];
      return tasks
        .filter(
          (r) =>
            r.owner_user_id === owner &&
            r.source_id === sourceId &&
            r.source_ref === sourceRef,
        )
        .map((r) => ({ id: r.id }));
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_tasks")) {
      const [
        id,
        owner,
        payloadStr,
        status,
        parentId,
        sourceId,
        sourceRef,
        sourceUrl,
        depsStr,
        priority,
      ] = params as [
        string,
        string,
        string,
        TaskCenterTask["status"],
        string | null,
        string | null,
        string | null,
        string | null,
        string,
        number,
      ];
      if (
        sourceId !== null &&
        sourceRef !== null &&
        tasks.some(
          (r) =>
            r.owner_user_id === owner &&
            r.source_id === sourceId &&
            r.source_ref === sourceRef,
        )
      ) {
        return [];
      }
      const ts = nowIso();
      const row: StoredTask = {
        id,
        owner_user_id: owner,
        payload: JSON.parse(payloadStr) as Record<string, unknown>,
        status,
        parent_id: parentId,
        source_id: sourceId,
        source_ref: sourceRef,
        source_url: sourceUrl,
        dependencies: depsStr ? depsStr.split("\x1f") : [],
        priority,
        attempts: 0,
        plan_prepared: false,
        summary: null,
        artifacts: [],
        usage: {},
        error: null,
        created_at: ts,
        updated_at: ts,
        started_at: null,
        finished_at: null,
        next_attempt_at: ts,
        lease_expires_at: null,
        version: 1,
      };
      tasks.push(row);
      return [{ ...row }];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_tasks")) {
      if (sql.includes("id=$2")) {
        const [owner, id] = params as [string, string];
        return tasks.filter((r) => r.owner_user_id === owner && r.id === id);
      }
      const [owner] = params as [string];
      return tasks.filter((r) => r.owner_user_id === owner);
    }

    if (sql.startsWith("WITH RECURSIVE descendants AS")) {
      const [owner, id] = params as [string, string];
      for (const r of tasks) {
        if (
          r.owner_user_id === owner &&
          r.id === id &&
          r.status !== "succeeded" &&
          r.status !== "cancelled"
        ) {
          r.status = "cancelled";
          r.finished_at = nowIso();
          r.updated_at = nowIso();
        }
      }
      return [];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_decisions SET status='superseded'",
      )
    ) {
      const [owner] = params as [string];
      for (const d of decisions) {
        if (
          d.owner_user_id === owner &&
          d.status === "pending" &&
          tasks.some((t) => t.id === d.task_id && t.status === "cancelled")
        ) {
          d.status = "superseded";
          d.decided_at = nowIso();
        }
      }
      return [];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_decisions")) {
      const [owner, id] = params as [string, string];
      return decisions.filter((r) => r.owner_user_id === owner && r.id === id);
    }

    if (sql.startsWith("UPDATE chisabot_task_center_decisions SET status=$3")) {
      const [owner, id, status] = params as [
        string,
        string,
        TaskCenterDecision["status"],
      ];
      const row = decisions.find(
        (r) => r.owner_user_id === owner && r.id === id,
      );
      if (!row) return [];
      row.status = status;
      row.decided_at = nowIso();
      return [{ ...row }];
    }

    if (sql.startsWith("UPDATE chisabot_task_center_tasks SET status=$3")) {
      const [owner, id, status] = params as [
        string,
        string,
        TaskCenterTask["status"],
      ];
      const row = tasks.find((r) => r.owner_user_id === owner && r.id === id);
      if (row) {
        row.status = status;
        row.updated_at = nowIso();
        if (status === "cancelled") row.finished_at = nowIso();
      }
      return [];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_events")) {
      const [id, owner, taskId, type, message, dataStr] = params as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      events.push({
        id,
        owner_user_id: owner,
        task_id: taskId,
        type,
        message,
        data: JSON.parse(dataStr) as Record<string, unknown>,
        created_at: nowIso(),
      });
      return [];
    }

    if (sql.includes("FROM chisabot_local_events")) {
      return [{ calls: 0, input: null, output: null }];
    }

    if (sql.startsWith("SELECT * FROM chisabot_task_center_watch_items")) {
      if (sql.includes("id=$2 FOR UPDATE")) {
        const [owner, id] = params as [string, string];
        return watchItems
          .filter((r) => r.owner_user_id === owner && r.id === id)
          .map((r) => ({ ...r }));
      }
      const [owner] = params as [string];
      const includeClosed = !sql.includes("AND status='watching'");
      return watchItems
        .filter(
          (r) =>
            r.owner_user_id === owner &&
            (includeClosed || r.status === "watching"),
        )
        .sort((a, b) => compareWatchItems(a, b, includeClosed))
        .map((r) => ({ ...r }));
    }

    if (sql.startsWith("SELECT id FROM chisabot_task_center_watch_items")) {
      const [owner, sourceId, sourceRef] = params as [string, string, string];
      return watchItems
        .filter(
          (r) =>
            r.owner_user_id === owner &&
            r.source_id === sourceId &&
            r.source_ref === sourceRef &&
            r.status === "watching",
        )
        .slice(0, 1)
        .map((r) => ({ id: r.id }));
    }

    if (
      sql.startsWith(
        "SELECT count(*)::int AS count FROM chisabot_task_center_watch_items",
      )
    ) {
      const [owner] = params as [string];
      return [
        {
          count: watchItems.filter(
            (r) => r.owner_user_id === owner && r.status === "watching",
          ).length,
        },
      ];
    }

    if (sql.startsWith("INSERT INTO chisabot_task_center_watch_items")) {
      const [
        id,
        owner,
        sourceId,
        sourceRef,
        title,
        topicKey,
        reason,
        status,
        checkCount,
        nextCheckAt,
        lastCheckedAt,
        promotedTaskId,
        createdAt,
        updatedAt,
      ] = params as [
        string,
        string,
        string | null,
        string | null,
        string,
        string,
        string,
        TaskWatchItem["status"],
        number,
        string | null,
        string | null,
        string | null,
        string,
        string,
      ];
      if (sourceId !== null && sourceRef !== null && status === "watching") {
        const existing = watchItems.find(
          (r) =>
            r.owner_user_id === owner &&
            r.source_id === sourceId &&
            r.source_ref === sourceRef &&
            r.status === "watching",
        );
        if (existing) {
          if (!sql.includes("ON CONFLICT")) {
            throw new Error(
              "duplicate key value violates unique constraint chisabot_task_center_watch_active_source",
            );
          }
          existing.title = title;
          existing.topic_key = topicKey;
          existing.reason = reason;
          existing.check_count += 1;
          existing.next_check_at = nextCheckAt;
          existing.last_checked_at = lastCheckedAt;
          existing.updated_at = updatedAt;
          return [{ ...existing }];
        }
      }
      const created: StoredWatchItem = {
        id,
        owner_user_id: owner,
        source_id: sourceId,
        source_ref: sourceRef,
        title,
        topic_key: topicKey,
        reason,
        status,
        check_count: checkCount,
        next_check_at: nextCheckAt,
        last_checked_at: lastCheckedAt,
        promoted_task_id: promotedTaskId,
        created_at: createdAt,
        updated_at: updatedAt,
      };
      watchItems.push(created);
      return [{ ...created }];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_watch_items SET status='promoted', promoted_task_id=$3",
      )
    ) {
      const [owner, id, taskId, ts] = params as [
        string,
        string,
        string,
        string,
      ];
      const row = watchItems.find(
        (r) =>
          r.owner_user_id === owner && r.id === id && r.status === "watching",
      );
      if (!row) return [];
      row.status = "promoted";
      row.promoted_task_id = taskId;
      row.last_checked_at = ts;
      row.updated_at = ts;
      return [{ ...row }];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_watch_items SET status='promoted', promoted_task_id=$4",
      )
    ) {
      const [owner, sourceId, sourceRef, taskId, ts] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      const row = watchItems.find(
        (r) =>
          r.owner_user_id === owner &&
          r.source_id === sourceId &&
          r.source_ref === sourceRef &&
          r.status === "watching",
      );
      if (!row) return [];
      row.status = "promoted";
      row.promoted_task_id = taskId;
      row.last_checked_at = ts;
      row.updated_at = ts;
      return [{ ...row }];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_watch_items SET status='dismissed', reason=COALESCE($4, reason)",
      )
    ) {
      const [owner, sourceId, sourceRef, reason, ts] = params as [
        string,
        string,
        string,
        string | null,
        string,
      ];
      const row = watchItems.find(
        (r) =>
          r.owner_user_id === owner &&
          r.source_id === sourceId &&
          r.source_ref === sourceRef &&
          r.status === "watching",
      );
      if (!row) return [];
      row.status = "dismissed";
      if (reason !== null) row.reason = reason;
      row.last_checked_at = ts;
      row.updated_at = ts;
      return [{ ...row }];
    }

    if (
      sql.startsWith(
        "UPDATE chisabot_task_center_watch_items SET status=$3, reason=$4",
      )
    ) {
      const [owner, id, status, reason, ts] = params as [
        string,
        string,
        TaskWatchItem["status"],
        string,
        string,
      ];
      const row = watchItems.find(
        (r) =>
          r.owner_user_id === owner && r.id === id && r.status === "watching",
      );
      if (!row) return [];
      row.status = status;
      row.reason = reason;
      row.last_checked_at = ts;
      row.updated_at = ts;
      return [{ ...row }];
    }

    throw new Error(`Unexpected SQL in mock proactive DB: ${sql}`);
  };

  const dbClient = {
    unsafe,
    begin: async <T>(fn: (tx: { unsafe: typeof unsafe }) => Promise<T>) => {
      const snapSuppressions = suppressions.map((x) => structuredClone(x));
      const snapPolicies = new Map(
        [...policies.entries()].map(([k, v]) => [k, structuredClone(v)]),
      );
      const snapUsages = new Map(
        [...usages.entries()].map(([k, v]) => [k, structuredClone(v)]),
      );
      const snapLogs = triageLogs.map((x) => structuredClone(x));
      const snapTasks = tasks.map((x) => structuredClone(x));
      const snapSources = sources.map((x) => structuredClone(x));
      const snapDecisions = decisions.map((x) => structuredClone(x));
      const snapEvents = events.map((x) => structuredClone(x));
      const snapWatchItems = watchItems.map((x) => structuredClone(x));
      try {
        return await fn({ unsafe });
      } catch (error) {
        suppressions.splice(0, suppressions.length, ...snapSuppressions);
        policies.clear();
        for (const [k, v] of snapPolicies) policies.set(k, v);
        usages.clear();
        for (const [k, v] of snapUsages) usages.set(k, v);
        triageLogs.splice(0, triageLogs.length, ...snapLogs);
        tasks.splice(0, tasks.length, ...snapTasks);
        sources.splice(0, sources.length, ...snapSources);
        decisions.splice(0, decisions.length, ...snapDecisions);
        events.splice(0, events.length, ...snapEvents);
        watchItems.splice(0, watchItems.length, ...snapWatchItems);
        throw error;
      }
    },
  };

  return {
    database: { $client: dbClient } as unknown as Database,
    suppressions,
    usages,
    triageLogs,
    tasks,
    sources,
    decisions,
    events,
    watchItems,
  };
}

describe("shared task-center-proactive domain logic", () => {
  test("proactiveDayKey follows Asia/Shanghai calendar day", () => {
    expect(proactiveDayKey(new Date("2026-12-03T15:59:59Z"))).toBe(
      "2026-12-03",
    );
    expect(proactiveDayKey(new Date("2026-12-03T16:00:00Z"))).toBe(
      "2026-12-04",
    );
  });

  test("normalizeTopicKey strips known discovery prefixes and normalizes punctuation", () => {
    expect(normalizeTopicKey("整理邮件：PR #42 审批！", "communication")).toBe(
      "communication:pr 42 审批",
    );
    expect(normalizeTopicKey("梳理未闭环事项：CI 构建失败", "project")).toBe(
      "project:ci 构建失败",
    );
    expect(normalizeTopicKey("!!!")).toBe("untitled");
  });

  test("extractRepoScopeKey prefers workspace then github sourceRef", () => {
    expect(
      extractRepoScopeKey({
        workspace: "ChisaBot",
        sourceRef: "github:org/other:1",
      }),
    ).toBe("chisabot");
    expect(
      extractRepoScopeKey({ sourceRef: "github:ChisaAlter/ChisaBot:88" }),
    ).toBe("github:chisaalter/chisabot");
    expect(extractRepoScopeKey({ sourceRef: "email:uid:123" })).toBeNull();
  });

  test("deriveTaskSuppressionTarget computes scopes, fallbacks, and snooze expiry", () => {
    const now = new Date("2026-12-04T02:00:00.000Z");
    const resolved = deriveTaskSuppressionTarget(
      {
        title: "处理构建报错",
        category: "development",
        sourceId: "src-1",
        sourceRef: "github:org/repo:12",
      },
      { action: "resolved" },
      now,
    );
    expect(resolved.scopeKind).toBe("fingerprint");
    expect(resolved.scopeKey).toBe("github:org/repo:12");
    expect(resolved.untilAt).toBeNull();

    const fallbackManual = deriveTaskSuppressionTarget(
      { title: "手动建立的任务", category: "other" },
      { action: "resolved" },
      now,
    );
    expect(fallbackManual.scopeKind).toBe("topic");

    const sourceFallback = deriveTaskSuppressionTarget(
      { title: "未知来源", category: "project", sourceId: null },
      { action: "muted", scopeKind: "source" },
      now,
    );
    expect(sourceFallback.scopeKind).toBe("topic");

    const snoozed = deriveTaskSuppressionTarget(
      { title: "跟进：周报整理", category: "project" },
      { action: "snoozed", snoozeDays: 5, reason: "下周再说" },
      now,
    );
    expect(snoozed.scopeKind).toBe("topic");
    expect(snoozed.untilAt).toBe("2026-12-09T02:00:00.000Z");
    expect(snoozed.reason).toBe("下周再说");
  });

  test("matchActiveSuppression applies priority fingerprint > topic > repo > source and ignores expired", () => {
    const nowMs = Date.parse("2026-12-04T10:00:00.000Z");
    const suppressions: TaskSuppression[] = [
      {
        id: "sup-source",
        ownerUserId: "u1",
        scopeKind: "source",
        scopeKey: "src-1",
        label: "source",
        action: "muted",
        reason: null,
        untilAt: null,
        hitCount: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "sup-expired-fp",
        ownerUserId: "u1",
        scopeKind: "fingerprint",
        scopeKey: "github:org/repo:9",
        label: "expired",
        action: "snoozed",
        reason: null,
        untilAt: "2026-12-04T09:00:00.000Z",
        hitCount: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "sup-topic",
        ownerUserId: "u1",
        scopeKind: "topic",
        scopeKey: "development:分析 issue 9 修复测试",
        label: "topic",
        action: "snoozed",
        reason: null,
        untilAt: "2026-12-05T00:00:00.000Z",
        hitCount: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    const hit = matchActiveSuppression(
      {
        sourceId: "src-1",
        sourceRef: "github:org/repo:9",
        title: "分析 Issue #9 修复测试",
        category: "development",
      },
      suppressions,
      nowMs,
    );
    expect(hit?.id).toBe("sup-topic");
  });

  test("parseTriageOutcome validates structured verdict and falls back safely on bad input", () => {
    expect(
      parseTriageOutcome(
        {
          decision: "silent_drop",
          reason: "已合并无需跟进",
          topicKey: "pr-12",
          confidence: 1.5,
          cooldownMinutes: 5,
        },
        "fallback:topic",
      ),
    ).toEqual({
      decision: "silent_drop",
      reason: "已合并无需跟进",
      topicKey: "pr-12",
      confidence: 1,
      cooldownMinutes: 15,
    });

    const bad = parseTriageOutcome({ decision: "delete_all" }, "dev:test");
    expect(bad.decision).toBe("surface");
    expect(bad.topicKey).toBe("dev:test");
    expect(parseTriageOutcome("not-an-object", "").topicKey).toBe("untitled");
  });

  test("evaluateProactiveBudget and buildBudgetStatus enforce caps", () => {
    const policy: TaskProactiveBudgetPolicy = {
      triageEnabled: true,
      maxTriageCallsPerDay: 2,
      maxTokensPerDay: 1000,
      maxSurfacedPerDay: 1,
    };
    expect(
      evaluateProactiveBudget(
        policy,
        { triageCalls: 2, tokensUsed: 100, surfacedCount: 0 },
        "triage",
      ),
    ).toEqual({ allowed: false, reason: "triage_calls_exhausted" });
    expect(
      evaluateProactiveBudget(
        policy,
        { triageCalls: 1, tokensUsed: 1000, surfacedCount: 0 },
        "triage",
      ),
    ).toEqual({ allowed: false, reason: "tokens_exhausted" });
    expect(
      evaluateProactiveBudget(
        policy,
        { triageCalls: 1, tokensUsed: 100, surfacedCount: 1 },
        "surface",
      ),
    ).toEqual({ allowed: false, reason: "surfaced_exhausted" });

    const status = buildBudgetStatus(policy, {
      dayKey: "2026-12-04",
      triageCalls: 1,
      tokensUsed: 1500,
      surfacedCount: 0,
      silentDrops: 3,
      suppressedHits: 2,
    });
    expect(status.remainingTriageCalls).toBe(1);
    expect(status.remainingTokens).toBe(0);
    expect(status.remainingSurfaced).toBe(1);
  });
});

describe("BFS state-space invariants for proactive gate", () => {
  type SuppressionKindState =
    | "none"
    | "muted"
    | "snoozed_active"
    | "snoozed_expired";
  type HistoryState =
    | "none"
    | "silent_drop"
    | "watch_active"
    | "watch_expired"
    | "surface";

  type ModelState = {
    suppression: SuppressionKindState;
    history: HistoryState;
    triageCallsLeft: 0 | 1;
    tokensLeft: 0 | 1;
    surfaceLeft: 0 | 1;
  };

  function stepGate(
    s: ModelState,
    triageChoice: TaskTriageDecision,
  ): {
    next: ModelState;
    modelCalled: boolean;
    surfaced: boolean;
    suppressionBlocked: boolean;
  } {
    const baseMs = Date.parse("2026-12-04T02:00:00.000Z");
    const candidate = {
      sourceId: "src-1",
      sourceRef: "item:bfs",
      title: "检查流水线",
      category: "development" as const,
      workspace: null,
    };
    const activeSuppressions: TaskSuppression[] =
      s.suppression === "none"
        ? []
        : [
            {
              id: "sup-bfs",
              ownerUserId: "u1",
              ...deriveTaskSuppressionTarget(
                candidate,
                s.suppression === "muted"
                  ? { action: "muted", scopeKind: "topic" }
                  : { action: "snoozed", scopeKind: "topic", snoozeDays: 1 },
                new Date(
                  s.suppression === "snoozed_expired"
                    ? baseMs - 2 * 86_400_000
                    : baseMs,
                ),
              ),
              reason: null,
              untilAt:
                s.suppression === "muted"
                  ? null
                  : s.suppression === "snoozed_active"
                    ? new Date(baseMs + 86_400_000).toISOString()
                    : new Date(baseMs - 1000).toISOString(),
              hitCount: 0,
              createdAt: new Date(baseMs).toISOString(),
              updatedAt: new Date(baseMs).toISOString(),
            },
          ];

    if (matchActiveSuppression(candidate, activeSuppressions, baseMs)) {
      return {
        next: s,
        modelCalled: false,
        surfaced: false,
        suppressionBlocked: true,
      };
    }

    const recentlyTriagedAway =
      s.history === "silent_drop" || s.history === "watch_active";
    if (recentlyTriagedAway) {
      return {
        next: s,
        modelCalled: false,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    const policy: TaskProactiveBudgetPolicy = {
      triageEnabled: true,
      maxTriageCallsPerDay: 1,
      maxTokensPerDay: 100,
      maxSurfacedPerDay: 1,
    };
    const usage = {
      triageCalls: s.triageCallsLeft === 1 ? 0 : 1,
      tokensUsed: s.tokensLeft === 1 ? 0 : 100,
      surfacedCount: s.surfaceLeft === 1 ? 0 : 1,
    };

    if (!evaluateProactiveBudget(policy, usage, "surface").allowed) {
      return {
        next: s,
        modelCalled: false,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    if (!evaluateProactiveBudget(policy, usage, "triage").allowed) {
      return {
        next: s,
        modelCalled: false,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    const outcome = parseTriageOutcome(
      {
        decision: triageChoice,
        reason: "bfs eval",
        topicKey: "development:bfs",
        confidence: 0.8,
      },
      "development:bfs",
    );

    const afterTriage: ModelState = {
      ...s,
      triageCallsLeft: 0,
      tokensLeft: 0,
      history: outcome.decision === "watch" ? "watch_active" : outcome.decision,
    };

    if (outcome.decision !== "surface") {
      return {
        next: afterTriage,
        modelCalled: true,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    if (!evaluateProactiveBudget(policy, usage, "surface").allowed) {
      return {
        next: afterTriage,
        modelCalled: true,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    return {
      next: { ...afterTriage, surfaceLeft: 0 },
      modelCalled: true,
      surfaced: true,
      suppressionBlocked: false,
    };
  }

  test("explores all reachable gate states and verifies non-bypass invariants", () => {
    const start: ModelState = {
      suppression: "none",
      history: "none",
      triageCallsLeft: 1,
      tokensLeft: 1,
      surfaceLeft: 1,
    };
    const keyOf = (s: ModelState) => JSON.stringify(s);
    const seen = new Set<string>([keyOf(start)]);
    const queue: ModelState[] = [start];
    let transitionsChecked = 0;

    while (queue.length > 0) {
      const cur = queue.shift() as ModelState;

      for (const choice of ["surface", "watch", "silent_drop"] as const) {
        const res = stepGate(cur, choice);
        transitionsChecked += 1;

        if (
          cur.suppression === "muted" ||
          cur.suppression === "snoozed_active"
        ) {
          expect(res.surfaced).toBe(false);
          expect(res.modelCalled).toBe(false);
        }
        if (cur.history === "silent_drop" || cur.history === "watch_active") {
          expect(res.modelCalled).toBe(false);
          expect(res.surfaced).toBe(false);
        }
        if (
          cur.triageCallsLeft === 0 ||
          cur.tokensLeft === 0 ||
          cur.surfaceLeft === 0
        ) {
          expect(res.surfaced).toBe(false);
        }
        if (cur.suppression === "snoozed_expired") {
          expect(res.suppressionBlocked).toBe(false);
        }

        if (!seen.has(keyOf(res.next))) {
          seen.add(keyOf(res.next));
          queue.push(res.next);
        }
      }

      const externalTransitions: ModelState[] = [
        { ...cur, suppression: "muted" },
        { ...cur, suppression: "snoozed_active" },
        ...(cur.suppression === "snoozed_active"
          ? [{ ...cur, suppression: "snoozed_expired" as const }]
          : []),
        ...(cur.history === "watch_active"
          ? [{ ...cur, history: "watch_expired" as const }]
          : []),
        { ...cur, suppression: "none" },
        { ...cur, triageCallsLeft: 1, tokensLeft: 1, surfaceLeft: 1 },
      ];
      for (const nextState of externalTransitions) {
        if (!seen.has(keyOf(nextState))) {
          seen.add(keyOf(nextState));
          queue.push(nextState);
        }
      }
    }

    expect(seen.size).toBeGreaterThan(30);
    expect(transitionsChecked).toBeGreaterThan(90);
  });
});

describe("createTaskCenterProactiveGate store", () => {
  test("enforces owner isolation, expiry, 200-rule cap, triage cooldown, and daily budgets", async () => {
    let nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    const s1 = await gate.upsertSuppression("owner-a", {
      scopeKind: "topic",
      scopeKey: "project:周报",
      label: "周报",
      action: "snoozed",
      untilAt: new Date(nowMs + 3_600_000).toISOString(),
    });
    await gate.upsertSuppression("owner-b", {
      scopeKind: "topic",
      scopeKey: "project:周报",
      label: "B 的周报",
      action: "muted",
    });

    const hitA = await gate.matchAndRecordSuppression("owner-a", {
      title: "跟进：周报",
      category: "project",
    });
    expect(hitA?.id).toBe(s1.id);
    expect(hitA?.hitCount).toBe(1);

    nowMs += 4_000_000;
    expect(await gate.listSuppressions("owner-a")).toHaveLength(0);
    expect(
      await gate.matchAndRecordSuppression("owner-a", {
        title: "跟进：周报",
        category: "project",
      }),
    ).toBeNull();
    expect(await gate.listSuppressions("owner-b")).toHaveLength(1);

    // 200-rule cap counts active rules only (expired s1 does not block the 200th active rule)
    for (let i = 0; i < 200; i++) {
      await gate.upsertSuppression("owner-a", {
        scopeKind: "fingerprint",
        scopeKey: `ref:${i}`,
        label: `Rule ${i}`,
        action: "resolved",
      });
    }
    await expect(
      gate.upsertSuppression("owner-a", {
        scopeKind: "fingerprint",
        scopeKey: "ref:overflow",
        label: "Overflow",
        action: "resolved",
      }),
    ).rejects.toThrow("200");

    await gate.upsertSuppression("owner-a", {
      scopeKind: "fingerprint",
      scopeKey: "ref:0",
      label: "Updated Rule 0",
      action: "muted",
    });
    const listA = await gate.listSuppressions("owner-a");
    expect(listA.find((x) => x.scopeKey === "ref:0")?.label).toBe(
      "Updated Rule 0",
    );

    await gate.removeSuppression("owner-a", s1.id);

    // Triage cooldown: watch blocks until untilAt, silent_drop blocks indefinitely, budget_blocked does not block
    await gate.recordTriageLog("owner-a", {
      sourceId: "src-1",
      sourceRef: "item-watch",
      title: "Watch item",
      topicKey: "project:watch",
      decision: "watch",
      reason: "再等等",
      untilAt: new Date(nowMs + 600_000),
    });
    expect(
      await gate.isRecentlyTriagedAway("owner-a", "src-1", "item-watch"),
    ).toBe(true);
    nowMs += 700_000;
    expect(
      await gate.isRecentlyTriagedAway("owner-a", "src-1", "item-watch"),
    ).toBe(false);

    await gate.recordTriageLog("owner-a", {
      sourceId: "src-1",
      sourceRef: "item-drop",
      title: "Drop item",
      topicKey: "project:drop",
      decision: "silent_drop",
      reason: "低价值噪音",
    });
    expect(
      await gate.isRecentlyTriagedAway("owner-a", "src-1", "item-drop"),
    ).toBe(true);

    // Daily budgets
    expect(await gate.getBudgetPolicy("owner-a")).toEqual(
      DEFAULT_PROACTIVE_BUDGET_POLICY,
    );
    await gate.setBudgetPolicy("owner-a", {
      maxTriageCallsPerDay: 2,
      maxTokensPerDay: 500,
      maxSurfacedPerDay: 1,
    });
    expect(await gate.reserveTriageBudget("owner-a")).toEqual({
      allowed: true,
    });
    await gate.recordTriageTokens("owner-a", 300);
    expect(await gate.reserveTriageBudget("owner-a")).toEqual({
      allowed: true,
    });
    expect(await gate.reserveTriageBudget("owner-a")).toEqual({
      allowed: false,
      reason: "triage_calls_exhausted",
    });

    expect(await gate.reserveSurfaceBudget("owner-a")).toEqual({
      allowed: true,
    });
    expect(await gate.reserveSurfaceBudget("owner-a")).toEqual({
      allowed: false,
      reason: "surfaced_exhausted",
    });

    await gate.recordSilentDrop("owner-a");
    const status = await gate.getBudgetStatus("owner-a");
    expect(status.usage.triageCalls).toBe(2);
    expect(status.usage.tokensUsed).toBe(300);
    expect(status.usage.surfacedCount).toBe(1);
    expect(status.usage.silentDrops).toBe(1);
    expect(status.usage.suppressedHits).toBe(1);
  });
});

describe("task-center service proactive gate integration", () => {
  test("collectSource gates duplicates, silent_drop, watch, suppressions, and daily budget while leaving manual createTask unblocked", async () => {
    let nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    let triageCallCount = 0;
    let watchShouldSurface = false;
    let discoveries = [
      {
        sourceRef: "item:drop",
        title: "闲聊寒暄",
        description: "你好",
        category: "other" as const,
      },
      {
        sourceRef: "item:watch",
        title: "跟进：CI 检查",
        description: "等待流水线",
        category: "development" as const,
      },
      {
        sourceRef: "item:surface",
        title: "修护权限边界",
        description: "需要修权限检查",
        category: "development" as const,
      },
    ];

    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => discoveries,
      execute: async () => ({ summary: "完成" }),
      triage: async (_owner, _source, discovery) => {
        triageCallCount += 1;
        if (discovery.sourceRef === "item:drop") {
          return {
            verdict: {
              decision: "silent_drop",
              reason: "无实际后续动作",
              topicKey: "other:chat",
              confidence: 0.95,
            },
            tokensUsed: 120,
          };
        }
        if (discovery.sourceRef === "item:watch") {
          return watchShouldSurface
            ? {
                verdict: {
                  decision: "surface",
                  reason: "流水线持续失败需介入",
                  topicKey: "development:ci",
                  confidence: 0.9,
                },
                tokensUsed: 110,
              }
            : {
                verdict: {
                  decision: "watch",
                  reason: "等待 30 分钟后再看",
                  topicKey: "development:ci",
                  confidence: 0.7,
                  cooldownMinutes: 30,
                },
                tokensUsed: 100,
              };
        }
        return {
          verdict: {
            decision: "surface",
            reason: "明确的权限缺陷待修",
            topicKey: "development:perm",
            confidence: 0.92,
          },
          tokensUsed: 150,
        };
      },
    });
    await service.ensure();

    const src = await service.createSource("owner-1", {
      kind: "tasks",
      label: "本地巡检",
      enabled: false,
    });
    await service.scanSource("owner-1", src.id);

    expect(triageCallCount).toBe(3);
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0]?.source_ref).toBe("item:surface");

    await service.scanSource("owner-1", src.id);
    expect(triageCallCount).toBe(3);
    expect(db.tasks).toHaveLength(1);

    nowMs += 31 * 60_000;
    watchShouldSurface = true;
    await service.scanSource("owner-1", src.id);
    expect(triageCallCount).toBe(4);
    expect(db.tasks).toHaveLength(2);

    const surfacedId = db.tasks[0]?.id ?? "";
    const dismissed = await service.dismissTask("owner-1", surfacedId, {
      action: "muted",
      scopeKind: "topic",
      reason: "不再关注同类",
    });
    expect(dismissed.task.status).toBe("cancelled");
    expect(dismissed.suppression?.scopeKind).toBe("topic");
    await expect(
      service.dismissTask("owner-1", surfacedId, { action: "resolved" }),
    ).rejects.toThrow("结束");

    discoveries = [
      {
        sourceRef: "item:surface-2",
        title: "修护权限边界",
        description: "相同主题新事件",
        category: "development",
      },
    ];
    await service.scanSource("owner-1", src.id);
    expect(triageCallCount).toBe(4);
    expect(db.tasks).toHaveLength(2);

    await gate.setBudgetPolicy("owner-1", { maxSurfacedPerDay: 2 });
    discoveries = [
      {
        sourceRef: "item:over-cap",
        title: "超额候选项",
        description: "应该被每日上限拦住",
        category: "project",
      },
    ];
    await service.scanSource("owner-1", src.id);
    expect(db.tasks).toHaveLength(2);
    expect(
      db.triageLogs.some(
        (l) =>
          l.source_ref === "item:over-cap" && l.decision === "budget_blocked",
      ),
    ).toBe(true);

    const manual = await service.createTask("owner-1", {
      title: "手动新建不受限",
      description: "用户显式发起",
    });
    expect(manual.id).toBeDefined();
  });

  test("decide(false) auto-snoozes discovered tasks but leaves manual tasks unsuppressed unless explicit suppress is passed", async () => {
    const nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => [],
      execute: async () => ({ summary: "ok" }),
    });
    await service.ensure();

    const ts = new Date(nowMs).toISOString();
    db.tasks.push(
      {
        id: "t-auto",
        owner_user_id: "owner-1",
        payload: {
          title: "自动外发邮件",
          description: "send",
          agentId: null,
          category: "communication",
          level: 4,
          assessment: "",
          risk: "external",
          executor: "bot",
          workspace: null,
          maxAttempts: 3,
          timeoutSeconds: 900,
        },
        status: "waiting_approval",
        parent_id: null,
        source_id: "src-mail",
        source_ref: "email:uid:1",
        source_url: null,
        dependencies: [],
        priority: 50,
        attempts: 0,
        plan_prepared: false,
        summary: null,
        artifacts: [],
        usage: {},
        error: null,
        created_at: ts,
        updated_at: ts,
        started_at: null,
        finished_at: null,
        next_attempt_at: ts,
        lease_expires_at: null,
        version: 1,
      },
      {
        id: "t-manual",
        owner_user_id: "owner-1",
        payload: {
          title: "手动外发任务",
          description: "send",
          agentId: null,
          category: "communication",
          level: 4,
          assessment: "",
          risk: "external",
          executor: "bot",
          workspace: null,
          maxAttempts: 3,
          timeoutSeconds: 900,
        },
        status: "waiting_approval",
        parent_id: null,
        source_id: null,
        source_ref: null,
        source_url: null,
        dependencies: [],
        priority: 50,
        attempts: 0,
        plan_prepared: false,
        summary: null,
        artifacts: [],
        usage: {},
        error: null,
        created_at: ts,
        updated_at: ts,
        started_at: null,
        finished_at: null,
        next_attempt_at: ts,
        lease_expires_at: null,
        version: 1,
      },
    );
    db.decisions.push(
      {
        id: "d-auto",
        task_id: "t-auto",
        owner_user_id: "owner-1",
        task_version: 1,
        summary: "confirm",
        proposed_action: {
          title: "自动外发邮件",
          description: "send",
          executor: "bot",
          risk: "external",
        },
        status: "pending",
        created_at: ts,
        decided_at: null,
        notification_error: null,
      },
      {
        id: "d-manual",
        task_id: "t-manual",
        owner_user_id: "owner-1",
        task_version: 1,
        summary: "confirm",
        proposed_action: {
          title: "手动外发任务",
          description: "send",
          executor: "bot",
          risk: "external",
        },
        status: "pending",
        created_at: ts,
        decided_at: null,
        notification_error: null,
      },
    );

    await service.decide("owner-1", "d-manual", false);
    expect(await gate.listSuppressions("owner-1")).toHaveLength(0);

    await service.decide("owner-1", "d-auto", false);
    const afterAuto = await gate.listSuppressions("owner-1");
    expect(afterAuto).toHaveLength(1);
    expect(afterAuto[0]?.action).toBe("snoozed");
    expect(afterAuto[0]?.scopeKind).toBe("topic");

    const manualTask = db.tasks[1];
    if (!manualTask) throw new Error("missing manual task");
    manualTask.status = "waiting_approval";
    db.decisions.push({
      id: "d-manual-2",
      task_id: "t-manual",
      owner_user_id: "owner-1",
      task_version: 1,
      summary: "confirm",
      proposed_action: {
        title: "手动外发任务",
        description: "send",
        executor: "bot",
        risk: "external",
      },
      status: "pending",
      created_at: ts,
      decided_at: null,
      notification_error: null,
    });
    await service.decide("owner-1", "d-manual-2", false, {
      suppress: { action: "muted", scopeKind: "topic" },
    });
    const afterExplicit = await gate.listSuppressions("owner-1");
    expect(afterExplicit.some((s) => s.action === "muted")).toBe(true);
  });
});

describe("task-center proactive routes and runtime fallback", () => {
  test("HTTP routes enforce validation, actor scoping, and missing gate 404", async () => {
    const calls: string[] = [];
    const stubService = {
      dismissTask: async (
        owner: string,
        id: string,
        input: TaskDismissInput,
      ) => {
        calls.push(`dismiss:${owner}:${id}:${input.action}`);
        return {
          task: { id, status: "cancelled" },
          suppression: { id: "sup-1", scopeKind: "topic" },
        };
      },
      decide: async (
        owner: string,
        id: string,
        approved: boolean,
        opts?: { suppress?: TaskDismissInput },
      ) => {
        calls.push(
          `decide:${owner}:${id}:${approved}:${opts?.suppress?.action ?? "none"}`,
        );
        return { id, status: approved ? "approved" : "rejected" };
      },
    } as unknown as TaskCenterService;

    const stubGate = {
      listSuppressions: async (owner: string) => {
        calls.push(`listSup:${owner}`);
        return [];
      },
      removeSuppression: async (owner: string, id: string) => {
        calls.push(`delSup:${owner}:${id}`);
        return [];
      },
      getBudgetStatus: async (owner: string) => {
        calls.push(`getBudget:${owner}`);
        return { policy: DEFAULT_PROACTIVE_BUDGET_POLICY };
      },
      listTriageLog: async (owner: string, limit?: number) => {
        calls.push(`listLog:${owner}:${limit}`);
        return [];
      },
      setBudgetPolicy: async (owner: string, patch: unknown) => {
        calls.push(`setBudget:${owner}:${JSON.stringify(patch)}`);
        return { policy: DEFAULT_PROACTIVE_BUDGET_POLICY };
      },
    } as unknown as TaskCenterProactiveGate;

    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/task-center",
      createTaskCenterRoutes(
        stubService,
        async (c, next) => {
          c.set("actor", { id: "actor-1", role: "user" } as never);
          await next();
        },
        { proactiveGate: stubGate },
      ),
    );

    const dismissOk = await app.request("/api/task-center/tasks/t1/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "muted", scopeKind: "topic" }),
    });
    expect(dismissOk.status).toBe(200);

    const dismissBad = await app.request("/api/task-center/tasks/t1/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "invalid" }),
    });
    expect(dismissBad.status).toBe(400);

    const decideSuppress = await app.request(
      "/api/task-center/outbox/d1/decide",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          approved: false,
          suppress: { action: "muted", scopeKind: "topic" },
        }),
      },
    );
    expect(decideSuppress.status).toBe(200);

    expect((await app.request("/api/task-center/suppressions")).status).toBe(
      200,
    );
    expect(
      (
        await app.request("/api/task-center/suppressions/s1", {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect((await app.request("/api/task-center/budget")).status).toBe(200);
    expect(
      (
        await app.request("/api/task-center/budget", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ maxSurfacedPerDay: 8 }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/task-center/budget", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ maxSurfacedPerDay: -1 }),
        })
      ).status,
    ).toBe(400);

    expect(calls).toEqual([
      "dismiss:actor-1:t1:muted",
      "decide:actor-1:d1:false:muted",
      "listSup:actor-1",
      "delSup:actor-1:s1",
      "getBudget:actor-1",
      "listLog:actor-1:30",
      'setBudget:actor-1:{"maxSurfacedPerDay":8}',
    ]);

    const appNoGate = new Hono<{ Variables: AppVariables }>();
    appNoGate.route(
      "/api/task-center",
      createTaskCenterRoutes(stubService, async (c, next) => {
        c.set("actor", { id: "actor-1", role: "user" } as never);
        await next();
      }),
    );
    expect((await appNoGate.request("/api/task-center/budget")).status).toBe(
      404,
    );
  });

  test("runtime triage executes runTurn and falls back to surface on error", async () => {
    const db = createMockProactiveDb(() => Date.now());
    let failTurn = true;
    let calendarItems = [
      {
        uid: "evt-1",
        summary: "周会准备",
        startIso: "2026-12-05T02:00:00.000Z",
        endIso: "2026-12-05T03:00:00.000Z",
        allDay: false,
      },
    ];
    const runtime = createTaskCenterRuntime({
      database: db.database,
      runTurn: async () => {
        if (failTurn) throw new Error("model offline");
        return {
          replyText: JSON.stringify({
            decision: "silent_drop",
            reason: "常规例会无需主动建单",
            topicKey: "schedule:weekly",
            confidence: 0.9,
          }),
        };
      },
      personalSources: {
        scanCalendar: async () => calendarItems,
        scanEmails: async () => [],
        status: async () => ({
          calendar: null,
          email: null,
          weatherCity: "",
        }),
      },
      github: {
        listOpenItems: async () => [],
        status: async () => null,
      },
      botAvailable: async () => true,
      defaultAgentFor: async () => "bot-default",
      localRoots: () => [],
    });
    await runtime.ensure();
    expect(typeof runtime.dismissTask).toBe("function");
    const src = await runtime.createSource("owner-rt", {
      kind: "calendar",
      label: "日程",
      enabled: false,
    });
    const first = await runtime.scanSource("owner-rt", src.id);
    expect(first.lastStatus).toBe("succeeded");
    expect(db.tasks).toHaveLength(1);

    failTurn = false;
    calendarItems = [
      {
        uid: "evt-2",
        summary: "常规例会",
        startIso: "2026-12-06T02:00:00.000Z",
        endIso: "2026-12-06T03:00:00.000Z",
        allDay: false,
      },
    ];
    const second = await runtime.scanSource("owner-rt", src.id);
    expect(second.lastStatus).toBe("succeeded");
    expect(db.tasks).toHaveLength(1);
    expect(db.triageLogs.some((l) => l.decision === "silent_drop")).toBe(true);
  });

  test("runtime triage generates unique threadId, runId, and userMessage.id on watch re-triage", async () => {
    let nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const turnCalls: Array<{
      threadId: string;
      runId: string;
      msgId: string;
    }> = [];
    let attempt = 0;

    const runtime = createTaskCenterRuntime({
      database: db.database,
      runTurn: async (req) => {
        attempt += 1;
        turnCalls.push({
          threadId: req.threadId,
          runId: req.runId,
          msgId: String(req.userMessage?.id ?? ""),
        });
        return {
          replyText: JSON.stringify(
            attempt === 1
              ? {
                  decision: "watch",
                  reason: "等待 15 分钟再核实",
                  topicKey: "schedule:sync",
                  confidence: 0.7,
                  cooldownMinutes: 15,
                }
              : {
                  decision: "surface",
                  reason: "到期仍有后续动作",
                  topicKey: "schedule:sync",
                  confidence: 0.9,
                },
          ),
        };
      },
      personalSources: {
        scanCalendar: async () => [
          {
            uid: "evt-watch-recheck",
            summary: "跨组对齐",
            startIso: "2026-12-05T02:00:00.000Z",
            endIso: "2026-12-05T03:00:00.000Z",
            allDay: false,
          },
        ],
        scanEmails: async () => [],
        status: async () => ({
          calendar: null,
          email: null,
          weatherCity: "",
        }),
      },
      github: {
        listOpenItems: async () => [],
        status: async () => null,
      },
      botAvailable: async () => true,
      defaultAgentFor: async () => "bot-default",
      localRoots: () => [],
      now: () => new Date(nowMs),
    });
    await runtime.ensure();

    const src = await runtime.createSource("owner-rt", {
      kind: "calendar",
      label: "日程",
      enabled: false,
    });
    await runtime.scanSource("owner-rt", src.id);
    expect(db.tasks).toHaveLength(0);
    expect(turnCalls).toHaveLength(1);
    expect(turnCalls[0]?.threadId.startsWith("task-center:triage:")).toBe(true);

    nowMs += 20 * 60_000;
    await runtime.scanSource("owner-rt", src.id);
    expect(db.tasks).toHaveLength(1);
    expect(turnCalls).toHaveLength(2);
    expect(turnCalls[1]?.threadId).not.toBe(turnCalls[0]?.threadId);
    expect(turnCalls[1]?.runId).not.toBe(turnCalls[0]?.runId);
    expect(turnCalls[1]?.msgId).not.toBe(turnCalls[0]?.msgId);
  });
});

describe("proactive gate review-hardening regressions", () => {
  test("long sourceRef (>300 and >1000 chars) stays symmetrical across dismiss and collectSource", async () => {
    const longRef420 = `email:message-id:${"x".repeat(400)}`;
    const veryLongRef = `email:message-id:${"y".repeat(1200)}`;
    expect(normalizeFingerprintKey(longRef420)).toBe(longRef420);
    expect(normalizeFingerprintKey(veryLongRef)).toBe(
      normalizeFingerprintKey(veryLongRef),
    );
    expect(normalizeFingerprintKey(veryLongRef).length).toBeLessThanOrEqual(
      1000,
    );

    const nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    const items = [
      {
        sourceRef: longRef420,
        title: "长 Message-ID 邮件",
        description: "正文",
        category: "communication" as const,
      },
    ];
    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => items,
      execute: async () => ({ summary: "ok" }),
    });
    await service.ensure();

    const src = await service.createSource("owner-long", {
      kind: "email",
      label: "邮箱",
      enabled: false,
    });
    await service.scanSource("owner-long", src.id);
    expect(db.tasks).toHaveLength(1);
    const taskId = db.tasks[0]?.id ?? "";

    const dismissed = await service.dismissTask("owner-long", taskId, {
      action: "resolved",
    });
    expect(dismissed.suppression?.scopeKind).toBe("fingerprint");
    expect(dismissed.suppression?.scopeKey).toBe(longRef420);

    // 删除任务记录，模拟来源再次扫到相同长 sourceRef
    db.tasks.length = 0;
    await service.scanSource("owner-long", src.id);
    expect(db.tasks).toHaveLength(0);
    expect(
      db.triageLogs.some(
        (l) => l.source_ref === longRef420 && l.decision === "suppressed",
      ),
    ).toBe(true);

    // 恢复关注后，再次扫描可以重新入箱
    const supId = dismissed.suppression?.id ?? "";
    await gate.removeSuppression("other-owner", supId);
    expect(await gate.listSuppressions("owner-long")).toHaveLength(1);
    await gate.removeSuppression("owner-long", supId);
    await service.scanSource("owner-long", src.id);
    expect(db.tasks).toHaveLength(1);
  });

  test("collectSource enforces checkBot and surface-headroom before calling triage or wasting budget, and rolls back on tx race", async () => {
    const nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    let botOk = false;
    let triageCalls = 0;
    let stealSlotDuringTriage = false;
    let insertConcurrentDuplicate = false;
    let currentRef = "item:1";
    let raceSourceId = "";

    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      botAvailable: async () => botOk,
      collect: async () => [
        {
          sourceRef: currentRef,
          title: "高优待办",
          description: "detail",
          category: "project",
          agentId: "bot-missing",
        },
      ],
      execute: async () => ({ summary: "ok" }),
      triage: async () => {
        triageCalls += 1;
        if (stealSlotDuringTriage) {
          await gate.reserveSurfaceBudget("owner-tx");
        }
        if (insertConcurrentDuplicate) {
          db.tasks.push({
            id: "dup-race",
            owner_user_id: "owner-tx",
            payload: { title: "dup" },
            status: "inbox",
            parent_id: null,
            source_id: raceSourceId,
            source_ref: currentRef,
            source_url: null,
            dependencies: [],
            priority: 50,
            attempts: 0,
            plan_prepared: false,
            summary: null,
            artifacts: [],
            usage: {},
            error: null,
            created_at: new Date(nowMs).toISOString(),
            updated_at: new Date(nowMs).toISOString(),
            started_at: null,
            finished_at: null,
            next_attempt_at: new Date(nowMs).toISOString(),
            lease_expires_at: null,
            version: 1,
          });
        }
        return {
          verdict: {
            decision: "surface",
            reason: "需要处理",
            topicKey: "project:todo",
            confidence: 0.9,
          },
          tokensUsed: 50,
        };
      },
    });
    await service.ensure();

    const src = await service.createSource("owner-tx", {
      kind: "tasks",
      label: "清单",
      enabled: false,
    });
    raceSourceId = src.id;

    // 1. bot 不可用：在研判与扣减配额之前即失败
    const botDeniedScan = await service.scanSource("owner-tx", src.id);
    expect(botDeniedScan.lastStatus).toBe("failed");
    expect(triageCalls).toBe(0);
    expect((await gate.getBudgetStatus("owner-tx")).usage.triageCalls).toBe(0);

    // 2. 启用 bot 并把 surfaced 上限设为 1，同时在 triage 回调内抢占最后 1 个入箱名额 -> 事务回滚，不漏任务、不漏事件
    botOk = true;
    await gate.setBudgetPolicy("owner-tx", { maxSurfacedPerDay: 1 });
    stealSlotDuringTriage = true;
    await service.scanSource("owner-tx", src.id);
    expect(triageCalls).toBe(1);
    expect(db.tasks).toHaveLength(0);
    expect(db.events).toHaveLength(0);
    expect((await gate.getBudgetStatus("owner-tx")).usage.surfacedCount).toBe(
      1,
    );
    expect(
      db.triageLogs.some(
        (l) => l.source_ref === "item:1" && l.decision === "budget_blocked",
      ),
    ).toBe(true);

    // 3. 入箱名额已耗尽（remainingSurfaced === 0）：后续巡检直接跳过 LLM 研判
    stealSlotDuringTriage = false;
    currentRef = "item:2";
    await service.scanSource("owner-tx", src.id);
    expect(triageCalls).toBe(1);

    // 4. 放开入箱名额但模拟并发重复插入冲突（insertTask 返回 null）：不扣减 surfacedCount、不记 bogus surface 日志
    await gate.setBudgetPolicy("owner-tx", { maxSurfacedPerDay: 5 });
    currentRef = "item:3";
    insertConcurrentDuplicate = true;
    await service.scanSource("owner-tx", src.id);
    expect((await gate.getBudgetStatus("owner-tx")).usage.surfacedCount).toBe(
      1,
    );
    expect(
      db.triageLogs.some(
        (l) => l.source_ref === "item:3" && l.decision === "surface",
      ),
    ).toBe(false);

    // 5. 关闭 triageEnabled：无需调 LLM 也能直接入箱
    insertConcurrentDuplicate = false;
    currentRef = "item:4";
    await gate.setBudgetPolicy("owner-tx", { triageEnabled: false });
    await service.scanSource("owner-tx", src.id);
    expect(triageCalls).toBe(2);
    expect((await gate.getBudgetStatus("owner-tx")).usage.surfacedCount).toBe(
      2,
    );
  });

  test("decide(false) at 200-rule cap still rejects ordinary decision while explicit suppress throws 400", async () => {
    const nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    for (let i = 0; i < 200; i += 1) {
      await gate.upsertSuppression("owner-cap", {
        scopeKind: "topic",
        scopeKey: `topic:${i}`,
        label: `Rule ${i}`,
        action: "muted",
      });
    }

    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => [],
      execute: async () => ({ summary: "ok" }),
    });
    await service.ensure();

    const ts = new Date(nowMs).toISOString();
    db.tasks.push({
      id: "task-cap-1",
      owner_user_id: "owner-cap",
      payload: {
        title: "待批邮件",
        description: "send",
        agentId: null,
        category: "communication",
        level: 4,
        assessment: "",
        risk: "external",
        executor: "bot",
        workspace: null,
        maxAttempts: 3,
        timeoutSeconds: 900,
      },
      status: "waiting_approval",
      parent_id: null,
      source_id: "src-1",
      source_ref: "email:cap:1",
      source_url: null,
      dependencies: [],
      priority: 50,
      attempts: 0,
      plan_prepared: false,
      summary: null,
      artifacts: [],
      usage: {},
      error: null,
      created_at: ts,
      updated_at: ts,
      started_at: null,
      finished_at: null,
      next_attempt_at: ts,
      lease_expires_at: null,
      version: 1,
    });
    db.decisions.push({
      id: "dec-cap-1",
      task_id: "task-cap-1",
      owner_user_id: "owner-cap",
      task_version: 1,
      summary: "confirm",
      proposed_action: {
        title: "待批邮件",
        description: "send",
        executor: "bot",
        risk: "external",
      },
      status: "pending",
      created_at: ts,
      decided_at: null,
      notification_error: null,
    });

    const explicitRes = service.decide("owner-cap", "dec-cap-1", false, {
      suppress: { action: "muted", scopeKind: "topic" },
    });
    await expect(explicitRes).rejects.toThrow("200");

    const plainRejected = await service.decide("owner-cap", "dec-cap-1", false);
    expect(plainRejected.status).toBe("rejected");
    expect(await gate.listSuppressions("owner-cap")).toHaveLength(200);
  });
});

describe("task-center watch items store, service, and routes", () => {
  test("watch items enforce partial unique upsert, owner isolation, 100-item cap, and tx rollback on suppress failure", async () => {
    let nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    const w1 = await gate.upsertWatchItemFromTriage("owner-a", {
      sourceId: "src-gh",
      sourceRef: "github:org/repo:101",
      title: "等待 PR #101 CI 完成",
      topicKey: "development:pr-101",
      reason: "检查尚在进行中",
      nextCheckAt: new Date(nowMs + 1_800_000),
    });
    expect(w1.status).toBe("watching");
    expect(w1.checkCount).toBe(1);

    nowMs += 1_900_000;
    const w1Again = await gate.upsertWatchItemFromTriage("owner-a", {
      sourceId: "src-gh",
      sourceRef: "github:org/repo:101",
      title: "等待 PR #101 CI 完成",
      topicKey: "development:pr-101",
      reason: "第二次复核仍在进行中",
      nextCheckAt: new Date(nowMs + 1_800_000),
    });
    expect(w1Again.id).toBe(w1.id);
    expect(w1Again.checkCount).toBe(2);
    expect(w1Again.reason).toBe("第二次复核仍在进行中");

    // Different owner can hold the same sourceRef independently
    const wOwnerB = await gate.upsertWatchItemFromTriage("owner-b", {
      sourceId: "src-gh",
      sourceRef: "github:org/repo:101",
      title: "B 的关注项",
      topicKey: "development:pr-101",
      reason: "隔离检查",
    });
    expect(wOwnerB.id).not.toBe(w1.id);
    expect(await gate.listWatchItems("owner-a")).toHaveLength(1);
    expect(await gate.listWatchItems("owner-b")).toHaveLength(1);
    await expect(
      gate.resolveWatchItem("owner-b", w1.id, { outcome: "resolved" }),
    ).rejects.toThrow("找不到这个关注项");

    // Closing w1 frees the partial unique active slot so the same sourceRef can be watched again later
    const closedW1 = await gate.resolveWatchItem("owner-a", w1.id, {
      outcome: "resolved",
    });
    expect(closedW1.watchItem.status).toBe("resolved");
    expect(closedW1.suppression).toBeNull();
    expect(await gate.listWatchItems("owner-a")).toHaveLength(0);
    expect(
      await gate.listWatchItems("owner-a", { includeClosed: true }),
    ).toHaveLength(1);

    const w1Reopened = await gate.upsertWatchItemFromTriage("owner-a", {
      sourceId: "src-gh",
      sourceRef: "github:org/repo:101",
      title: "重新关注的 PR #101",
      topicKey: "development:pr-101",
      reason: "新一轮变更",
    });
    expect(w1Reopened.id).not.toBe(w1.id);
    expect(w1Reopened.checkCount).toBe(1);

    // 100-item watching cap per owner (closed items do not consume slots)
    for (let i = 1; i < 100; i += 1) {
      await gate.createWatchItem("owner-a", {
        title: `手动关注 ${i}`,
        reason: `观察原因 ${i}`,
      });
    }
    expect(await gate.listWatchItems("owner-a")).toHaveLength(100);
    await expect(
      gate.createWatchItem("owner-a", {
        title: "超额关注项",
        reason: "应被 100 条上限拦截",
      }),
    ).rejects.toThrow("100");

    // Updating an already-active watching item via triage succeeds even at the 100 cap
    const updatedAtCap = await gate.upsertWatchItemFromTriage("owner-a", {
      sourceId: "src-gh",
      sourceRef: "github:org/repo:101",
      title: "满额下更新既有关注项",
      topicKey: "development:pr-101",
      reason: "第三次核实",
    });
    expect(updatedAtCap.id).toBe(w1Reopened.id);
    expect(updatedAtCap.checkCount).toBe(2);

    // Rollback check: if suppress:true hits the 200 suppression cap inside resolveWatchItem, watch item stays watching
    for (let i = 0; i < 200; i += 1) {
      await gate.upsertSuppression("owner-a", {
        scopeKind: "fingerprint",
        scopeKey: `cap-sup:${i}`,
        label: `Sup ${i}`,
        action: "resolved",
      });
    }
    await expect(
      gate.resolveWatchItem("owner-a", w1Reopened.id, {
        outcome: "dismissed",
        suppress: true,
        reason: "应回滚",
      }),
    ).rejects.toThrow("200");
    const afterRollback = (await gate.listWatchItems("owner-a")).find(
      (item) => item.id === w1Reopened.id,
    );
    expect(afterRollback?.status).toBe("watching");
  });

  test("service transitions watch -> promoted (bypassing daily cap) and watch -> dismissed + suppress", async () => {
    let nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();

    let mode: "watch" | "surface" | "silent_drop" = "watch";
    let discoveries = [
      {
        sourceRef: "gh:item:1",
        title: "PR #55 等待评审",
        description: "需要等待 reviewers",
        category: "development" as const,
      },
      {
        sourceRef: "gh:item:2",
        title: "周会记录草稿",
        description: "观察是否有补充",
        category: "documents" as const,
      },
    ];
    let triageCalls = 0;

    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => discoveries,
      execute: async () => ({ summary: "ok" }),
      triage: async (_owner, _source, discovery) => {
        triageCalls += 1;
        if (mode === "watch") {
          return {
            verdict: {
              decision: "watch",
              reason: "等待 20 分钟后复核",
              topicKey: `${discovery.category}:${discovery.sourceRef}`,
              confidence: 0.72,
              cooldownMinutes: 20,
            },
            tokensUsed: 60,
          };
        }
        if (mode === "surface") {
          return {
            verdict: {
              decision: "surface",
              reason: "条件已满足，进入 Inbox",
              topicKey: `${discovery.category}:${discovery.sourceRef}`,
              confidence: 0.91,
            },
            tokensUsed: 70,
          };
        }
        return {
          verdict: {
            decision: "silent_drop",
            reason: "已过期无需跟进",
            topicKey: `${discovery.category}:${discovery.sourceRef}`,
            confidence: 0.95,
          },
          tokensUsed: 40,
        };
      },
    });
    await service.ensure();

    const src = await service.createSource("owner-svc", {
      kind: "github",
      label: "GitHub",
      enabled: false,
    });
    await service.scanSource("owner-svc", src.id);
    expect(triageCalls).toBe(2);
    expect(await gate.listWatchItems("owner-svc")).toHaveLength(2);
    expect(db.tasks).toHaveLength(0);

    // Expire cooldown: gh:item:1 surfaces (auto-promotes watch item), gh:item:2 silent_drops (auto-dismisses watch item)
    nowMs += 25 * 60_000;
    discoveries = [
      {
        sourceRef: "gh:item:1",
        title: "PR #55 等待评审",
        description: "需要处理评审意见",
        category: "development",
      },
    ];
    mode = "surface";
    await service.scanSource("owner-svc", src.id);

    discoveries = [
      {
        sourceRef: "gh:item:2",
        title: "周会记录草稿",
        description: "观察是否有补充",
        category: "documents",
      },
    ];
    mode = "silent_drop";
    await service.scanSource("owner-svc", src.id);

    expect(await gate.listWatchItems("owner-svc")).toHaveLength(0);
    const closedItems = await gate.listWatchItems("owner-svc", {
      includeClosed: true,
    });
    const wItem1 = closedItems.find((w) => w.sourceRef === "gh:item:1");
    const wItem2 = closedItems.find((w) => w.sourceRef === "gh:item:2");
    expect(wItem1?.status).toBe("promoted");
    expect(wItem1?.promotedTaskId).toBe(db.tasks[0]?.id ?? null);
    expect(wItem2?.status).toBe("dismissed");
    expect(wItem2?.reason).toBe("已过期无需跟进");

    // Manual watch -> promote bypasses exhausted daily surface budget and rejects concurrent/repeat promote with 409
    await gate.setBudgetPolicy("owner-svc", { maxSurfacedPerDay: 1 });
    expect((await gate.getBudgetStatus("owner-svc")).remainingSurfaced).toBe(0);

    const manualWatch = await gate.createWatchItem("owner-svc", {
      title: "手工重点观察事项",
      topicKey: "project:manual-watch",
      reason: "确认客户回复后手动推进",
    });
    const promoted = await service.promoteWatchItem(
      "owner-svc",
      manualWatch.id,
    );
    expect(promoted.watchItem.status).toBe("promoted");
    expect(promoted.watchItem.promotedTaskId).toBe(promoted.task.id);
    expect(promoted.task.status).toBe("inbox");
    expect(promoted.task.category).toBe("project");
    expect(
      db.events.some(
        (ev) => ev.task_id === promoted.task.id && ev.type === "watch_promoted",
      ),
    ).toBe(true);
    // Surface budget usage remains untouched by manual promotion
    expect((await gate.getBudgetStatus("owner-svc")).usage.surfacedCount).toBe(
      1,
    );

    await expect(
      service.promoteWatchItem("owner-svc", manualWatch.id),
    ).rejects.toThrow("已经处理或关闭");
    await expect(
      service.promoteWatchItem("owner-svc", "non-existent"),
    ).rejects.toThrow("找不到这个关注项");
    await expect(
      service.promoteWatchItem("other-owner", manualWatch.id),
    ).rejects.toThrow("找不到这个关注项");

    // watch -> resolve + suppress blocks future source discoveries for the same sourceRef
    await gate.setBudgetPolicy("owner-svc", { maxSurfacedPerDay: 10 });
    discoveries = [
      {
        sourceRef: "gh:item:3",
        title: "可屏蔽的构建告警",
        description: "暂时观察",
        category: "development",
      },
    ];
    mode = "watch";
    await service.scanSource("owner-svc", src.id);
    const activeWatch3 = (await gate.listWatchItems("owner-svc"))[0];
    if (!activeWatch3) throw new Error("expected active watch item");

    const resolvedSuppressed = await service.resolveWatchItem(
      "owner-svc",
      activeWatch3.id,
      {
        outcome: "dismissed",
        suppress: true,
        reason: "非关键分支告警，忽略",
      },
    );
    expect(resolvedSuppressed.watchItem.status).toBe("dismissed");
    expect(resolvedSuppressed.suppression?.scopeKind).toBe("fingerprint");
    expect(resolvedSuppressed.suppression?.action).toBe("muted");

    // Re-scanning after cooldown hits suppression instead of calling triage
    const triageBeforeRescan = triageCalls;
    nowMs += 30 * 60_000;
    mode = "surface";
    await service.scanSource("owner-svc", src.id);
    expect(triageCalls).toBe(triageBeforeRescan);
    expect(
      db.triageLogs.some(
        (l) => l.source_ref === "gh:item:3" && l.decision === "suppressed",
      ),
    ).toBe(true);

    // Repeat resolve throws 409
    await expect(
      service.resolveWatchItem("owner-svc", activeWatch3.id, {
        outcome: "resolved",
      }),
    ).rejects.toThrow("已经处理或关闭");

    // Concurrent promoteWatchItem race: one succeeds and the second fails with 409
    const raceWatch = await gate.createWatchItem("owner-svc", {
      title: "并发转入测试",
      reason: "验证并发只有一个能成功转入",
    });
    const raceResults = await Promise.allSettled([
      service.promoteWatchItem("owner-svc", raceWatch.id),
      service.promoteWatchItem("owner-svc", raceWatch.id),
    ]);
    const fulfilledCount = raceResults.filter(
      (r) => r.status === "fulfilled",
    ).length;
    const rejectedErrors = raceResults
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => String(r.reason));
    expect(fulfilledCount).toBe(1);
    expect(rejectedErrors).toHaveLength(1);
    expect(rejectedErrors[0]).toContain("已经处理或关闭");

    // At 100 watching cap, background collectSource receiving watch does not fail the source scan
    for (let i = 0; i < 100; i += 1) {
      await gate.createWatchItem("owner-cap-scan", {
        title: `满额关注 ${i}`,
        reason: "占位",
      });
    }
    const capService = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => [
        {
          sourceRef: "gh:cap:101",
          title: "第 101 条观察项",
          description: "观察中",
          category: "development",
        },
      ],
      execute: async () => ({ summary: "ok" }),
      triage: async () => ({
        verdict: {
          decision: "watch",
          reason: "暂缓",
          topicKey: "development:cap",
          confidence: 0.7,
        },
        tokensUsed: 10,
      }),
    });
    await capService.ensure();
    const capSrc = await capService.createSource("owner-cap-scan", {
      kind: "github",
      label: "Cap Source",
      enabled: false,
    });
    const capScan = await capService.scanSource("owner-cap-scan", capSrc.id);
    expect(capScan.lastStatus).toBe("succeeded");
    expect(await gate.listWatchItems("owner-cap-scan")).toHaveLength(100);
  });

  test("HTTP watch-items routes validate inputs, scope by actor, surface 404/409, and return 404 without gate", async () => {
    const nowMs = Date.parse("2026-12-04T02:00:00.000Z");
    const db = createMockProactiveDb(() => nowMs);
    const gate = createTaskCenterProactiveGate(db.database, {
      now: () => new Date(nowMs),
    });
    await gate.ensure();
    const service = createTaskCenter(db.database, {
      proactiveGate: gate,
      collect: async () => [],
      execute: async () => ({ summary: "ok" }),
    });
    await service.ensure();

    let currentActor = "actor-a";
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/task-center",
      createTaskCenterRoutes(
        service,
        async (c, next) => {
          c.set("actor", { id: currentActor, role: "user" } as never);
          await next();
        },
        { proactiveGate: gate },
      ),
    );

    const badCreate = await app.request("/api/task-center/watch-items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "", reason: "missing title", extra: 1 }),
    });
    expect(badCreate.status).toBe(400);

    const createdRes = await app.request("/api/task-center/watch-items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "核实上游接口发布窗口",
        reason: "等对方本周发布说明",
        nextCheckAt: "2026-12-05T02:00:00.000Z",
      }),
    });
    expect(createdRes.status).toBe(201);
    const { watchItem } = (await createdRes.json()) as {
      watchItem: TaskWatchItem;
    };
    expect(watchItem.ownerUserId).toBe("actor-a");
    expect(watchItem.status).toBe("watching");

    // Actor isolation on GET and POST actions
    currentActor = "actor-b";
    const listB = await app.request("/api/task-center/watch-items");
    expect(listB.status).toBe(200);
    expect(
      ((await listB.json()) as { watchItems: TaskWatchItem[] }).watchItems,
    ).toHaveLength(0);

    const crossPromote = await app.request(
      `/api/task-center/watch-items/${watchItem.id}/promote`,
      { method: "POST" },
    );
    expect(crossPromote.status).toBe(404);

    currentActor = "actor-a";
    const promoteRes = await app.request(
      `/api/task-center/watch-items/${watchItem.id}/promote`,
      { method: "POST" },
    );
    expect(promoteRes.status).toBe(200);
    const promotedJson = (await promoteRes.json()) as {
      watchItem: TaskWatchItem;
      task: TaskCenterTask;
    };
    expect(promotedJson.watchItem.status).toBe("promoted");
    expect(promotedJson.watchItem.promotedTaskId).toBe(promotedJson.task.id);

    // Repeat promote returns 409; whitespace id returns 400
    const repeatPromote = await app.request(
      `/api/task-center/watch-items/${watchItem.id}/promote`,
      { method: "POST" },
    );
    expect(repeatPromote.status).toBe(409);

    const blankIdPromote = await app.request(
      "/api/task-center/watch-items/%20%20/promote",
      { method: "POST" },
    );
    expect(blankIdPromote.status).toBe(400);

    const blankIdResolve = await app.request(
      "/api/task-center/watch-items/%20%20/resolve",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outcome: "resolved" }),
      },
    );
    expect(blankIdResolve.status).toBe(400);

    // Default GET hides closed; ?includeClosed=1 includes closed
    const listActive = await app.request("/api/task-center/watch-items");
    expect(
      ((await listActive.json()) as { watchItems: TaskWatchItem[] }).watchItems,
    ).toHaveLength(0);
    const listClosed = await app.request(
      "/api/task-center/watch-items?includeClosed=1",
    );
    expect(
      ((await listClosed.json()) as { watchItems: TaskWatchItem[] }).watchItems,
    ).toHaveLength(1);

    // Resolve route validation + suppress
    const created2Res = await app.request("/api/task-center/watch-items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "定期巡检日志清理",
        reason: "观察一周后决定是否不再提醒",
      }),
    });
    const created2 = (
      (await created2Res.json()) as { watchItem: TaskWatchItem }
    ).watchItem;

    const badResolve = await app.request(
      `/api/task-center/watch-items/${created2.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outcome: "invalid_outcome" }),
      },
    );
    expect(badResolve.status).toBe(400);

    const resolveRes = await app.request(
      `/api/task-center/watch-items/${created2.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          outcome: "dismissed",
          suppress: true,
          reason: "确认无需持续关注",
        } satisfies TaskWatchItemResolveInput),
      },
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = (await resolveRes.json()) as {
      watchItem: TaskWatchItem;
      suppression: TaskSuppression | null;
    };
    expect(resolveJson.watchItem.status).toBe("dismissed");
    expect(resolveJson.suppression?.action).toBe("muted");

    const repeatResolve = await app.request(
      `/api/task-center/watch-items/${created2.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outcome: "resolved" }),
      },
    );
    expect(repeatResolve.status).toBe(409);

    // Missing proactiveGate returns 404 on all 4 watch-items routes
    const appNoGate = new Hono<{ Variables: AppVariables }>();
    const serviceNoGate = createTaskCenter(db.database, {
      collect: async () => [],
      execute: async () => ({ summary: "ok" }),
    });
    appNoGate.route(
      "/api/task-center",
      createTaskCenterRoutes(serviceNoGate, async (c, next) => {
        c.set("actor", { id: "actor-a", role: "user" } as never);
        await next();
      }),
    );
    expect(
      (await appNoGate.request("/api/task-center/watch-items")).status,
    ).toBe(404);
    expect(
      (
        await appNoGate.request("/api/task-center/watch-items", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "a", reason: "b" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await appNoGate.request("/api/task-center/watch-items/w1/promote", {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await appNoGate.request("/api/task-center/watch-items/w1/resolve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ outcome: "resolved" }),
        })
      ).status,
    ).toBe(404);
  });
});
