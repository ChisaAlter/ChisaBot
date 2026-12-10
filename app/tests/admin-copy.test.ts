import { describe, expect, test } from "bun:test";
import {
  DRY_RUN_CLAUSE_LABELS,
  formatBatchGrantProgress,
  formatDryRunDecision,
  formatDryRunElementClause,
  formatDryRunFileClause,
  formatDryRunSummary,
  formatDryRunTruncatedNotice,
  formatEmptyReadTools,
  formatEmptyWriteTools,
  formatGrantSelectionSummary,
  formatGrantSummary,
  formatHeldSummary,
  formatWithdrawnToolNotice,
  TOOL_EFFECT_LABELS,
  TOOL_SECTION_LABELS,
  toolEffectLabel,
} from "../src/lib/admin-copy";

describe("admin-copy labels", () => {
  test("defines canonical Chinese labels for tool effects and sections", () => {
    expect(TOOL_EFFECT_LABELS).toEqual({
      read: "只读",
      write: "写入",
      destructive: "破坏性操作",
    });
    expect(TOOL_SECTION_LABELS).toEqual({
      read: "只读操作",
      write: "写入操作",
    });
    expect(toolEffectLabel("read")).toBe("只读");
    expect(toolEffectLabel("write")).toBe("写入");
  });
});

describe("formatGrantSummary and formatHeldSummary", () => {
  test("formats zero, singular, partial, and full bot grant counts", () => {
    expect(formatGrantSummary(0, 0)).toBe("暂无机器人");
    expect(formatGrantSummary(0, 3)).toBe("暂无机器人");
    expect(formatGrantSummary(1, 1)).toBe("1 个机器人");
    expect(formatGrantSummary(1, 3)).toBe("1 / 3 个机器人");
    expect(formatGrantSummary(2, 5)).toBe("2 / 5 个机器人");
    expect(formatGrantSummary(3, 3)).toBe("全部机器人");
  });

  test("formats zero, singular, partial, and full held tool counts", () => {
    expect(formatHeldSummary(0, 0)).toBe("暂无工具");
    expect(formatHeldSummary(0, 12)).toBe("暂无工具");
    expect(formatHeldSummary(1, 1)).toBe("1 个工具");
    expect(formatHeldSummary(1, 12)).toBe("1 / 12 个工具");
    expect(formatHeldSummary(5, 12)).toBe("5 / 12 个工具");
    expect(formatHeldSummary(12, 12)).toBe("全部工具");
  });
});

describe("formatBatchGrantProgress", () => {
  test("formats starting, intermediate, completed, and zero-total batch states", () => {
    expect(formatBatchGrantProgress(0, 0)).toBe("正在授权…");
    expect(formatBatchGrantProgress(0, 1)).toBe("正在授权第 1 / 1 项…");
    expect(formatBatchGrantProgress(0, 12)).toBe("正在授权第 1 / 12 项…");
    expect(formatBatchGrantProgress(3, 12)).toBe("正在授权第 4 / 12 项…");
    expect(formatBatchGrantProgress(12, 12)).toBe("正在授权第 12 / 12 项…");
  });
});

describe("dry-run formatters", () => {
  test("formats zero-scanned, zero-refused, and positive-refused summaries accurately", () => {
    expect(formatDryRunSummary(0, 0)).toContain("暂无记录的计算机操作可供测试");

    const zeroMatch = formatDryRunSummary(25, 0);
    expect(zeroMatch).toContain("25 次");
    expect(zeroMatch).toContain("不会拒绝其中任何操作");
    expect(zeroMatch).not.toContain("本应拒绝其中任何操作");

    const positiveMatch = formatDryRunSummary(25, 4);
    expect(positiveMatch).toContain("25 次");
    expect(positiveMatch).toContain("将拒绝其中 4 次操作");
  });

  test("formats dry-run row decisions, clauses, and truncation notice", () => {
    expect(formatDryRunDecision("refused")).toBe("将拒绝");
    expect(formatDryRunDecision("allowed")).toBe("将允许");
    expect(formatDryRunElementClause("提交订单")).toBe(
      "作用于元素「提交订单」",
    );
    expect(DRY_RUN_CLAUSE_LABELS.commandPrefix).toBe("执行命令 ");
    expect(formatDryRunFileClause("/etc/hosts")).toBe("涉及文件 /etc/hosts");
    expect(formatDryRunTruncatedNotice(10)).toBe(
      "仅显示前 10 条；上方统计已涵盖全部扫描记录。",
    );
  });
});

describe("plugin empty and selection formatters", () => {
  test("formats withdrawn tool notice with and without prior refresh", () => {
    expect(formatWithdrawnToolNotice("Slack", true)).toBe(
      "上次刷新时，Slack 未提供此工具。",
    );
    expect(formatWithdrawnToolNotice("Slack", false)).toBe(
      "Slack 当前未提供此工具。",
    );
  });

  test("formats empty read and write tool states for both unfiltered and search views", () => {
    expect(formatEmptyReadTools("GitHub")).toBe("GitHub 未提供任何只读操作。");
    expect(formatEmptyReadTools("GitHub", "  ")).toBe(
      "GitHub 未提供任何只读操作。",
    );
    expect(formatEmptyReadTools("GitHub", "issue")).toBe(
      "没有匹配「issue」的只读操作。",
    );

    expect(formatEmptyWriteTools("GitHub")).toBe("GitHub 未提供任何写入操作。");
    expect(formatEmptyWriteTools("GitHub", "delete")).toBe(
      "没有匹配「delete」的写入操作。",
    );
  });

  test("formats bulk grant selection summary with and without write tools", () => {
    expect(formatGrantSelectionSummary(3, 0, ["小助手"])).toBe(
      "将向 小助手 授予 3 个工具。",
    );
    expect(formatGrantSelectionSummary(5, 2, ["小助手", "值班员"])).toBe(
      "将向 小助手、值班员 授予 5 个工具（其中 2 个会修改数据）。",
    );
  });
});
