#!/usr/bin/env node
/**
 * 把网页的 Skyglass 设计令牌和时间天空复制给 PC 客户端的本机窗口（设置向导、审批弹窗、本机确认、离线页），
 * 保证这几个原生窗口和网页用同一套颜色、玻璃、字体、圆角、动效和深色模式（DESIGN.md §10、§7、§16.5）。
 *
 *   node scripts/sync-skyglass.mjs      # 网页改了令牌或天空后重跑，产物提交进仓库
 *
 * 产物：src/ui/skyglass-tokens.css（:root / .dark 令牌、@property、天空背景与星星，逐字取自 app/src/styles.css）
 *       src/ui/sky.js（computeSky，逐字取自 app/src/lib/sky.ts，只去掉 TypeScript 类型）
 *       src/ui/quick-ask-actions.js（双端随手问快捷动作单信源，取自 shared/quick-ask-actions.ts）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "../../app/src");
const out = path.resolve(here, "../src/ui");
const tokensPath = path.join(app, "styles/tokens.css");
const stylesPath = path.join(app, "styles.css");
if (!fs.existsSync(tokensPath)) {
  throw new Error(`找不到模块化令牌源文件：${tokensPath}`);
}
const css = fs.readFileSync(stylesPath, "utf8");

function block(source, startMarker, from = 0) {
  const start = source.indexOf(startMarker, from);
  if (start < 0) return null;
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0)
      return { text: source.slice(start, i + 1), end: i + 1 };
  }
  throw new Error(`${startMarker} 没有闭合`);
}

const tokensCss = fs.readFileSync(tokensPath, "utf8");
const canvasPath = path.join(app, "styles/canvas.css");
const canvasCss = fs.existsSync(canvasPath)
  ? fs.readFileSync(canvasPath, "utf8")
  : "";
const legacyRoot = block(css, ":root {");
const legacyDark = block(css, ".dark {");
fs.writeFileSync(
  path.join(out, "skyglass-tokens.css"),
  [
    "/* 由 pc/scripts/sync-skyglass.mjs 从 app/src/styles/tokens.css 生成，请勿手改。 */",
    tokensCss.trim(),
    canvasCss.trim(),
    legacyRoot?.text ?? "",
    legacyDark?.text ?? "",
    "",
  ]
    .filter(Boolean)
    .join("\n\n"),
);

const ts = fs.readFileSync(path.join(app, "lib/sky.ts"), "utf8");
const fnStart = ts.indexOf("export function computeSky");
const fnEnd = ts.indexOf("\n}\n", fnStart) + 2;
let fn = ts.slice(fnStart, fnEnd).replace("export function", "function");
fn = fn
  .replace(
    /\(minuteOfDay: number, dark: boolean\): SkyVars/,
    "(minuteOfDay, dark)",
  )
  .replace(/^\s*type P = [^\n]+\n/m, "")
  .replace(/const (\w+): [^=]+ = /g, "const $1 = ")
  .replace(/\((c|i): (string|number)\): number\[\] =>/g, "($1) =>")
  .replace(/\(([a-z]): (string|number)\)/g, "($1)")
  .replace(
    /\(a: string, b: string, t: number, alphaScale: number\): string/,
    "(a, b, t, alphaScale)",
  )
  .replace(/\(a: number, b: number, t: number\)/, "(a, b, t)")
  .replace(/let u: number;/, "let u;");
if (/:\s*(string|number|boolean|SkyVars|P\b)/.test(fn.replace(/"[^"]*"/g, "")))
  throw new Error("sky.ts 里还有没去掉的类型标注");

fs.writeFileSync(
  path.join(out, "sky.js"),
  `"use strict";
/* 由 pc/scripts/sync-skyglass.mjs 从 app/src/lib/sky.ts 生成，请勿手改。 */
${fn}

if (typeof module !== "undefined") module.exports = { computeSky };
`,
);

const sharedQuickAskPath = path.resolve(
  here,
  "../../shared/quick-ask-actions.ts",
);
if (!fs.existsSync(sharedQuickAskPath)) {
  throw new Error(`找不到随手问共享动作源文件：${sharedQuickAskPath}`);
}
const quickAskMod = await import(pathToFileURL(sharedQuickAskPath).href);
const serializedPrompts = JSON.stringify(quickAskMod.QUICK_ASK_PROMPTS, null, 2);
const serializedActions = JSON.stringify(quickAskMod.QUICK_ASK_ACTIONS, null, 2);
fs.writeFileSync(
  path.join(out, "quick-ask-actions.js"),
  `"use strict";
/* 由 pc/scripts/sync-skyglass.mjs 从 shared/quick-ask-actions.ts 生成，请勿手改。 */
const QUICK_ASK_PROMPTS = Object.freeze(${serializedPrompts});

const QUICK_ASK_ACTIONS = Object.freeze(
  ${serializedActions}.map((item) => Object.freeze(item)),
);

function findQuickAskAction(id) {
  return QUICK_ASK_ACTIONS.find((item) => item.id === id);
}

if (typeof window !== "undefined") {
  window.QUICK_ASK_PROMPTS = QUICK_ASK_PROMPTS;
  window.QUICK_ASK_ACTIONS = QUICK_ASK_ACTIONS;
  window.findQuickAskAction = findQuickAskAction;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    QUICK_ASK_PROMPTS,
    QUICK_ASK_ACTIONS,
    findQuickAskAction,
  };
}
`,
);
console.log("skyglass-tokens.css + sky.js + quick-ask-actions.js 已更新");
