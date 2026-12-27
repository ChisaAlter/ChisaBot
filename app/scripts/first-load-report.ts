/**
 * 首屏体积定位工具（F2，对照 DS-Bot #4535 的思路，不复制代码）：构建后回答「谁超了」。
 *
 * verify-bundle.ts 只报「超了多少」，没说哪一块、哪个模块贡献的；每次超预算都要手工
 * 翻 dist。这个工具按 routePreloadMap 把每路首屏的 gzip 预算拆到文件，再把文件拆到
 * 源模块（vite 产物里模块注释/导入链不可用时退化为文件级），按贡献排序打印——
 * 超预算时直接指出最大的几块和它们在首屏里的占比，以及哪些文件是多路首屏共享的
 * （优化它们收益最大）。
 *
 * 用法：
 *   bun app/scripts/first-load-report.ts [--dist app/dist] [--json] [--top N] [--group chat]
 *
 * 退出码：0 总是（报告工具，不做门禁；门禁在 verify-bundle.ts）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export type FirstLoadFileRow = {
  file: string;
  gzipBytes: number;
  rawBytes: number;
  groups: string[];
  shared: boolean;
  gzipShareOfLargestGroup: number;
};

export type FirstLoadGroupReport = {
  group: string;
  gzipBytes: number;
  budgetGzipBytes: number | null;
  overByBytes: number | null;
  files: FirstLoadFileRow[];
};

export type FirstLoadReport = {
  groups: FirstLoadGroupReport[];
  globalPreloads: { file: string; gzipBytes: number; rawBytes: number }[];
  entry: { file: string; gzipBytes: number; rawBytes: number } | null;
  sharedFiles: FirstLoadFileRow[];
};

import {
  extractEntryScriptSrc,
  extractRoutePreloadMap,
  extractStaticModulePreloads,
  FIRST_SCREEN_GZIP_BUDGETS,
} from "./verify-bundle";

function gzipSize(file: string): { rawBytes: number; gzipBytes: number } {
  const buf = readFileSync(file);
  return { rawBytes: buf.byteLength, gzipBytes: Bun.gzipSync(buf).byteLength };
}

/** 从压缩前的产物 JS 里估模块贡献：rollup 会把模块边界保留为注释或字符串路径片段，
 * 但压缩后通常没有可靠边界，所以这里按文件级归因（一行一个 chunk），
 * 只在 chunk 内部用顶层 import 引用路径做提示。文件级归因对这个工具已足够：
 * 预算超了的第一问永远是「哪个 chunk 这么大」。 */
export function analyzeFirstLoad(distDir: string): FirstLoadReport {
  const htmlPath = path.join(distDir, "index.html");
  const html = readFileSync(htmlPath, "utf8");
  const preloadMap = extractRoutePreloadMap(html) ?? {};
  const globalHrefs = extractStaticModulePreloads(html);
  const entrySrc = extractEntryScriptSrc(html);

  const sizeCache = new Map<string, { rawBytes: number; gzipBytes: number }>();
  const measure = (relative: string) => {
    const normalized = relative.replace(/^\/+/, "");
    const cached = sizeCache.get(normalized);
    if (cached) return cached;
    let measured: { rawBytes: number; gzipBytes: number };
    try {
      measured = gzipSize(path.join(distDir, normalized));
    } catch {
      measured = { rawBytes: 0, gzipBytes: 0 };
    }
    sizeCache.set(normalized, measured);
    return measured;
  };

  // 收集每组文件 → 组归属（一个文件可能出现在多组）。
  const fileGroups = new Map<string, string[]>();
  for (const [group, files] of Object.entries(preloadMap)) {
    for (const file of files) {
      const normalized = file.replace(/^\/+/, "");
      const list = fileGroups.get(normalized) ?? [];
      list.push(group);
      fileGroups.set(normalized, list);
    }
  }

  const groups: FirstLoadGroupReport[] = [];
  for (const [group, files] of Object.entries(preloadMap)) {
    const rows: FirstLoadFileRow[] = [];
    let totalGzip = 0;
    for (const file of files) {
      const normalized = file.replace(/^\/+/, "");
      const { rawBytes, gzipBytes } = measure(normalized);
      totalGzip += gzipBytes;
      rows.push({
        file: normalized,
        gzipBytes,
        rawBytes,
        groups: fileGroups.get(normalized) ?? [group],
        shared: (fileGroups.get(normalized) ?? []).length > 1,
        gzipShareOfLargestGroup: 0,
      });
    }
    rows.sort((a, b) => b.gzipBytes - a.gzipBytes);
    for (const row of rows) {
      row.gzipShareOfLargestGroup = totalGzip > 0 ? row.gzipBytes / totalGzip : 0;
    }
    const budget = FIRST_SCREEN_GZIP_BUDGETS[group] ?? null;
    groups.push({
      group,
      gzipBytes: totalGzip,
      budgetGzipBytes: budget,
      overByBytes: budget === null ? null : Math.max(0, totalGzip - budget),
      files: rows,
    });
  }
  groups.sort((a, b) => (b.overByBytes ?? 0) - (a.overByBytes ?? 0) || b.gzipBytes - a.gzipBytes);

  const sharedFiles: FirstLoadFileRow[] = [];
  for (const [file, owningGroups] of fileGroups) {
    if (owningGroups.length < 2) continue;
    const { rawBytes, gzipBytes } = measure(file);
    sharedFiles.push({
      file,
      gzipBytes,
      rawBytes,
      groups: owningGroups,
      shared: true,
      gzipShareOfLargestGroup: 0,
    });
  }
  sharedFiles.sort((a, b) => b.gzipBytes - a.gzipBytes);

  const globalPreloads = globalHrefs
    .map((href) => {
      const normalized = href.replace(/^\/+/, "");
      const { rawBytes, gzipBytes } = measure(normalized);
      return { file: normalized, gzipBytes, rawBytes };
    })
    .sort((a, b) => b.gzipBytes - a.gzipBytes);

  const entry = entrySrc
    ? (() => {
        const normalized = entrySrc.replace(/^\/+/, "");
        const { rawBytes, gzipBytes } = measure(normalized);
        return { file: normalized, gzipBytes, rawBytes };
      })()
    : null;

  return { groups, globalPreloads, entry, sharedFiles };
}

function kb(bytes: number): string {
  return `${(bytes / 1000).toFixed(1)} kB`;
}

export function formatFirstLoadReport(
  report: FirstLoadReport,
  options: { top?: number; group?: string } = {},
): string {
  const top = options.top ?? 8;
  const lines: string[] = [];
  lines.push("# 首屏体积定位报告（按 route 组 gzip，不含入口/全局预载/CSS/HTML）");
  lines.push("");

  const overBudget = report.groups.filter((g) => (g.overByBytes ?? 0) > 0);
  if (overBudget.length === 0) {
    lines.push("所有首屏组都在 gzip 预算内。各组用量：");
  } else {
    lines.push(
      `超预算的组：${overBudget.map((g) => `${g.group} 超 ${kb(g.overByBytes ?? 0)}`).join("、")}`,
    );
  }
  lines.push("");

  for (const group of report.groups) {
    if (options.group && group.group !== options.group) continue;
    const budgetText =
      group.budgetGzipBytes === null
        ? "无预算"
        : `${kb(group.gzipBytes)} / ${kb(group.budgetGzipBytes)}${
            (group.overByBytes ?? 0) > 0 ? `（超 ${kb(group.overByBytes ?? 0)}）` : ""
          }`;
    lines.push(`## ${group.group}: ${budgetText}`);
    for (const row of group.files.slice(0, top)) {
      const share = `${(row.gzipShareOfLargestGroup * 100).toFixed(1)}%`;
      const sharedTag = row.shared ? ` [共享: ${row.groups.join(",")}]` : "";
      lines.push(
        `  ${kb(row.gzipBytes).padStart(9)} ${share.padStart(6)}  ${row.file}${sharedTag}`,
      );
    }
    if (group.files.length > top) {
      const rest = group.files.slice(top);
      const restGzip = rest.reduce((sum, row) => sum + row.gzipBytes, 0);
      lines.push(`  …其余 ${rest.length} 块共 ${kb(restGzip)}`);
    }
    lines.push("");
  }

  if (!options.group) {
    if (report.sharedFiles.length > 0) {
      lines.push("## 多路首屏共享的块（优化它们收益最大）");
      for (const row of report.sharedFiles.slice(0, top)) {
        lines.push(`  ${kb(row.gzipBytes).padStart(9)}  ${row.file}  [${row.groups.join(",")}]`);
      }
      lines.push("");
    }
    if (report.globalPreloads.length > 0) {
      const total = report.globalPreloads.reduce((sum, item) => sum + item.gzipBytes, 0);
      lines.push(`## 全局 modulepreload（每条首屏都加载，共 ${kb(total)}）`);
      for (const item of report.globalPreloads.slice(0, top)) {
        lines.push(`  ${kb(item.gzipBytes).padStart(9)}  ${item.file}`);
      }
      lines.push("");
    }
    if (report.entry) {
      lines.push(`## 入口块`);
      lines.push(`  ${kb(report.entry.gzipBytes).padStart(9)}  ${report.entry.file}`);
    }
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let distDir = path.resolve(import.meta.dir, "..", "dist");
  let json = false;
  let top = 8;
  let group: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") json = true;
    else if (arg === "--dist") {
      distDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (arg === "--top") {
      top = Number.parseInt(args[i + 1], 10) || 8;
      i += 1;
    } else if (arg === "--group") {
      group = args[i + 1];
      i += 1;
    }
  }
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    console.error(`首屏体积定位：dist 目录不存在：${distDir}（先 bun run --filter app build）`);
    process.exit(64);
  }
  const report = analyzeFirstLoad(distDir);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatFirstLoadReport(report, { top, ...(group ? { group } : {}) }));
  }
}
