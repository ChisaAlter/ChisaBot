/**
 * Shared Chinese labels and pure copy formatters for admin security, plugin,
 * and MCP configuration screens. Zero runtime dependencies.
 */

export const TOOL_EFFECT_LABELS = {
  read: "只读",
  write: "写入",
  destructive: "破坏性操作",
} as const;

export const TOOL_SECTION_LABELS = {
  read: "只读操作",
  write: "写入操作",
} as const;

export const DRY_RUN_CLAUSE_LABELS = {
  commandPrefix: "执行命令 ",
  filePrefix: "涉及文件 ",
} as const;

export function toolEffectLabel(effect: "read" | "write"): string {
  return effect === "write"
    ? TOOL_EFFECT_LABELS.write
    : TOOL_EFFECT_LABELS.read;
}

/**
 * Summarizes how many bots hold a given tool.
 */
export function formatGrantSummary(held: number, total: number): string {
  if (held <= 0) return "暂无机器人";
  if (total > 0 && held >= total) {
    return total === 1 ? "1 个机器人" : "全部机器人";
  }
  return `${held} / ${total} 个机器人`;
}

/**
 * Summarizes how many tools of a vendor a single bot holds.
 */
export function formatHeldSummary(held: number, total: number): string {
  if (held <= 0) return "暂无工具";
  if (total > 0 && held >= total) {
    return total === 1 ? "1 个工具" : "全部工具";
  }
  return `${held} / ${total} 个工具`;
}

/**
 * Formats in-flight progress for sequential batch grant operations.
 */
export function formatBatchGrantProgress(done: number, total: number): string {
  if (total <= 0) return "正在授权…";
  const current = Math.min(Math.max(done + 1, 1), total);
  return `正在授权第 ${current} / ${total} 项…`;
}

/**
 * Formats the summary sentence for a boundary policy dry-run report.
 */
export function formatDryRunSummary(
  scanned: number,
  wouldRefuse: number,
): string {
  if (scanned <= 0) {
    return "暂无记录的计算机操作可供测试。规则有效；实际匹配情况将在机器人执行操作后体现。";
  }
  if (wouldRefuse <= 0) {
    return `已针对最近 ${scanned} 次记录的操作进行测试：此规则不会拒绝其中任何操作，但仍可能匹配未来的操作。`;
  }
  return `已针对最近 ${scanned} 次记录的操作进行测试：此规则将拒绝其中 ${wouldRefuse} 次操作。`;
}

export function formatDryRunDecision(would: string): string {
  return would === "refused" ? "将拒绝" : "将允许";
}

export function formatDryRunElementClause(elementName: string): string {
  return `作用于元素「${elementName}」`;
}

export function formatDryRunFileClause(file: string): string {
  return `${DRY_RUN_CLAUSE_LABELS.filePrefix}${file}`;
}

export function formatDryRunTruncatedNotice(shown: number): string {
  return `仅显示前 ${shown} 条；上方统计已涵盖全部扫描记录。`;
}

/**
 * Formats the description for a tool that is still granted but no longer listed by the vendor.
 */
export function formatWithdrawnToolNotice(
  title: string,
  refreshed: boolean,
): string {
  return refreshed
    ? `上次刷新时，${title} 未提供此工具。`
    : `${title} 当前未提供此工具。`;
}

/**
 * Formats the empty state for read-only tools on a per-bot plugin screen.
 */
export function formatEmptyReadTools(
  appTitle: string,
  search?: string,
): string {
  const trimmed = search?.trim();
  if (trimmed) return `没有匹配「${trimmed}」的只读操作。`;
  return `${appTitle} 未提供任何只读操作。`;
}

/**
 * Formats the empty state for write tools on a per-bot plugin screen.
 */
export function formatEmptyWriteTools(
  appTitle: string,
  search?: string,
): string {
  const trimmed = search?.trim();
  if (trimmed) return `没有匹配「${trimmed}」的写入操作。`;
  return `${appTitle} 未提供任何写入操作。`;
}

/**
 * Formats the confirmation summary in the bulk grant dialog footer.
 */
export function formatGrantSelectionSummary(
  toolCount: number,
  writeCount: number,
  botNames: string[],
): string {
  const writeDetail =
    writeCount > 0 ? `（其中 ${writeCount} 个会修改数据）` : "";
  return `将向 ${botNames.join("、")} 授予 ${toolCount} 个工具${writeDetail}。`;
}
