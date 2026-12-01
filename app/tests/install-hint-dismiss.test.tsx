import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  jest,
  test,
} from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { generate, parse, walk, type CssNode, type StyleSheet } from "css-tree";
import { chromium } from "playwright-core";
import type { ReactNode } from "react";
import { InstallHint } from "@/components/install-hint";
import { GlassShell } from "@/components/layout/glass-shell";
import {
  INSTALL_HINT_KEY,
  installHintDismissed,
  rememberInstallHintDismiss,
  rememberInstallHintSnooze,
} from "@/lib/install-hint-storage";
import { installPwa } from "@/lib/pwa";
import { settleReactWork } from "./settle-react-work";

/*
 * CB-156 regression guard.
 *
 * The premise that failed twice was: 「胶囊 fixed 在顶栏下；再靠 body[data-install-hint] 这个旁路开关，
 * 给另一棵树里的 .glass-body / 侧栏手工补一段高度；localStorage 记住关闭，于是它就不会长期盖住对话」。
 * 可见性与占位由此变成三件分离的事：胶囊自己、一个 effect 写出的 body 属性、另一组选择器里的常量。
 * 顶栏后来从 64px 收成 56px 后，56px 常量不再等于胶囊真实几何；旁路属性只要晚到、丢失或与布局不再对应，
 * 聊天首行就重新压到胶囊下面。这里的几何用例特意不写 body[data-install-hint]：占位必须由胶囊所在的布局本身承担。
 */

type InstallPromptTestEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let originalFetch: typeof fetch;
let originalRaf: typeof globalThis.requestAnimationFrame;
let originalWindowRaf: typeof window.requestAnimationFrame;
let originalIdle: typeof globalThis.requestIdleCallback | undefined;
const activeQueryClients: QueryClient[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/channel/thread-1" });
  installPwa();
});

beforeEach(() => {
  window.localStorage.removeItem(INSTALL_HINT_KEY);
  originalFetch = globalThis.fetch;
  originalRaf = globalThis.requestAnimationFrame;
  originalWindowRaf = window.requestAnimationFrame;
  originalIdle = globalThis.requestIdleCallback;
  // AfterIdle 在测试里必须能被 jest.advanceTimersByTime 驱动：让它走 setTimeout(0) 这条 rAF 退路。
  delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
  delete (window as { requestIdleCallback?: unknown }).requestIdleCallback;
  const raf = ((callback: FrameRequestCallback) =>
    setTimeout(
      () => callback(performance.now()),
      0,
    )) as unknown as typeof window.requestAnimationFrame;
  globalThis.requestAnimationFrame = raf;
  window.requestAnimationFrame = raf;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/api/channels")) {
        return Response.json({ channels: [], nextCursor: null });
      }
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/api/approvals")) {
        return Response.json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions: [],
        });
      }
      if (url.includes("/api/confirmations")) return Response.json([]);
      if (url.includes("/api/me")) {
        return new Response(JSON.stringify({ user: null }), { status: 401 });
      }
      return Response.json({ ok: true });
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;
});

afterEach(() => {
  cleanup();
  while (activeQueryClients.length > 0) activeQueryClients.pop()?.clear();
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  globalThis.requestAnimationFrame = originalRaf;
  window.requestAnimationFrame = originalWindowRaf;
  if (originalIdle) globalThis.requestIdleCallback = originalIdle;
  window.localStorage.removeItem(INSTALL_HINT_KEY);
});

afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

const flushMicrotasks = async () => {
  for (let index = 0; index < 80; index++) await Promise.resolve();
};

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await flushMicrotasks();
  });
}

function dispatchInstallPrompt(): void {
  const event = new Event("beforeinstallprompt", {
    cancelable: true,
  }) as InstallPromptTestEvent;
  event.prompt = async () => {};
  event.userChoice = Promise.resolve({ outcome: "dismissed" });
  window.dispatchEvent(event);
}

async function renderInRouter(node: ReactNode) {
  const rootRoute = createRootRoute({ component: () => node });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const mounted: Array<ReturnType<typeof render>> = [];
  await act(async () => {
    mounted.push(render(<RouterProvider router={router} />));
  });
  const view = mounted[0];
  if (!view) throw new Error("test render did not mount");
  return view;
}

async function renderStandaloneInstallHint() {
  return renderInRouter(<InstallHint />);
}

async function renderShellWithInstallHint() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  activeQueryClients.push(queryClient);
  return renderInRouter(
    <QueryClientProvider client={queryClient}>
      <GlassShell scope="app" sidebar={<div data-testid="sidebar-standin" />}>
        <div data-testid="chat-standin">模型名不对，先改回正确模型</div>
      </GlassShell>
    </QueryClientProvider>,
  );
}

test("× dismiss is permanent", () => {
  expect(installHintDismissed()).toBe(false);
  rememberInstallHintDismiss();
  expect(installHintDismissed()).toBe(true);
});

test("install cancel snoozes for 14 days", () => {
  rememberInstallHintSnooze();
  expect(installHintDismissed()).toBe(true);
  const stored = window.localStorage.getItem(INSTALL_HINT_KEY);
  if (!stored) throw new Error("install hint snooze was not stored");
  const raw = JSON.parse(stored) as { snoozeUntil?: number };
  expect(raw.snoozeUntil).toBeGreaterThan(
    Date.now() + 13 * 24 * 60 * 60 * 1000,
  );
});

test("点「安装」后在浏览器确认里取消：组件接线仍写 14 天暂避", async () => {
  jest.useFakeTimers();
  dispatchInstallPrompt();
  const view = await renderStandaloneInstallHint();
  await advance(8000);

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: /安装 ChisaBot 应用/ }));
    await flushMicrotasks();
  });
  expect(installHintDismissed()).toBe(true);
  const stored = window.localStorage.getItem(INSTALL_HINT_KEY);
  if (!stored) throw new Error("install cancel did not store a snooze");
  const raw = JSON.parse(stored) as { snoozeUntil?: number };
  expect(raw.snoozeUntil).toBeGreaterThan(
    Date.now() + 13 * 24 * 60 * 60 * 1000,
  );

  await advance(160);
  expect(view.queryByText("安装 ChisaBot 应用")).toBeNull();
});

test("浏览器可安装时 8 秒后出现；× 永久关闭，重挂不再出现", async () => {
  jest.useFakeTimers();
  dispatchInstallPrompt();
  const first = await renderStandaloneInstallHint();

  expect(first.queryByText("安装 ChisaBot 应用")).toBeNull();
  await advance(7999);
  expect(first.queryByText("安装 ChisaBot 应用")).toBeNull();
  await advance(1);
  expect(first.getByText("安装 ChisaBot 应用")).toBeTruthy();

  await act(async () => {
    fireEvent.click(first.getByRole("button", { name: "不再提示安装" }));
    await flushMicrotasks();
  });
  await advance(160);
  expect(first.queryByText("安装 ChisaBot 应用")).toBeNull();
  expect(installHintDismissed()).toBe(true);
  first.unmount();

  const again = await renderStandaloneInstallHint();
  await advance(9000);
  expect(again.queryByText("安装 ChisaBot 应用")).toBeNull();
});

test("安装胶囊挂在对话列自己的布局流里，而不是壳外 fixed 浮层", async () => {
  jest.useFakeTimers();
  dispatchInstallPrompt();
  const view = await renderShellWithInstallHint();

  // AfterIdle 先挂懒加载块，懒加载块自己的 8 秒首次出现计时随后开始。
  for (let round = 0; round < 4; round++) await advance(1);
  await advance(8000);
  for (let round = 0; round < 4; round++) await advance(1);

  const hint = view.container.querySelector(".install-hint");
  expect(hint).not.toBeNull();
  expect(hint?.parentElement?.classList.contains("glass-main")).toBe(true);
  const chat = view.getByTestId("chat-standin");
  expect(hint?.compareDocumentPosition(chat)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

function browserExecutable(): string {
  const candidates = [
    process.env.CHISABOT_VERIFY_BROWSER_PATH,
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error(
    "install-hint geometry test needs a local Chrome/Chromium executable",
  );
}

const GEOMETRY_TARGETS = [
  ".glass-shell",
  ".glass-body",
  ".glass-main",
  ".install-hint",
];

function selectorIsRelevant(selector: string): boolean {
  return GEOMETRY_TARGETS.some((target) => selector.includes(target));
}

function ruleIsRelevant(node: CssNode): boolean {
  return node.type === "Rule" && selectorIsRelevant(generate(node.prelude));
}

/** 只抽真实样式表里的外壳 / 胶囊规则；Tailwind 工具类在夹具里用等价 inline style 补足。 */
function shellAndInstallCss(): string {
  const source = readFileSync(
    join(import.meta.dir, "../src/styles.css"),
    "utf8",
  );
  const ast = parse(source) as StyleSheet;
  const selected: string[] = [];
  ast.children.forEach((node) => {
    if (ruleIsRelevant(node)) {
      selected.push(generate(node));
      return;
    }
    if (
      node.type === "Atrule" &&
      (node.name === "media" || node.name === "supports") &&
      node.block
    ) {
      let relevant = false;
      walk(node.block, (child) => {
        if (ruleIsRelevant(child)) relevant = true;
      });
      if (relevant) selected.push(generate(node));
    }
  });
  return selected.join("\n");
}

test("实机布局：胶囊可见时对话首行顶边不得低于胶囊底边（不依赖 body 属性旁路）", async () => {
  const browser = await chromium.launch({
    executablePath: browserExecutable(),
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
* { box-sizing: border-box; }
html, body { margin: 0; width: 100%; height: 100%; }
body { font-family: system-ui, sans-serif; }
${shellAndInstallCss()}
/* 验收长期稳定状态，不测入场帧。 */
.install-hint { animation: none !important; }
</style>
</head>
<body>
<div data-slot="sidebar-wrapper" class="glass-shell" style="display:flex;min-height:100svh;height:100svh;width:100%;overflow:hidden">
  <div class="glass-body" style="position:relative;display:flex;min-height:0;min-width:0;flex:1;overflow:hidden">
    <main class="glass-main" style="display:flex;min-height:0;min-width:0;flex:1;flex-direction:column;overflow:hidden">
      <div class="install-hint" data-surface="elevated" data-state="open" role="status">
        <div class="install-hint-row">
          <button class="install-hint-main" type="button">
            <span class="install-hint-t">安装 ChisaBot 应用</span>
            <span class="install-hint-go">安装</span>
          </button>
          <button aria-label="不再提示安装" class="install-hint-x" type="button">×</button>
        </div>
      </div>
      <div class="glass-main-content" style="display:flex;min-height:0;min-width:0;flex:1;flex-direction:column">
        <div data-testid="chat-transcript" style="position:relative;flex:1;min-height:0;overflow:hidden">
          <div id="first-line" style="position:absolute;top:0;left:24px">模型名不对，先改回正确模型</div>
        </div>
      </div>
    </main>
  </div>
</div>
</body>
</html>`;
    await page.setContent(html, { waitUntil: "load" });
    const metrics = await page.evaluate(() => {
      const rectOf = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`fixture missing ${selector}`);
        const rect = element.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        };
      };
      const elementOf = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`fixture missing ${selector}`);
        return element;
      };
      const hintStyle = getComputedStyle(elementOf(".install-hint"));
      return {
        hint: rectOf(".install-hint"),
        firstLine: rectOf("#first-line"),
        content: rectOf(".glass-main-content"),
        hintPosition: hintStyle.position,
        bodyPaddingTop: getComputedStyle(elementOf(".glass-body")).paddingTop,
      };
    });
    expect(metrics.firstLine.top).toBeGreaterThanOrEqual(metrics.hint.bottom);
    expect(metrics.content.top).toBeGreaterThanOrEqual(metrics.hint.bottom);
  } finally {
    await browser.close();
  }
});
