import { randomUUID } from "node:crypto";
import {
  type BudgetCheckResult,
  buildBudgetStatus,
  DEFAULT_PROACTIVE_BUDGET_POLICY,
  evaluateProactiveBudget,
  isSuppressionActive,
  matchActiveSuppression,
  normalizeFingerprintKey,
  normalizeTopicKey,
  proactiveBudgetPolicyPatchSchema,
  proactiveBudgetPolicySchema,
  proactiveDayKey,
  type TaskProactiveBudgetPolicy,
  type TaskProactiveBudgetPolicyPatch,
  type TaskProactiveBudgetStatus,
  type TaskProactiveBudgetUsage,
  type TaskSuppression,
  type TaskSuppressionAction,
  type TaskSuppressionCreateInput,
  type TaskSuppressionScopeKind,
  type TaskTriageAuditEntry,
  type TaskTriageLogDecision,
  type TaskWatchItem,
  type TaskWatchItemCreateInput,
  type TaskWatchItemResolveInput,
  type TaskWatchItemStatus,
  taskSuppressionCreateSchema,
  taskWatchItemCreateSchema,
  taskWatchItemResolveSchema,
} from "../../../shared/task-center-proactive";
import type { Database } from "../db/client";
import { toIsoString as iso } from "../lib/runtime-helpers";
import { TaskCenterError } from "./errors";

type Sql = Pick<Database["$client"], "unsafe">;

const MAX_SUPPRESSIONS_PER_OWNER = 200;
const MAX_WATCH_ITEMS_PER_OWNER = 100;

type SuppressionRow = {
  id: string;
  owner_user_id: string;
  scope_kind: TaskSuppressionScopeKind;
  scope_key: string;
  label: string;
  action: TaskSuppressionAction;
  reason: string | null;
  until_at: Date | string | null;
  hit_count: number;
  created_at: Date | string;
  updated_at: Date | string;
};

type BudgetPolicyRow = {
  owner_user_id: string;
  policy: TaskProactiveBudgetPolicy | string;
  updated_at: Date | string;
};

type BudgetUsageRow = {
  owner_user_id: string;
  day_key: string;
  triage_calls: number;
  tokens_used: number;
  surfaced_count: number;
  silent_drops: number;
  suppressed_hits: number;
};

type TriageLogRow = {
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
  until_at: Date | string | null;
  created_at: Date | string;
};

type WatchItemRow = {
  id: string;
  owner_user_id: string;
  source_id: string | null;
  source_ref: string | null;
  title: string;
  topic_key: string;
  reason: string;
  status: TaskWatchItemStatus;
  check_count: number;
  next_check_at: Date | string | null;
  last_checked_at: Date | string | null;
  promoted_task_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const json = <T>(value: T | string): T =>
  typeof value === "string" ? JSON.parse(value) : value;

function suppressionView(row: SuppressionRow): TaskSuppression {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    scopeKind: row.scope_kind,
    scopeKey: row.scope_key,
    label: row.label,
    action: row.action,
    reason: row.reason ?? null,
    untilAt: iso(row.until_at),
    hitCount: Number(row.hit_count ?? 0),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function usageView(
  dayKey: string,
  row?: BudgetUsageRow,
): TaskProactiveBudgetUsage {
  if (!row) {
    return {
      dayKey,
      triageCalls: 0,
      tokensUsed: 0,
      surfacedCount: 0,
      silentDrops: 0,
      suppressedHits: 0,
    };
  }
  return {
    dayKey: row.day_key,
    triageCalls: Number(row.triage_calls ?? 0),
    tokensUsed: Number(row.tokens_used ?? 0),
    surfacedCount: Number(row.surfaced_count ?? 0),
    silentDrops: Number(row.silent_drops ?? 0),
    suppressedHits: Number(row.suppressed_hits ?? 0),
  };
}

function triageLogView(row: TriageLogRow): TaskTriageAuditEntry {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    sourceId: row.source_id,
    sourceRef: row.source_ref,
    title: row.title,
    topicKey: row.topic_key,
    decision: row.decision,
    reason: row.reason,
    confidence: row.confidence === null ? null : Number(row.confidence),
    tokensUsed: Number(row.tokens_used ?? 0),
    suppressionId: row.suppression_id,
    untilAt: iso(row.until_at),
    createdAt: iso(row.created_at),
  };
}

function watchItemView(row: WatchItemRow): TaskWatchItem {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    sourceId: row.source_id,
    sourceRef: row.source_ref,
    title: row.title,
    topicKey: row.topic_key,
    reason: row.reason,
    status: row.status,
    checkCount: Number(row.check_count ?? 1),
    nextCheckAt: iso(row.next_check_at),
    lastCheckedAt: iso(row.last_checked_at),
    promotedTaskId: row.promoted_task_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export type UpsertWatchItemFromTriageInput = {
  sourceId: string | null;
  sourceRef: string | null;
  title: string;
  topicKey: string;
  reason: string;
  nextCheckAt?: Date | string | null;
};

export function createTaskCenterProactiveGate(
  database: Database,
  options: { now?: () => Date } = {},
) {
  const sql = database.$client;
  const now = options.now ?? (() => new Date());
  let lastLogMs = 0;

  function nextLogCreatedAt(): string {
    const candidate = now().getTime();
    const ts = candidate > lastLogMs ? candidate : lastLogMs + 1;
    lastLogMs = ts;
    return new Date(ts).toISOString();
  }

  async function ensure() {
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_suppressions (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      scope_kind text NOT NULL CHECK (scope_kind IN ('source','topic','repo','fingerprint')),
      scope_key text NOT NULL,
      label text NOT NULL,
      action text NOT NULL CHECK (action IN ('resolved','snoozed','muted')),
      reason text,
      until_at timestamptz,
      hit_count integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (owner_user_id, scope_kind, scope_key)
    )`);
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_suppressions_owner ON chisabot_task_center_suppressions(owner_user_id, updated_at DESC)",
    );
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_budget_policies (
      owner_user_id text PRIMARY KEY,
      policy jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_budget_usage (
      owner_user_id text NOT NULL,
      day_key text NOT NULL,
      triage_calls integer NOT NULL DEFAULT 0,
      tokens_used integer NOT NULL DEFAULT 0,
      surfaced_count integer NOT NULL DEFAULT 0,
      silent_drops integer NOT NULL DEFAULT 0,
      suppressed_hits integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_user_id, day_key)
    )`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_triage_log (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      source_id text,
      source_ref text NOT NULL,
      title text NOT NULL,
      topic_key text NOT NULL,
      decision text NOT NULL CHECK (decision IN ('surface','watch','silent_drop','suppressed','budget_blocked')),
      reason text NOT NULL,
      confidence real,
      tokens_used integer NOT NULL DEFAULT 0,
      suppression_id text,
      until_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_triage_source_ref ON chisabot_task_center_triage_log(owner_user_id, source_id, source_ref, created_at DESC)",
    );
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_triage_owner ON chisabot_task_center_triage_log(owner_user_id, created_at DESC)",
    );
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_watch_items (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      source_id text,
      source_ref text,
      title text NOT NULL,
      topic_key text NOT NULL,
      reason text NOT NULL,
      status text NOT NULL DEFAULT 'watching' CHECK (status IN ('watching','promoted','resolved','dismissed','overflowed')),
      check_count integer NOT NULL DEFAULT 1,
      next_check_at timestamptz,
      last_checked_at timestamptz,
      promoted_task_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(
      "CREATE UNIQUE INDEX IF NOT EXISTS chisabot_task_center_watch_active_source ON chisabot_task_center_watch_items(owner_user_id, source_id, source_ref) WHERE source_id IS NOT NULL AND source_ref IS NOT NULL AND status = 'watching'",
    );
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_watch_owner_status ON chisabot_task_center_watch_items(owner_user_id, status, next_check_at ASC, updated_at DESC)",
    );
    /*
     * Existing deployments carry the CHECK without `overflowed`. Postgres cannot widen a CHECK in
     * place, so the constraint is dropped and re-added; a failure means an older shape of the table
     * and is safe to ignore because the writes below name every status explicitly and a missing
     * constraint constrains nothing the code does not already enforce.
     */
    await sql.unsafe(
      "ALTER TABLE chisabot_task_center_watch_items DROP CONSTRAINT IF EXISTS chisabot_task_center_watch_items_status_check",
    ).catch(() => {});
    await sql.unsafe(
      "ALTER TABLE chisabot_task_center_watch_items ADD CONSTRAINT chisabot_task_center_watch_items_status_check CHECK (status IN ('watching','promoted','resolved','dismissed','overflowed'))",
    ).catch(() => {});
  }

  async function listSuppressions(
    owner: string,
    opts: { includeExpired?: boolean } = {},
  ): Promise<TaskSuppression[]> {
    const rows = await sql.unsafe<SuppressionRow[]>(
      "SELECT * FROM chisabot_task_center_suppressions WHERE owner_user_id=$1 ORDER BY updated_at DESC, id DESC",
      [owner],
    );
    const items = rows.map(suppressionView);
    if (opts.includeExpired) return items;
    const nowMs = now().getTime();
    return items.filter((item) => isSuppressionActive(item, nowMs));
  }

  async function upsertSuppressionInternal(
    owner: string,
    rawTarget: TaskSuppressionCreateInput,
    tx: Sql,
    skipIfAtCap: boolean,
  ): Promise<TaskSuppression | null> {
    const target = taskSuppressionCreateSchema.parse(rawTarget);
    const existing = await tx.unsafe<{ id: string }[]>(
      "SELECT id FROM chisabot_task_center_suppressions WHERE owner_user_id=$1 AND scope_kind=$2 AND scope_key=$3",
      [owner, target.scopeKind, target.scopeKey],
    );
    if (!existing.length) {
      const [countRow] = await tx.unsafe<{ count: number }[]>(
        "SELECT count(*)::int AS count FROM chisabot_task_center_suppressions WHERE owner_user_id=$1 AND (until_at IS NULL OR until_at > $2)",
        [owner, now().toISOString()],
      );
      if ((countRow?.count ?? 0) >= MAX_SUPPRESSIONS_PER_OWNER) {
        if (skipIfAtCap) return null;
        throw new TaskCenterError(
          `静音与屏蔽规则最多保留 ${MAX_SUPPRESSIONS_PER_OWNER} 条，请先恢复不再需要的规则。`,
          400,
        );
      }
    }
    const [row] = await tx.unsafe<SuppressionRow[]>(
      `INSERT INTO chisabot_task_center_suppressions
       (id,owner_user_id,scope_kind,scope_key,label,action,reason,until_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (owner_user_id,scope_kind,scope_key) DO UPDATE SET
         label=EXCLUDED.label,
         action=EXCLUDED.action,
         reason=EXCLUDED.reason,
         until_at=EXCLUDED.until_at,
         updated_at=now()
       RETURNING *`,
      [
        randomUUID(),
        owner,
        target.scopeKind,
        target.scopeKey,
        target.label,
        target.action,
        target.reason ?? null,
        target.untilAt ?? null,
      ],
    );
    if (!row) {
      throw new TaskCenterError("保存屏蔽规则失败，请重试。", 409);
    }
    return suppressionView(row);
  }

  async function upsertSuppression(
    owner: string,
    rawTarget: TaskSuppressionCreateInput,
    tx: Sql = sql,
  ): Promise<TaskSuppression> {
    const saved = await upsertSuppressionInternal(owner, rawTarget, tx, false);
    if (!saved) {
      throw new TaskCenterError("保存屏蔽规则失败，请重试。", 409);
    }
    return saved;
  }

  async function tryUpsertSuppression(
    owner: string,
    rawTarget: TaskSuppressionCreateInput,
    tx: Sql = sql,
  ): Promise<TaskSuppression | null> {
    return upsertSuppressionInternal(owner, rawTarget, tx, true);
  }

  async function removeSuppression(
    owner: string,
    id: string,
  ): Promise<TaskSuppression[]> {
    await sql.unsafe(
      "DELETE FROM chisabot_task_center_suppressions WHERE owner_user_id=$1 AND id=$2",
      [owner, id],
    );
    return listSuppressions(owner);
  }

  async function ensureUsageRow(owner: string, dayKey: string, tx: Sql = sql) {
    await tx.unsafe(
      "INSERT INTO chisabot_task_center_budget_usage(owner_user_id,day_key) VALUES($1,$2) ON CONFLICT (owner_user_id,day_key) DO NOTHING",
      [owner, dayKey],
    );
  }

  async function matchAndRecordSuppression(
    owner: string,
    candidate: {
      sourceId?: string | null;
      sourceRef?: string | null;
      title: string;
      category?: string;
      workspace?: string | null;
    },
  ): Promise<TaskSuppression | null> {
    const active = await listSuppressions(owner);
    const hit = matchActiveSuppression(candidate, active, now().getTime());
    if (!hit) return null;
    const dayKey = proactiveDayKey(now());
    await ensureUsageRow(owner, dayKey);
    await Promise.all([
      sql.unsafe(
        "UPDATE chisabot_task_center_suppressions SET hit_count=hit_count+1, updated_at=now() WHERE owner_user_id=$1 AND id=$2",
        [owner, hit.id],
      ),
      sql.unsafe(
        "UPDATE chisabot_task_center_budget_usage SET suppressed_hits=suppressed_hits+1, updated_at=now() WHERE owner_user_id=$1 AND day_key=$2",
        [owner, dayKey],
      ),
    ]);
    return { ...hit, hitCount: hit.hitCount + 1 };
  }

  async function isRecentlyTriagedAway(
    owner: string,
    sourceId: string,
    sourceRef: string,
  ): Promise<boolean> {
    const [row] = await sql.unsafe<
      { decision: TaskTriageLogDecision; until_at: Date | string | null }[]
    >(
      "SELECT decision, until_at FROM chisabot_task_center_triage_log WHERE owner_user_id=$1 AND source_id=$2 AND source_ref=$3 ORDER BY created_at DESC, id DESC LIMIT 1",
      [owner, sourceId, sourceRef],
    );
    if (!row) return false;
    if (row.decision === "silent_drop") return true;
    if (row.decision === "watch" && row.until_at) {
      const untilMs =
        row.until_at instanceof Date
          ? row.until_at.getTime()
          : Date.parse(String(row.until_at));
      return Number.isFinite(untilMs) && untilMs > now().getTime();
    }
    return false;
  }

  async function getBudgetPolicy(
    owner: string,
    tx: Sql = sql,
  ): Promise<TaskProactiveBudgetPolicy> {
    const [row] = await tx.unsafe<BudgetPolicyRow[]>(
      "SELECT * FROM chisabot_task_center_budget_policies WHERE owner_user_id=$1",
      [owner],
    );
    if (!row) return { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
    const parsed = proactiveBudgetPolicySchema.safeParse(json(row.policy));
    return parsed.success
      ? parsed.data
      : { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
  }

  async function getTodayUsage(
    owner: string,
    tx: Sql = sql,
  ): Promise<TaskProactiveBudgetUsage> {
    const dayKey = proactiveDayKey(now());
    const [row] = await tx.unsafe<BudgetUsageRow[]>(
      "SELECT * FROM chisabot_task_center_budget_usage WHERE owner_user_id=$1 AND day_key=$2",
      [owner, dayKey],
    );
    return usageView(dayKey, row);
  }

  async function getBudgetStatus(
    owner: string,
  ): Promise<TaskProactiveBudgetStatus> {
    const [policy, usage] = await Promise.all([
      getBudgetPolicy(owner),
      getTodayUsage(owner),
    ]);
    return buildBudgetStatus(policy, usage);
  }

  async function setBudgetPolicy(
    owner: string,
    rawPatch: TaskProactiveBudgetPolicyPatch,
  ): Promise<TaskProactiveBudgetStatus> {
    const patch = proactiveBudgetPolicyPatchSchema.parse(rawPatch);
    const savedPolicy = await sql.begin(async (tx) => {
      await tx.unsafe(
        "INSERT INTO chisabot_task_center_budget_policies(owner_user_id,policy,updated_at) VALUES($1,$2::text::jsonb,now()) ON CONFLICT (owner_user_id) DO NOTHING",
        [owner, JSON.stringify(DEFAULT_PROACTIVE_BUDGET_POLICY)],
      );
      const [row] = await tx.unsafe<BudgetPolicyRow[]>(
        "SELECT * FROM chisabot_task_center_budget_policies WHERE owner_user_id=$1 FOR UPDATE",
        [owner],
      );
      const parsed = row
        ? proactiveBudgetPolicySchema.safeParse(json(row.policy))
        : null;
      const current = parsed?.success
        ? parsed.data
        : { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
      const next = proactiveBudgetPolicySchema.parse({ ...current, ...patch });
      await tx.unsafe(
        `INSERT INTO chisabot_task_center_budget_policies(owner_user_id,policy,updated_at)
         VALUES($1,$2::text::jsonb,now())
         ON CONFLICT (owner_user_id) DO UPDATE SET
           policy=EXCLUDED.policy,
           updated_at=now()
         RETURNING *`,
        [owner, JSON.stringify(next)],
      );
      return next;
    });
    const usage = await getTodayUsage(owner);
    return buildBudgetStatus(savedPolicy, usage);
  }

  async function reserveTriageBudget(
    owner: string,
  ): Promise<BudgetCheckResult> {
    const dayKey = proactiveDayKey(now());
    const policy = await getBudgetPolicy(owner);
    if (policy.maxTriageCallsPerDay <= 0) {
      return { allowed: false, reason: "triage_calls_exhausted" };
    }
    if (policy.maxTokensPerDay <= 0) {
      return { allowed: false, reason: "tokens_exhausted" };
    }
    await ensureUsageRow(owner, dayKey);
    const [updated] = await sql.unsafe<BudgetUsageRow[]>(
      "UPDATE chisabot_task_center_budget_usage SET triage_calls=triage_calls+1, updated_at=now() WHERE owner_user_id=$1 AND day_key=$2 AND triage_calls < $3 AND tokens_used < $4 RETURNING *",
      [owner, dayKey, policy.maxTriageCallsPerDay, policy.maxTokensPerDay],
    );
    if (updated) return { allowed: true };
    const usage = await getTodayUsage(owner);
    const check = evaluateProactiveBudget(policy, usage, "triage");
    return check.allowed
      ? { allowed: false, reason: "triage_calls_exhausted" }
      : check;
  }

  async function recordTriageTokens(owner: string, tokens: number) {
    const delta = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
    if (!delta) return;
    const dayKey = proactiveDayKey(now());
    await ensureUsageRow(owner, dayKey);
    await sql.unsafe(
      "UPDATE chisabot_task_center_budget_usage SET tokens_used=tokens_used+$3, updated_at=now() WHERE owner_user_id=$1 AND day_key=$2",
      [owner, dayKey, delta],
    );
  }

  async function reserveSurfaceBudget(
    owner: string,
    tx: Sql = sql,
  ): Promise<BudgetCheckResult> {
    const dayKey = proactiveDayKey(now());
    const policy = await getBudgetPolicy(owner, tx);
    if (policy.maxSurfacedPerDay <= 0) {
      return { allowed: false, reason: "surfaced_exhausted" };
    }
    await ensureUsageRow(owner, dayKey, tx);
    const [updated] = await tx.unsafe<BudgetUsageRow[]>(
      "UPDATE chisabot_task_center_budget_usage SET surfaced_count=surfaced_count+1, updated_at=now() WHERE owner_user_id=$1 AND day_key=$2 AND surfaced_count < $3 RETURNING *",
      [owner, dayKey, policy.maxSurfacedPerDay],
    );
    if (updated) return { allowed: true };
    return { allowed: false, reason: "surfaced_exhausted" };
  }

  async function recordSilentDrop(owner: string) {
    const dayKey = proactiveDayKey(now());
    await ensureUsageRow(owner, dayKey);
    await sql.unsafe(
      "UPDATE chisabot_task_center_budget_usage SET silent_drops=silent_drops+1, updated_at=now() WHERE owner_user_id=$1 AND day_key=$2",
      [owner, dayKey],
    );
  }

  async function recordTriageLog(
    owner: string,
    entry: {
      sourceId?: string | null;
      sourceRef: string;
      title: string;
      topicKey: string;
      decision: TaskTriageLogDecision;
      reason: string;
      confidence?: number | null;
      tokensUsed?: number;
      suppressionId?: string | null;
      untilAt?: Date | string | null;
    },
  ): Promise<TaskTriageAuditEntry> {
    const tokensUsed =
      typeof entry.tokensUsed === "number" && Number.isFinite(entry.tokensUsed)
        ? Math.max(0, Math.round(entry.tokensUsed))
        : 0;
    const confidence =
      typeof entry.confidence === "number" && Number.isFinite(entry.confidence)
        ? entry.confidence
        : null;
    const [row] = await sql.unsafe<TriageLogRow[]>(
      `INSERT INTO chisabot_task_center_triage_log
       (id,owner_user_id,source_id,source_ref,title,topic_key,decision,reason,confidence,tokens_used,suppression_id,until_at,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        randomUUID(),
        owner,
        entry.sourceId ?? null,
        entry.sourceRef.slice(0, 1000),
        entry.title.slice(0, 200),
        entry.topicKey.slice(0, 120),
        entry.decision,
        entry.reason.slice(0, 400),
        confidence,
        tokensUsed,
        entry.suppressionId ?? null,
        iso(entry.untilAt),
        nextLogCreatedAt(),
      ],
    );
    if (!row) {
      throw new TaskCenterError("记录研判日志失败。", 409);
    }
    return triageLogView(row);
  }

  async function listTriageLog(
    owner: string,
    limit = 30,
  ): Promise<TaskTriageAuditEntry[]> {
    const bounded = Math.max(1, Math.min(100, Math.round(limit)));
    const rows = await sql.unsafe<TriageLogRow[]>(
      "SELECT * FROM chisabot_task_center_triage_log WHERE owner_user_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2",
      [owner, bounded],
    );
    return rows.map(triageLogView);
  }

  /**
   * Make room for one more watching item, demoting rather than dropping when capacity is full.
   *
   * THE OVERFLOW RULE. Capacity is real — a hundred items each checked on a schedule is a hundred
   * model-adjacent wakes a day — but what happens at the boundary is a choice, and refusing the
   * new item was the worst of the three options: the newest signal, the one that just now looked
   * worth watching, was the thing lost, and nothing anywhere said so. Demoting the oldest quiet
   * item instead keeps both: the new signal is watched, the displaced one is still on record as
   * `overflowed` — out of the checking loop, still listed, one click from watching again. Nothing
   * is ever silently gone, which is the whole point of the status existing.
   *
   * "Oldest quiet" is the watching item whose evidence is stalest: the one longest without a check
   * or an update. Rechecking the same item forever while newer signals queue behind it is how a
   * watch list dies of inertia, so the item that has said nothing longest is the one that steps
   * aside.
   */
  async function makeRoomForWatchItem(owner: string, dbTx: Sql) {
    const [countRow] = await dbTx.unsafe<{ count: number }[]>(
      "SELECT count(*)::int AS count FROM chisabot_task_center_watch_items WHERE owner_user_id=$1 AND status='watching'",
      [owner],
    );
    if ((countRow?.count ?? 0) < MAX_WATCH_ITEMS_PER_OWNER) return;
    const demoted = await dbTx.unsafe<{ id: string }[]>(
      `UPDATE chisabot_task_center_watch_items
       SET status='overflowed', next_check_at=NULL, updated_at=now()
       WHERE id = (
         SELECT id FROM chisabot_task_center_watch_items
         WHERE owner_user_id=$1 AND status='watching'
         ORDER BY COALESCE(last_checked_at, updated_at) ASC, updated_at ASC, id ASC
         LIMIT 1
       )
       RETURNING id`,
      [owner],
    );
    if (!demoted.length) {
      // The count said full and the demotion found nothing: both cannot be true, and continuing
      // would write past the cap. Refusing loudly beats either silent loss or silent overflow.
      throw new TaskCenterError(
        `暂缓观察关注项最多保留 ${MAX_WATCH_ITEMS_PER_OWNER} 条，请先清理或转入现有关注项。`,
        400,
      );
    }
  }

  async function listWatchItems(
    owner: string,
    opts: { includeClosed?: boolean } = {},
  ): Promise<TaskWatchItem[]> {
    const rows = opts.includeClosed
      ? await sql.unsafe<WatchItemRow[]>(
          "SELECT * FROM chisabot_task_center_watch_items WHERE owner_user_id=$1 ORDER BY CASE WHEN status='watching' THEN 0 ELSE 1 END ASC, next_check_at ASC NULLS LAST, updated_at DESC, id DESC",
          [owner],
        )
      : await sql.unsafe<WatchItemRow[]>(
          "SELECT * FROM chisabot_task_center_watch_items WHERE owner_user_id=$1 AND status='watching' ORDER BY next_check_at ASC NULLS LAST, updated_at DESC, id DESC",
          [owner],
        );
    return rows.map(watchItemView);
  }

  async function upsertWatchItemFromTriage(
    owner: string,
    input: UpsertWatchItemFromTriageInput,
    tx?: Sql,
  ): Promise<TaskWatchItem> {
    const title = input.title.trim().slice(0, 200) || "未命名关注项";
    const topicKey =
      input.topicKey.trim().slice(0, 120) || normalizeTopicKey(title);
    const reason = input.reason.trim().slice(0, 400) || "暂缓观察";
    const sourceId = input.sourceId?.trim() || null;
    const sourceRef = input.sourceRef?.trim()
      ? input.sourceRef.slice(0, 1000)
      : null;
    const nextCheckAt = iso(input.nextCheckAt);
    const ts = now().toISOString();

    const run = async (dbTx: Sql) => {
      if (sourceId && sourceRef) {
        const existing = await dbTx.unsafe<{ id: string }[]>(
          "SELECT id FROM chisabot_task_center_watch_items WHERE owner_user_id=$1 AND source_id=$2 AND source_ref=$3 AND status='watching' LIMIT 1",
          [owner, sourceId, sourceRef],
        );
        if (!existing.length) {
          await makeRoomForWatchItem(owner, dbTx);
        }
        const [row] = await dbTx.unsafe<WatchItemRow[]>(
          `INSERT INTO chisabot_task_center_watch_items
           (id,owner_user_id,source_id,source_ref,title,topic_key,reason,status,check_count,next_check_at,last_checked_at,promoted_task_id,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (owner_user_id,source_id,source_ref) WHERE source_id IS NOT NULL AND source_ref IS NOT NULL AND status = 'watching'
           DO UPDATE SET
             title=EXCLUDED.title,
             topic_key=EXCLUDED.topic_key,
             reason=EXCLUDED.reason,
             check_count=chisabot_task_center_watch_items.check_count+1,
             next_check_at=EXCLUDED.next_check_at,
             last_checked_at=EXCLUDED.last_checked_at,
             updated_at=EXCLUDED.updated_at
           RETURNING *`,
          [
            randomUUID(),
            owner,
            sourceId,
            sourceRef,
            title,
            topicKey,
            reason,
            "watching",
            1,
            nextCheckAt,
            ts,
            null,
            ts,
            ts,
          ],
        );
        if (!row) {
          throw new TaskCenterError("保存关注项失败，请重试。", 409);
        }
        return watchItemView(row);
      }

      await makeRoomForWatchItem(owner, dbTx);
      const [row] = await dbTx.unsafe<WatchItemRow[]>(
        `INSERT INTO chisabot_task_center_watch_items
         (id,owner_user_id,source_id,source_ref,title,topic_key,reason,status,check_count,next_check_at,last_checked_at,promoted_task_id,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          randomUUID(),
          owner,
          sourceId,
          sourceRef,
          title,
          topicKey,
          reason,
          "watching",
          1,
          nextCheckAt,
          ts,
          null,
          ts,
          ts,
        ],
      );
      if (!row) {
        throw new TaskCenterError("保存关注项失败，请重试。", 409);
      }
      return watchItemView(row);
    };
    return tx ? run(tx) : sql.begin(run);
  }

  async function createWatchItem(
    owner: string,
    rawInput: TaskWatchItemCreateInput,
    tx?: Sql,
  ): Promise<TaskWatchItem> {
    const parsed = taskWatchItemCreateSchema.parse(rawInput);
    const topicKey = (
      parsed.topicKey?.trim() || normalizeTopicKey(parsed.title)
    ).slice(0, 120);
    const nextCheckAt = iso(parsed.nextCheckAt);
    const ts = now().toISOString();

    const run = async (dbTx: Sql) => {
      await makeRoomForWatchItem(owner, dbTx);
      const [row] = await dbTx.unsafe<WatchItemRow[]>(
        `INSERT INTO chisabot_task_center_watch_items
         (id,owner_user_id,source_id,source_ref,title,topic_key,reason,status,check_count,next_check_at,last_checked_at,promoted_task_id,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          randomUUID(),
          owner,
          null,
          null,
          parsed.title,
          topicKey,
          parsed.reason,
          "watching",
          1,
          nextCheckAt,
          null,
          null,
          ts,
          ts,
        ],
      );
      if (!row) {
        throw new TaskCenterError("保存关注项失败，请重试。", 409);
      }
      return watchItemView(row);
    };
    return tx ? run(tx) : sql.begin(run);
  }

  async function lockWatchingItem(
    owner: string,
    id: string,
    tx: Sql = sql,
  ): Promise<TaskWatchItem> {
    const [row] = await tx.unsafe<WatchItemRow[]>(
      "SELECT * FROM chisabot_task_center_watch_items WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
      [owner, id],
    );
    if (!row) {
      throw new TaskCenterError("找不到这个关注项。", 404);
    }
    if (row.status !== "watching") {
      throw new TaskCenterError("这个关注项已经处理或关闭。", 409);
    }
    return watchItemView(row);
  }

  async function markWatchItemPromoted(
    owner: string,
    id: string,
    taskId: string,
    tx: Sql = sql,
  ): Promise<TaskWatchItem> {
    const ts = now().toISOString();
    const [row] = await tx.unsafe<WatchItemRow[]>(
      `UPDATE chisabot_task_center_watch_items
       SET status='promoted', promoted_task_id=$3, last_checked_at=$4, updated_at=$4
       WHERE owner_user_id=$1 AND id=$2 AND status='watching'
       RETURNING *`,
      [owner, id, taskId, ts],
    );
    if (!row) {
      throw new TaskCenterError("这个关注项已经处理或关闭。", 409);
    }
    return watchItemView(row);
  }

  async function markWatchItemPromotedBySource(
    owner: string,
    sourceId: string,
    sourceRef: string,
    taskId: string,
    tx: Sql = sql,
  ): Promise<TaskWatchItem | null> {
    const ts = now().toISOString();
    const [row] = await tx.unsafe<WatchItemRow[]>(
      `UPDATE chisabot_task_center_watch_items
       SET status='promoted', promoted_task_id=$4, last_checked_at=$5, updated_at=$5
       WHERE owner_user_id=$1 AND source_id=$2 AND source_ref=$3 AND status='watching'
       RETURNING *`,
      [owner, sourceId, sourceRef, taskId, ts],
    );
    return row ? watchItemView(row) : null;
  }

  async function markWatchItemDismissedBySource(
    owner: string,
    sourceId: string,
    sourceRef: string,
    reason?: string,
    tx: Sql = sql,
  ): Promise<TaskWatchItem | null> {
    const cleanReason = reason?.trim() ? reason.trim().slice(0, 400) : null;
    const ts = now().toISOString();
    const [row] = await tx.unsafe<WatchItemRow[]>(
      `UPDATE chisabot_task_center_watch_items
       SET status='dismissed', reason=COALESCE($4, reason), last_checked_at=$5, updated_at=$5
       WHERE owner_user_id=$1 AND source_id=$2 AND source_ref=$3 AND status='watching'
       RETURNING *`,
      [owner, sourceId, sourceRef, cleanReason, ts],
    );
    return row ? watchItemView(row) : null;
  }

  async function resolveWatchItem(
    owner: string,
    id: string,
    rawInput: TaskWatchItemResolveInput,
    tx?: Sql,
  ): Promise<{
    watchItem: TaskWatchItem;
    suppression: TaskSuppression | null;
  }> {
    const input = taskWatchItemResolveSchema.parse(rawInput);
    const ts = now().toISOString();
    const run = async (dbTx: Sql) => {
      const current = await lockWatchingItem(owner, id, dbTx);
      const nextReason = input.reason?.trim()
        ? input.reason.trim().slice(0, 400)
        : current.reason;
      const [updated] = await dbTx.unsafe<WatchItemRow[]>(
        `UPDATE chisabot_task_center_watch_items
         SET status=$3, reason=$4, last_checked_at=$5, updated_at=$5
         WHERE owner_user_id=$1 AND id=$2 AND status='watching'
         RETURNING *`,
        [owner, id, input.outcome, nextReason, ts],
      );
      if (!updated) {
        throw new TaskCenterError("这个关注项已经处理或关闭。", 409);
      }
      let suppression: TaskSuppression | null = null;
      if (input.suppress) {
        const action: TaskSuppressionAction =
          input.outcome === "dismissed" ? "muted" : "resolved";
        const rawRef = updated.source_ref?.trim();
        const scopeKind: TaskSuppressionScopeKind = rawRef
          ? "fingerprint"
          : "topic";
        const scopeKey = rawRef
          ? normalizeFingerprintKey(rawRef)
          : updated.topic_key.trim() || normalizeTopicKey(updated.title);
        suppression = await upsertSuppression(
          owner,
          {
            scopeKind,
            scopeKey,
            label: updated.title.slice(0, 200),
            action,
            untilAt: null,
            reason:
              (input.reason?.trim() || updated.reason).slice(0, 300) || null,
          },
          dbTx,
        );
      }
      return {
        watchItem: watchItemView(updated),
        suppression,
      };
    };
    return tx ? run(tx) : sql.begin(run);
  }

  /**
   * Bring an overflowed item back into the watching set, making room the same way its addition did.
   *
   * Only `overflowed` items come back, and deliberately: a resolved or dismissed one was closed by
   * a decision, and reopening it would undo the decision without the decider. An overflowed one was
   * never decided on — it stepped aside for capacity, so capacity is what its return also respects:
   * if the list is full again, the oldest quiet item steps aside exactly as it did for any other
   * addition. What a person reopens is never silently dropped either, because the demotion path is
   * the same one.
   */
  async function reopenWatchItem(
    owner: string,
    id: string,
    tx?: Sql,
  ): Promise<TaskWatchItem> {
    const ts = now().toISOString();
    const run = async (dbTx: Sql) => {
      const [row] = await dbTx.unsafe<WatchItemRow[]>(
        "SELECT * FROM chisabot_task_center_watch_items WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, id],
      );
      if (!row) {
        throw new TaskCenterError("找不到这个关注项。", 404);
      }
      if (row.status !== "overflowed") {
        throw new TaskCenterError(
          row.status === "watching"
            ? "这个关注项已经在观察中。"
            : "只有被挤出的关注项才能恢复观察；已处理或已关闭的请重新添加。",
          409,
        );
      }
      await makeRoomForWatchItem(owner, dbTx);
      const [updated] = await dbTx.unsafe<WatchItemRow[]>(
        `UPDATE chisabot_task_center_watch_items
         SET status='watching', next_check_at=$3, updated_at=$3
         WHERE owner_user_id=$1 AND id=$2 AND status='overflowed'
         RETURNING *`,
        [owner, id, ts],
      );
      if (!updated) {
        throw new TaskCenterError("恢复关注项失败，请重试。", 409);
      }
      return watchItemView(updated);
    };
    return tx ? run(tx) : sql.begin(run);
  }

  return {
    now,
    ensure,
    listSuppressions,
    upsertSuppression,
    tryUpsertSuppression,
    removeSuppression,
    matchAndRecordSuppression,
    isRecentlyTriagedAway,
    getBudgetPolicy,
    setBudgetPolicy,
    getBudgetStatus,
    reserveTriageBudget,
    recordTriageTokens,
    reserveSurfaceBudget,
    recordSilentDrop,
    recordTriageLog,
    listTriageLog,
    listWatchItems,
    upsertWatchItemFromTriage,
    createWatchItem,
    lockWatchingItem,
    markWatchItemPromoted,
    markWatchItemPromotedBySource,
    markWatchItemDismissedBySource,
    resolveWatchItem,
    reopenWatchItem,
  };
}

export type TaskCenterProactiveGate = ReturnType<
  typeof createTaskCenterProactiveGate
>;
