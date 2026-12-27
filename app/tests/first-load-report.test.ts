import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  analyzeFirstLoad,
  type FirstLoadGroupReport,
  formatFirstLoadReport,
} from "../scripts/first-load-report";

const tempDirs: string[] = [];

function makeDist(options: {
  preloadMap: Record<string, string[]>;
  files: Record<string, string>;
  globalPreloads?: string[];
  entrySrc?: string;
}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "first-load-report-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  const preloadTags = (options.globalPreloads ?? [])
    .map((href) => `<link rel="modulepreload" crossorigin href="${href}">`)
    .join("\n");
  const entrySrc = options.entrySrc ?? "/assets/index-entry.js";
  const inlineScript = `<script>(function(){var m=${JSON.stringify(options.preloadMap)};var p=location.pathname;})();</script>`;
  const html = `<!doctype html><html><head>${inlineScript}<script type="module" crossorigin src="${entrySrc}"></script>\n${preloadTags}</head><body></body></html>`;
  writeFileSync(path.join(dir, "index.html"), html);
  for (const [name, content] of Object.entries(options.files)) {
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

/** gzip 后体积随输入单调增长的可压缩文本（确定性，不依赖随机数）。 */
function repeatText(n: number): string {
  return Array.from({ length: n }, (_, i) =>
    String.fromCharCode(33 + ((i * 7) % 90)),
  ).join("");
}

/** 高熵随机字节：gzip 几乎不可压缩，用来稳定触发超预算。 */
function highEntropy(n: number): string {
  return randomBytes(n).toString("latin1");
}

function requireGroup(
  groups: FirstLoadGroupReport[],
  name: string,
): FirstLoadGroupReport {
  const group = groups.find((g) => g.group === name);
  if (!group) throw new Error(`missing group ${name}`);
  return group;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("first-load-report", () => {
  test("ranks the largest chunks per group and flags the over-budget group", () => {
    const dir = makeDist({
      preloadMap: {
        chat: ["assets/chat-big-AAA.js", "assets/chat-small-BBB.js"],
        settings: ["assets/settings-small-CCC.js"],
      },
      files: {
        "assets/index-entry.js": repeatText(1000),
        "assets/chat-big-AAA.js": repeatText(600_000),
        "assets/chat-small-BBB.js": repeatText(10_000),
        "assets/settings-small-CCC.js": repeatText(10_000),
      },
    });

    const report = analyzeFirstLoad(dir);
    const chat = requireGroup(report.groups, "chat");
    const [largest, second] = chat.files;
    expect(largest.file).toBe("assets/chat-big-AAA.js");
    expect(largest.gzipBytes).toBeGreaterThan(second.gzipBytes);
    expect(largest.gzipShareOfLargestGroup).toBeGreaterThan(0.9);

    const settings = requireGroup(report.groups, "settings");
    expect(settings.overByBytes).toBe(0);

    const text = formatFirstLoadReport(report);
    expect(text).toContain("chat-big-AAA.js");
    expect(text.indexOf("chat-big-AAA.js")).toBeLessThan(
      text.indexOf("chat-small-BBB.js"),
    );
  });

  test("identifies shared chunks across multiple first-screen groups", () => {
    const dir = makeDist({
      preloadMap: {
        chat: ["assets/shared-shell-DDD.js", "assets/chat-only-EEE.js"],
        settings: ["assets/shared-shell-DDD.js", "assets/settings-only-FFF.js"],
      },
      files: {
        "assets/index-entry.js": repeatText(1000),
        "assets/shared-shell-DDD.js": repeatText(100_000),
        "assets/chat-only-EEE.js": repeatText(50_000),
        "assets/settings-only-FFF.js": repeatText(50_000),
      },
    });

    const report = analyzeFirstLoad(dir);
    expect(report.sharedFiles).toHaveLength(1);
    expect(report.sharedFiles[0].file).toBe("assets/shared-shell-DDD.js");
    expect([...report.sharedFiles[0].groups].sort()).toEqual([
      "chat",
      "settings",
    ]);

    const chat = requireGroup(report.groups, "chat");
    const chatRow = chat.files.find(
      (f) => f.file === "assets/shared-shell-DDD.js",
    );
    expect(chatRow?.shared).toBe(true);

    const text = formatFirstLoadReport(report);
    expect(text).toContain("多路首屏共享");
    expect(text).toContain("shared-shell-DDD.js");
  });

  test("reports over-budget groups in the header with the excess size", () => {
    // chat 预算 1_330_000 gzip；高熵内容保证 gzip 不可压缩。
    const dir = makeDist({
      preloadMap: {
        chat: ["assets/chat-huge-GGG.js"],
      },
      files: {
        "assets/index-entry.js": "entry",
        "assets/chat-huge-GGG.js": highEntropy(1_500_000),
      },
    });

    const report = analyzeFirstLoad(dir);
    const chat = requireGroup(report.groups, "chat");
    expect(chat.overByBytes).toBeGreaterThan(0);

    const text = formatFirstLoadReport(report);
    expect(text).toContain("超预算的组");
    expect(text).toContain("chat 超");
  });

  test("includes global preloads and the entry chunk in the report", () => {
    const dir = makeDist({
      preloadMap: { chat: ["assets/chat-HHH.js"] },
      globalPreloads: ["/assets/vendor-react-III.js"],
      files: {
        "assets/index-entry.js": repeatText(2000),
        "assets/chat-HHH.js": repeatText(1000),
        "assets/vendor-react-III.js": repeatText(150_000),
      },
    });

    const report = analyzeFirstLoad(dir);
    expect(report.entry?.file).toBe("assets/index-entry.js");
    expect(report.globalPreloads[0].file).toBe("assets/vendor-react-III.js");

    const text = formatFirstLoadReport(report);
    expect(text).toContain("全局 modulepreload");
    expect(text).toContain("vendor-react-III.js");
    expect(text).toContain("入口块");
  });

  test("missing referenced assets contribute zero instead of crashing", () => {
    const dir = makeDist({
      preloadMap: { chat: ["assets/missing-JJJ.js"] },
      files: { "assets/index-entry.js": "entry" },
    });
    const report = analyzeFirstLoad(dir);
    const chat = requireGroup(report.groups, "chat");
    expect(chat.files[0].gzipBytes).toBe(0);
  });
});
