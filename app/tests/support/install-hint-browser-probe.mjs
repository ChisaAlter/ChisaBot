#!/usr/bin/env node
/**
 * 实机 Chromium 几何与层叠探测驱动（由 install-hint-dismiss.test.tsx 通过 Node 调用）。
 *
 * Bun on Windows 尚不支持 Playwright --remote-debugging-pipe 的额外 stdio 管道（fd 3/4），
 * 直接在 Bun 进程里调用 chromium.launch 会卡死超时；通过独立 Node 子进程驱动 playwright-core，
 * 与 scripts/verify-ui.mjs 保持同一三平台架构，且与 Happy-DOM / 假定时器彻底隔离。
 */
import { chromium } from "playwright-core";
import {
  browserCandidates,
  headlessChromiumArgs,
  resolveBrowserExecutable,
} from "../../../scripts/browser-executable.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function main() {
  const executablePath = resolveBrowserExecutable();
  if (!executablePath) {
    throw new Error(
      `install-hint geometry test needs a local Edge/Chrome/Chromium executable (checked: ${browserCandidates().join(", ")})`,
    );
  }

  const raw = await readStdin();
  const { cases } = JSON.parse(raw);

  let browser;
  let context;
  let page;
  let output;
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: headlessChromiumArgs(),
    });
    context = await browser.newContext();
    page = await context.newPage();

    const results = {};
    for (const item of cases) {
      await page.setViewportSize(item.viewport);
      await page.setContent(item.html, { waitUntil: "load" });
      results[item.name] = await page.evaluate((checkModalHit) => {
        const elementOf = (selector) => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`fixture missing ${selector}`);
          return element;
        };
        const rectOf = (selector) => {
          const rect = elementOf(selector).getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
          };
        };
        const hintEl = elementOf(".install-hint");
        const hintStyle = getComputedStyle(hintEl);
        const hintRect = rectOf(".install-hint");
        const header = document.querySelector("#route-header");
        let modalHit = null;
        if (checkModalHit) {
          const cx = hintRect.left + hintRect.width / 2;
          const cy = hintRect.top + hintRect.height / 2;
          const topEl = document.elementFromPoint(cx, cy);
          modalHit = {
            hitId: topEl?.id ?? null,
            hitInsideHint: Boolean(topEl && hintEl.contains(topEl)),
          };
        }
        return {
          hint: hintRect,
          firstLine: rectOf("#first-line"),
          content: rectOf(".glass-main-content"),
          hintPosition: hintStyle.position,
          hintZIndex: hintStyle.zIndex,
          horizontalOverflow:
            document.documentElement.scrollWidth > window.innerWidth,
          routeHeaderBorderBottomColor: header
            ? getComputedStyle(header).borderBottomColor
            : null,
          modalHit,
        };
      }, Boolean(item.checkModalHit));
    }

    output = `${JSON.stringify({ executablePath, results })}\n`;
  } finally {
    await withTimeout(
      page?.close().catch(() => {}),
      3_000,
    );
    await withTimeout(
      context?.close().catch(() => {}),
      3_000,
    );
    await withTimeout(
      browser?.close().catch(() => {}),
      5_000,
    );
  }

  process.stdout.write(output, () => {
    process.exit(0);
  });
}

await main();
