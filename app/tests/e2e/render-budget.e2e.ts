import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Page } from "playwright-core";

export type RenderBudgetOptions = {
  /** `app/dist` 生产构建目录绝对路径。 */
  distDir?: string;
  /** 可选：保存 5 张实机视觉验收截图的目标目录。 */
  screenshotDir?: string;
  /** 可选：显式指定 Chromium/Chrome/Edge 可执行文件路径。 */
  executablePath?: string;
};

export type RenderBudgetMetrics = {
  executablePath: string;
  scenarioA: {
    hasVasoSvgDefs: boolean;
    rootCanvas: string | null;
    visibleBackdropFilterCount: number;
    nestedBackdropFilterCount: number;
    blurredElements: Array<{ tag: string; className: string; backdropFilter: string }>;
  };
  scenarioB: {
    virtualRowsAttr: number;
    mountedVirtualCells: number;
  };
  scenarioC: {
    collapseStageResizeCount: number;
    collapseLongTasks: number[];
    expandStageResizeCount: number;
    expandLongTasks: number[];
  };
  scenarioD: {
    islandBackdropFilter: string;
    islandFilter: string;
    islandTransitionProperty: string;
    islandTransitionDuration: string;
    islandToggleLongTasks: number[];
    spotlightToggleLongTasks: number[];
    enterSettingsLongTasks: number[];
    enterSettingsLayoutMs: number;
    returnChatLongTasks: number[];
    returnChatLayoutMs: number;
    routeSwitchMaxLongTaskMs: number;
    routeSwitchMaxLayoutMs: number;
  };
  screenshots: string[];
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
};

const NOW_ISO = "2026-12-11T07:00:00.000Z";

function buildMockMessages(count: number) {
  const list: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    const isTail = i >= count - 4;
    let content: string;
    if (isTail && !isUser) {
      content =
        i === count - 1
          ? "已完成全站渲染管线与布局系统统一验证：\n\n1. 默认画布已切为净色（`pure`），零 SVG 折射滤镜与整屏模糊泄漏；\n2. 200 条长对话启用虚拟列表，DOM 节点受控在视口缓冲窗口内；\n3. 顶栏折叠钮跨工作区与设置页锁定同一位置，切换零回流。"
          : `第 ${i + 1} 条助手分析结果：已核对主壳体合成层与虚拟滚动参数，帧率稳定。`;
    } else if (isTail && isUser) {
      content =
        i === count - 2
          ? "请帮我汇总本次 ChisaBot 界面统一与性能治理的核心验收结果。"
          : `继续核查第 ${i + 1} 项长对话渲染性能与交互延迟指标。`;
    } else {
      content = isUser
        ? `长会话压测提问 #${i + 1}：核查虚拟列表滚动与锚点定位。`
        : `长会话压测回复 #${i + 1}：当前视口按需挂载消息单元，其余历史保持卸载态。`;
    }
    list.push({
      id: `perf-msg-${i}`,
      role: isUser ? "user" : "assistant",
      content,
    });
  }
  return list;
}

const MOCK_AGENTS = [
  {
    id: "bot-main",
    name: "千纱助手",
    title: "默认主助手",
    roleDescription: "负责日常协作、任务编排与工作区总控。",
    avatarSeed: "chisa-main",
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: true,
    hasCallbackToken: false,
    hidden: false,
    pinned: true,
    pinnedAt: NOW_ISO,
    systemOwned: false,
    canManage: true,
    canDelete: false,
    mine: true,
  },
  {
    id: "bot-coder",
    name: "架构研发助手",
    title: "工程与性能审计",
    roleDescription: "专注前端渲染性能、TypeScript 架构与自动化测试。",
    avatarSeed: "chisa-coder",
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: true,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    canDelete: true,
    mine: true,
  },
  {
    id: "bot-ops",
    name: "日程与巡检助手",
    title: "自动化值守",
    roleDescription: "汇总每日晨报、审批待办与定时巡检状态。",
    avatarSeed: "chisa-ops",
    visibility: "public",
    endpoint: null,
    builtIn: true,
    hasAuth: true,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    canDelete: true,
    mine: true,
  },
];

const MOCK_CHANNELS = [
  {
    id: "ch-long",
    name: "200 条长对话性能回归",
    summary: "界面统一与性能治理总览",
    agentIds: ["bot-main"],
    threadId: "thread-perf-200",
    active: true,
    lastMessageAt: NOW_ISO,
    lastMessage: "已完成全站渲染管线与布局系统统一验证",
    lastMessageAgentId: "bot-main",
    createdAt: NOW_ISO,
    pinned: true,
    lastReadAt: NOW_ISO,
  },
  {
    id: "ch-arch",
    name: "设计系统原语对齐",
    summary: "6 类唯一原语与抽屉统一",
    agentIds: ["bot-coder"],
    threadId: "thread-arch-2",
    active: true,
    lastMessageAt: "2026-12-11T06:30:00.000Z",
    lastMessage: "GlassTabs 与 PageShell 基线已统一",
    lastMessageAgentId: "bot-coder",
    createdAt: "2026-12-11T06:00:00.000Z",
    pinned: false,
    lastReadAt: "2026-12-11T06:30:00.000Z",
  },
];

const MOCK_MESSAGES_200 = buildMockMessages(200);

const MOCK_TASKS = [
  {
    id: "task-perf-1",
    title: "渲染预算与 200 条虚拟列表回归",
    summary: "校验默认纯 CSS 磨砂、零嵌套模糊与左栏折叠零抖动",
    status: "running",
    priority: "high",
    agentId: "bot-coder",
    channelId: "ch-long",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
  {
    id: "task-perf-2",
    title: "每日工作区巡检摘要",
    summary: "整理今日审批待办与连接器健康状态",
    status: "completed",
    priority: "normal",
    agentId: "bot-ops",
    channelId: "ch-arch",
    createdAt: "2026-12-11T05:00:00.000Z",
    updatedAt: "2026-12-11T05:30:00.000Z",
  },
];

function discoverPlaywrightCacheBinaries(): string[] {
  const roots: string[] = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, "ms-playwright"));
  } else if (process.platform === "darwin") {
    roots.push(path.join(os.homedir(), "Library", "Caches", "ms-playwright"));
  } else {
    roots.push(path.join(os.homedir(), ".cache", "ms-playwright"));
  }

  const found: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let dirs: string[];
    try {
      dirs = readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const dir of dirs) {
      if (dir.startsWith("chromium_headless_shell-")) {
        const sub =
          process.platform === "win32"
            ? path.join(root, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe")
            : process.platform === "darwin"
              ? path.join(root, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell")
              : path.join(root, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
        if (existsSync(sub)) found.push(sub);
      }
    }
    for (const dir of dirs) {
      if (dir.startsWith("chromium-")) {
        const sub =
          process.platform === "win32"
            ? path.join(root, dir, "chrome-win64", "chrome.exe")
            : process.platform === "darwin"
              ? path.join(root, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium")
              : path.join(root, dir, "chrome-linux", "chrome");
        if (existsSync(sub)) found.push(sub);
      }
    }
  }
  return found;
}

export function resolveChromiumExecutable(explicit?: string, preferHeadlessShell = false): string {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    candidates.push(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH);
  }
  const cached = discoverPlaywrightCacheBinaries();
  try {
    const pwPath = chromium.executablePath();
    if (pwPath) {
      const revision = pwPath.match(/[/\\]chromium-(\d+)[/\\]/)?.[1];
      if (preferHeadlessShell && revision) {
        const shell = cached.find((file) =>
          file.includes(`${path.sep}chromium_headless_shell-${revision}${path.sep}`),
        );
        if (shell) candidates.push(shell);
      }
      candidates.push(pwPath);
    }
  } catch {
    // 忽略未安装内置二进制的情况，继续探测缓存与系统浏览器
  }
  candidates.push(...cached);

  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles ?? "C:\\Program Files";
    const pfx86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA ?? "";
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData
        ? [path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")]
        : []),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
    );
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "未找到可用的 Chromium/Chrome/Edge 可执行文件。请设置 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 或执行 `bunx playwright-core install chromium`。",
  );
}

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function handleMockApi(urlPath: string, res: ServerResponse): boolean {
  if (!urlPath.startsWith("/api/")) return false;

  if (urlPath === "/api/me") {
    sendJson(res, {
      user: {
        id: "u-perf",
        email: "perf@chisabot.local",
        name: "性能验收员",
        role: "admin",
        onboarding: { completedAt: "2026-01-01T00:00:00.000Z" },
      },
    });
    return true;
  }
  if (urlPath === "/api/capabilities") {
    sendJson(res, { authProviders: [], localDesktop: false });
    return true;
  }
  if (urlPath === "/api/version") {
    sendJson(res, { version: "0.1.219", commit: "render-budget" });
    return true;
  }
  if (urlPath === "/api/agents") {
    sendJson(res, { agents: MOCK_AGENTS });
    return true;
  }
  const agentMatch = /^\/api\/agents\/([^/]+)$/.exec(urlPath);
  if (agentMatch) {
    const found =
      MOCK_AGENTS.find((a) => a.id === decodeURIComponent(agentMatch[1] ?? "")) ??
      MOCK_AGENTS[0];
    sendJson(res, { agent: found });
    return true;
  }
  if (/^\/api\/agents\/[^/]+\/handoff$/.test(urlPath)) {
    sendJson(res, { handoff: { targets: [], grantable: true } });
    return true;
  }
  if (urlPath === "/api/channels") {
    sendJson(res, { channels: MOCK_CHANNELS, nextCursor: null });
    return true;
  }
  const channelMatch = /^\/api\/channels\/([^/]+)$/.exec(urlPath);
  if (channelMatch) {
    const found =
      MOCK_CHANNELS.find(
        (c) => c.id === decodeURIComponent(channelMatch[1] ?? ""),
      ) ?? MOCK_CHANNELS[0];
    sendJson(res, { channel: found });
    return true;
  }
  if (/^\/api\/conversations\/[^/]+\/operations$/.test(urlPath)) {
    sendJson(res, { operations: [] });
    return true;
  }
  if (/^\/api\/conversations\/threads\/[^/]+\/messages$/.test(urlPath)) {
    const isLong = urlPath.includes("thread-perf-200");
    sendJson(res, {
      messages: isLong ? MOCK_MESSAGES_200 : MOCK_MESSAGES_200.slice(-6),
      version: "v-perf-1",
      cursor: "c-perf-1",
      partial: false,
      total: isLong ? MOCK_MESSAGES_200.length : 6,
    });
    return true;
  }
  if (urlPath === "/api/bots/attention") {
    sendJson(res, { bots: [] });
    return true;
  }
  if (urlPath === "/api/settings/preferences") {
    sendJson(res, {
      preferences: {
        mainBotId: "bot-main",
        compactMessages: false,
      },
    });
    return true;
  }
  if (urlPath.startsWith("/api/tasks") || urlPath.startsWith("/api/task-center")) {
    sendJson(res, {
      running: true,
      concurrency: 2,
      counts: {
        inbox: 0,
        queued: 0,
        planning: 0,
        running: 1,
        waiting_dependencies: 0,
        waiting_approval: 0,
        paused: 0,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
      },
      decisionCounts: { pending: 0, resolved: 0 },
      tasks: MOCK_TASKS,
      items: MOCK_TASKS,
      outbox: [],
      sources: [],
      nextCursor: null,
      total: MOCK_TASKS.length,
    });
    return true;
  }
  if (urlPath.startsWith("/api/approvals")) {
    sendJson(res, { approvals: [], pending: [], items: [], count: 0 });
    return true;
  }
  if (urlPath.startsWith("/api/schedules")) {
    sendJson(res, { schedules: [], items: [] });
    return true;
  }
  if (urlPath.startsWith("/api/workflows")) {
    sendJson(res, { workflows: [], runs: [], items: [] });
    return true;
  }
  if (urlPath.startsWith("/api/models") || urlPath.startsWith("/api/admin/models")) {
    sendJson(res, {
      models: [{ id: "default-model", name: "Chisa Default", provider: "built-in" }],
      configured: true,
      defaultModel: "default-model",
    });
    return true;
  }
  if (urlPath.startsWith("/api/quota")) {
    sendJson(res, { quota: null, bypassed: true });
    return true;
  }
  if (urlPath.startsWith("/api/devices") || urlPath.startsWith("/api/computers")) {
    sendJson(res, { devices: [], computers: [], items: [] });
    return true;
  }
  if (urlPath.startsWith("/api/plugins") || urlPath.startsWith("/api/skills")) {
    sendJson(res, { plugins: [], skills: [], items: [] });
    return true;
  }
  if (urlPath.startsWith("/api/updates")) {
    sendJson(res, { updates: [], items: [], unreadCount: 0 });
    return true;
  }
  // 兜底：其余非关键后台轮询返回空 200 JSON，避免控制台噪声或重试风暴
  sendJson(res, { ok: true, items: [] });
  return true;
}

function startStaticMockServer(distDir: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const indexHtmlPath = path.join(distDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `未找到构建产物 ${indexHtmlPath}，请先运行 \`bun run --filter app build\`。`,
    );
  }
  const indexHtml = readFileSync(indexHtmlPath);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (handleMockApi(pathname, res)) return;

    // 防止路径穿越，严格限定在 distDir 内
    const safeRel = pathname.replace(/^\/+/, "");
    const candidate = path.resolve(distDir, safeRel);
    const normalizedRoot = path.resolve(distDir);
    if (
      safeRel &&
      candidate.startsWith(normalizedRoot + path.sep) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      const ext = path.extname(candidate).toLowerCase();
      res.writeHead(200, {
        "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        "cache-control": "no-cache",
      });
      res.end(readFileSync(candidate));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(indexHtml);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function startLongTaskRecording(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as {
      __perfLongTasks?: number[];
      __perfLongTaskObserver?: PerformanceObserver;
    };
    w.__perfLongTaskObserver?.disconnect();
    w.__perfLongTasks = [];
    if (typeof PerformanceObserver === "function") {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) {
              w.__perfLongTasks?.push(Math.round(entry.duration));
            }
          }
        });
        obs.observe({ entryTypes: ["longtask"] });
        w.__perfLongTaskObserver = obs;
      } catch {
        // 某些精简环境不支持 longtask
      }
    }
  });
}

async function stopLongTaskRecording(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __perfLongTasks?: number[];
      __perfLongTaskObserver?: PerformanceObserver;
    };
    w.__perfLongTaskObserver?.disconnect();
    w.__perfLongTaskObserver = undefined;
    return [...(w.__perfLongTasks ?? [])];
  });
}

async function settleFrames(page: Page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let left = n;
        const step = () => {
          if (--left <= 0) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    count,
  );
}

export async function runRenderBudgetSuite(
  options: RenderBudgetOptions = {},
): Promise<RenderBudgetMetrics> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(currentDir, "..", "..", "..");
  const distDir = options.distDir ?? path.join(repoRoot, "app", "dist");
  const executablePath = resolveChromiumExecutable(options.executablePath, true);
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "chisabot-render-budget-"));
  const screenshots: string[] = [];

  if (options.screenshotDir) {
    mkdirSync(options.screenshotDir, { recursive: true });
  }

  const server = await startStaticMockServer(distDir);
  let browser: Browser | null = null;

  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      timeout: 30_000,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu-sandbox",
      ],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 阻止 WebSocket / SSE 外部重连干扰测试稳定性
    await page.route("**/api/events**", (route) => route.abort());
    await page.route("**/ws**", (route) => route.abort());

    // ── 进入 200 条长会话主工作区 ──
    await page.goto(`${server.baseUrl}/channel/ch-long`, {
      waitUntil: "domcontentloaded",
    });
    try {
      await page.waitForSelector('[data-testid="virtual-transcript"]', {
        timeout: 15_000,
      });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        url: location.href,
        text: document.body?.textContent?.slice(0, 400) ?? "",
        hasChat: !!document.querySelector('[data-testid="chat-transcript"]'),
        hasVirtual: !!document.querySelector('[data-testid="virtual-transcript"]'),
      }));
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}\ndiag=${JSON.stringify(diag)}\npageErrors=${JSON.stringify(pageErrors)}`,
      );
    }
    await page.waitForSelector(
      '[data-testid="virtual-transcript"]:not(:has([data-virtual-fallback])) [data-virtual-cell]',
      { timeout: 15_000 },
    );
    await page.waitForFunction(() => {
      const scripts = performance.getEntriesByType("resource").filter(
        (entry) => new URL(entry.name).pathname.endsWith(".js"),
      );
      return scripts.length > 0 && scripts.every(
        (entry) => performance.now() - entry.startTime - entry.duration > 500,
      );
    }, undefined, { timeout: 15_000 });
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestIdleCallback(() => resolve());
    }));
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await settleFrames(page, 4);

    // ── 场景 A：默认 GPU 合成预算 ──
    const scenarioA = await page.evaluate(() => {
      const hasVasoSvgDefs = document.querySelector(".vaso-svg-defs") !== null;
      const rootCanvas = document.documentElement.getAttribute("data-canvas");

      const blurred: Array<{
        el: HTMLElement;
        tag: string;
        className: string;
        backdropFilter: string;
      }> = [];
      const all = document.querySelectorAll<HTMLElement>("*");
      for (const el of all) {
        const style = getComputedStyle(el);
        const bf = style.backdropFilter;
        if (!bf || bf === "none") continue;
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (Number.parseFloat(style.opacity || "1") <= 0.01) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        blurred.push({
          el,
          tag: el.tagName.toLowerCase(),
          className:
            typeof el.className === "string" ? el.className.slice(0, 80) : "",
          backdropFilter: bf,
        });
      }

      const blurredSet = new Set(blurred.map((b) => b.el));
      let nestedCount = 0;
      for (const item of blurred) {
        let parent = item.el.parentElement;
        while (parent) {
          if (blurredSet.has(parent)) {
            nestedCount += 1;
            break;
          }
          parent = parent.parentElement;
        }
      }

      return {
        hasVasoSvgDefs,
        rootCanvas,
        visibleBackdropFilterCount: blurred.length,
        nestedBackdropFilterCount: nestedCount,
        blurredElements: blurred.map(({ tag, className, backdropFilter }) => ({
          tag,
          className,
          backdropFilter,
        })),
      };
    });

    // ── 场景 B：200 条长会话虚拟列表预算 ──
    const scenarioB = await page.evaluate(() => {
      const host = document.querySelector<HTMLElement>(
        '[data-testid="virtual-transcript"]',
      );
      const virtualRowsAttr = Number(
        host?.getAttribute("data-virtual-rows") ?? "0",
      );
      const mountedVirtualCells = host
        ? host.querySelectorAll("[data-virtual-cell]").length
        : 0;
      return { virtualRowsAttr, mountedVirtualCells };
    });

    // ── 场景 C：左栏折叠布局重排预算（展开 ↔ 58px 微轨） ──
    const measureSidebarToggle = async () => {
      const toggleBtn = page
        .locator(
          '.glass-roster-toggle:visible, button[aria-label="展开机器人列表"]:visible',
        )
        .first();
      await toggleBtn.hover({ timeout: 5_000 });
      await settleFrames(page, 2);
      await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>(".a-stage");
        const w = window as unknown as {
          __stageResizeCount?: number;
          __stageResizeObserver?: ResizeObserver;
        };
        w.__stageResizeObserver?.disconnect();
        w.__stageResizeCount = 0;
        if (stage && typeof ResizeObserver === "function") {
          let initial = true;
          const ro = new ResizeObserver(() => {
            if (initial) {
              initial = false;
              return;
            }
            w.__stageResizeCount = (w.__stageResizeCount ?? 0) + 1;
          });
          ro.observe(stage);
          w.__stageResizeObserver = ro;
        }
      });
      await settleFrames(page, 2);
      await page.evaluate(() => {
        performance.mark("sidebar-start");
        document.addEventListener("click", () => performance.mark("sidebar-click"), {
          once: true,
          capture: true,
        });
      });
      await startLongTaskRecording(page);
      await toggleBtn.click();
      await page.waitForTimeout(400);

      const longTasks = await stopLongTaskRecording(page);
      if (longTasks.length) {
        const timings = await page.evaluate(() => {
          const start = performance.getEntriesByName("sidebar-start").at(-1)?.startTime ?? 0;
          const click = performance.getEntriesByName("sidebar-click").at(-1)?.startTime;
          const frames = performance.getEntriesByType("long-animation-frame")
            .filter((frame) => frame.startTime >= start)
            .map((frame) => frame.toJSON());
          return { start, click, frames };
        });
        console.warn("Sidebar interaction timing (ms)", JSON.stringify(timings));
      }
      const resizeCount = await page.evaluate(() => {
        const w = window as unknown as {
          __stageResizeCount?: number;
          __stageResizeObserver?: ResizeObserver;
        };
        w.__stageResizeObserver?.disconnect();
        w.__stageResizeObserver = undefined;
        return w.__stageResizeCount ?? 0;
      });
      return { resizeCount, longTasks };
    };

    const collapseRes = await measureSidebarToggle();
    const expandRes = await measureSidebarToggle();
    const scenarioC = {
      collapseStageResizeCount: collapseRes.resizeCount,
      collapseLongTasks: collapseRes.longTasks,
      expandStageResizeCount: expandRes.resizeCount,
      expandLongTasks: expandRes.longTasks,
    };

    // ── 场景 D：切页、灵动岛展开与随手问预算 ──
    const islandStyles = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>(".dyn-shell");
      if (!shell) {
        return {
          islandBackdropFilter: "missing",
          islandFilter: "missing",
          islandTransitionProperty: "missing",
          islandTransitionDuration: "missing",
        };
      }
      const s = getComputedStyle(shell);
      return {
        islandBackdropFilter: s.backdropFilter,
        islandFilter: s.filter,
        islandTransitionProperty: s.transitionProperty,
        islandTransitionDuration: s.transitionDuration,
      };
    });

    const spaNavigate = async (to: string) => {
      await page.evaluate((target) => {
        window.history.pushState({}, "", target);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, to);
    };

    // 在同一 SPA 会话内预热懒加载设置页与任务中心 chunk 并采样截图（避免整页 reload 丢弃模块缓存）
    await spaNavigate("/settings");
    try {
      await page.waitForSelector('[data-slot="page-shell"]', {
        timeout: 10_000,
      });
      await page.waitForSelector('[data-testid="optics-tuning-toggle"]', {
        timeout: 10_000,
      });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        url: location.href,
        text: document.body?.textContent?.slice(0, 400) ?? "",
      }));
      throw new Error(
        `settings warmup timeout: ${err instanceof Error ? err.message : String(err)} diag=${JSON.stringify(diag)}`,
      );
    }
    await settleFrames(page, 4);
    if (options.screenshotDir) {
      const p3 = path.join(options.screenshotDir, "03-desktop-settings.png");
      await page.screenshot({ path: p3, fullPage: false });
      screenshots.push(p3);
    }

    // 截图 02：任务中心统一 PageShell + GlassTabs
    await spaNavigate("/tasks");
    try {
      await page.waitForSelector('[data-slot="page-shell"]', {
        timeout: 10_000,
      });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        url: location.href,
        text: document.body?.textContent?.slice(0, 400) ?? "",
      }));
      throw new Error(
        `tasks page-shell timeout: ${err instanceof Error ? err.message : String(err)} diag=${JSON.stringify(diag)}`,
      );
    }
    await settleFrames(page, 4);
    if (options.screenshotDir) {
      const p2 = path.join(options.screenshotDir, "02-desktop-tasks.png");
      await page.screenshot({ path: p2, fullPage: false });
      screenshots.push(p2);
    }

    // 回到保活主对话页，测灵动岛展开/收起 + 呼出/关闭随手问 + 切设置/回对话
    await spaNavigate("/channel/ch-long");
    await page.waitForSelector('[data-testid="living-island-shell"]', {
      timeout: 10_000,
    });
    await settleFrames(page, 4);

    // 1) 灵动岛展开与收起
    await startLongTaskRecording(page);
    const islandTrigger = page
      .locator('[data-testid="living-island-shell"] .dyn-compact-shell button')
      .first();
    await islandTrigger.click();
    await page.waitForSelector('[data-testid="living-island-expanded"]', {
      timeout: 5_000,
    });
    // 等待 .dyn-expanded-card 入场动画完全落稳（opacity === "1" 且 ≥280ms），避免截到半透明过渡帧
    await page.waitForFunction(() => {
      const card = document.querySelector<HTMLElement>(
        '[data-testid="living-island-expanded"]',
      );
      if (!card) return false;
      return Number.parseFloat(getComputedStyle(card).opacity || "0") >= 0.99;
    });
    await page.waitForTimeout(280);
    await settleFrames(page, 2);
    if (options.screenshotDir) {
      const p1 = path.join(options.screenshotDir, "01-desktop-chat.png");
      await page.screenshot({ path: p1, fullPage: false });
      screenshots.push(p1);
    }
    const collapseIslandBtn = page
      .locator('[data-testid="living-island-collapse"]')
      .first();
    if (await collapseIslandBtn.isVisible()) {
      await collapseIslandBtn.click();
    } else {
      await page.keyboard.press("Escape");
    }
    await page.waitForTimeout(240);
    const islandToggleLongTasks = await stopLongTaskRecording(page);

    // 2) 随手问呼出与关闭（等待 AfterIdle 懒加载 QuickSpotlight 挂载并预热一次）
    const openSpotlightViaHotkey = async () => {
      await page.evaluate(() => {
        const isMac = /mac|iphone|ipad/i.test(
          navigator.platform || navigator.userAgent,
        );
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: " ",
            code: "Space",
            ctrlKey: !isMac,
            metaKey: isMac,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    };
    let spotlightReady = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      await openSpotlightViaHotkey();
      const visible = await page
        .locator('[data-testid="quick-spotlight"]')
        .isVisible()
        .catch(() => false);
      if (visible) {
        spotlightReady = true;
        break;
      }
      await page.waitForTimeout(250);
    }
    if (!spotlightReady) {
      throw new Error("QuickSpotlight 在 AfterIdle 后未能通过 CommandOrControl+Shift+Space 呼出");
    }
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="quick-spotlight"]', {
      state: "detached",
      timeout: 3_000,
    }).catch(() => {});
    await page.waitForTimeout(180);

    await startLongTaskRecording(page);
    await openSpotlightViaHotkey();
    await page.waitForSelector('[data-testid="quick-spotlight"]', {
      timeout: 5_000,
    });
    await settleFrames(page, 2);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(220);
    const spotlightToggleLongTasks = await stopLongTaskRecording(page);

    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const snapLayoutDurationSec = async (): Promise<number> => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      const entry = metrics.find((item) => item.name === "LayoutDuration");
      return entry?.value ?? 0;
    };

    // 3) 经真实用户点击路径切换至设置页再返回对话（跨 scope 整页切换预算：maxLongTask <= 150ms 且 CDP layoutMs <= 25ms）
    await page.locator('[data-testid="sidebar-account-dock"]').first().click();
    const settingsItem = page.getByRole("menuitem", { name: "设置" }).first();
    await settingsItem.hover({ timeout: 5_000 });
    await settleFrames(page, 2);

    const layoutBeforeSettings = await snapLayoutDurationSec();
    await startLongTaskRecording(page);
    await settingsItem.click();
    await page.waitForSelector('[data-testid="optics-tuning-toggle"]', {
      timeout: 5_000,
    });
    await settleFrames(page, 2);
    const enterSettingsLongTasks = await stopLongTaskRecording(page);
    const layoutAfterSettings = await snapLayoutDurationSec();
    const enterSettingsLayoutMs = Math.round(
      (layoutAfterSettings - layoutBeforeSettings) * 1000,
    );

    const backToChat = page.getByRole("link", { name: "返回聊天" }).first();
    await backToChat.hover({ timeout: 5_000 });
    await settleFrames(page, 2);
    const layoutBeforeReturn = await snapLayoutDurationSec();
    await startLongTaskRecording(page);
    await backToChat.click();
    await page.waitForSelector('[data-testid="virtual-transcript"]', {
      timeout: 5_000,
    });
    await settleFrames(page, 2);
    const returnChatLongTasks = await stopLongTaskRecording(page);
    const layoutAfterReturn = await snapLayoutDurationSec();
    const returnChatLayoutMs = Math.round(
      (layoutAfterReturn - layoutBeforeReturn) * 1000,
    );
    await cdp.detach().catch(() => {});

    const allRouteLongTasks = [
      ...enterSettingsLongTasks,
      ...returnChatLongTasks,
    ];
    const routeSwitchMaxLongTaskMs =
      allRouteLongTasks.length > 0 ? Math.max(...allRouteLongTasks) : 0;
    const routeSwitchMaxLayoutMs = Math.max(
      enterSettingsLayoutMs,
      returnChatLayoutMs,
    );

    const scenarioD = {
      ...islandStyles,
      islandToggleLongTasks,
      spotlightToggleLongTasks,
      enterSettingsLongTasks,
      enterSettingsLayoutMs,
      returnChatLongTasks,
      returnChatLayoutMs,
      routeSwitchMaxLongTaskMs,
      routeSwitchMaxLayoutMs,
    };

    // ── 截图 05：1440×900 深色模式工作区（与 theme-transition.ts 一致短时冻结过渡并等待色值完全落稳） ──
    if (options.screenshotDir) {
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme-switching", "1");
        document.documentElement.classList.add("dark");
        document.documentElement.style.colorScheme = "dark";
      });
      await settleFrames(page, 2);
      await page.evaluate(() => {
        document.documentElement.removeAttribute("data-theme-switching");
      });
      await page.waitForTimeout(260);
      await settleFrames(page, 2);
      const p5 = path.join(options.screenshotDir, "05-desktop-dark.png");
      await page.screenshot({ path: p5, fullPage: false });
      screenshots.push(p5);
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme-switching", "1");
        document.documentElement.classList.remove("dark");
        document.documentElement.style.colorScheme = "light";
      });
      await settleFrames(page, 2);
      await page.evaluate(() => {
        document.documentElement.removeAttribute("data-theme-switching");
      });
      await page.waitForTimeout(120);
      await settleFrames(page, 2);
    }

    // ── 截图 04：420×860 紧凑小窗 + 贴边左抽屉避让 48px 顶栏 ──
    if (options.screenshotDir) {
      await page.setViewportSize({ width: 420, height: 860 });
      await settleFrames(page, 4);
      const drawerBtn = page.locator('[data-testid="mobile-drawer-toggle"]');
      if (await drawerBtn.isVisible()) {
        await drawerBtn.click();
        await page.waitForTimeout(260);
      }
      const p4 = path.join(options.screenshotDir, "04-compact-420-chat.png");
      await page.screenshot({ path: p4, fullPage: false });
      screenshots.push(p4);
    }

    const metrics: RenderBudgetMetrics = {
      executablePath,
      scenarioA,
      scenarioB,
      scenarioC,
      scenarioD,
      screenshots,
    };

    // ── 严格执行 4 项硬预算断言 ──
    const failures: string[] = [];

    if (scenarioA.hasVasoSvgDefs) {
      failures.push("场景 A 失败：默认态存在 .vaso-svg-defs SVG 折射滤镜");
    }
    if (scenarioA.rootCanvas !== "pure") {
      failures.push(
        `场景 A 失败：默认 data-canvas 为 "${scenarioA.rootCanvas}"，期望 "pure"`,
      );
    }
    if (scenarioA.visibleBackdropFilterCount > 4) {
      failures.push(
        `场景 A 失败：可见 backdrop-filter 元素数为 ${scenarioA.visibleBackdropFilterCount}（上限 ≤ 4），清单：${JSON.stringify(scenarioA.blurredElements)}`,
      );
    }
    if (scenarioA.nestedBackdropFilterCount !== 0) {
      failures.push(
        `场景 A 失败：存在 ${scenarioA.nestedBackdropFilterCount} 处祖先-后代嵌套 backdrop-filter（期望 0）`,
      );
    }

    if (scenarioB.virtualRowsAttr < 190) {
      failures.push(
        `场景 B 失败：data-virtual-rows=${scenarioB.virtualRowsAttr}（期望 ≥ 190）`,
      );
    }
    if (
      scenarioB.mountedVirtualCells <= 0 ||
      scenarioB.mountedVirtualCells > 45
    ) {
      failures.push(
        `场景 B 失败：200 条长会话挂载的 [data-virtual-cell] 数为 ${scenarioB.mountedVirtualCells}（期望 1..45）`,
      );
    }

    if (scenarioC.collapseStageResizeCount > 2) {
      failures.push(
        `场景 C 失败：收起左栏期间 .a-stage ResizeObserver 触发 ${scenarioC.collapseStageResizeCount} 次（上限 ≤ 2）`,
      );
    }
    if (scenarioC.expandStageResizeCount > 2) {
      failures.push(
        `场景 C 失败：展开左栏期间 .a-stage ResizeObserver 触发 ${scenarioC.expandStageResizeCount} 次（上限 ≤ 2）`,
      );
    }
    if (
      scenarioC.collapseLongTasks.length > 0 ||
      scenarioC.expandLongTasks.length > 0
    ) {
      failures.push(
        `场景 C 失败：左栏折叠/展开出现 >50ms Long Task（收起=${JSON.stringify(scenarioC.collapseLongTasks)}，展开=${JSON.stringify(scenarioC.expandLongTasks)}）`,
      );
    }

    if (
      scenarioD.islandBackdropFilter.includes("url(#vaso-") ||
      scenarioD.islandFilter.includes("url(#vaso-")
    ) {
      failures.push(
        `场景 D 失败：.dyn-shell 默认态包含 Vaso SVG 折射（backdropFilter=${scenarioD.islandBackdropFilter}，filter=${scenarioD.islandFilter}）`,
      );
    }
    const hasActiveIslandTransition = !scenarioD.islandTransitionDuration
      .split(",")
      .every((part) => Number.parseFloat(part.trim()) === 0);
    if (
      hasActiveIslandTransition &&
      (/\b(width|height)\b/.test(scenarioD.islandTransitionProperty) ||
        scenarioD.islandTransitionProperty === "all")
    ) {
      failures.push(
        `场景 D 失败：.dyn-shell 存在 width/height/all 布局过渡（transitionProperty=${scenarioD.islandTransitionProperty}, transitionDuration=${scenarioD.islandTransitionDuration}）`,
      );
    }
    if (scenarioD.islandToggleLongTasks.length > 0) {
      failures.push(
        `场景 D 失败：灵动岛展开/收起出现 >50ms Long Task：${JSON.stringify(scenarioD.islandToggleLongTasks)}`,
      );
    }
    if (scenarioD.spotlightToggleLongTasks.length > 0) {
      failures.push(
        `场景 D 失败：随手问呼出/关闭出现 >50ms Long Task：${JSON.stringify(scenarioD.spotlightToggleLongTasks)}`,
      );
    }
    if (scenarioD.routeSwitchMaxLongTaskMs > 150) {
      failures.push(
        `场景 D 失败：跨 scope 切设置页/回对话单次 Long Task 为 ${scenarioD.routeSwitchMaxLongTaskMs}ms（上限 ≤ 150ms；进设置=${JSON.stringify(scenarioD.enterSettingsLongTasks)}，回对话=${JSON.stringify(scenarioD.returnChatLongTasks)}）`,
      );
    }
    if (scenarioD.routeSwitchMaxLayoutMs > 25) {
      failures.push(
        `场景 D 失败：跨 scope 切设置页/回对话 CDP LayoutDuration 为 ${scenarioD.routeSwitchMaxLayoutMs}ms（上限 ≤ 25ms；进设置=${scenarioD.enterSettingsLayoutMs}ms，回对话=${scenarioD.returnChatLayoutMs}ms）`,
      );
    }

    if (failures.length > 0) {
      throw new Error(
        `渲染预算 E2E 断言未通过（${failures.length} 项）：\n- ${failures.join("\n- ")}\n\n完整指标：${JSON.stringify(metrics, null, 2)}`,
      );
    }

    return metrics;
  } finally {
    await browser?.close().catch(() => {});
    await server.close().catch(() => {});
    try {
      rmSync(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 150,
      });
    } catch {
      // Windows 极偶发句柄延迟释放时不掩盖主测试结果
    }
  }
}
