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
  scenarioD2: {
    coldSettingsLongTasks: number[];
    coldSettingsMaxLongTaskMs: number;
    coldSettingsLayoutMs: number;
    coldSettingsElapsedMs: number;
  };
  scenarioE: {
    chunkCount: number;
    streamDurationMs: number;
    streamFlushCount: number;
    streamFlushCommitsPerSec: number;
    domMutationFrames: number;
    domMutationFramesPerSec: number;
    backgroundHiddenRafCommits: number;
    streamingLongTasks: number[];
    maxFrameJumpPx: number;
    finalGap: number;
    finalTransform: string;
    finalTextVisible: boolean;
    wordFadeCountAt450ms: number;
    unsettledWordFadeAt450ms: number;
    replayedFadeAnimations: number;
    unsettledWordFadeAfterReturn: number;
    composerInputDuringStreamMs: number;
    perfTelemetryEnabled: boolean;
    perfSummaryCounts: {
      total: number;
      streamVisible: number;
      routeSwitch: number;
      composerInput: number;
      loaf: number;
    };
  };
  scenarioF: {
    wheelSampleCount: number;
    wheelFrameP50Ms: number;
    wheelFrameP95Ms: number;
    wheelFrameMaxMs: number;
    nestedPreFound: boolean;
    nestedPreScrollableNaturally: boolean;
    nestedPreBeforeTop: number;
    nestedPreAfterTop: number;
    nestedPreOuterPinnedBefore: string | null;
    nestedPreOuterPinnedAfter: string | null;
    nestedPreChainOutPinnedAfter: string | null;
    composerToggleTestId: string;
    composerToggleLongTasks: number[];
    composerToggleLayoutMs: number;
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
  {
    id: "ch-code",
    name: "代码块嵌套滚动回归",
    summary: "长代码块内部滚轮保护校验",
    agentIds: ["bot-coder"],
    threadId: "thread-code-pre",
    active: true,
    lastMessageAt: "2026-12-11T06:15:00.000Z",
    lastMessage: "60 行示例代码已就绪",
    lastMessageAgentId: "bot-coder",
    createdAt: "2026-12-11T06:00:00.000Z",
    pinned: false,
    lastReadAt: "2026-12-11T06:15:00.000Z",
  },
];

const MOCK_MESSAGES_200 = buildMockMessages(200);

const MOCK_CODE_BLOCK_LINES = Array.from(
  { length: 60 },
  (_, idx) => `  const line${idx + 1} = computeStep(${idx}, "chisabot-nested-scroll-check");`,
).join("\n");

const MOCK_CODE_MESSAGES = [
  {
    id: "code-msg-0",
    role: "user",
    content: "请输出一段 60 行的示例 TypeScript 代码，用于验证代码块嵌套滚轮保护。",
  },
  {
    id: "code-msg-1",
    role: "assistant",
    content: `下面是 60 行可滚动代码块：\n\n\`\`\`ts\nexport function runNestedScrollDemo() {\n${MOCK_CODE_BLOCK_LINES}\n  return true;\n}\n\`\`\`\n\n请在代码块内向上滚动确认外层保持吸底，到达顶部后继续上滚应脱离吸底。（公式验证：$E=mc^2$）`,
  },
];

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
    const isCode = urlPath.includes("thread-code-pre");
    const messages = isLong
      ? MOCK_MESSAGES_200
      : isCode
        ? MOCK_CODE_MESSAGES
        : MOCK_MESSAGES_200.slice(-6);
    sendJson(res, {
      messages,
      version: "v-perf-1",
      cursor: "c-perf-1",
      partial: false,
      total: messages.length,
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
    // 对话页仅在有待处理事项或错误时显示灵动岛。
    sendJson(res, {
      requests: [],
      questions: [{
        id: "question-perf",
        botId: "bot-main",
        channelId: "ch-long",
        threadId: "thread-perf-200",
        question: "周报需要包含哪些项目？",
        createdAt: new Date().toISOString(),
      }],
      nextCursor: null,
    });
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

function writeSseEvent(res: ServerResponse, payload: Record<string, unknown>) {
  if (!res.writableEnded && !res.destroyed) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

function buildScenarioEChunks(): string[] {
  const chunks = [
    "正在执行 120Hz 流式回放验收：",
    "中文汉字与 ",
    "English ",
    "tokens ",
    "交替输出，",
    "测试 ",
    "CJK ",
    "前缀不变分词与 ",
    "Latin ",
    "word-fade ",
    "稳定性。",
    "\n\n",
    "参考文档：",
    "[ChisaBot 渲染预算]",
    "(https://example.com/render-budget)",
    "，同时校验行内公式 ",
    "$E = mc^2$",
    " 与块级公式：\n\n",
    "$$\n",
    "\\sum_{i=1}^{n} i = ",
    "\\frac{n(n+1)}{2}\n",
    "$$\n\n",
    "示例函数：\n\n",
    "```ts\n",
    "export function streamCheck(x: number) {\n",
    "  return x * 2 + 1;\n",
    "}\n",
    "```\n\n",
  ];
  for (let i = 1; i <= 36; i += 1) {
    chunks.push(
      i % 3 === 0
        ? `第${i}段：steady throughput frame budget check，确保主线程零卡顿。`
        : `分片#${i} 汉字同步渲染 `,
    );
  }
  chunks.push("\n\nSCENARIO-E-DONE");
  return chunks;
}

const SCENARIO_E_CHUNKS = buildScenarioEChunks();

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function handleSseRequest(
  req: IncomingMessage,
  urlPath: string,
  res: ServerResponse,
  openResponses: Set<ServerResponse>,
): boolean {
  if (
    req.method === "POST" &&
    /^\/api\/conversations\/agent\/[^/]+\/connect$/.test(urlPath)
  ) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");
    openResponses.add(res);
    res.on("close", () => {
      openResponses.delete(res);
    });
    return true;
  }

  const cmdMatch = /^\/api\/conversations\/(?:agent\/)?([^/]+)\/commands$/.exec(urlPath);
  if (req.method === "POST" && cmdMatch) {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      let parsed: {
        input?: {
          forwardedProps?: { commandId?: string };
          messages?: Array<{ id?: string; role?: string; content?: unknown }>;
        };
      } = {};
      try {
        parsed = JSON.parse(body || "{}") as typeof parsed;
      } catch {
        parsed = {};
      }
      const input = parsed.input ?? {};
      const userMsg = (input.messages ?? [])
        .filter((m) => m.role === "user")
        .at(-1);
      const commandId =
        input.forwardedProps?.commandId ?? userMsg?.id ?? `cmd-e-${Date.now()}`;
      const runId = `run-e-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      const threadId = decodeURIComponent(cmdMatch[1] ?? "thread-perf-200");
      const msgId = `assistant-e-${runId}`;
      const toolCallId = `tool-e-${runId}`;
      const userText =
        typeof userMsg?.content === "string"
          ? userMsg.content
          : JSON.stringify(userMsg?.content ?? "");
      const isBgMode = userText.includes("SCENARIO_E_BG");

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-chisabot-command-id": commandId,
        "x-chisabot-run-id": runId,
      });
      res.flushHeaders?.();
      openResponses.add(res);

      let closed = false;
      res.on("close", () => {
        if (!res.writableEnded) closed = true;
        openResponses.delete(res);
      });

      writeSseEvent(res, { type: "RUN_STARTED", threadId, runId });
      writeSseEvent(res, {
        type: "CUSTOM",
        name: "chisabot.admission",
        value: { commandId, runId },
      });
      writeSseEvent(res, {
        type: "TEXT_MESSAGE_START",
        messageId: msgId,
        role: "assistant",
      });

      void (async () => {
        try {
          if (isBgMode) {
            for (let i = 1; i <= 26; i += 1) {
              if (closed || res.writableEnded) return;
              writeSseEvent(res, {
                type: "TEXT_MESSAGE_CONTENT",
                messageId: msgId,
                delta: `后台流式分片#${i} 正在推送中文与 English content。\n`,
              });
              await sleepMs(30);
            }
            if (closed || res.writableEnded) return;
            writeSseEvent(res, {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: msgId,
              delta: "\nSCENARIO-E-BG-DONE",
            });
          } else {
            const half = Math.floor(SCENARIO_E_CHUNKS.length / 2);
            for (let i = 0; i < SCENARIO_E_CHUNKS.length; i += 1) {
              if (closed || res.writableEnded) return;
              if (i === half) {
                writeSseEvent(res, {
                  type: "TOOL_CALL_START",
                  toolCallId,
                  toolCallName: "read_metrics",
                  parentMessageId: msgId,
                });
                writeSseEvent(res, {
                  type: "TOOL_CALL_ARGS",
                  toolCallId,
                  delta: '{"scope":"transcript"}',
                });
                writeSseEvent(res, {
                  type: "TOOL_CALL_END",
                  toolCallId,
                });
                writeSseEvent(res, {
                  type: "TOOL_CALL_RESULT",
                  toolCallId,
                  messageId: `${msgId}-tool-res`,
                  content: JSON.stringify({ status: "ok", frames: 60 }),
                  role: "tool",
                });
              }
              writeSseEvent(res, {
                type: "TEXT_MESSAGE_CONTENT",
                messageId: msgId,
                delta: SCENARIO_E_CHUNKS[i] ?? "",
              });
              await sleepMs(8);
            }
          }
          if (closed || res.writableEnded) return;
          writeSseEvent(res, {
            type: "TEXT_MESSAGE_END",
            messageId: msgId,
          });
          writeSseEvent(res, {
            type: "RUN_FINISHED",
            threadId,
            runId,
          });
          res.end();
        } catch {
          if (!res.writableEnded) res.end();
        } finally {
          openResponses.delete(res);
        }
      })();
    });
    return true;
  }

  return false;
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
  const openResponses = new Set<ServerResponse>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (handleSseRequest(req, pathname, res, openResponses)) return;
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
            for (const resp of openResponses) {
              try {
                resp.end();
              } catch { /* ignore: response already closed */ }
            }
            openResponses.clear();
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

function calcPercentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

async function waitForWarmTranscript(page: Page, baseUrl: string, routePath = "/channel/ch-long") {
  await page.route("**/api/events**", (route) => route.abort());
  await page.route("**/ws**", (route) => route.abort());
  await page.goto(`${baseUrl}${routePath}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(
    '[data-testid="virtual-transcript"]:not(:has([data-virtual-fallback])) [data-virtual-cell]',
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => {
      const scripts = performance
        .getEntriesByType("resource")
        .filter((entry) => new URL(entry.name).pathname.endsWith(".js"));
      return (
        scripts.length > 0 &&
        scripts.every((entry) => performance.now() - entry.startTime - entry.duration > 500)
      );
    },
    undefined,
    { timeout: 15_000 },
  );
  await settleFrames(page, 2);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        if (typeof requestIdleCallback === "function") {
          requestIdleCallback(() => resolve(), { timeout: 1000 });
        } else {
          setTimeout(resolve, 0);
        }
      }),
  );
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await settleFrames(page, 2);
}

async function spaNavigateOnPage(page: Page, to: string): Promise<void> {
  await page.evaluate((target) => {
    window.history.pushState({}, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, to);
}

async function sendPromptViaComposer(page: Page, text: string): Promise<void> {
  const editor = page
    .locator(
      '.composer-shell [contenteditable="true"]:visible, .composer-shell textarea:visible',
    )
    .first();
  await editor.waitFor({ state: "visible", timeout: 10_000 });
  await editor.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText(text);
  await page.waitForTimeout(40);
  await page.keyboard.press("Enter");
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
    const island = page.getByTestId("living-island-shell");
    await island.waitFor({ state: "visible", timeout: 10_000 });
    const islandStyles = await island.evaluate((shell) => {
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
      await page.getByRole("heading", { name: "常规", exact: true }).waitFor({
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
      await page.getByRole("heading", { name: "任务中心", exact: true }).waitFor({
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
    const settingsLink = page.getByTestId("sidebar-account-dock")
      .getByRole("link", { name: "设置", exact: true });
    await settingsLink.hover({ timeout: 5_000 });
    await settleFrames(page, 2);

    const layoutBeforeSettings = await snapLayoutDurationSec();
    await startLongTaskRecording(page);
    await settingsLink.click();
    await page.getByRole("heading", { name: "常规", exact: true }).waitFor({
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

    // ── 场景 D2：冷切设置页（全新上下文，warmup 结束后首次点击 /channel/ch-long -> /settings） ──
    const coldContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    let scenarioD2: RenderBudgetMetrics["scenarioD2"];
    try {
      const coldPage = await coldContext.newPage();
      await waitForWarmTranscript(coldPage, server.baseUrl);
      const coldCdp = await coldContext.newCDPSession(coldPage);
      await coldCdp.send("Performance.enable");
      const getLayoutSec = async () => {
        const { metrics } = await coldCdp.send("Performance.getMetrics");
        return metrics.find((item) => item.name === "LayoutDuration")?.value ?? 0;
      };
      const coldSettingsLink = coldPage
        .getByTestId("sidebar-account-dock")
        .getByRole("link", { name: "设置", exact: true });
      const layoutBefore = await getLayoutSec();
      const t0 = Date.now();
      await startLongTaskRecording(coldPage);
      await coldSettingsLink.click();
      await coldPage.getByRole("heading", { name: "常规", exact: true }).waitFor({
        timeout: 10_000,
      });
      await settleFrames(coldPage, 2);
      const coldSettingsLongTasks = await stopLongTaskRecording(coldPage);
      const coldSettingsElapsedMs = Date.now() - t0;
      const layoutAfter = await getLayoutSec();
      await coldCdp.detach().catch(() => {});
      scenarioD2 = {
        coldSettingsLongTasks,
        coldSettingsMaxLongTaskMs:
          coldSettingsLongTasks.length > 0 ? Math.max(...coldSettingsLongTasks) : 0,
        coldSettingsLayoutMs: Math.round((layoutAfter - layoutBefore) * 1000),
        coldSettingsElapsedMs,
      };
    } finally {
      await coldContext.close().catch(() => {});
    }

    // ── 场景 E：确定性 120Hz CJK + Markdown + KaTeX + Tool SSE 回放（含 KeepAliveStage 后台零 rAF 与淡入清理） ──
    const streamContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    let scenarioE: RenderBudgetMetrics["scenarioE"];
    try {
      const streamPage = await streamContext.newPage();
      await streamPage.addInitScript(() => {
        try {
          localStorage.setItem("chisabot.perf", "1");
        } catch { /* ignore: storage may be unavailable */ }
      });
      // Warm up Shiki and KaTeX lazy chunks in the same JS realm before measuring Scenario E.
      // ch-code has 2 messages (< VIRTUAL_TAIL_ROWS=3), so its rows render in tailNodes outside virtual-transcript.
      await streamPage.route("**/api/events**", (route) => route.abort());
      await streamPage.route("**/ws**", (route) => route.abort());
      await streamPage.goto(`${server.baseUrl}/channel/ch-code`, {
        waitUntil: "domcontentloaded",
      });
      await streamPage.waitForSelector("pre code", { timeout: 15_000 });
      await streamPage.waitForSelector(".katex", { timeout: 15_000 });
      await streamPage.waitForFunction(
        () => {
          const scripts = performance
            .getEntriesByType("resource")
            .filter((entry) => new URL(entry.name).pathname.endsWith(".js"));
          return (
            scripts.length > 0 &&
            scripts.every(
              (entry) => performance.now() - entry.startTime - entry.duration > 500,
            )
          );
        },
        undefined,
        { timeout: 15_000 },
      );
      await settleFrames(streamPage, 2);
      await spaNavigateOnPage(streamPage, "/channel/ch-long");
      await streamPage.waitForFunction(
        () => {
          const host = document.querySelector<HTMLElement>(
            '[data-testid="virtual-transcript"]:not(:has([data-virtual-fallback]))',
          );
          return (
            host !== null &&
            Number(host.getAttribute("data-virtual-rows") ?? "0") >= 190 &&
            host.querySelector("[data-virtual-cell]") !== null
          );
        },
        undefined,
        { timeout: 15_000 },
      );
      await streamPage.evaluate(() => document.fonts.ready.then(() => undefined));
      await settleFrames(streamPage, 4);
      await streamPage.evaluate(() => {
        (
          window as unknown as {
            __chisabotPerf?: { reset: () => void };
          }
        ).__chisabotPerf?.reset();
      });

      // Start scoped MutationObserver + rAF tail jump sampler on virtual-transcript (never document.body).
      await streamPage.evaluate(() => {
        const host = document.querySelector<HTMLElement>(
          '[data-testid="virtual-transcript"]',
        );
        const w = window as unknown as {
          __eObserver?: MutationObserver;
          __eRafId?: number;
          __eActive?: boolean;
          __eMutatedThisFrame?: boolean;
          __eMutatedFrames?: number;
          __eMaxJumpPx?: number;
          __ePrevTailVisual?: number | null;
        };
        w.__eActive = true;
        w.__eMutatedThisFrame = false;
        w.__eMutatedFrames = 0;
        w.__eMaxJumpPx = 0;
        w.__ePrevTailVisual = null;
        if (host && typeof MutationObserver === "function") {
          const obs = new MutationObserver(() => {
            w.__eMutatedThisFrame = true;
          });
          obs.observe(host, { childList: true, subtree: true, characterData: true });
          w.__eObserver = obs;
        }
        const readTranslateY = (el: Element | null): number => {
          if (!el) return 0;
          const tr = getComputedStyle(el).transform;
          if (!tr || tr === "none") return 0;
          const m = tr.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)/);
          return m ? Number.parseFloat(m[1] ?? "0") || 0 : 0;
        };
        const sample = () => {
          if (!w.__eActive) return;
          if (w.__eMutatedThisFrame) {
            w.__eMutatedFrames = (w.__eMutatedFrames ?? 0) + 1;
            w.__eMutatedThisFrame = false;
          }
          const scope =
            document.querySelector<HTMLElement>(
              '[data-testid="kept-page"][data-visible="true"]',
            ) ?? document;
          const vp = scope.querySelector<HTMLElement>(
            '[data-slot="message-scroller-viewport"]',
          );
          const content = scope.querySelector<HTMLElement>(
            '[data-slot="message-scroller-content"]',
          );
          if (vp && vp.getAttribute("data-cb-pinned") === "true") {
            const ty = readTranslateY(content);
            const visualTail = vp.scrollHeight - vp.clientHeight - vp.scrollTop - ty;
            const prevVisual = w.__ePrevTailVisual;
            if (typeof prevVisual === "number") {
              const jump = Math.abs(visualTail - prevVisual);
              if (jump > (w.__eMaxJumpPx ?? 0)) {
                w.__eMaxJumpPx = Math.round(jump * 100) / 100;
              }
            }
            w.__ePrevTailVisual = visualTail;
          } else {
            w.__ePrevTailVisual = null;
          }
          w.__eRafId = requestAnimationFrame(sample);
        };
        w.__eRafId = requestAnimationFrame(sample);
      });

      const reqLog: string[] = [];
      streamPage.on("request", (r) => {
        if (r.url().includes("/api/conversations")) reqLog.push(`${r.method()} ${new URL(r.url()).pathname}`);
      });
      streamPage.on("pageerror", (e) => reqLog.push(`PAGEERR ${e.message}`));
      const streamStartAt = Date.now();
      await startLongTaskRecording(streamPage);
      await sendPromptViaComposer(streamPage, "SCENARIO_E_120HZ");

      // Measure responsive composer input mid-stream without interrupting replay.
      await streamPage.waitForTimeout(160);
      const inputStartAt = Date.now();
      const midEditor = streamPage
        .locator(
          '.composer-shell [contenteditable="true"]:visible, .composer-shell textarea:visible',
        )
        .first();
      await midEditor.click();
      await streamPage.keyboard.insertText("输入响应");
      await settleFrames(streamPage, 2);
      const composerInputDuringStreamMs = Date.now() - inputStartAt;

      try {
        await streamPage.waitForFunction(
          () => {
            const scope =
              document.querySelector<HTMLElement>(
                '[data-testid="kept-page"][data-visible="true"]',
              ) ?? document;
            return (
              (scope.textContent?.includes("SCENARIO-E-DONE") ?? false) &&
              scope.querySelector(
                '.composer-action-btn.is-streaming, .composer-action-btn.is-direct-insert, [data-testid="composer-stop"], [data-testid="composer-stopping"]',
              ) === null
            );
          },
          undefined,
          { timeout: 15_000 },
        );
      } catch (err) {
        const diag = await streamPage.evaluate(() => ({
          url: location.href,
          textTail: (
            document.querySelector('[data-testid="virtual-transcript"]')?.textContent ??
            document.body?.textContent ??
            ""
          ).slice(-400),
          editorText:
            document.querySelector('.composer-shell [contenteditable="true"]')?.textContent ?? "",
        }));
        throw new Error(
          `Scenario E wait failed: ${err instanceof Error ? err.message : String(err)}\nreqLog=${JSON.stringify(reqLog)}\ndiag=${JSON.stringify(diag)}`,
        );
      }
      const streamEndAt = Date.now();
      const streamDurationMs = Math.max(1, streamEndAt - streamStartAt);
      const streamingLongTasks = await stopLongTaskRecording(streamPage);

      // Flush RUN_FINISHED footer layout changes into follow-spring before waiting for settle.
      await settleFrames(streamPage, 3);
      // Allow follow-spring to finish gliding cleanly after the final chunk arrives.
      await streamPage
        .waitForFunction(
          () => {
            const scope =
              document.querySelector<HTMLElement>(
                '[data-testid="kept-page"][data-visible="true"]',
              ) ?? document;
            const vp = scope.querySelector<HTMLElement>(
              '[data-slot="message-scroller-viewport"]',
            );
            const content = scope.querySelector<HTMLElement>(
              '[data-slot="message-scroller-content"]',
            );
            if (!vp || !content) return false;
            const gap = Math.max(
              0,
              Math.round(vp.scrollHeight - vp.clientHeight - vp.scrollTop),
            );
            return (
              vp.getAttribute("data-cb-follow-gliding") === null &&
              (content.style.transform ?? "") === "" &&
              gap === 0
            );
          },
          undefined,
          { timeout: 3_000 },
        )
        .catch(() => {});

      const streamMetrics = await streamPage.evaluate(() => {
        const w = window as unknown as {
          __eObserver?: MutationObserver;
          __eRafId?: number;
          __eActive?: boolean;
          __eMutatedFrames?: number;
          __eMaxJumpPx?: number;
          __chisabotPerf?: {
            enabled: boolean;
            entries: () => Array<{ name: string; reason?: string }>;
            summary: () => {
              enabled: boolean;
              counts: {
                total: number;
                streamVisible: number;
                routeSwitch: number;
                composerInput: number;
                loaf: number;
              };
            };
          };
        };
        w.__eActive = false;
        w.__eObserver?.disconnect();
        if (w.__eRafId !== undefined) cancelAnimationFrame(w.__eRafId);
        const scope =
          document.querySelector<HTMLElement>(
            '[data-testid="kept-page"][data-visible="true"]',
          ) ?? document;
        const vp = scope.querySelector<HTMLElement>(
          '[data-slot="message-scroller-viewport"]',
        );
        const content = scope.querySelector<HTMLElement>(
          '[data-slot="message-scroller-content"]',
        );
        const perf = w.__chisabotPerf;
        const streamFlushCount = perf
          ? perf
              .entries()
              .filter(
                (e) => e.name === "chisabot:stream-visible" && e.reason === "frame",
              ).length
          : 0;
        return {
          domMutationFrames: w.__eMutatedFrames ?? 0,
          maxFrameJumpPx: w.__eMaxJumpPx ?? 0,
          streamFlushCount,
          finalGap: vp
            ? Math.max(0, Math.round(vp.scrollHeight - vp.clientHeight - vp.scrollTop))
            : -1,
          finalTransform: content?.style.transform ?? "",
          finalTextVisible:
            vp?.textContent?.includes("SCENARIO-E-DONE") ?? false,
          perfTelemetryEnabled: perf?.enabled === true,
          perfSummaryCounts: perf?.summary().counts ?? {
            total: 0,
            streamVisible: 0,
            routeSwitch: 0,
            composerInput: 0,
            loaf: 0,
          },
        };
      });

      // Wait 450ms after stream end (>320ms linger) to verify word-fade cleanup.
      await streamPage.waitForTimeout(450);
      await settleFrames(streamPage, 2);
      const fadeCleanup = await streamPage.evaluate(() => ({
        total: document.querySelectorAll("[data-word-fade]").length,
        unsettled: document.querySelectorAll(
          ".word-fading [data-word-fade]:not([data-word-settled])",
        ).length,
      }));

      // KeepAliveStage hide/show fade replay check.
      await streamPage.evaluate(() => {
        const host = document.querySelector<HTMLElement>(
          '[data-testid="virtual-transcript"]',
        );
        const w = window as unknown as { __replayedAnims?: number };
        w.__replayedAnims = 0;
        host?.addEventListener("animationstart", (evt) => {
          const name = (evt as AnimationEvent).animationName || "";
          if (/fade|word/i.test(name)) {
            w.__replayedAnims = (w.__replayedAnims ?? 0) + 1;
          }
        });
      });
      await spaNavigateOnPage(streamPage, "/tasks");
      await streamPage.getByRole("heading", { name: "任务中心", exact: true }).waitFor({
        timeout: 10_000,
      });
      await streamPage.waitForTimeout(150);
      await spaNavigateOnPage(streamPage, "/channel/ch-long");
      await streamPage.waitForSelector('[data-testid="virtual-transcript"]', {
        timeout: 10_000,
      });
      await settleFrames(streamPage, 4);
      const returnFadeCheck = await streamPage.evaluate(() => ({
        replayedFadeAnimations:
          (window as unknown as { __replayedAnims?: number }).__replayedAnims ?? 0,
        unsettledWordFadeAfterReturn: document.querySelectorAll(
          ".word-fading [data-word-fade]:not([data-word-settled])",
        ).length,
      }));

      // Background hidden tab streaming check: 0 active rAF ("frame") commits while hidden.
      await sendPromptViaComposer(streamPage, "SCENARIO_E_BG");
      await streamPage.waitForTimeout(100);
      await spaNavigateOnPage(streamPage, "/tasks");
      await streamPage.getByRole("heading", { name: "任务中心", exact: true }).waitFor({
        timeout: 10_000,
      });
      await streamPage.evaluate(() => {
        (
          window as unknown as {
            __chisabotPerf?: { reset: () => void };
          }
        ).__chisabotPerf?.reset();
      });
      await streamPage.waitForTimeout(450);
      const backgroundHiddenRafCommits = await streamPage.evaluate(() => {
        const perf = (
          window as unknown as {
            __chisabotPerf?: {
              entries: () => Array<{ name: string; reason?: string }>;
            };
          }
        ).__chisabotPerf;
        if (!perf) return 0;
        return perf
          .entries()
          .filter(
            (e) => e.name === "chisabot:stream-visible" && e.reason === "frame",
          ).length;
      });

      const streamSec = streamDurationMs / 1000;
      scenarioE = {
        chunkCount: SCENARIO_E_CHUNKS.length,
        streamDurationMs,
        streamFlushCount: streamMetrics.streamFlushCount,
        streamFlushCommitsPerSec:
          Math.round((streamMetrics.streamFlushCount / streamSec) * 100) / 100,
        domMutationFrames: streamMetrics.domMutationFrames,
        domMutationFramesPerSec:
          Math.round((streamMetrics.domMutationFrames / streamSec) * 100) / 100,
        backgroundHiddenRafCommits,
        streamingLongTasks,
        maxFrameJumpPx: streamMetrics.maxFrameJumpPx,
        finalGap: streamMetrics.finalGap,
        finalTransform: streamMetrics.finalTransform,
        finalTextVisible: streamMetrics.finalTextVisible,
        wordFadeCountAt450ms: fadeCleanup.total,
        unsettledWordFadeAt450ms: fadeCleanup.unsettled,
        replayedFadeAnimations: returnFadeCheck.replayedFadeAnimations,
        unsettledWordFadeAfterReturn: returnFadeCheck.unsettledWordFadeAfterReturn,
        composerInputDuringStreamMs,
        perfTelemetryEnabled: streamMetrics.perfTelemetryEnabled,
        perfSummaryCounts: streamMetrics.perfSummaryCounts,
      };
    } finally {
      await streamContext.close().catch(() => {});
    }

    // ── 场景 F：200 条虚拟滚轮扫描、嵌套 <pre> 滚轮保护与输入框工具栏折叠 ──
    const wheelContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    let scenarioF: RenderBudgetMetrics["scenarioF"];
    try {
      const wheelPage = await wheelContext.newPage();
      await waitForWarmTranscript(wheelPage, server.baseUrl, "/channel/ch-long");

      // F1: 200-row virtual wheel sweep (24 up + 24 down, 1 wheel per rAF).
      const vpBox = await wheelPage
        .locator('[data-slot="message-scroller-viewport"]')
        .first()
        .boundingBox();
      if (!vpBox) {
        throw new Error("未找到 message-scroller-viewport 以执行场景 F 滚轮扫描");
      }
      await wheelPage.mouse.move(
        vpBox.x + vpBox.width / 2,
        vpBox.y + vpBox.height / 2,
      );
      const wheelFrameDeltas = await wheelPage.evaluate(
        () =>
          new Promise<number[]>((resolve) => {
            const vp = document.querySelector<HTMLElement>(
              '[data-slot="message-scroller-viewport"]',
            );
            if (!vp) {
              resolve([]);
              return;
            }
            const deltas: number[] = [];
            let prev = performance.now();
            let step = 0;
            const totalSteps = 48;
            const tick = (now: number) => {
              if (step > 0) deltas.push(now - prev);
              prev = now;
              if (step >= totalSteps) {
                resolve(deltas);
                return;
              }
              const deltaY = step < totalSteps / 2 ? -180 : 180;
              vp.dispatchEvent(
                new WheelEvent("wheel", {
                  deltaY,
                  deltaMode: 0,
                  bubbles: true,
                  cancelable: true,
                }),
              );
              vp.scrollTop = Math.max(
                0,
                Math.min(vp.scrollHeight - vp.clientHeight, vp.scrollTop + deltaY),
              );
              step += 1;
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }),
      );

      // F2: Nested <pre> wheel-up guard on real Markdown-rendered 60-line code block (/channel/ch-code).
      // ch-code has 2 messages (< VIRTUAL_TAIL_ROWS=3), so its <pre> renders in tailNodes under message-scroller-content.
      await spaNavigateOnPage(wheelPage, "/channel/ch-code");
      await wheelPage.waitForSelector(
        '[data-slot="message-scroller-content"] pre code',
        { timeout: 10_000 },
      );
      await wheelPage.waitForFunction(
        () => {
          const scripts = performance
            .getEntriesByType("resource")
            .filter((entry) => new URL(entry.name).pathname.endsWith(".js"));
          return (
            scripts.length > 0 &&
            scripts.every(
              (entry) => performance.now() - entry.startTime - entry.duration > 500,
            )
          );
        },
        undefined,
        { timeout: 15_000 },
      );
      await wheelPage.evaluate(() => document.fonts.ready.then(() => undefined));
      await settleFrames(wheelPage, 4);
      const naturalCheck = await wheelPage.evaluate(() => {
        const scope =
          document.querySelector<HTMLElement>(
            '[data-testid="kept-page"][data-visible="true"]',
          ) ?? document;
        const pre = scope.querySelector<HTMLElement>("pre");
        const vp = scope.querySelector<HTMLElement>(
          '[data-slot="message-scroller-viewport"]',
        );
        if (!pre || !vp) {
          return { found: false, scrollableNaturally: false };
        }
        return {
          found: true,
          scrollableNaturally: pre.scrollHeight > pre.clientHeight + 4,
        };
      });
      let injectedPreCap = false;
      let preSetup: {
        found: boolean;
        scrollableNaturally: boolean;
        beforeTop: number;
        outerPinned: string | null;
        cx?: number;
        cy?: number;
      } = {
        found: naturalCheck.found,
        scrollableNaturally: naturalCheck.scrollableNaturally,
        beforeTop: 0,
        outerPinned: null,
      };
      let nestedPreAfterTop = 0;
      let nestedPreOuterPinnedAfter: string | null = null;
      let nestedPreChainOutPinnedAfter: string | null = null;
      try {
        if (naturalCheck.found && !naturalCheck.scrollableNaturally) {
          await wheelPage.evaluate(() => {
            if (document.getElementById("chisabot-e2e-nested-pre-cap")) return;
            const style = document.createElement("style");
            style.id = "chisabot-e2e-nested-pre-cap";
            style.textContent =
              '[data-slot="message-scroller-content"] pre { max-height: 160px !important; overflow-y: auto !important; }';
            document.head.appendChild(style);
          });
          injectedPreCap = true;
          await settleFrames(wheelPage, 2);
        }
        preSetup = await wheelPage.evaluate((scrollableNaturally) => {
          const scope =
            document.querySelector<HTMLElement>(
              '[data-testid="kept-page"][data-visible="true"]',
            ) ?? document;
          const pre = scope.querySelector<HTMLElement>("pre");
          const vp = scope.querySelector<HTMLElement>(
            '[data-slot="message-scroller-viewport"]',
          );
          if (!pre || !vp) {
            return { found: false, scrollableNaturally: false, beforeTop: 0, outerPinned: null };
          }
          pre.scrollTop = pre.scrollHeight;
          vp.scrollTop = vp.scrollHeight;
          vp.setAttribute("data-cb-pinned", "true");
          const rect = pre.getBoundingClientRect();
          return {
            found: true,
            scrollableNaturally,
            beforeTop: pre.scrollTop,
            outerPinned: vp.getAttribute("data-cb-pinned"),
            cx: rect.left + rect.width / 2,
            cy: rect.top + rect.height / 2,
          };
        }, naturalCheck.scrollableNaturally);
        nestedPreAfterTop = preSetup.beforeTop;
        nestedPreOuterPinnedAfter = preSetup.outerPinned;
        nestedPreChainOutPinnedAfter = preSetup.outerPinned;
        if (preSetup.found && typeof preSetup.cx === "number" && typeof preSetup.cy === "number") {
          await wheelPage.mouse.move(preSetup.cx, preSetup.cy);
          await wheelPage.mouse.wheel(0, -120);
          await settleFrames(wheelPage, 3);
          const midCheck = await wheelPage.evaluate(() => {
            const scope =
              document.querySelector<HTMLElement>(
                '[data-testid="kept-page"][data-visible="true"]',
              ) ?? document;
            const pre = scope.querySelector<HTMLElement>("pre");
            const vp = scope.querySelector<HTMLElement>(
              '[data-slot="message-scroller-viewport"]',
            );
            return {
              preTop: pre?.scrollTop ?? 0,
              outerPinned: vp?.getAttribute("data-cb-pinned") ?? null,
            };
          });
          nestedPreAfterTop = midCheck.preTop;
          nestedPreOuterPinnedAfter = midCheck.outerPinned;

          // Now jump <pre> to top (0) and wheel UP once more -> must chain out & detach outer pinned.
          await wheelPage.evaluate(() => {
            const scope =
              document.querySelector<HTMLElement>(
                '[data-testid="kept-page"][data-visible="true"]',
              ) ?? document;
            const pre = scope.querySelector<HTMLElement>("pre");
            if (pre) pre.scrollTop = 0;
          });
          await wheelPage.mouse.wheel(0, -120);
          await settleFrames(wheelPage, 3);
          nestedPreChainOutPinnedAfter = await wheelPage.evaluate(() => {
            const scope =
              document.querySelector<HTMLElement>(
                '[data-testid="kept-page"][data-visible="true"]',
              ) ?? document;
            return (
              scope
                .querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')
                ?.getAttribute("data-cb-pinned") ?? null
            );
          });
        }
      } finally {
        if (injectedPreCap) {
          await wheelPage
            .evaluate(() => {
              document.getElementById("chisabot-e2e-nested-pre-cap")?.remove();
            })
            .catch(() => {});
        }
      }

      // F3: Composer toolbar/attachment collapse toggle (in compact mode if expand toggle is present, else shape toggle).
      await spaNavigateOnPage(wheelPage, "/channel/ch-long");
      await wheelPage.waitForSelector(".composer-shell", { timeout: 10_000 });
      await settleFrames(wheelPage, 3);
      let composerToggleTestId = "composer-shape-toggle";
      let toggleBtn = wheelPage.locator('[data-testid="composer-expand"], [data-testid="composer-collapse"]').first();
      if (await toggleBtn.isVisible().catch(() => false)) {
        composerToggleTestId = (await toggleBtn.getAttribute("data-testid")) ?? "composer-expand";
      } else {
        toggleBtn = wheelPage.locator('[data-testid="composer-shape-toggle"]').first();
      }
      const wheelCdp = await wheelContext.newCDPSession(wheelPage);
      await wheelCdp.send("Performance.enable");
      const snapLayout = async () => {
        const { metrics } = await wheelCdp.send("Performance.getMetrics");
        return metrics.find((item) => item.name === "LayoutDuration")?.value ?? 0;
      };
      const layoutBeforeToggle = await snapLayout();
      await startLongTaskRecording(wheelPage);
      await toggleBtn.click();
      await wheelPage.waitForTimeout(220);
      await toggleBtn.click();
      await wheelPage.waitForTimeout(220);
      const composerToggleLongTasks = await stopLongTaskRecording(wheelPage);
      const layoutAfterToggle = await snapLayout();
      await wheelCdp.detach().catch(() => {});

      scenarioF = {
        wheelSampleCount: wheelFrameDeltas.length,
        wheelFrameP50Ms: calcPercentile(wheelFrameDeltas, 50),
        wheelFrameP95Ms: calcPercentile(wheelFrameDeltas, 95),
        wheelFrameMaxMs: calcPercentile(wheelFrameDeltas, 100),
        nestedPreFound: preSetup.found,
        nestedPreScrollableNaturally: preSetup.scrollableNaturally,
        nestedPreBeforeTop: preSetup.beforeTop,
        nestedPreAfterTop,
        nestedPreOuterPinnedBefore: preSetup.outerPinned,
        nestedPreOuterPinnedAfter,
        nestedPreChainOutPinnedAfter,
        composerToggleTestId,
        composerToggleLongTasks,
        composerToggleLayoutMs: Math.round(
          (layoutAfterToggle - layoutBeforeToggle) * 1000,
        ),
      };
    } finally {
      await wheelContext.close().catch(() => {});
    }

    const metrics: RenderBudgetMetrics = {
      executablePath,
      scenarioA,
      scenarioB,
      scenarioC,
      scenarioD,
      scenarioD2,
      scenarioE,
      scenarioF,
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

    if (scenarioD2.coldSettingsMaxLongTaskMs > 150) {
      failures.push(
        `场景 D2 失败：冷切设置页单次 Long Task 为 ${scenarioD2.coldSettingsMaxLongTaskMs}ms（上限 ≤ 150ms；清单=${JSON.stringify(scenarioD2.coldSettingsLongTasks)}）`,
      );
    }
    if (scenarioD2.coldSettingsLayoutMs > 25) {
      failures.push(
        `场景 D2 失败：冷切设置页 CDP LayoutDuration 为 ${scenarioD2.coldSettingsLayoutMs}ms（上限 ≤ 25ms）`,
      );
    }

    if (!scenarioE.perfTelemetryEnabled) {
      failures.push("场景 E 失败：开启 chisabot.perf=1 后 window.__chisabotPerf 未启用");
    }
    if (scenarioE.streamFlushCommitsPerSec > 34) {
      failures.push(
        `场景 E 失败：前台流式合并提交频率为 ${scenarioE.streamFlushCommitsPerSec}/s（上限 ≤ 34/s）`,
      );
    }
    if (scenarioE.backgroundHiddenRafCommits !== 0) {
      failures.push(
        `场景 E 失败：隐藏 KeepAliveStage 标签页期间出现 ${scenarioE.backgroundHiddenRafCommits} 次 rAF frame 提交（期望 0）`,
      );
    }
    // Virtualized macOS CI runners tick on a 30Hz software display compositor; Linux CI and local runs keep strict budgets.
    const isMacCiVm = process.platform === "darwin" && Boolean(process.env.CI);
    if (isMacCiVm) {
      if (
        scenarioE.streamingLongTasks.length > 2 ||
        Math.max(0, ...scenarioE.streamingLongTasks) > 250
      ) {
        failures.push(
          `场景 E 失败：120Hz 流式回放期间在 macOS CI VM 上出现过多/过长 Long Task（上限 ≤2 条且单条 ≤250ms）：${JSON.stringify(scenarioE.streamingLongTasks)}`,
        );
      }
    } else if (scenarioE.streamingLongTasks.length > 0) {
      failures.push(
        `场景 E 失败：120Hz 流式回放期间出现 >50ms Long Task：${JSON.stringify(scenarioE.streamingLongTasks)}`,
      );
    }
    if (scenarioE.finalGap !== 0) {
      failures.push(
        `场景 E 失败：流结束后 finalGap=${scenarioE.finalGap}（期望 0）`,
      );
    }
    if (scenarioE.finalTransform !== "") {
      failures.push(
        `场景 E 失败：流结束后 finalTransform="${scenarioE.finalTransform}"（期望 ""）`,
      );
    }
    if (!scenarioE.finalTextVisible) {
      failures.push("场景 E 失败：流结束后末尾标记文本不可见");
    }
    if (scenarioE.wordFadeCountAt450ms !== 0) {
      failures.push(
        `场景 E 失败：流结束 +450ms 后仍残留 ${scenarioE.wordFadeCountAt450ms} 个 [data-word-fade] 节点（期望 0）`,
      );
    }
    if (
      scenarioE.replayedFadeAnimations !== 0 ||
      scenarioE.unsettledWordFadeAfterReturn !== 0
    ) {
      failures.push(
        `场景 E 失败：KeepAliveStage 切回后重放淡入动画（replayed=${scenarioE.replayedFadeAnimations}, unsettled=${scenarioE.unsettledWordFadeAfterReturn}）`,
      );
    }

    const maxWheelFrameP95Ms = isMacCiVm ? 140 : 20;
    if (scenarioF.wheelFrameP95Ms > maxWheelFrameP95Ms) {
      failures.push(
        `场景 F 失败：200 条虚拟列表滚轮扫描 p95 帧间隔为 ${scenarioF.wheelFrameP95Ms}ms（上限 ≤ ${maxWheelFrameP95Ms}ms）`,
      );
    }
    if (
      !scenarioF.nestedPreFound ||
      scenarioF.nestedPreAfterTop >= scenarioF.nestedPreBeforeTop ||
      scenarioF.nestedPreOuterPinnedAfter !== "true" ||
      scenarioF.nestedPreChainOutPinnedAfter === "true"
    ) {
      failures.push(
        `场景 F 失败：嵌套 <pre> 滚轮保护校验异常（${JSON.stringify({
          found: scenarioF.nestedPreFound,
          before: scenarioF.nestedPreBeforeTop,
          after: scenarioF.nestedPreAfterTop,
          outerPinnedAfter: scenarioF.nestedPreOuterPinnedAfter,
          chainOutPinnedAfter: scenarioF.nestedPreChainOutPinnedAfter,
        })}）`,
      );
    }
    if (scenarioF.composerToggleLongTasks.length > 0) {
      failures.push(
        `场景 F 失败：输入框工具栏切换出现 >50ms Long Task：${JSON.stringify(scenarioF.composerToggleLongTasks)}`,
      );
    }
    if (scenarioF.composerToggleLayoutMs > 25) {
      failures.push(
        `场景 F 失败：输入框工具栏切换 CDP LayoutDuration 为 ${scenarioF.composerToggleLayoutMs}ms（上限 ≤ 25ms）`,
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
