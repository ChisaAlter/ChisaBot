import { describe, expect, test } from "bun:test";
import { splitBubbles } from "../../shared/chat-bubbles";
import {
  proactiveDayKey,
  type TaskMorningBriefProactiveDigest,
} from "../../shared/task-center-proactive";
import type { Database } from "../src/db/client";
import { createPersonalSources } from "../src/personal-sources/service";

type MockTask = {
  owner_user_id: string;
  status: string;
  source_id: string | null;
  priority: number;
  created_at: string;
  title: string;
};

type MockDecision = {
  owner_user_id: string;
  status: string;
  created_at: string;
  summary: string | null;
  title: string | null;
};

type MockWatchItem = {
  owner_user_id: string;
  status: string;
  next_check_at: string | null;
  updated_at: string;
  title: string;
  reason: string;
};

type MockBudgetUsage = {
  owner_user_id: string;
  day_key: string;
  surfaced_count: number;
  silent_drops: number;
  suppressed_hits: number;
};

type MockSchedule = {
  owner_user_id: string;
  status: string;
  title: string | null;
  instruction: string | null;
  cron: string | null;
  run_at: string | null;
};

type MockMemory = {
  owner_user_id: string;
  kind: string;
  subject: string | null;
  content: string;
};

function createMorningBriefMockDb(seed?: {
  tasks?: MockTask[];
  decisions?: MockDecision[];
  watchItems?: MockWatchItem[];
  budgetUsage?: MockBudgetUsage[];
  schedules?: MockSchedule[];
  memories?: MockMemory[];
  failTables?: string[];
}) {
  const tasks = seed?.tasks ?? [];
  const decisions = seed?.decisions ?? [];
  const watchItems = seed?.watchItems ?? [];
  const budgetUsage = seed?.budgetUsage ?? [];
  const schedules = seed?.schedules ?? [];
  const memories = seed?.memories ?? [];
  const failTables = new Set(seed?.failTables ?? []);
  const executedQueries: Array<{ query: string; params: unknown[] }> = [];

  const maybeThrow = (query: string) => {
    for (const table of failTables) {
      if (query.includes(table)) {
        throw new Error(`relation "${table}" does not exist`);
      }
    }
  };

  const sql = {
    async unsafe<T = unknown[]>(
      query: string,
      params: unknown[] = [],
    ): Promise<T> {
      executedQueries.push({ query, params });
      maybeThrow(query);

      if (query.includes("FROM chisabot_personal_sources")) {
        return [] as unknown as T;
      }

      if (query.includes("FROM chisabot_schedules")) {
        const owner = String(params[0] ?? "");
        const rows = schedules.filter(
          (s) => s.owner_user_id === owner && s.status === "active",
        );
        return rows.slice(0, 4) as unknown as T;
      }

      if (query.includes("FROM chisabot_memory_notes")) {
        const owner = String(params[0] ?? "");
        const rows = memories.filter((m) => m.owner_user_id === owner);
        return rows.slice(0, 4) as unknown as T;
      }

      if (query.includes("FROM chisabot_task_center_tasks")) {
        const owner = String(params[0] ?? "");
        const matched = tasks
          .filter(
            (t) =>
              t.owner_user_id === owner &&
              t.status === "inbox" &&
              t.source_id !== null,
          )
          .sort(
            (a, b) =>
              b.priority - a.priority ||
              Date.parse(b.created_at) - Date.parse(a.created_at),
          );
        if (query.includes("COUNT(*)::int")) {
          return [{ count: matched.length }] as unknown as T;
        }
        return matched
          .slice(0, 3)
          .map((t) => ({ title: t.title })) as unknown as T;
      }

      if (query.includes("FROM chisabot_task_center_decisions")) {
        const owner = String(params[0] ?? "");
        const matched = decisions
          .filter((d) => d.owner_user_id === owner && d.status === "pending")
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        if (query.includes("COUNT(*)::int")) {
          return [{ count: matched.length }] as unknown as T;
        }
        return matched
          .slice(0, 2)
          .map((d) => ({ summary: d.summary, title: d.title })) as unknown as T;
      }

      if (query.includes("FROM chisabot_task_center_watch_items")) {
        const owner = String(params[0] ?? "");
        const matched = watchItems
          .filter((w) => w.owner_user_id === owner && w.status === "watching")
          .sort((a, b) => {
            if (a.next_check_at === null && b.next_check_at !== null) return 1;
            if (a.next_check_at !== null && b.next_check_at === null) return -1;
            if (a.next_check_at && b.next_check_at) {
              const diff =
                Date.parse(a.next_check_at) - Date.parse(b.next_check_at);
              if (diff !== 0) return diff;
            }
            return Date.parse(b.updated_at) - Date.parse(a.updated_at);
          });
        if (query.includes("COUNT(*)::int")) {
          return [{ count: matched.length }] as unknown as T;
        }
        return matched
          .slice(0, 3)
          .map((w) => ({ title: w.title, reason: w.reason })) as unknown as T;
      }

      if (query.includes("FROM chisabot_task_center_budget_usage")) {
        const owner = String(params[0] ?? "");
        const dayKey = String(params[1] ?? "");
        const found = budgetUsage.filter(
          (b) => b.owner_user_id === owner && b.day_key === dayKey,
        );
        return found as unknown as T;
      }

      return [] as unknown as T;
    },
  };

  return {
    database: { $client: sql } as unknown as Database,
    executedQueries,
  };
}

function createService(database: Database) {
  return createPersonalSources(database, {
    encryptionKey: "test-brief-proactive-key",
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          results: [{ latitude: 31.23, longitude: 121.47 }],
          current: { temperature_2m: 22, weather_code: 1 },
          daily: { temperature_2m_max: [25], temperature_2m_min: [18] },
        }),
      )) as unknown as typeof fetch,
  });
}

describe("morning brief proactive digest", () => {
  test("aggregates inbox discoveries, pending approvals, watch items, and today budget usage", async () => {
    const todayKey = proactiveDayKey(new Date());
    const { database } = createMorningBriefMockDb({
      schedules: [
        {
          owner_user_id: "user-1",
          status: "active",
          title: "每日站会",
          instruction: "同步进展",
          cron: "0 10 * * 1-5",
          run_at: null,
        },
      ],
      memories: [
        {
          owner_user_id: "user-1",
          kind: "note",
          subject: "重点项目",
          content: "本周五完成接口回归测试",
        },
      ],
      tasks: [
        {
          owner_user_id: "user-1",
          status: "inbox",
          source_id: "src-mail",
          priority: 90,
          created_at: "2026-12-04T02:00:00Z",
          title: "跟进 Q4 预算邮件确认",
        },
        {
          owner_user_id: "user-1",
          status: "inbox",
          source_id: "src-github",
          priority: 80,
          created_at: "2026-12-04T03:00:00Z",
          title: "审阅 PR #412 安全修复",
        },
        {
          owner_user_id: "user-1",
          status: "inbox",
          source_id: "src-calendar",
          priority: 70,
          created_at: "2026-12-04T04:00:00Z",
          title: "准备下午架构评审材料",
        },
        {
          owner_user_id: "user-1",
          status: "inbox",
          source_id: "src-mail",
          priority: 40,
          created_at: "2026-12-04T01:00:00Z",
          title: "低优先级归档线索",
        },
        {
          owner_user_id: "user-1",
          status: "inbox",
          source_id: null,
          priority: 99,
          created_at: "2026-12-04T05:00:00Z",
          title: "手动创建的任务不应计入自动发现",
        },
        {
          owner_user_id: "user-1",
          status: "queued",
          source_id: "src-mail",
          priority: 95,
          created_at: "2026-12-04T05:00:00Z",
          title: "已入队任务不应计入 Inbox",
        },
      ],
      decisions: [
        {
          owner_user_id: "user-1",
          status: "pending",
          created_at: "2026-12-04T04:00:00Z",
          title: "外发客户上线通告邮件",
          summary: "外发客户上线通告邮件：此操作需要你确认。",
        },
        {
          owner_user_id: "user-1",
          status: "pending",
          created_at: "2026-12-04T03:00:00Z",
          title: "合并发布分支",
          summary: "等待确认最终变更范围",
        },
        {
          owner_user_id: "user-1",
          status: "pending",
          created_at: "2026-12-04T01:00:00Z",
          title: "更早的待审批项",
          summary: "不应出现在前 2 条高亮",
        },
        {
          owner_user_id: "user-1",
          status: "approved",
          created_at: "2026-12-04T05:00:00Z",
          title: "已审批项不应计入",
          summary: "已通过",
        },
      ],
      watchItems: [
        {
          owner_user_id: "user-1",
          status: "watching",
          next_check_at: "2026-12-04T06:00:00Z",
          updated_at: "2026-12-04T01:00:00Z",
          title: "上游 SDK 发版状态",
          reason: "等待 CI 全部通过后推进",
        },
        {
          owner_user_id: "user-1",
          status: "watching",
          next_check_at: "2026-12-04T09:00:00Z",
          updated_at: "2026-12-04T02:00:00Z",
          title: "供应商发票回传",
          reason: "信息尚未齐备",
        },
        {
          owner_user_id: "user-1",
          status: "watching",
          next_check_at: null,
          updated_at: "2026-12-04T03:00:00Z",
          title: "跨团队接口排期",
          reason: "等待对方确认时间窗口",
        },
        {
          owner_user_id: "user-1",
          status: "watching",
          next_check_at: null,
          updated_at: "2026-12-03T20:00:00Z",
          title: "第 4 条观察项不应出现在前 3 高亮",
          reason: "仅作总数统计",
        },
        {
          owner_user_id: "user-1",
          status: "resolved",
          next_check_at: "2026-12-04T05:00:00Z",
          updated_at: "2026-12-04T04:00:00Z",
          title: "已解决的观察项不应计入",
          reason: "已完成",
        },
      ],
      budgetUsage: [
        {
          owner_user_id: "user-1",
          day_key: todayKey,
          surfaced_count: 5,
          silent_drops: 7,
          suppressed_hits: 3,
        },
        {
          owner_user_id: "user-1",
          day_key: "2026-01-01",
          surfaced_count: 99,
          silent_drops: 99,
          suppressed_hits: 99,
        },
      ],
    });

    const svc = createService(database);
    const brief = await svc.generateMorningBrief("user-1", "上海");
    const proactive: TaskMorningBriefProactiveDigest = brief.proactive;

    expect(proactive).toEqual({
      inboxCount: 4,
      inboxHighlights: [
        "跟进 Q4 预算邮件确认",
        "审阅 PR #412 安全修复",
        "准备下午架构评审材料",
      ],
      pendingApprovalCount: 3,
      pendingApprovalHighlights: [
        "外发客户上线通告邮件",
        "合并发布分支（等待确认最终变更范围）",
      ],
      watchCount: 4,
      watchHighlights: [
        "上游 SDK 发版状态（等待 CI 全部通过后推进）",
        "供应商发票回传（信息尚未齐备）",
        "跨团队接口排期（等待对方确认时间窗口）",
      ],
      todaySurfaced: 5,
      todaySilentDrops: 7,
      todaySuppressedHits: 3,
    });

    const reminderIdx = brief.markdown.indexOf("### ⏰ 提醒与定时任务");
    const proactiveIdx = brief.markdown.indexOf("### 🧭 主动发现与关注");
    const memoryIdx = brief.markdown.indexOf("### 💡 重点关注与记忆");
    expect(reminderIdx).toBeGreaterThan(-1);
    expect(proactiveIdx).toBeGreaterThan(reminderIdx);
    expect(memoryIdx).toBeGreaterThan(proactiveIdx);

    expect(brief.markdown).toContain("Inbox 自动发现（4 条）");
    expect(brief.markdown).toContain("跟进 Q4 预算邮件确认");
    expect(brief.markdown).toContain("待审批确认（3 项）");
    expect(brief.markdown).toContain("外发客户上线通告邮件");
    expect(brief.markdown).toContain("暂缓观察（4 项）");
    expect(brief.markdown).toContain(
      "上游 SDK 发版状态（等待 CI 全部通过后推进）",
    );
    expect(brief.markdown).toContain("已入箱 5 条");
    expect(brief.markdown).toContain("静默过滤 7 条");
    expect(brief.markdown).toContain("屏蔽命中 3 次");
    expect(brief.markdown).toContain("每日站会");
    expect(brief.markdown).toContain("本周五完成接口回归测试");

    const bubbles = splitBubbles(brief.markdown);
    expect(bubbles.some((item) => item.kind === "brief")).toBe(true);
  });

  test("renders honest empty copy when no proactive items exist", async () => {
    const { database } = createMorningBriefMockDb();
    const svc = createService(database);
    const brief = await svc.generateMorningBrief("user-empty");

    expect(brief.proactive).toEqual({
      inboxCount: 0,
      inboxHighlights: [],
      pendingApprovalCount: 0,
      pendingApprovalHighlights: [],
      watchCount: 0,
      watchHighlights: [],
      todaySurfaced: 0,
      todaySilentDrops: 0,
      todaySuppressedHits: 0,
    });
    expect(brief.markdown).toContain("### 🧭 主动发现与关注");
    expect(brief.markdown).toContain("暂无新增自动发现");
    expect(brief.markdown).toContain("暂无待你确认的操作");
    expect(brief.markdown).toContain("暂无正在观察的关注项");
    expect(brief.markdown).toContain("今日暂无入箱、静默过滤或规则拦截");
    expect(brief.markdown).toContain("### 📅 今日日程");
    expect(brief.markdown).toContain("### 💡 重点关注与记忆");
  });

  test("degrades smoothly when proactive tables are missing or SQL fails", async () => {
    const allMissing = createMorningBriefMockDb({
      schedules: [
        {
          owner_user_id: "user-1",
          status: "active",
          title: "周报提醒",
          instruction: null,
          cron: "0 17 * * 5",
          run_at: null,
        },
      ],
      failTables: [
        "chisabot_task_center_tasks",
        "chisabot_task_center_decisions",
        "chisabot_task_center_watch_items",
        "chisabot_task_center_budget_usage",
      ],
    });
    const svcAllMissing = createService(allMissing.database);
    const degradedBrief = await svcAllMissing.generateMorningBrief("user-1");

    expect(degradedBrief.proactive).toEqual({
      inboxCount: 0,
      inboxHighlights: [],
      pendingApprovalCount: 0,
      pendingApprovalHighlights: [],
      watchCount: 0,
      watchHighlights: [],
      todaySurfaced: 0,
      todaySilentDrops: 0,
      todaySuppressedHits: 0,
    });
    expect(degradedBrief.markdown).toContain("### 📅 今日日程");
    expect(degradedBrief.markdown).toContain("周报提醒");
    expect(degradedBrief.markdown).toContain("### 🧭 主动发现与关注");
    expect(degradedBrief.markdown).toContain("暂时无法读取（已平滑降级）");
    expect(degradedBrief.markdown).toContain("### 💡 重点关注与记忆");

    const watchOnlyMissing = createMorningBriefMockDb({
      tasks: [
        {
          owner_user_id: "user-1",
          status: "inbox",
          source_id: "src-1",
          priority: 80,
          created_at: "2026-12-04T02:00:00Z",
          title: "正常读取的发现",
        },
      ],
      failTables: ["chisabot_task_center_watch_items"],
    });
    const svcPartial = createService(watchOnlyMissing.database);
    const partialBrief = await svcPartial.generateMorningBrief("user-1");

    expect(partialBrief.proactive.inboxCount).toBe(1);
    expect(partialBrief.proactive.inboxHighlights).toEqual(["正常读取的发现"]);
    expect(partialBrief.proactive.watchCount).toBe(0);
    expect(partialBrief.markdown).toContain("正常读取的发现");
    expect(partialBrief.markdown).toContain(
      "- 暂缓观察：暂时无法读取（已平滑降级）。",
    );
  });

  test("strictly isolates all proactive SQL queries by actorId and Asia/Shanghai day key", async () => {
    const todayKey = proactiveDayKey(new Date());
    expect(todayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const { database, executedQueries } = createMorningBriefMockDb({
      tasks: [
        {
          owner_user_id: "user-a",
          status: "inbox",
          source_id: "src-a",
          priority: 80,
          created_at: "2026-12-04T02:00:00Z",
          title: "用户A的发现",
        },
        {
          owner_user_id: "user-b",
          status: "inbox",
          source_id: "src-b",
          priority: 99,
          created_at: "2026-12-04T03:00:00Z",
          title: "用户B的机密发现",
        },
      ],
      decisions: [
        {
          owner_user_id: "user-b",
          status: "pending",
          created_at: "2026-12-04T03:00:00Z",
          title: "用户B的审批操作",
          summary: "不应泄漏给用户A",
        },
      ],
      watchItems: [
        {
          owner_user_id: "user-b",
          status: "watching",
          next_check_at: null,
          updated_at: "2026-12-04T03:00:00Z",
          title: "用户B的观察项",
          reason: "机密原因",
        },
      ],
      budgetUsage: [
        {
          owner_user_id: "user-a",
          day_key: todayKey,
          surfaced_count: 1,
          silent_drops: 2,
          suppressed_hits: 0,
        },
        {
          owner_user_id: "user-b",
          day_key: todayKey,
          surfaced_count: 88,
          silent_drops: 77,
          suppressed_hits: 66,
        },
      ],
    });

    const svc = createService(database);
    const briefA = await svc.generateMorningBrief("user-a");

    expect(briefA.proactive).toEqual({
      inboxCount: 1,
      inboxHighlights: ["用户A的发现"],
      pendingApprovalCount: 0,
      pendingApprovalHighlights: [],
      watchCount: 0,
      watchHighlights: [],
      todaySurfaced: 1,
      todaySilentDrops: 2,
      todaySuppressedHits: 0,
    });
    expect(briefA.markdown).toContain("用户A的发现");
    expect(briefA.markdown).not.toContain("用户B");
    expect(briefA.markdown).not.toContain("88");

    const proactiveTables = [
      "chisabot_task_center_tasks",
      "chisabot_task_center_decisions",
      "chisabot_task_center_watch_items",
      "chisabot_task_center_budget_usage",
    ];
    for (const table of proactiveTables) {
      const queries = executedQueries.filter((q) => q.query.includes(table));
      expect(queries.length).toBeGreaterThan(0);
      for (const item of queries) {
        expect(item.query).toContain("owner_user_id = $1");
        expect(item.params[0]).toBe("user-a");
      }
    }

    const budgetQuery = executedQueries.find((q) =>
      q.query.includes("chisabot_task_center_budget_usage"),
    );
    expect(budgetQuery).toBeDefined();
    expect(budgetQuery?.query).toContain("day_key = $2");
    expect(budgetQuery?.params).toEqual(["user-a", todayKey]);
  });

  test("POST /morning-brief and /brief preserve legacy fields and include proactive digest", async () => {
    const todayKey = proactiveDayKey(new Date());
    const { database } = createMorningBriefMockDb({
      tasks: [
        {
          owner_user_id: "route-user",
          status: "inbox",
          source_id: "src-1",
          priority: 60,
          created_at: "2026-12-04T02:00:00Z",
          title: "路由响应验证发现",
        },
      ],
      budgetUsage: [
        {
          owner_user_id: "route-user",
          day_key: todayKey,
          surfaced_count: 2,
          silent_drops: 1,
          suppressed_hits: 0,
        },
      ],
    });
    const svc = createService(database);
    const app = svc.routes(async (c, next) => {
      c.set("actor", { id: "route-user" } as never);
      await next();
    });

    for (const path of ["/morning-brief", "/brief"]) {
      const res = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ city: "上海" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        title: string;
        dateStr: string;
        weather: string;
        markdown: string;
        proactive: TaskMorningBriefProactiveDigest;
      };
      expect(body.title).toContain("今日晨报");
      expect(body.dateStr.length).toBeGreaterThan(0);
      expect(body.weather).toContain("22°C");
      expect(body.markdown).toContain("### 🧭 主动发现与关注");
      expect(body.proactive.inboxCount).toBe(1);
      expect(body.proactive.inboxHighlights).toEqual(["路由响应验证发现"]);
      expect(body.proactive.todaySurfaced).toBe(2);
      expect(body.proactive.todaySilentDrops).toBe(1);
    }
  });
});
