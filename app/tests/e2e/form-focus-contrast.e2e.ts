import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Page } from "playwright-core";
import { VALID_THEME_IDS } from "../../src/lib/theme-family.ts";
import { resolveChromiumExecutable } from "./render-budget.e2e.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const DEFAULT_DIST_DIR = path.join(REPO_ROOT, "app", "dist");

type Rgb = [number, number, number];

function parseRgba(input: string): { rgb: Rgb; alpha: number } {
  const trimmed = input.trim();
  const srgb =
    /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/i.exec(
      trimmed,
    );
  if (srgb) {
    return {
      rgb: [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255],
      alpha: srgb[4] !== undefined ? Number(srgb[4]) : 1,
    };
  }
  const m =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
      trimmed,
    );
  if (!m) {
    throw new Error(`Unsupported computed color: ${input}`);
  }
  return {
    rgb: [Number(m[1]), Number(m[2]), Number(m[3])],
    alpha: m[4] !== undefined ? Number(m[4]) : 1,
  };
}

function blendOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const [rl, gl, bl] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

function contrastRatio(
  fgColor: string,
  bgColor: string,
  underlayColor?: string,
): number {
  const fg = parseRgba(fgColor);
  const bgParsed = parseRgba(bgColor);
  const bg =
    bgParsed.alpha < 1 && underlayColor
      ? blendOver(bgParsed.rgb, bgParsed.alpha, parseRgba(underlayColor).rgb)
      : bgParsed.rgb;
  const composited = blendOver(fg.rgb, fg.alpha, bg);
  const l1 = relativeLuminance(composited);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function findBuiltCssPaths(distDir: string): string[] {
  const indexHtmlPath = path.join(distDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `Missing built app at ${indexHtmlPath}. Run "bun run --filter app build" first.`,
    );
  }
  const indexHtml = readFileSync(indexHtmlPath, "utf8");
  const links: string[] = [];
  for (const m of indexHtml.matchAll(
    /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi,
  )) {
    if (m[1]) links.push(m[1]);
  }
  if (links.length === 0) {
    throw new Error(`No stylesheet links found in ${indexHtmlPath}`);
  }
  return links;
}

function buildFixtureHtml(cssLinks: string[]): string {
  const links = cssLinks
    .map((href) => `<link rel="stylesheet" href="${href}" />`)
    .join("\n    ");
  return `<!doctype html>
<html lang="zh-CN" data-theme="sky" data-canvas="pure" data-material="clear">
  <head>
    <meta charset="utf-8" />
    <title>Form Border & Focus Contrast Verification</title>
    ${links}
    <style>
      body {
        margin: 0;
        padding: 24px;
        background: var(--stage-bg);
        color: var(--ink-1);
        font-family: var(--font, system-ui, sans-serif);
      }
      .fixture-grid {
        display: grid;
        grid-template-columns: 260px 1fr;
        gap: 24px;
        max-width: 1100px;
        margin: 0 auto;
      }
      .fixture-card {
        background: var(--card-bg);
        border: 1px solid var(--card-border);
        border-radius: 16px;
        padding: 20px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .fixture-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .fixture-label {
        font-size: 12px;
        font-weight: 600;
        color: var(--ink-2);
      }
    </style>
  </head>
  <body>
    <div class="a-monolith fixture-grid">
      <aside class="fixture-card">
        <div class="fixture-label">Sidebar Search (Monolith)</div>
        <div class="side-search-wrap">
          <div class="side-search" data-test="side-search-monolith">
            <input class="side-search-input" data-test="side-search-monolith-input" placeholder="搜索对话…" />
          </div>
        </div>

        <div class="fixture-label">Settings Search</div>
        <div class="settings-search" data-test="settings-search">
          <input class="settings-search-input" data-test="settings-search-input" placeholder="搜索设置…" />
        </div>

        <div class="fixture-label">Model Popover Search</div>
        <div class="model-popover-search" data-test="model-popover-search">
          <input class="model-popover-input" data-test="model-popover-search-input" placeholder="搜索模型…" />
        </div>

        <div class="fixture-label">Live Panel Model Search</div>
        <div class="live-panel-model-search" data-test="live-panel-model-search">
          <input class="live-panel-model-search-input" data-test="live-panel-model-search-input" placeholder="筛选模型…" />
        </div>

        <div class="fixture-label">Chat Spotlight Bar</div>
        <div class="chat-spotlight-bar" data-test="chat-spotlight-bar">
          <input class="chat-spotlight-input" data-test="chat-spotlight-input" placeholder="快速跳转…" />
        </div>

        <div class="fixture-label">Computer URL Bar</div>
        <div class="computer-urlbar-field" data-test="computer-urlbar-field">
          <input data-test="computer-urlbar-input" placeholder="https://example.com" />
        </div>

        <div class="fixture-label">Bot Starter Prompt Row</div>
        <div class="bot-starter-prompt-row" data-test="bot-starter-prompt-row">
          <input data-test="bot-starter-prompt-input" placeholder="开场白提示词…" />
        </div>
      </aside>

      <main class="page fixture-card" style="padding: 20px;">
        <div class="fixture-label" style="font-size: 16px; color: var(--ink-1);">模型供应商配置（/admin/models）</div>

        <div class="fixture-row">
          <label class="fixture-label">协议 SelectTrigger</label>
          <button
            type="button"
            data-slot="select-trigger"
            data-test="select-trigger"
            class="flex w-full min-w-0 max-w-full items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm whitespace-nowrap outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)]"
          >OpenAI 兼容接口</button>
        </div>

        <div class="fixture-row">
          <label class="fixture-label">Base URL Input</label>
          <input
            type="text"
            data-slot="input"
            data-test="base-url-input"
            value="https://api.openai.com/v1"
            class="h-10 w-full min-w-0 rounded-[14px] border border-input bg-transparent px-3.5 py-1 text-sm outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)] aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20"
          />
        </div>

        <div class="fixture-row">
          <label class="fixture-label">Invalid Input (aria-invalid="true")</label>
          <input
            type="text"
            data-slot="input"
            data-test="invalid-input"
            aria-invalid="true"
            value="not-a-valid-url"
            class="h-10 w-full min-w-0 rounded-[14px] border border-input bg-transparent px-3.5 py-1 text-sm outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)] aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20"
          />
        </div>

        <div class="fixture-row">
          <label class="fixture-label">System Prompt Textarea</label>
          <textarea
            data-slot="textarea"
            data-test="textarea"
            rows="2"
            class="flex min-h-16 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)]"
          >你是一个严谨的工程助手。</textarea>
        </div>

        <div class="fixture-row">
          <label class="fixture-label">InputGroup</label>
          <div
            data-slot="input-group"
            data-test="input-group"
            role="group"
            class="group/input-group relative flex h-9 w-full min-w-0 items-center rounded-lg border border-input outline-none has-[[data-slot=input-group-control]:focus-visible]:border-[var(--focus-line)] has-[[data-slot=input-group-control]:focus-visible]:outline-2 has-[[data-slot=input-group-control]:focus-visible]:outline-solid has-[[data-slot=input-group-control]:focus-visible]:outline-offset-2 has-[[data-slot=input-group-control]:focus-visible]:outline-[var(--focus-line)]"
          >
            <input data-slot="input-group-control" data-test="input-group-control" class="flex-1 bg-transparent px-3 text-sm outline-none" value="sk-live-****" />
          </div>
        </div>

        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px;">
          <div class="fixture-row">
            <label class="fixture-label">Native Page Select</label>
            <select data-test="page-select"><option>gpt-4.1</option></select>
          </div>
          <div class="fixture-row">
            <label class="fixture-label">.jr-control</label>
            <input class="jr-control" data-test="jr-control" style="height: 40px; border-width: 1px; border-style: solid; padding: 0 12px;" value="JSON Render" />
          </div>
          <div class="fixture-row">
            <label class="fixture-label">.jr-select</label>
            <select class="jr-select" data-test="jr-select"><option>Option A</option></select>
          </div>
        </div>
      </main>

      <section class="glass-main fixture-card" style="grid-column: 1 / -1;">
        <div class="fixture-label" style="font-size: 14px; color: var(--ink-1);">对话区行内输入与主输入框（Chat Stage）</div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
          <div class="fixture-row">
            <label class="fixture-label">Inline Local Agent Input</label>
            <input
              data-test="inline-agent-input"
              class="h-8 rounded-lg border border-input bg-[var(--stage-bg)] px-2.5 text-xs text-[var(--ink-1)] outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)]"
              value="继续分析"
            />
          </div>
          <div class="fixture-row">
            <label class="fixture-label">Inline Worker Steering Input</label>
            <input
              data-test="inline-worker-input"
              class="h-8 min-w-[9rem] flex-1 rounded-lg border border-input bg-[var(--stage-bg)] px-2.5 text-xs text-[var(--ink-1)] outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)]"
              value="只看 2026 年的"
            />
          </div>
        </div>

        <div class="fixture-row">
          <label class="fixture-label">Chat Composer (.glass-composer)</label>
          <div class="glass-composer" data-test="glass-composer">
            <textarea data-test="glass-composer-textarea" rows="1" placeholder="输入消息…"></textarea>
          </div>
        </div>
      </section>
    </div>
  </body>
</html>`;
}

async function tabToSelector(page: Page, selector: string): Promise<void> {
  // Blur first, focus an element right before or tab from body until selector is activeElement
  await page.evaluate((sel) => {
    const target = document.querySelector(sel) as HTMLElement | null;
    if (!target) throw new Error(`Missing element: ${sel}`);
    // Insert a temporary focusable anchor immediately before target so a single real Tab lands on target
    const prev = document.getElementById("__tab-anchor");
    prev?.remove();
    const anchor = document.createElement("button");
    anchor.id = "__tab-anchor";
    anchor.type = "button";
    anchor.style.position = "fixed";
    anchor.style.top = "-100px";
    anchor.style.left = "-100px";
    target.parentElement?.insertBefore(anchor, target);
    anchor.focus();
  }, selector);
  await page.keyboard.press("Tab");
  const isFocused = await page.evaluate(
    (sel) => document.activeElement === document.querySelector(sel),
    selector,
  );
  if (!isFocused) {
    throw new Error(`Keyboard Tab did not focus ${selector}`);
  }
}

// Mount real components against the production stylesheet so link and button
// selectors compete in the same DOM as the transcript, including nested labels.
async function checkControlContrast(page: Page) {
  const { outputFiles } = await build({
    entryPoints: [path.join(__dirname, "contrast-controls.tsx")],
    bundle: true,
    write: false,
    jsx: "automatic",
    loader: { ".css": "empty" },
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": '{"PROD":true,"DEV":false,"BASE_URL":"/"}',
      "import.meta.url": "location.href",
    },
  });
  await page.evaluate(() => {
    document.body.innerHTML = '<div id="contrast-controls"></div>';
    document.documentElement.dataset.themeSwitching = "1";
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.getByTestId("transcript-settings-link").waitFor();
  await page.locator(".chat-prose a").waitFor();
  for (const dark of [false, true]) {
    for (const theme of VALID_THEME_IDS) {
      const controls = await page.evaluate(({ theme, dark }) => {
        const root = document.documentElement;
        root.dataset.theme = theme;
        root.classList.toggle("dark", dark);
        const style = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) throw new Error(`Missing control: ${selector}`);
          return getComputedStyle(el);
        };
        const link = '[data-testid="transcript-settings-link"]';
        if (
          style(link).textDecorationLine !== "none" ||
          style(".chat-prose a").textDecorationLine !== "underline" ||
          style(".chat-error-hint").marginTop !== "2px"
        ) {
          throw new Error("Markdown and error actions must keep separate styles");
        }
        return [
          [link, ".btn-t"],
          ['[data-testid="confirm-approve"]', '[data-face="idle"]'],
          ['[data-btn-state="success"]', '[data-for="success"]'],
          ['[data-btn-state="error"]', '[data-for="error"]'],
        ].map(([selector, label]) => ({
          selector,
          fg: style(`${selector} ${label}`).color,
          bg: style(selector).backgroundColor,
        }));
      }, { theme, dark });
      for (const { selector, fg, bg } of controls) {
        const ratio = contrastRatio(fg, bg);
        if (parseRgba(bg).alpha !== 1 || ratio < 4.5) {
          throw new Error(
            `[${theme}/${dark ? "dark" : "light"}] ${selector} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
          );
        }
      }
    }
  }
}

export async function runFormFocusContrastE2E(options?: {
  distDir?: string;
  screenshotDir?: string;
  executablePath?: string;
}): Promise<void> {
  const distDir = options?.distDir ?? DEFAULT_DIST_DIR;
  const cssLinks = findBuiltCssPaths(distDir);
  const html = buildFixtureHtml(cssLinks);

  const server = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === "/" || urlPath === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    const filePath = path.join(distDir, urlPath);
    if (filePath.startsWith(distDir) && existsSync(filePath)) {
      const ext = path.extname(filePath);
      const ct =
        ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".woff2"
            ? "font/woff2"
            : "application/octet-stream";
      res.writeHead(200, { "content-type": ct });
      readFile(filePath)
        .then((buf) => res.end(buf))
        .catch(() => {
          res.writeHead(500);
          res.end();
        });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const executablePath = resolveChromiumExecutable(options?.executablePath);
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1200, height: 920 },
    });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: "networkidle" });

    const borderControls = [
      '[data-test="base-url-input"]',
      '[data-test="textarea"]',
      '[data-test="select-trigger"]',
      '[data-test="input-group"]',
      '[data-test="page-select"]',
      '[data-test="jr-control"]',
      '[data-test="jr-select"]',
      '[data-test="side-search-monolith"]',
      '[data-test="inline-agent-input"]',
      '[data-test="inline-worker-input"]',
    ];

    const themes = VALID_THEME_IDS;
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme-switching", "1");
    });
    for (const dark of [false, true]) {
      for (const theme of themes) {
        await page.evaluate(
          ({ t, isDark }) => {
            document.documentElement.setAttribute("data-theme", t);
            document.documentElement.classList.toggle("dark", isDark);
          },
          { t: theme, isDark: dark },
        );

        const bgColors = await page.evaluate(() => {
          const host = document.querySelector(".a-monolith") ?? document.body;
          const probe = document.createElement("div");
          probe.style.display = "none";
          host.appendChild(probe);
          probe.style.color = "var(--stage-bg)";
          const stageBg = getComputedStyle(probe).color;
          probe.style.color = "var(--card-bg)";
          const cardBg = getComputedStyle(probe).color;
          probe.style.color = "var(--input)";
          const inputToken = getComputedStyle(probe).color;
          probe.remove();
          return { stageBg, cardBg, inputToken };
        });

        for (const sel of borderControls) {
          const borderColor = await page.evaluate((s) => {
            const el = document.querySelector(s);
            if (!el) throw new Error(`Missing ${s}`);
            return getComputedStyle(el).borderTopColor;
          }, sel);

          if (borderColor !== bgColors.inputToken) {
            throw new Error(
              `[${theme}/${dark ? "dark" : "light"}] ${sel} border-color=${borderColor}, expected var(--input)=${bgColors.inputToken}`,
            );
          }

          const ratioStage = contrastRatio(borderColor, bgColors.stageBg);
          const ratioCard = contrastRatio(
            borderColor,
            bgColors.cardBg,
            bgColors.stageBg,
          );
          if (ratioStage < 3.0 || ratioCard < 3.0) {
            throw new Error(
              `[${theme}/${dark ? "dark" : "light"}] ${sel} contrast too low: stage=${ratioStage.toFixed(2)}:1, card=${ratioCard.toFixed(2)}:1`,
            );
          }
        }
      }
    }
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-theme-switching");
    });

    // Verify keyboard focus outline, pointer focus cleanliness, aria-invalid, and reduced-motion
    const focusPairs: Array<{ focusTarget: string; outlineHost: string }> = [
      { focusTarget: '[data-test="base-url-input"]', outlineHost: '[data-test="base-url-input"]' },
      { focusTarget: '[data-test="textarea"]', outlineHost: '[data-test="textarea"]' },
      { focusTarget: '[data-test="select-trigger"]', outlineHost: '[data-test="select-trigger"]' },
      { focusTarget: '[data-test="input-group-control"]', outlineHost: '[data-test="input-group"]' },
      { focusTarget: '[data-test="page-select"]', outlineHost: '[data-test="page-select"]' },
      { focusTarget: '[data-test="jr-control"]', outlineHost: '[data-test="jr-control"]' },
      { focusTarget: '[data-test="jr-select"]', outlineHost: '[data-test="jr-select"]' },
      { focusTarget: '[data-test="side-search-monolith-input"]', outlineHost: '[data-test="side-search-monolith"]' },
      { focusTarget: '[data-test="settings-search-input"]', outlineHost: '[data-test="settings-search"]' },
      { focusTarget: '[data-test="model-popover-search-input"]', outlineHost: '[data-test="model-popover-search"]' },
      { focusTarget: '[data-test="live-panel-model-search-input"]', outlineHost: '[data-test="live-panel-model-search"]' },
      { focusTarget: '[data-test="chat-spotlight-input"]', outlineHost: '[data-test="chat-spotlight-bar"]' },
      { focusTarget: '[data-test="computer-urlbar-input"]', outlineHost: '[data-test="computer-urlbar-field"]' },
      { focusTarget: '[data-test="bot-starter-prompt-input"]', outlineHost: '[data-test="bot-starter-prompt-row"]' },
      { focusTarget: '[data-test="inline-agent-input"]', outlineHost: '[data-test="inline-agent-input"]' },
      { focusTarget: '[data-test="inline-worker-input"]', outlineHost: '[data-test="inline-worker-input"]' },
      { focusTarget: '[data-test="glass-composer-textarea"]', outlineHost: '[data-test="glass-composer"]' },
    ];

    for (const reducedMotion of [false, true]) {
      await page.emulateMedia({
        reducedMotion: reducedMotion ? "reduce" : "no-preference",
      });
      for (const dark of [false, true]) {
        await page.evaluate(async (isDark) => {
          const root = document.documentElement;
          root.dataset.themeSwitching = "1";
          root.dataset.theme = "sky";
          root.classList.toggle("dark", isDark);
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          delete root.dataset.themeSwitching;
        }, dark);

        const expectedFocusColor = await page.evaluate(() => {
          const probe = document.createElement("div");
          probe.style.display = "none";
          probe.style.color = "var(--focus-line)";
          document.body.appendChild(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });

        for (const { focusTarget, outlineHost } of focusPairs) {
          await tabToSelector(page, focusTarget);
          const style = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) throw new Error(`Missing ${sel}`);
            const cs = getComputedStyle(el);
            return {
              outlineStyle: cs.outlineStyle,
              outlineWidth: cs.outlineWidth,
              outlineColor: cs.outlineColor,
            };
          }, outlineHost);

          if (
            style.outlineStyle !== "solid" ||
            style.outlineWidth !== "2px" ||
            style.outlineColor !== expectedFocusColor
          ) {
            throw new Error(
              `[dark=${dark}, reducedMotion=${reducedMotion}] Keyboard focus failed on ${outlineHost}: got ${JSON.stringify(style)}, expected 2px solid ${expectedFocusColor}`,
            );
          }
        }

        // Pointer click check: SelectTrigger (button) matches :focus:not(:focus-visible) -> clean non-ringed appearance
        await page.locator('[data-test="select-trigger"]').click();
        const pointerSelectOutline = await page.evaluate(() => {
          const el = document.querySelector('[data-test="select-trigger"]');
          if (!el) throw new Error("Missing select-trigger");
          return getComputedStyle(el).outlineStyle;
        });
        if (pointerSelectOutline !== "none") {
          throw new Error(
            `[dark=${dark}] Pointer click on SelectTrigger should not show outline, got ${pointerSelectOutline}`,
          );
        }

        // Pointer click check: .glass-composer:focus-within retains floating elevation box-shadow
        await page.locator('[data-test="glass-composer-textarea"]').click();
        const composerPointer = await page.evaluate(() => {
          const el = document.querySelector('[data-test="glass-composer"]');
          if (!el) throw new Error("Missing glass-composer");
          const cs = getComputedStyle(el);
          return { boxShadow: cs.boxShadow };
        });
        if (composerPointer.boxShadow === "none") {
          throw new Error(
            `[dark=${dark}] Pointer click on .glass-composer lost floating elevation box-shadow`,
          );
        }

        // aria-invalid="true" check: destructive border and ring preserved
        const invalidStyle = await page.evaluate(() => {
          const probe = document.createElement("div");
          probe.style.display = "none";
          probe.style.color = "var(--destructive)";
          document.body.appendChild(probe);
          const destructive = getComputedStyle(probe).color;
          probe.remove();
          const el = document.querySelector('[data-test="invalid-input"]');
          if (!el) throw new Error("Missing invalid-input");
          const cs = getComputedStyle(el);
          return {
            borderColor: cs.borderTopColor,
            boxShadow: cs.boxShadow,
            destructive,
          };
        });
        if (
          invalidStyle.borderColor !== invalidStyle.destructive ||
          invalidStyle.boxShadow === "none"
        ) {
          throw new Error(
            `[dark=${dark}] aria-invalid="true" failed: ${JSON.stringify(invalidStyle)}`,
          );
        }

        // Capture light and dark screenshots with Base URL input keyboard-focused
        if (!reducedMotion && options?.screenshotDir) {
          await tabToSelector(page, '[data-test="base-url-input"]');
          await page.evaluate(() => document.getElementById("__tab-anchor")?.remove());
          const file = path.join(
            options.screenshotDir,
            `form-focus-contrast-${dark ? "dark" : "light"}.png`,
          );
          await page.screenshot({ path: file, fullPage: true });
        }
      }
    }

    await checkControlContrast(page);
    await context.close();
  } finally {
    await browser.close();
    server.close();
  }
}

if (import.meta.main) {
  const screenshotDir = process.env.SCREENSHOT_DIR || undefined;
  await runFormFocusContrastE2E({ screenshotDir, distDir: process.argv[2] });
  console.log(
    `OK: form borders, chat, approval and save feedback contrast passed in ${VALID_THEME_IDS.length} themes × light/dark. Keyboard, pointer and reduced-motion checks passed.`,
  );
}
