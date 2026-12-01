#!/usr/bin/env node
// CB-149 离线实机回归：一对一助手/用户气泡可见、输入框与「回到底部」不压末尾消息、
// 「显示更早的消息」不被滚动自动翻页顶走，普通点击即可加载上一页。
// 用法：node tests/chat-layout/cb149.mjs [--dist app/dist] [--out /tmp/cb149-layout]

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/verify-ui.mjs";

const { values: opts } = parseArgs({
  options: {
    dist: { type: "string", default: "app/dist" },
    out: { type: "string", default: "/tmp/cb149-layout" },
    chrome: { type: "string" },
  },
});
const DIST = path.resolve(opts.dist);
const OUT = path.resolve(opts.out);
if (!fs.existsSync(path.join(DIST, "index.html"))) {
  throw new Error(`未找到构建产物 ${DIST}，请先构建 app/dist`);
}
const CHROME =
  opts.chrome || process.env.CHROME_PATH || resolveBrowserExecutable();
if (!CHROME) throw new Error("未找到本机 Edge/Chrome/Chromium");
fs.mkdirSync(OUT, { recursive: true });

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};
const root = process.cwd();
const fixture = JSON.parse(
  fs.readFileSync(path.join(root, "perf/fixtures/api.json"), "utf8"),
);
const messages = [];
for (let i = 0; i < 360; i += 1) {
  messages.push({
    id: `cb149-m${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content:
      i % 2 === 0
        ? `合成用户问题 ${i}：请继续总结第 ${i} 项。`
        : `## 合成助手回答 ${i}\n\n第一段结论 ${i}，用于检查一对一助手气泡在天空背景上的可读性。\n\n- 要点 ${i}A\n- 要点 ${i}B`,
  });
}

function startServer() {
  const state = { beforeRequests: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.local");
    const pathname = decodeURIComponent(url.pathname);
    const json = (code, value) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (pathname.startsWith("/api") || pathname.startsWith("/auth")) {
      if (pathname.startsWith("/auth")) return json(200, {});
      if (pathname === "/api/me") {
        return json(200, {
          user: {
            id: "u-fixture",
            email: "fixture@example.com",
            name: "Fixture",
            image: null,
            role: "admin",
            profileNeedsSetup: false,
            onboarding: null,
          },
        });
      }
      if (pathname === "/api/conversations/info") {
        return json(200, {
          version: "fixture",
          agents: {
            a1: { name: "a1", description: "", className: "HttpAgent" },
          },
          audioFileTranscriptionEnabled: false,
        });
      }
      if (/^\/api\/bot-threads\/[^/]+\/sync$/.test(pathname)) {
        return json(200, {
          thread: {
            threadId: "tc1",
            seq: "seq-1",
            running: false,
            revision: "rev-1",
            workers: 0,
            inbox: 0,
          },
        });
      }
      if (pathname === "/api/conversations/threads/tc1/messages") {
        const before = url.searchParams.get("before");
        if (before) {
          state.beforeRequests += 1;
          const end = Number(before.slice(1));
          const start = Math.max(0, end - 120);
          return json(200, {
            messages: messages.slice(start, end),
            total: messages.length,
            hasMore: start > 0,
            ...(start > 0 ? { olderCursor: `c${start}` } : {}),
          });
        }
        return json(200, {
          messages: messages.slice(-120),
          total: messages.length,
          partial: true,
          olderCursor: "c240",
        });
      }
      if ((req.method ?? "GET") !== "GET") return json(200, {});
      for (const [pattern, value] of Object.entries(fixture)) {
        if (new RegExp(pattern).test(pathname)) return json(200, value);
      }
      return json(404, { error: "fixture-miss" });
    }
    let file = path.join(DIST, pathname);
    if (
      !file.startsWith(DIST) ||
      !fs.existsSync(file) ||
      fs.statSync(file).isDirectory()
    ) {
      file = path.join(DIST, "index.html");
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
    });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        state,
        base: `http://127.0.0.1:${server.address().port}`,
      });
    });
  });
}

const px = (value) => Number.parseFloat(value) || 0;
const alphaOf = (color) => {
  const match = color.match(/rgba?\([^)]*?(\/\s*([\d.]+)|,\s*([\d.]+)\s*\))/);
  return match ? Number(match[2] ?? match[3]) : 1;
};

async function measurePage(page) {
  return page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: r.x,
        y: r.y,
        w: r.width,
        h: r.height,
        bottom: r.bottom,
        top: r.top,
      };
    };
    const transcript = document.querySelector(
      '[data-testid="chat-transcript"]',
    );
    const viewport = document.querySelector(
      '[data-slot="message-scroller-viewport"]',
    );
    const composerBox = document.querySelector(".chat-composer-box");
    const composer = document.querySelector(".glass-composer");
    const pill = document.querySelector(".chat-bottom-pill");
    const assistant = [
      ...document.querySelectorAll(
        '[data-testid="chat-transcript"] [data-align="start"] .chat-doc-flow > [data-slot="bubble-content"]',
      ),
    ].at(-1);
    const user = [
      ...document.querySelectorAll(
        '[data-testid="chat-transcript"] [data-align="end"] [data-slot="bubble-content"]',
      ),
    ].at(-1);
    const styleOf = (el) => {
      if (!el) return null;
      const s = getComputedStyle(el);
      return {
        surface: el.getAttribute("data-surface"),
        bg: s.backgroundColor,
        bi: s.backgroundImage,
        borderWidth: s.borderTopWidth,
        radius: s.borderTopLeftRadius,
        padding: s.padding,
        boxShadow: s.boxShadow,
        rect: rect(el),
      };
    };
    const rows = [
      ...document.querySelectorAll(
        '[data-testid="chat-transcript"] [data-message-id]',
      ),
    ];
    const last = rows.at(-1);
    return {
      scroll: {
        top: viewport?.scrollTop ?? 0,
        height: viewport?.scrollHeight ?? 0,
        client: viewport?.clientHeight ?? 0,
        pinned: viewport?.getAttribute("data-cb-pinned"),
        paddingBottom: transcript
          ? getComputedStyle(transcript).paddingBottom
          : "0px",
      },
      pane: rect(composerBox?.offsetParent),
      composerInset: (() => {
        const pane = composerBox?.offsetParent;
        if (!composerBox || !pane) return 0;
        let top = pane.getBoundingClientRect().bottom;
        for (const child of Array.from(composerBox.children)) {
          if (child.dataset.dockHandles !== undefined) continue;
          if (child.classList.contains("composer-frame")) {
            for (const inner of Array.from(child.children)) {
              top = Math.min(top, inner.getBoundingClientRect().top);
            }
          } else {
            top = Math.min(top, child.getBoundingClientRect().top);
          }
        }
        return Math.max(
          0,
          Math.round(pane.getBoundingClientRect().bottom - top),
        );
      })(),
      composerBox: rect(composerBox),
      composer: rect(composer),
      pill: {
        ...rect(pill),
        offsetHeight: pill?.offsetHeight ?? 0,
        active: pill?.getAttribute("data-active"),
      },
      last: rect(last),
      assistant: styleOf(assistant),
      user: styleOf(user),
    };
  });
}

function assertBubble(tag, measured, failures) {
  for (const role of ["assistant", "user"]) {
    const bubble = measured[role];
    if (!bubble) {
      failures.push(`${tag}: 没找到${role}气泡`);
      continue;
    }
    if (bubble.surface !== "bubble") {
      failures.push(`${tag}: ${role}气泡 data-surface=${bubble.surface}`);
    }
    const visibleFill = bubble.bi !== "none" || alphaOf(bubble.bg) >= 0.35;
    if (!visibleFill) failures.push(`${tag}: ${role}气泡背景仍接近透明`);
    if (px(bubble.radius) < 8 || px(bubble.padding) < 8) {
      failures.push(
        `${tag}: ${role}气泡缺圆角/内边距 radius=${bubble.radius} padding=${bubble.padding}`,
      );
    }
  }
}

function assertComposer(tag, measured, failures) {
  const padding = px(measured.scroll.paddingBottom);
  const inset = measured.composerInset;
  const pillH = measured.pill.offsetHeight;
  const expected = 24 + inset + pillH;
  if (Math.abs(padding - expected) > 3) {
    failures.push(
      `${tag}: 底部留白 ${padding}px，期望约 ${expected}px（输入框 ${inset}px + 回到底部 ${pillH}px）`,
    );
  }
  if (
    !measured.last ||
    !measured.composer ||
    measured.last.bottom > measured.composer.top
  ) {
    failures.push(
      `${tag}: 末尾消息与输入框相交 lastBottom=${measured.last?.bottom} composerTop=${measured.composer?.top}`,
    );
  }
  if (
    !measured.last ||
    !measured.pill ||
    measured.last.bottom > measured.pill.top - 2
  ) {
    failures.push(
      `${tag}: 末尾消息进入回到底部按钮预留车道 lastBottom=${measured.last?.bottom} pillTop=${measured.pill?.top}`,
    );
  }
}

const failures = [];
const browser = await chromium.launch({
  headless: true,
  executablePath: CHROME,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
for (const testCase of [
  { tag: "1280-light", width: 1280, height: 800, theme: "light" },
  { tag: "420-light", width: 420, height: 860, theme: "light" },
  { tag: "1280-dark", width: 1280, height: 800, theme: "dark" },
]) {
  const srv = await startServer();
  const context = await browser.newContext({
    viewport: { width: testCase.width, height: testCase.height },
    locale: "zh-CN",
    isMobile: testCase.width < 500,
    hasTouch: testCase.width < 500,
  });
  await context.addInitScript((theme) => {
    try {
      localStorage.setItem("chisabot-theme", theme);
    } catch {}
  }, testCase.theme);
  const page = await context.newPage();
  try {
    await page.goto(`${srv.base}/channel/c1`, {
      waitUntil: "load",
      timeout: 60_000,
    });
    await page.waitForSelector(".chat-doc-flow [data-slot='bubble-content']", {
      timeout: 30_000,
    });
    await page.waitForFunction(
      () =>
        !document
          .querySelector('[data-testid="chat-transcript"]')
          ?.hasAttribute("data-tail-first-pending"),
      null,
      { timeout: 15_000 },
    );
    await page.waitForTimeout(500);
    const settled = await measurePage(page);
    assertBubble(testCase.tag, settled, failures);
    assertComposer(testCase.tag, settled, failures);
    await page.screenshot({
      path: path.join(OUT, `${testCase.tag}-bottom.png`),
    });

    if (testCase.tag === "1280-light") {
      const beforeAtTop = srv.state.beforeRequests;
      const box = await page.locator(".chat-history-more").boundingBox();
      if (!box) failures.push("1280-light: 上滚前找不到显示更早的消息按钮");
      await page.mouse.move(Math.min(testCase.width - 20, 600), 400);
      for (let i = 0; i < 32; i += 1) {
        await page.mouse.wheel(0, -900);
        await page.waitForTimeout(25);
      }
      await page.waitForTimeout(500);
      if (srv.state.beforeRequests !== beforeAtTop) {
        failures.push(
          "1280-light: 仅滚到顶部就自动请求了服务器历史，按钮会被前插内容顶走",
        );
      }
      const hit = await page.evaluate(() => {
        const button = document.querySelector(".chat-history-more");
        if (!button) return { missing: true };
        const r = button.getBoundingClientRect();
        const el = document.elementFromPoint(
          r.x + r.width / 2,
          r.y + r.height / 2,
        );
        return {
          missing: false,
          x: r.x,
          y: r.y,
          hitIsButton: el === button,
          hit: el
            ? {
                tag: el.tagName,
                role: el.getAttribute("role"),
                cls: String(el.className).slice(0, 80),
              }
            : null,
        };
      });
      if (hit.missing) failures.push("1280-light: 滚到顶部后按钮消失");
      else if (!hit.hitIsButton)
        failures.push(
          `1280-light: 按钮中心命中 ${JSON.stringify(hit.hit)} 而不是按钮`,
        );
      await page.locator(".chat-history-more").click({ timeout: 5000 });
      await page.waitForTimeout(1600);
      if (srv.state.beforeRequests !== beforeAtTop + 1) {
        failures.push(
          `1280-light: 普通点击后服务器翻页次数 ${srv.state.beforeRequests}，期望 ${beforeAtTop + 1}`,
        );
      }
      await page.screenshot({
        path: path.join(OUT, "1280-light-history-top.png"),
      });
    }
    console.log(`PASS ${testCase.tag}`);
  } catch (error) {
    failures.push(`${testCase.tag}: ${String(error).slice(0, 500)}`);
  } finally {
    await context.close().catch(() => {});
    srv.server.close();
  }
}
await browser.close();
if (failures.length > 0) {
  console.error(`FAIL cb149-layout: ${JSON.stringify(failures, null, 2)}`);
  process.exit(1);
}
console.log(`PASS cb149-layout screenshots=${OUT}`);
