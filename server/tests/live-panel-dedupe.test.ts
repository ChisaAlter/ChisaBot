import { describe, expect, test } from "bun:test";
import { sanitizeRenderUiSpec } from "../../shared/json-render/catalog";
import {
  dedupeRenderUiSpec,
  duplicateSections,
} from "../../shared/json-render/dedupe-sections";
import { lintPanelSpec } from "../src/live-panels/design";
import { createLivePanelService } from "../src/live-panels/service";
import type { LivePanelStore } from "../src/live-panels/store";

const SALES_COLUMNS = [
  { key: "region", label: "区域" },
  { key: "revenue", label: "营收", align: "right" },
  { key: "share", label: "占比", align: "right" },
];

const SALES_ROWS = [
  { region: "华东", revenue: "1,200万", share: "42%" },
  { region: "华南", revenue: "860万", share: "30%" },
];

describe("Live Panel 重复表格与区块去重", () => {
  test("sanitizeRenderUiSpec 去除同一容器 children 中重复引用的子元素 key", () => {
    const res = sanitizeRenderUiSpec({
      root: "r",
      elements: {
        r: { type: "Stack", props: {}, children: ["tb", "tb"] },
        tb: {
          type: "Table",
          props: { columns: SALES_COLUMNS, rows: SALES_ROWS },
          children: [],
        },
      },
    } as never);
    expect(res?.spec.elements.r.children).toEqual(["tb"]);
    expect(res?.skipped.some((s) => s.includes("重复引用"))).toBe(true);
  });

  test("dedupeRenderUiSpec 去除同面板内重复的 Table 及其孤立小节标题/空容器", () => {
    const spec = {
      root: "r",
      elements: {
        r: { type: "Stack", props: {}, children: ["h1", "t1", "sec2"] },
        h1: {
          type: "Heading",
          props: { text: "各区销量", level: 3 },
          children: [],
        },
        t1: {
          type: "Table",
          props: { columns: SALES_COLUMNS, rows: SALES_ROWS },
          children: [],
        },
        sec2: { type: "Stack", props: {}, children: ["h2", "t2"] },
        h2: {
          type: "Heading",
          props: { text: "区域明细", level: 3 },
          children: [],
        },
        // 不同 column key 但列标题与行数据完全一致的重复表格
        t2: {
          type: "Table",
          props: {
            columns: [
              { key: "c0", label: "区域" },
              { key: "c1", label: "营收", align: "right" },
              { key: "c2", label: "占比", align: "right" },
            ],
            rows: [
              { c0: "华东", c1: "1,200万", c2: "42%" },
              { c0: "华南", c1: "860万", c2: "30%" },
            ],
          },
          children: [],
        },
      },
    };
    const res = dedupeRenderUiSpec(spec as never);
    expect(res.changed).toBe(true);
    expect(res.spec.elements.r.children).toEqual(["h1", "t1"]);
    expect(res.spec.elements.t2).toBeUndefined();
    expect(res.spec.elements.h2).toBeUndefined();
    expect(res.spec.elements.sec2).toBeUndefined();
  });

  test("Tabs 不同页签内的同数据区块不误杀，同一页签内才去重", () => {
    const spec = {
      root: "tabs",
      elements: {
        tabs: {
          type: "Tabs",
          props: { tabs: ["今天", "本周"] },
          children: ["p1", "p2"],
        },
        p1: { type: "Stack", props: {}, children: ["m1", "m1_dup"] },
        m1: {
          type: "Metric",
          props: { label: "营收", value: "100万" },
          children: [],
        },
        m1_dup: {
          type: "Metric",
          props: { label: "营收", value: "100万" },
          children: [],
        },
        p2: { type: "Stack", props: {}, children: ["m2"] },
        m2: {
          type: "Metric",
          props: { label: "营收", value: "100万" },
          children: [],
        },
      },
    };
    const res = dedupeRenderUiSpec(spec as never);
    expect(res.changed).toBe(true);
    expect(res.spec.elements.p1.children).toEqual(["m1"]);
    expect(res.spec.elements.p2.children).toEqual(["m2"]);
  });

  test("lintPanelSpec 拒绝同面板内重复两份相同表格（即使大块总数 <= 2）", () => {
    const dupTables = JSON.stringify({
      root: "r",
      elements: {
        r: { type: "Stack", props: {}, children: ["t1", "t2"] },
        t1: {
          type: "Table",
          props: { columns: SALES_COLUMNS, rows: SALES_ROWS },
          children: [],
        },
        t2: {
          type: "Table",
          props: { columns: SALES_COLUMNS, rows: SALES_ROWS },
          children: [],
        },
      },
    });
    expect(duplicateSections(JSON.parse(dupTables))).toHaveLength(1);
    const issues = lintPanelSpec(dupTables, "Q4 销售监控").join("\n");
    expect(issues).toContain("内容重复");
  });

  test("panel_update 超过 lint 上限仍保存兜底时会自动落盘去重后的规范", async () => {
    let savedSpec: string | null = null;
    const panelRow = {
      id: "panel-1",
      ownerUserId: "user-1",
      botId: "bot-1",
      title: "Q4 销售监控",
      status: "ready",
      spec: null,
      sources: [],
      dataSources: [],
      sourceState: {},
      instruction: "Q4 销售监控",
      refreshMinutes: 60,
      refreshAt: null,
      model: null,
      modelNotice: null,
      error: null,
      leaseUntil: null,
      previous: null,
      refreshedAt: null,
      nextRefreshAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const fakeStore = {
      async get() {
        return panelRow;
      },
      async update(_actor: string, _id: string, patch: { spec?: string }) {
        savedSpec = patch.spec ?? null;
        return { ...panelRow, spec: savedSpec };
      },
    } as unknown as LivePanelStore;

    const service = createLivePanelService({
      store: fakeStore,
      runTurn: async () => ({ text: "" }),
      log: () => {},
    });
    const updateTool = service
      .tools("user-1", "bot-1")
      .find((t) => t.name === "panel_update");
    expect(updateTool).toBeDefined();

    const dupSpec = JSON.stringify({
      root: "r",
      elements: {
        r: { type: "Stack", props: {}, children: ["t1", "t2"] },
        t1: {
          type: "Table",
          props: { columns: SALES_COLUMNS, rows: SALES_ROWS },
          children: [],
        },
        t2: {
          type: "Table",
          props: { columns: SALES_COLUMNS, rows: SALES_ROWS },
          children: [],
        },
      },
    });
    const args = {
      id: "panel-1",
      spec: dupSpec,
      sources: [{ name: "内部报表" }],
    };

    // 前 3 次触发 lint 拒收，第 4 次允许兜底保存但会落盘去重后的单一 Table。
    for (let i = 0; i < 3; i++) {
      const reply = String(await updateTool?.execute(args));
      expect(reply).toContain("内容重复");
    }
    const finalReply = String(await updateTool?.execute(args));
    expect(finalReply).toContain("已更新");
    expect(savedSpec).not.toBeNull();
    const parsed = JSON.parse(savedSpec ?? "{}") as {
      elements: Record<string, { type?: string }>;
    };
    const tableCount = Object.values(parsed.elements).filter(
      (e) => e.type === "Table",
    ).length;
    expect(tableCount).toBe(1);
  });
});
