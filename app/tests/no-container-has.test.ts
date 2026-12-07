import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * 挂在大容器（html / body / :root / .glass-shell / .glass-topbar / .glass-main）上的 :has()
 * 会让容器里任何一处 DOM 变化都去重算整个容器的样式，流式输出时每个 token 都要算一遍。
 * 新代码请改用组件直接输出的 data-* 属性（例如顶栏的 data-sidebar / data-winctrls）。
 * 下面的清单是 main 上已有的旧规则，只许减少不许增加；删掉一条旧规则时把它也从清单里去掉。
 */
/** 已经删掉、不许再出现的旧规则（左栏收起与 PC 标题按钮个数均改用顶栏的 data-* 属性）。 */
const FORBIDDEN = [
  '.glass-shell:has([data-slot="sidebar"][data-state="collapsed"])',
  '.glass-topbar:has(.win-ctrls[data-count="3"])',
];

// 全部旧的大容器 :has() 均已清零，不允许再新增。
const LEGACY: string[] = [];

const SCANNED_CSS_FILES = [
  "../src/styles.css",
  "../src/styles/composer-rail-v93.css",
  "../src/components/chat/turn-timeline.css",
] as const;

function stripCssNoise(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (s) =>
      s.replace(/[{}]/g, " "),
    );
}

const rawCssFiles = SCANNED_CSS_FILES.map((rel) => ({
  rel,
  raw: readFileSync(path.join(import.meta.dir, rel), "utf8"),
}));

const css = stripCssNoise(rawCssFiles[0].raw);
const allCss = rawCssFiles.map((item) => stripCssNoise(item.raw)).join("\n");

/** 按括号深度切分：只在最外层遇到分隔符时切。 */
function splitTop(text: string, isSep: (ch: string) => boolean): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (!quote && depth === 0 && isSep(ch)) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 去掉括号里的内容，只看复合选择器本身挂在谁身上。 */
function outsideParens(compound: string): string {
  let depth = 0;
  let out = "";
  for (const ch of compound) {
    if (ch === "(") depth++;
    if (depth === 0) out += ch;
    if (ch === ")") depth--;
  }
  return out;
}

const BIG =
  /^(?:html|body|:root)(?![\w-])|\.glass-(?:shell|topbar|main)(?![\w-])/;

function containerHasSelectors(source = allCss): string[] {
  const found = new Set<string>();
  for (const m of source.matchAll(/([^{};]+)\{/g)) {
    const prelude = m[1].trim();
    if (!prelude || prelude.startsWith("@") || !prelude.includes(":has("))
      continue;
    for (const complex of splitTop(prelude, (ch) => ch === ",")) {
      for (const compound of splitTop(complex, (ch) => /[\s>+~]/.test(ch))) {
        if (compound.includes(":has(") && BIG.test(outsideParens(compound))) {
          found.add(compound);
        }
      }
    }
  }
  return [...found].sort();
}

test("能检出大容器 :has()，说明检查本身在工作", () => {
  expect(
    containerHasSelectors(
      'html[data-desktop] .glass-topbar:has(.win-ctrls[data-count="3"]) { padding-right: 116px; }',
    ),
  ).toContain('.glass-topbar:has(.win-ctrls[data-count="3"])');
});

test("已删掉的旧 :has() 不许再出现", () => {
  const rawAll = rawCssFiles.map((item) => item.raw).join("\n");
  for (const sel of FORBIDDEN) {
    expect(rawAll.includes(sel)).toBe(false);
    expect(containerHasSelectors()).not.toContain(sel);
    expect(LEGACY).not.toContain(sel);
  }
  // 换一种写法也不行：.glass-shell 上按左栏收起状态的 :has()。
  expect(allCss).not.toMatch(/\.glass-shell:has\([^{]*collapsed/);
});

test("styles.css / composer-rail-v93.css / turn-timeline.css 不新增挂在大容器上的 :has()", () => {
  // 多出来的是新加的（改用 data 属性）；少了的是旧规则已经删掉（把它从 LEGACY 里去掉）。
  expect(containerHasSelectors()).toEqual([...LEGACY].sort());
});

test("顶栏收起左栏 / 3 或 4 个标题按钮改用顶栏自己的 data 属性", () => {
  expect(
    css.includes('.glass-topbar[data-sidebar="collapsed"] .glass-topbar-start'),
  ).toBe(true);
  expect(
    css.includes('html[data-desktop] .glass-topbar[data-winctrls="3"]'),
  ).toBe(true);
  expect(
    css.includes('html[data-desktop] .glass-topbar[data-winctrls="4"]'),
  ).toBe(true);
  expect(css.includes('.win-ctrls[data-count="3"]')).toBe(false);
  expect(css.includes('.win-ctrls[data-count="4"]')).toBe(false);
});

test("外壳和顶栏组件里不用 Tailwind 的 has-* 变体", () => {
  for (const file of ["glass-shell.tsx", "glass-topbar.tsx"]) {
    const src = readFileSync(
      path.join(import.meta.dir, "../src/components/layout", file),
      "utf8",
    )
      .replace(/\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(src).not.toMatch(/(?:^|[\s"'`])(?:group-|peer-)?has-\[|:has\(/);
  }
});
