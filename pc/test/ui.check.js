"use strict";
/* 原生窗口：和网页同一套令牌（生成物没过期）、CSP 下没有内联样式 / 脚本、预加载通道最小化、壳色与窗控对齐主窗规范。 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const UI = path.join(__dirname, "..", "src", "ui");
const WEB_TOKENS_PATH = path.join(
  __dirname,
  "..",
  "..",
  "app",
  "src",
  "styles",
  "tokens.css",
);

function extractCssBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{`).exec(css);
  if (!match) return "";
  let depth = 0;
  const open = css.indexOf("{", match.index);
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  return "";
}

function readCssToken(block, tokenName) {
  const escaped = tokenName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${escaped}:\\s*([^;]+);`).exec(block);
  return m ? m[1].trim() : null;
}

test("skyglass tokens are generated from the web styles", () => {
  const css = fs.readFileSync(path.join(UI, "skyglass-tokens.css"), "utf8");
  const web = fs.readFileSync(WEB_TOKENS_PATH, "utf8");
  for (const token of [
    "--glass-1",
    "--ink-primary",
    "--ink-1",
    "--chrome-bg",
    "--stage-bg",
    "--accent",
    "--accent-blue",
    "--line",
    "--r-xl",
    "--shadow-2",
    "@property --canvas-scrim",
    "html.dark",
  ]) {
    assert.ok(css.includes(token), token);
  }
  assert.match(css, /html\.dark\s*\{[^}]*--glass-1/);
  assert.ok(
    !css.toLowerCase().includes("#f2f7fc"),
    "skyglass-tokens.css 不应残留旧冰蓝 #f2f7fc，请重新运行 node pc/scripts/sync-skyglass.mjs",
  );
  assert.ok(
    css.includes(web.trim()),
    "skyglass-tokens.css 与 app/src/styles/tokens.css 存在漂移，请重新运行 node pc/scripts/sync-skyglass.mjs",
  );

  // 全量核心同步令牌在浅/深模式与全部 6 套主题块的声明序列必须与 tokens.css 逐一完全一致。
  const coreSyncTokens = [
    "--chrome-bg",
    "--stage-bg",
    "--ink-1",
    "--ink-2",
    "--ink-3",
    "--ink-primary",
    "--accent",
    "--accent-ink",
    "--line",
    "--line-strong",
    "--surface-solid-panel",
    "--surface-solid-elevated",
    "--glass-1",
  ];
  const pickToken = (text, name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return (text.match(new RegExp(`${escaped}:\\s*[^;]+;`, "g")) || []).map(
      (line) => line.replace(/\s+/g, " ").trim(),
    );
  };
  for (const name of coreSyncTokens) {
    const webValues = pickToken(web, name);
    assert.ok(webValues.length >= 2, `tokens.css 中应包含浅/深模式下的 ${name}`);
    assert.deepStrictEqual(
      pickToken(css, name),
      webValues,
      `核心令牌 ${name} 未与 app/src/styles/tokens.css 同步，请重新运行 node pc/scripts/sync-skyglass.mjs`,
    );
  }

  // 校验浅/深基底块与 6 套主题块的核心语义值逐项一致。
  const selectors = [
    ":root",
    "html.dark",
    'html[data-theme="sky"]',
    'html.dark[data-theme="sky"]',
    'html[data-theme="aurora"]',
    'html.dark[data-theme="aurora"]',
    'html[data-theme="porcelain"]',
    'html.dark[data-theme="porcelain"]',
    'html[data-theme="deepseek"]',
    'html.dark[data-theme="deepseek"]',
    'html[data-theme="claude"]',
    'html.dark[data-theme="claude"]',
    'html[data-theme="cossui"]',
    'html.dark[data-theme="cossui"]',
  ];
  for (const selector of selectors) {
    const webBlock = extractCssBlock(web, selector);
    const pcBlock = extractCssBlock(css, selector);
    assert.ok(webBlock, `tokens.css 缺少选择器块 ${selector}`);
    assert.ok(pcBlock, `skyglass-tokens.css 缺少选择器块 ${selector}`);
    for (const key of ["--chrome-bg", "--stage-bg", "--ink-1", "--accent", "--line"]) {
      const expected = readCssToken(webBlock, key);
      if (expected !== null) {
        assert.strictEqual(
          readCssToken(pcBlock, key),
          expected,
          `${selector} 下的 ${key} 与 tokens.css 不一致`,
        );
      }
    }
  }

  const chrome = fs.readFileSync(path.join(UI, "chrome.css"), "utf8");
  const defined = new Set(
    [...`${css}\n${chrome}`.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(
      (match) => match[1],
    ),
  );
  const missing = [];
  for (const name of fs.readdirSync(UI)) {
    if (name === "skyglass-tokens.css" || !/\.(css|html|js)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(UI, name), "utf8");
    for (const match of text.matchAll(/var\((--[a-zA-Z0-9_-]+)\s*[),]/g)) {
      if (!defined.has(match[1])) missing.push(`${name}: ${match[1]}`);
    }
  }
  assert.deepStrictEqual(missing, [], "pc/src/ui 引用了未定义的 CSS 令牌");
});

test("main.js windowBackground follows all 6 themes x light/dark --chrome-bg from tokens.css", () => {
  const main = fs.readFileSync(
    path.join(__dirname, "..", "src", "main.js"),
    "utf8",
  );
  const web = fs.readFileSync(WEB_TOKENS_PATH, "utf8");

  assert.ok(!main.includes("#9dbddc"), "main.js 不得硬编码旧冰蓝 #9dbddc");
  assert.ok(!main.includes("#12203a"), "main.js 不得硬编码旧深蓝 #12203a");
  assert.ok(
    main.includes("if (prev.dark !== next.dark || prev.theme !== next.theme)"),
    "pc:appearance 切换主题或明暗时均需即时刷新底层壳色",
  );
  assert.ok(
    main.includes("refreshWindowBackgrounds(next)"),
    "pc:appearance 应调用 refreshWindowBackgrounds",
  );
  assert.ok(
    main.includes('nativeTheme.on("updated"'),
    "跟随系统明暗时应监听 nativeTheme updated 刷新底层壳色",
  );

  const start = main.indexOf("const APPEARANCE_VALID_THEMES = new Set([");
  const end = main.indexOf("\nfunction refreshWindowBackgrounds(", start);
  assert.ok(start > 0 && end > start, "应能定位 main.js 中的主题壳色解析块");

  const block = main.slice(start, end);
  const bgMatch = /const APPEARANCE_CHROME_BG = Object\.freeze\(\{([\s\S]*?)\r?\n\}\);/.exec(block);
  assert.ok(bgMatch, "应能解析 main.js 中的 APPEARANCE_CHROME_BG 映射");

  const rootLightChrome = readCssToken(extractCssBlock(web, ":root"), "--chrome-bg");
  const rootDarkChrome = readCssToken(extractCssBlock(web, "html.dark"), "--chrome-bg");
  const themes = ["sky", "aurora", "porcelain", "deepseek", "claude", "cossui"];

  for (const theme of themes) {
    const lightExpected =
      readCssToken(extractCssBlock(web, `html[data-theme="${theme}"]`), "--chrome-bg") ||
      rootLightChrome;
    const darkExpected =
      readCssToken(extractCssBlock(web, `html.dark[data-theme="${theme}"]`), "--chrome-bg") ||
      rootDarkChrome;
    const entryMatch = new RegExp(
      `${theme}\\s*:\\s*Object\\.freeze\\(\\{\\s*light:\\s*"([^"]+)"\\s*,\\s*dark:\\s*"([^"]+)"\\s*\\}\\)`,
    ).exec(bgMatch[1]);
    assert.ok(entryMatch, `APPEARANCE_CHROME_BG 缺少 ${theme} 条目`);
    assert.strictEqual(
      entryMatch[1],
      lightExpected,
      `${theme} 浅色 windowBackground 应与 tokens.css --chrome-bg 一致`,
    );
    assert.strictEqual(
      entryMatch[2],
      darkExpected,
      `${theme} 深色 windowBackground 应与 tokens.css --chrome-bg 一致`,
    );
  }

  // 旧主题别名映射 + 跟随系统明暗
  assert.match(block, /default:\s*"sky"/, "应保留 default -> sky 别名映射");
  assert.match(block, /coss:\s*"cossui"/, "应保留 coss -> cossui 别名映射");
  assert.match(block, /amber:\s*"claude"/, "应保留 amber -> claude 别名映射");
  assert.match(
    block,
    /nativeTheme\.shouldUseDarkColors/,
    "dark 未显式设置时 windowBackground 应跟随 nativeTheme.shouldUseDarkColors",
  );
});

test("native window controls match main window spec (32x30 rounded, 14x14 SVG, #e5484d close)", () => {
  const chromeCss = fs.readFileSync(path.join(UI, "chrome.css"), "utf8");
  const updateCss = fs.readFileSync(path.join(UI, "update.css"), "utf8");

  assert.match(chromeCss, /\.win-ctrl\s*\{[^}]*width:\s*32px;[^}]*height:\s*30px;/);
  assert.match(chromeCss, /\.win-ctrl\s*\{[^}]*border-radius:\s*8px;/);
  assert.match(chromeCss, /\.win-ctrl\s*\{[^}]*background:\s*transparent;/);
  assert.match(chromeCss, /\.win-ctrl\s+svg\s*\{\s*width:\s*14px;\s*height:\s*14px;\s*\}/);
  assert.match(chromeCss, /\.win-ctrl\.is-close:hover[^{]*\{[^}]*background:\s*#e5484d;/);
  assert.ok(!chromeCss.includes("#c42b1c"), "chrome.css 不应残留旧关闭红 #c42b1c");
  assert.ok(!chromeCss.includes("#c84031"), "chrome.css 不应残留旧关闭按下红 #c84031");

  assert.match(updateCss, /\.win-ctrl\.is-close:hover[^{]*\{[^}]*background:\s*#e5484d;/);
  assert.ok(!updateCss.includes("#c42b1c"), "update.css 不应残留旧关闭红 #c42b1c");
  assert.ok(!updateCss.includes("#c84031"), "update.css 不应残留旧关闭按下红 #c84031");

  for (const file of ["login.html", "update.html", "vps-wizard.html"]) {
    const html = fs.readFileSync(path.join(UI, file), "utf8");
    const ctrlsMatch = /<section class="win-ctrls"[\s\S]*?<\/section>/.exec(html);
    assert.ok(ctrlsMatch, `${file} 应包含 .win-ctrls`);
    const svgs = ctrlsMatch[0].match(/<svg\b[^>]*>/g) || [];
    assert.ok(svgs.length >= 2, `${file} .win-ctrls 应包含窗控 SVG`);
    for (const tag of svgs) {
      assert.match(tag, /viewBox="0 0 14 14"/, `${file} 窗控 SVG 应使用 14x14 viewBox`);
      assert.match(tag, /width="14"/, `${file} 窗控 SVG 应使用 width="14"`);
      assert.match(tag, /height="14"/, `${file} 窗控 SVG 应使用 height="14"`);
    }
  }
});

test("sky.js is the web computeSky", () => {
  const { computeSky } = require(path.join(UI, "sky.js"));
  const noon = computeSky(720, false);
  assert.strictEqual(noon.body["--sky-1"], "rgba(111,155,199,1)");
  const night = computeSky(22 * 60, true);
  assert.strictEqual(night.body["--sky-1"], "rgba(7,13,28,1)");
  assert.ok(Number(night.body["--sky-stars"]) > 0);
});

test("native pages are CSP-clean and load the shared tokens", () => {
  for (const file of fs.readdirSync(UI).filter((f) => f.endsWith(".html"))) {
    const html = fs.readFileSync(path.join(UI, file), "utf8");
    assert.match(
      html,
      /Content-Security-Policy" content="default-src 'self'; script-src 'self'/,
      file,
    );
    assert.ok(!/\sstyle="/.test(html), `${file} 有内联 style（CSP 会拦）`);
    assert.ok(
      !/<script>(?!<\/script>)/.test(html) &&
        !/<script(?![^>]*\ssrc=)[^>]*>/.test(html),
      `${file} 有内联脚本`,
    );
    assert.ok(
      html.indexOf("skyglass-tokens.css") < html.indexOf("ui.css"),
      `${file} 先载入令牌`,
    );
    assert.ok(
      html.includes('src="sky.js"') &&
        html.indexOf('src="sky.js"') < html.indexOf('src="ui.js"'),
      `${file} 先载入 sky.js`,
    );
  }
});

test("preload channels stay minimal", () => {
  const local = fs.readFileSync(
    path.join(__dirname, "..", "src", "preload.js"),
    "utf8",
  );
  for (const removed of ["cap:set", "roots:add", "account:logout", "local:set"])
    assert.ok(!local.includes(removed), removed);
  const web = fs.readFileSync(
    path.join(__dirname, "..", "src", "web-preload.js"),
    "utf8",
  );
  assert.ok(
    web.includes("location.origin === origin && window.top === window"),
  );
  const main = fs.readFileSync(
    path.join(__dirname, "..", "src", "main.js"),
    "utf8",
  );
  for (const ch of [
    "pc:state",
    "pc:set",
    "pc:pick-folders",
    "pc:logout",
    "pc:appearance",
    "pc:enroll",
  ])
    assert.ok(main.includes(`handleWeb("${ch}"`), ch);
  assert.ok(
    !/ipcMain\.handle\("(?!\$\{)/.test(
      main.replace(/function handle(Local|Web|ChatWindow)[\s\S]*?\n}\n/g, ""),
    ),
    "所有 handle 都要经过来源检查",
  );
});
