import { describe, expect, test } from "bun:test";
import {
  buildBudgetStatus,
  DEFAULT_PROACTIVE_BUDGET_POLICY,
  deriveTaskSuppressionTarget,
  evaluateProactiveBudget,
  extractRepoScopeKey,
  matchActiveSuppression,
  normalizeTopicKey,
  parseTriageOutcome,
  proactiveDayKey,
  type TaskProactiveBudgetPolicy,
  type TaskSuppression,
  type TaskTriageDecision,
  type TaskTriageLogDecision,
} from "../../shared/task-center-proactive";
import type { Database } from "../src/db/client";
import { createTaskCenterProactiveGate } from "../src/task-center/proactive-gate";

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

function createMockProactiveDb(clock: () => number) {
  const suppressions: StoredSuppression[] = [];
  const policies = new Map<string, TaskProactiveBudgetPolicy>();
  const usages = new Map<string, StoredUsage>();
  const triageLogs: StoredTriage[] = [];
  let seq = 0;

  const nowIso = () => new Date(clock()).toISOString();

  const unsafe = async (text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, " ").trim();
    if (
      sql.startsWith("CREATE TABLE") ||
      sql.startsWith("CREATE INDEX") ||
      sql.startsWith("CREATE UNIQUE INDEX")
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
        created_at: new Date(clock() + seq).toISOString(),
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

    throw new Error(`Unexpected SQL in mock proactive DB: ${sql}`);
  };

  return {
    database: { $client: { unsafe } } as unknown as Database,
    suppressions,
    triageLogs,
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
    const suppressionActive =
      s.suppression === "muted" || s.suppression === "snoozed_active";
    if (suppressionActive) {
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
    if (s.triageCallsLeft === 0 || s.tokensLeft === 0) {
      return {
        next: s,
        modelCalled: false,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    const afterTriage: ModelState = {
      ...s,
      triageCallsLeft: 0,
      tokensLeft: 0,
      history: triageChoice === "watch" ? "watch_active" : triageChoice,
    };

    if (triageChoice !== "surface") {
      return {
        next: afterTriage,
        modelCalled: true,
        surfaced: false,
        suppressionBlocked: false,
      };
    }

    if (afterTriage.surfaceLeft === 0) {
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
