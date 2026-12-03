/**
 * PR #516 r4：任务卡片 QA r3 的 P2（步骤审批 409/404）与全部 P3。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { panelSheetFinalFocus } from "@/components/panels/panel-rail";
import {
  isStaleActionError,
  railQueryFailed,
  railQueryLoading,
  TasksRailCard,
  workflowRunDescription,
} from "@/components/panels/tasks-rail-card";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ClientError } from "@/lib/client";
import { taskCenterKeys } from "@/lib/task-center-api";
import {
  WorkflowSaveError,
  workflowKeys,
  workflowLibraryQueryOptions,
  workflowsApi,
} from "@/lib/workflows";
import type {
  TaskCenterDecision,
  TaskCenterSnapshot,
  TaskCenterTask,
} from "../../shared/task-center";
import type { WorkflowRunView } from "../../shared/workflows";
import {
  FAMILY_IDS,
  lastDecl,
  materialsCss,
  stylesCss,
  tokenColor,
  tokensCss,
} from "./contrast-model";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});
const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const railCss = readFileSync(
  join(import.meta.dir, "../src/components/panels/tasks-rail-card.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

function emptySnapshot(over: Partial<TaskCenterSnapshot> = {}) {
  return {
    running: true,
    concurrency: 2,
    counts: {
      inbox: 0,
      queued: 0,
      planning: 0,
      running: 0,
      waiting_dependencies: 0,
      waiting_approval: 0,
      paused: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
    },
    tasks: [],
    outbox: [],
    sources: [],
    ...over,
  } as TaskCenterSnapshot;
}

const decision: TaskCenterDecision = {
  id: "dec-1",
  taskId: "task-1",
  ownerUserId: "u1",
  taskVersion: 1,
  summary: "准备向团队群发送研发周报草稿",
  proposedAction: {
    title: "发送周报至研发频道",
    description: "发送整理好的周报 Markdown",
    executor: "bot",
    risk: "external",
  },
  status: "pending",
  createdAt: "2026-11-06T16:04:00.000Z",
  decidedAt: null,
  notificationError: null,
} as TaskCenterDecision;

const runningTask: TaskCenterTask = {
  id: "task-1",
  ownerUserId: "u1",
  agentId: null,
  title: "整理本周研发进展报告",
  description: "汇总各仓库 PR 与发布状态",
  category: "project",
  level: 3,
  assessment: "正在汇总",
  risk: "internal",
  status: "running",
  executor: "bot",
  workspace: null,
  sourceId: null,
  sourceRef: null,
  sourceUrl: null,
  parentId: null,
  dependencies: [],
  planPrepared: true,
  priority: 1,
  attempts: 1,
  maxAttempts: 3,
  timeoutSeconds: 300,
  summary: "正在抓取最近提交记录…",
  artifacts: [],
  usage: {},
  error: null,
  createdAt: "2026-11-06T16:00:00.000Z",
  updatedAt: "2026-11-06T16:05:00.000Z",
  startedAt: "2026-11-06T16:01:00.000Z",
  finishedAt: null,
  nextAttemptAt: "2026-11-06T16:00:00.000Z",
  leaseExpiresAt: null,
  version: 1,
};

function step(id: string, status: WorkflowRunView["steps"][number]["status"]) {
  return {
    id,
    name: `步骤 ${id}`,
    roleKey: "dev",
    roleName: "开发",
    botId: "b1",
    botName: "Chisa",
    status,
    output: "",
    tokens: 0,
    skills: [],
  };
}

function run(
  over: Partial<WorkflowRunView> & Pick<WorkflowRunView, "steps">,
): WorkflowRunView {
  return {
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "发布前验收流水线",
    icon: "",
    status: "running",
    source: "chat",
    inputs: {},
    usage: { tokens: 0, steps: 0, elapsedMs: 0 },
    limits: {
      maxTokens: 60000,
      maxSteps: 10,
      timeLimitMinutes: 20,
      stepTimeoutMinutes: 5,
    },
    outputFormat: "markdown",
    output: null,
    error: null,
    createdAt: "2026-11-06T16:02:00.000Z",
    startedAt: "2026-11-06T16:02:01.000Z",
    finishedAt: null,
    tools: {},
    ...over,
  } as WorkflowRunView;
}

function staticClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        refetchInterval: false,
      },
    },
  });
}

async function renderRail(queryClient: QueryClient) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <TaskCenterProvider>
          <TasksRailCard />
        </TaskCenterProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/tasks",
        component: () => null,
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/workflows/runs/$runId",
        component: () => null,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  await settleReactWork();
  return view;
}

// ---------- WCAG 对比度（不跑浏览器，按 styles.css 的真实令牌算） ----------
type RGB = [number, number, number];
function hex(v: string): RGB {
  const m = v.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) throw new Error(`not a hex color: ${v}`);
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const mix = (a: RGB, b: RGB, p: number): RGB =>
  [0, 1, 2].map((i) => a[i] * p + b[i] * (1 - p)) as RGB;
function luminance([r, g, b]: RGB) {
  const ch = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}
function contrast(a: RGB, b: RGB) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}
function lab([r, g, b]: RGB): [number, number, number] {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r),
    G = lin(g),
    B = lin(b);
  const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? t ** (1 / 3) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
/** CIEDE2000，与 QA r4 contrast4.py 同一套公式。 */
function deltaE2000(c1: RGB, c2: RGB) {
  const [L1, a1, b1] = lab(c1);
  const [L2, a2, b2] = lab(c2);
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = (Math.atan2(b1, a1p) * 180) / Math.PI;
  const h2p = (Math.atan2(b2, a2p) * 180) / Math.PI;
  const h1 = (h1p + 360) % 360;
  const h2 = (h2p + 360) % 360;
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp =
      Math.abs(h2 - h1) <= 180
        ? h2 - h1
        : h2 - h1 > 180
          ? h2 - h1 - 360
          : h2 - h1 + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * (Math.PI / 180));
  const Lbp = (L1 + L2) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hbp = h1 + h2;
  if (C1p * C2p === 0) hbp = h1 + h2;
  else if (Math.abs(h1 - h2) <= 180) hbp = (h1 + h2) / 2;
  else hbp = h1 + h2 < 360 ? (h1 + h2 + 360) / 2 : (h1 + h2 - 360) / 2;
  const T =
    1 -
    0.17 * Math.cos(((hbp - 30) * Math.PI) / 180) +
    0.24 * Math.cos((2 * hbp * Math.PI) / 180) +
    0.32 * Math.cos(((3 * hbp + 6) * Math.PI) / 180) -
    0.2 * Math.cos(((4 * hbp - 63) * Math.PI) / 180);
  const dth = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin((2 * dth * Math.PI) / 180) * Rc;
  return Math.sqrt(
    (dLp / Sl) ** 2 +
      (dCp / Sc) ** 2 +
      (dHp / Sh) ** 2 +
      Rt * (dCp / Sc) * (dHp / Sh),
  );
}
/** `color-mix(in srgb, var(--x) N%, var(--ink-1))` 里的百分比。 */
function mixPercent(body: string, prop: string, source: string) {
  const m = body.match(
    new RegExp(
      `${prop}:\\s*color-mix\\(in srgb, var\\(${source}\\) (\\d+)%, var\\(--ink-1\\)\\)`,
    ),
  );
  if (!m) throw new Error(`${prop} is not a color-mix of ${source}`);
  return Number(m[1]) / 100;
}
function ruleBody(selector: string) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = railCss.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`missing rule ${selector}`);
  return m[1];
}

describe("P3-1 状态胶囊文字对比度 ≥ 4.5", () => {
  test("状态字和出错说明都用 --task-tone-text，图标仍用原色调", () => {
    expect(ruleBody(".task-rail-item")).toContain(
      "--task-tone: var(--task-info);",
    );
    expect(ruleBody(".task-rail-status")).toContain(
      "color: var(--task-tone-text);",
    );
    expect(ruleBody(".task-rail-description[data-error]")).toContain(
      "color: var(--task-tone-text);",
    );
    expect(ruleBody(".task-rail-status svg")).toContain(
      "color: var(--task-tone-icon);",
    );
    // --task-info 统一托管于 tokens.css，绝不随主题改写
    expect(lastDecl(tokensCss, ":root", "--task-info")).toBeTruthy();
    expect(lastDecl(tokensCss, "html.dark", "--task-info")).toBeTruthy();
    for (const id of FAMILY_IDS) {
      expect(
        lastDecl(tokensCss, `html[data-theme="${id}"]`, "--task-info"),
      ).toBeUndefined();
      expect(
        lastDecl(tokensCss, `html.dark[data-theme="${id}"]`, "--task-info"),
      ).toBeUndefined();
    }
  });

  test("浅色 / 深色 × 默认与 6 种配色 × 5 种色调，在最差的卡片底色上都 ≥ 4.5:1", () => {
    const textMix = mixPercent(
      ruleBody(".task-rail-item"),
      "--task-tone-text",
      "--task-tone",
    );
    const toneMix = (tone: string, token: string) =>
      mixPercent(
        ruleBody(`.task-rail-item[data-tone="${tone}"]`),
        "--task-tone",
        token,
      );
    const modes = [
      {
        name: "light",
        root: ":root",
        // QA r2 默认配色最暗胶囊底是 (217,229,246)；r3 换配色后最暗是 aurora crystal
        // (195,171,220)、sakura crystal (230,170,187)、ocean liquid (157,205,219)。
        // CB-140：族令牌改由 deriveSeed 写 DOM，这组底色仍是已量到的最差情形兜底。
        backgrounds: [
          [255, 255, 255],
          [217, 229, 246],
          [200, 212, 230],
          [195, 171, 220],
          [230, 170, 187],
          [157, 205, 219],
        ] as RGB[],
        inks: ["#0f172a", "#111a2b"],
      },
      {
        name: "dark",
        root: ".dark",
        // 深色下量到的胶囊底在 (29–36, 35–40, 48–53) 之间；再往亮处留出余量。
        backgrounds: [
          [0, 0, 0],
          [36, 40, 53],
          [56, 62, 78],
        ] as RGB[],
        inks: ["#e9eef8", "#f8fafc"],
      },
    ];
    const failures: string[] = [];
    let worst = Number.POSITIVE_INFINITY;
    for (const mode of modes) {
      const scheme = mode.name as "light" | "dark";
      const token = (name: string): RGB => {
        const [r, g, b] = tokenColor("sky", scheme, name);
        return [r, g, b];
      };
      for (const inkHex of mode.inks) {
        const ink = hex(inkHex);
        const muted = mix(
          ink,
          mode.name === "light" ? [255, 255, 255] : [16, 25, 44],
          0.76,
        );
        // 信息蓝固定用 --task-info，不跟主题改写 --accent-ink。
        const info = token("--task-info");
        const tones: [string, RGB][] = [
          ["info", info],
          ["warning", mix(token("--warn"), ink, toneMix("warning", "--warn"))],
          [
            "success",
            mix(token("--success"), ink, toneMix("success", "--success")),
          ],
          [
            "danger",
            mix(token("--danger"), ink, toneMix("danger", "--danger")),
          ],
          ["neutral", muted],
        ];
        for (const [toneName, tone] of tones) {
          const text = mix(tone, ink, textMix);
          for (const bg of mode.backgrounds) {
            const chip = mix(tone, bg, 0.09);
            const ratio = contrast(text, chip);
            worst = Math.min(worst, ratio);
            if (ratio < 4.5)
              failures.push(
                `${mode.name} ink=${inkHex} ${toneName} bg=${bg.join(",")} ${ratio.toFixed(2)}`,
              );
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(worst).toBeGreaterThanOrEqual(4.5);
  });

  test("状态图标在标签底上对比度均 ≥ 3:1，并保持原色相", () => {
    const iconMix = mixPercent(
      ruleBody(".task-rail-item"),
      "--task-tone-icon",
      "--task-tone",
    );
    expect(iconMix).toBeGreaterThan(0.4);
    expect(iconMix).toBeLessThan(1);
    const textMix = mixPercent(
      ruleBody(".task-rail-item"),
      "--task-tone-text",
      "--task-tone",
    );
    expect(iconMix).toBeGreaterThan(textMix);
    const toneMix = (tone: string, token: string) =>
      mixPercent(
        ruleBody(`.task-rail-item[data-tone="${tone}"]`),
        "--task-tone",
        token,
      );
    const modes = [
      {
        name: "light",
        root: ":root",
        backgrounds: [
          [255, 255, 255],
          [217, 229, 246],
          [200, 212, 230],
          [195, 171, 220],
          [230, 170, 187],
          [157, 205, 219],
        ] as RGB[],
        inks: ["#0f172a", "#111a2b"],
      },
      {
        name: "dark",
        root: ".dark",
        backgrounds: [
          [0, 0, 0],
          [36, 40, 53],
          [56, 62, 78],
        ] as RGB[],
        inks: ["#e9eef8", "#f8fafc"],
      },
    ];
    const failures: string[] = [];
    let worst = Number.POSITIVE_INFINITY;
    for (const mode of modes) {
      const scheme = mode.name as "light" | "dark";
      const token = (name: string): RGB => {
        const [r, g, b] = tokenColor("sky", scheme, name);
        return [r, g, b];
      };
      for (const inkHex of mode.inks) {
        const ink = hex(inkHex);
        const muted = mix(
          ink,
          mode.name === "light" ? [255, 255, 255] : [16, 25, 44],
          0.76,
        );
        const tones: [string, RGB][] = [
          ["info", token("--task-info")],
          ["warning", mix(token("--warn"), ink, toneMix("warning", "--warn"))],
          [
            "success",
            mix(token("--success"), ink, toneMix("success", "--success")),
          ],
          [
            "danger",
            mix(token("--danger"), ink, toneMix("danger", "--danger")),
          ],
          ["neutral", muted],
        ];
        for (const [toneName, tone] of tones) {
          const icon = mix(tone, ink, iconMix);
          for (const bg of mode.backgrounds) {
            const chip = mix(tone, bg, 0.09);
            const ratio = contrast(icon, chip);
            worst = Math.min(worst, ratio);
            if (ratio < 3)
              failures.push(
                `${mode.name} ink=${inkHex} ${toneName} bg=${bg.join(",")} ${ratio.toFixed(2)}`,
              );
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(worst).toBeGreaterThanOrEqual(3);
  });

  test("6 套配色下状态字最小 CIEDE2000 ≥ 3.7（不含 paused/cancelled）", () => {
    const textMix = mixPercent(
      ruleBody(".task-rail-item"),
      "--task-tone-text",
      "--task-tone",
    );
    const toneMix = (tone: string, token: string) =>
      mixPercent(
        ruleBody(`.task-rail-item[data-tone="${tone}"]`),
        "--task-tone",
        token,
      );
    expect(FAMILY_IDS.length).toBe(6);

    const modes = [
      { name: "light", root: ":root", inks: ["#0f172a", "#111a2b"] },
      { name: "dark", root: ".dark", inks: ["#e9eef8", "#f8fafc"] },
    ];
    const pairs: { de: number; label: string }[] = [];
    for (const mode of modes) {
      const scheme = mode.name as "light" | "dark";
      const token = (name: string): RGB => {
        const [r, g, b] = tokenColor("sky", scheme, name);
        return [r, g, b];
      };
      for (const inkHex of mode.inks) {
        const ink = hex(inkHex);
        const muted = mix(
          ink,
          mode.name === "light" ? [255, 255, 255] : [16, 25, 44],
          0.76,
        );
        const tones: [string, RGB][] = [
          ["active", token("--task-info")],
          [
            "attention",
            mix(token("--warn"), ink, toneMix("warning", "--warn")),
          ],
          [
            "success",
            mix(token("--success"), ink, toneMix("success", "--success")),
          ],
          [
            "danger",
            mix(token("--danger"), ink, toneMix("danger", "--danger")),
          ],
          ["paused", muted],
          ["cancelled", muted],
        ];
        const texts = tones.map(
          ([n, c]) => [n, mix(c, ink, textMix)] as [string, RGB],
        );
        for (let i = 0; i < texts.length; i++) {
          for (let j = i + 1; j < texts.length; j++) {
            const [a, ca] = texts[i]!;
            const [b, cb] = texts[j]!;
            if (
              (a === "paused" && b === "cancelled") ||
              (a === "cancelled" && b === "paused")
            ) {
              continue;
            }
            const de = deltaE2000(ca, cb);
            pairs.push({
              de,
              label: `${mode.name} ink=${inkHex} ${a}/${b}`,
            });
          }
        }
      }
    }
    const min = pairs.reduce((m, p) => (p.de < m.de ? p : m));
    expect(min.de).toBeGreaterThanOrEqual(3.7);
  });
});

describe("P3-2 出错后的后台轮询不再闪骨架屏", () => {
  test("railQueryFailed / railQueryLoading 的判定", () => {
    // 首次加载
    expect(
      railQueryLoading({
        isPending: true,
        isError: false,
        data: undefined,
        errorUpdateCount: 0,
      }),
    ).toBe(true);
    // 报错后轮询重拉：TanStack 把 status 改回 pending，但仍算失败、不出骨架
    const refetchingAfterError = {
      isPending: true,
      isError: false,
      data: undefined,
      errorUpdateCount: 1,
    };
    expect(railQueryFailed(refetchingAfterError)).toBe(true);
    expect(railQueryLoading(refetchingAfterError)).toBe(false);
    // 有数据后再报错：失败，但不出骨架
    expect(
      railQueryFailed({ isError: true, data: { x: 1 }, errorUpdateCount: 2 }),
    ).toBe(true);
    // 恢复后：不算失败
    expect(
      railQueryFailed({ isError: false, data: { x: 1 }, errorUpdateCount: 2 }),
    ).toBe(false);
  });

  test("任务接口 500 后，后台重拉期间提示一直在、骨架屏不出现", async () => {
    let snapshotCalls = 0;
    let releaseSecond: (() => void) | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/workflows"))
        return Response.json({ presets: [], mine: [], runs: [] });
      if (url.endsWith("/api/task-center")) {
        snapshotCalls += 1;
        if (snapshotCalls >= 2)
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
        return Response.json({ error: "x" }, { status: 500 });
      }
      if (url.includes("/api/confirmations/requests"))
        return Response.json({ requests: [], nextCursor: null });
      if (url.endsWith("/api/workers")) return Response.json({ workers: [] });
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
        },
      },
    });
    const view = await renderRail(queryClient);
    const rail = view.getByTestId("tasks-rail-card");
    await waitFor(() =>
      expect(rail.querySelector(".task-rail-notice")).not.toBeNull(),
    );
    expect(rail.querySelector(".task-rail-notice")?.textContent).toContain(
      "任务暂时无法刷新",
    );
    expect(rail.querySelector(".task-rail-loading")).toBeNull();

    // 模拟 5 秒轮询那一次重拉，并让它挂着
    await act(async () => {
      void queryClient.refetchQueries({ queryKey: taskCenterKeys.snapshot });
    });
    await settleReactWork();
    expect(
      queryClient.getQueryState(taskCenterKeys.snapshot)?.fetchStatus,
    ).toBe("fetching");
    expect(queryClient.getQueryState(taskCenterKeys.snapshot)?.status).toBe(
      "pending",
    );
    expect(rail.querySelector(".task-rail-notice")).not.toBeNull();
    expect(rail.querySelector(".task-rail-loading")).toBeNull();
    // 重试按钮也不跟着后台轮询转圈
    expect(
      rail
        .querySelector(".task-rail-notice [data-slot='button']")
        ?.getAttribute("data-btn-state"),
    ).not.toBe("pending");
    // 也不会掉回完整空态
    expect(rail.querySelector(".task-rail-empty")).toBeNull();

    await act(async () => {
      releaseSecond?.();
    });
    await settleReactWork();
    expect(rail.querySelector(".task-rail-notice")).not.toBeNull();
    expect(rail.querySelector(".task-rail-loading")).toBeNull();
  });

  test("工作流库在失败或尚无数据时仍会轮询，好让出错提示自动消失", () => {
    const interval = workflowLibraryQueryOptions().refetchInterval;
    expect(typeof interval).toBe("function");
    const fn = interval as (query: {
      state: {
        status: string;
        data:
          | { presets: unknown[]; mine: unknown[]; runs: unknown[] }
          | undefined;
        errorUpdateCount: number;
      };
    }) => number | false;
    expect(
      fn({
        state: { status: "pending", data: undefined, errorUpdateCount: 0 },
      }),
    ).toBe(false);
    expect(
      fn({ state: { status: "error", data: undefined, errorUpdateCount: 1 } }),
    ).toBe(5_000);
    expect(
      fn({
        state: { status: "pending", data: undefined, errorUpdateCount: 1 },
      }),
    ).toBe(5_000);
    expect(
      fn({
        state: {
          status: "error",
          data: { presets: [], mine: [], runs: [] },
          errorUpdateCount: 1,
        },
      }),
    ).toBe(5_000);
    expect(
      fn({
        state: {
          status: "success",
          data: { presets: [], mine: [], runs: [] },
          errorUpdateCount: 0,
        },
      }),
    ).toBe(false);
  });

  test("任务和工作流同时 500，恢复成功后提示自动消失、不必点重试", async () => {
    let fail = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/workflows") || url.endsWith("/api/task-center")) {
        if (fail) return Response.json({ error: "x" }, { status: 500 });
        if (url.endsWith("/api/workflows")) {
          return Response.json({ presets: [], mine: [], runs: [] });
        }
        return Response.json(emptySnapshot());
      }
      if (url.includes("/api/confirmations/requests"))
        return Response.json({ requests: [], nextCursor: null });
      if (url.endsWith("/api/workers")) return Response.json({ workers: [] });
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
        },
      },
    });
    const view = await renderRail(queryClient);
    const rail = view.getByTestId("tasks-rail-card");
    await waitFor(() =>
      expect(rail.querySelector(".task-rail-notice")?.textContent).toContain(
        "任务和工作流暂时无法刷新",
      ),
    );
    fail = false;
    await act(async () => {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: taskCenterKeys.snapshot }),
        queryClient.refetchQueries({ queryKey: workflowKeys.library }),
      ]);
    });
    await waitFor(() =>
      expect(rail.querySelector(".task-rail-notice") === null).toBe(true),
    );
  });
});

describe("P3-3 工作流卡片的可读名称是一句完整的话", () => {
  test("读「已完成 2/5 步」，可见标签行和进度条对读屏隐藏", async () => {
    const queryClient = staticClient();
    queryClient.setQueryData(taskCenterKeys.snapshot, emptySnapshot());
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [
        run({
          steps: [
            step("a", "succeeded"),
            step("b", "skipped"),
            step("c", "running"),
            step("d", "pending"),
            step("e", "pending"),
          ],
        }),
      ],
    });
    const view = await renderRail(queryClient);
    const link = view.container.querySelector<HTMLButtonElement>(
      'article[data-kind="workflow"] button.task-rail-item-link',
    )!;
    expect(link.querySelector(".sr-only")?.textContent).toBe("已完成 2/5 步");
    const label = link.querySelector(".task-rail-progress-label")!;
    expect(label.getAttribute("aria-hidden")).toBe("true");
    const progress = link.querySelector("progress")!;
    expect(progress.getAttribute("aria-hidden")).toBe("true");
    expect(progress.hasAttribute("aria-label")).toBe(false);
    expect(progress.getAttribute("value")).toBe("40");

    // 模拟读屏取可读名称：去掉 aria-hidden 子树后的文字
    const clone = link.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]'))
      hidden.remove();
    const name = clone.textContent ?? "";
    expect(name).toContain("已完成 2/5 步");
    expect(name).not.toContain("步骤进度");
    expect(name).not.toMatch(/\b40\b/);
    expect(name.match(/2\/5/g)).toHaveLength(1);
  });
});

describe("P3-4 步骤都结束但运行还没收尾", () => {
  test("文案按状态区分", () => {
    const done = run({
      steps: [
        step("a", "succeeded"),
        step("b", "skipped"),
        step("c", "succeeded"),
      ],
    });
    expect(workflowRunDescription(done, 3)).toBe("步骤已全部完成，正在收尾…");
    const endedWithFailure = run({
      steps: [step("a", "succeeded"), step("b", "failed")],
    });
    expect(workflowRunDescription(endedWithFailure, 1)).toBe(
      "步骤已结束，正在收尾…",
    );
    expect(
      workflowRunDescription(
        run({ steps: [step("a", "succeeded"), step("b", "running")] }),
        1,
        { name: "步骤 b" },
      ),
    ).toBe("当前：步骤 b");
    expect(
      workflowRunDescription(
        run({ status: "queued", steps: [step("a", "pending")] }),
        0,
      ),
    ).toBe("等待工作流开始");
    expect(workflowRunDescription(run({ steps: [] }), 0)).toBe("准备执行步骤…");
    expect(
      workflowRunDescription(
        run({ steps: [step("a", "succeeded"), step("b", "pending")] }),
        1,
      ),
    ).toBe("准备执行步骤…");
  });

  test("卡片上显示「正在收尾」，不再是「准备执行步骤…」", async () => {
    const queryClient = staticClient();
    queryClient.setQueryData(taskCenterKeys.snapshot, emptySnapshot());
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [
        run({
          steps: [
            step("a", "succeeded"),
            step("b", "succeeded"),
            step("c", "succeeded"),
          ],
        }),
      ],
    });
    const view = await renderRail(queryClient);
    const card = view.container.querySelector('article[data-kind="workflow"]')!;
    expect(card.textContent).toContain("步骤已全部完成，正在收尾…");
    expect(card.textContent).not.toContain("准备执行步骤");
  });
});

describe("P3-5 审批返回 409 后卡片立刻消失", () => {
  test("isStaleActionError 认 ClientError 和 WorkflowSaveError 的 409 / 404", () => {
    expect(isStaleActionError(new ClientError("已处理", 409))).toBe(true);
    expect(isStaleActionError(new ClientError("不存在", 404))).toBe(true);
    expect(isStaleActionError(new ClientError("坏了", 500))).toBe(false);
    expect(isStaleActionError(new Error("网络"))).toBe(false);
    expect(
      isStaleActionError(
        new WorkflowSaveError("这一步现在不需要审批。", [], 409),
      ),
    ).toBe(true);
    expect(
      isStaleActionError(new WorkflowSaveError("找不到这次运行。", [], 404)),
    ).toBe(true);
    expect(
      isStaleActionError(new WorkflowSaveError("保存失败", ["缺标题"], 400)),
    ).toBe(false);
    expect(isStaleActionError(new WorkflowSaveError("挂了", [], 500))).toBe(
      false,
    );
  });

  test("断网时工作流请求给出中文提示，不露 Failed to fetch", async () => {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    try {
      await workflowsApi.approve("run-1", "step-1", "approve");
      throw new Error("should have failed");
    } catch (err) {
      expect(err).toBeInstanceOf(WorkflowSaveError);
      expect((err as WorkflowSaveError).message).toBe(
        "无法连接到服务器，请重试。",
      );
      expect((err as WorkflowSaveError).message).not.toMatch(
        /Failed to fetch/i,
      );
    }
  });

  test("点批准拿到 409：不等轮询，卡片马上拿掉并重新拉取", async () => {
    const posts: string[] = [];
    let snapshotGets = 0;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json(
          { error: "这条确认请求已经处理。" },
          { status: 409 },
        );
      }
      if (url.endsWith("/api/task-center")) {
        snapshotGets += 1;
        // 刷新请求故意一直挂着：卡片消失不能依赖它返回
        return new Promise<Response>(() => {});
      }
      return Response.json({ presets: [], mine: [], runs: [] });
    }) as typeof fetch;
    const queryClient = staticClient();
    queryClient.setQueryData(
      taskCenterKeys.snapshot,
      emptySnapshot({ outbox: [decision] }),
    );
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [],
    });
    const view = await renderRail(queryClient);
    expect(view.container.textContent).toContain("发送周报至研发频道");
    const approve = [
      ...view.container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("批准"))!;
    await act(async () => {
      fireEvent.click(approve);
    });
    // 只等 POST 的 409 落地（刷新请求一直挂着，所以卡片消失只能来自 409 的处理）
    await waitFor(() =>
      expect(view.container.textContent).not.toContain("发送周报至研发频道"),
    );
    await settleReactWork();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("/api/task-center/outbox/dec-1/decide");
    expect(
      queryClient.getQueryData<TaskCenterSnapshot>(taskCenterKeys.snapshot)
        ?.outbox,
    ).toEqual([]);
    expect(snapshotGets).toBeGreaterThanOrEqual(1);
  });

  test("点批准拿到 404：卡片马上拿掉并重新拉取", async () => {
    const posts: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json(
          { error: "这条确认请求已经处理。" },
          { status: 404 },
        );
      }
      if (url.endsWith("/api/task-center")) {
        return new Promise<Response>(() => {});
      }
      return Response.json({ presets: [], mine: [], runs: [] });
    }) as typeof fetch;
    const queryClient = staticClient();
    queryClient.setQueryData(
      taskCenterKeys.snapshot,
      emptySnapshot({ outbox: [decision] }),
    );
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [],
    });
    const view = await renderRail(queryClient);
    const approve = [
      ...view.container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("批准"))!;
    await act(async () => {
      fireEvent.click(approve);
    });
    await waitFor(() =>
      expect(view.container.textContent).not.toContain("发送周报至研发频道"),
    );
    expect(posts[0]).toContain("/api/task-center/outbox/dec-1/decide");
    expect(
      queryClient.getQueryData<TaskCenterSnapshot>(taskCenterKeys.snapshot)
        ?.outbox,
    ).toEqual([]);
  });

  test("点批准步骤拿到 409：卡片先留着，重新拉取后再一次换成运行中，中间不卸卡", async () => {
    const posts: string[] = [];
    let releaseLibrary: ((value: Response) => void) | undefined;
    const libraryPending = new Promise<Response>((resolve) => {
      releaseLibrary = resolve;
    });
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json(
          { error: "这一步现在不需要审批。" },
          { status: 409 },
        );
      }
      if (url.endsWith("/api/workflows")) {
        return libraryPending;
      }
      return Response.json(emptySnapshot());
    }) as typeof fetch;
    const waiting = run({
      status: "waiting_approval",
      steps: [step("a", "succeeded"), step("b", "waiting_approval")],
    });
    const continued = run({
      status: "running",
      steps: [step("a", "succeeded"), step("b", "running")],
    });
    const queryClient = staticClient();
    queryClient.setQueryData(taskCenterKeys.snapshot, emptySnapshot());
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [waiting],
    });
    const view = await renderRail(queryClient);
    const card = view.container.querySelector('article[data-kind="workflow"]')!;
    expect(card.textContent).toContain("等待审批");
    const approve = [
      ...view.container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("批准步骤"))!;
    await act(async () => {
      fireEvent.click(approve);
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toContain("/api/workflows/runs/run-1/approve");
    // 刷新还没回来：卡片必须还在，不能先从缓存拿掉。
    expect(card.isConnected).toBe(true);
    expect(view.container.textContent).toContain("发布前验收流水线");
    expect(
      queryClient
        .getQueryData<{ runs: { id: string }[] }>(workflowKeys.library)
        ?.runs.map((item) => item.id),
    ).toEqual(["run-1"]);
    await act(async () => {
      releaseLibrary!(
        Response.json({ presets: [], mine: [], runs: [continued] }),
      );
    });
    await waitFor(() => {
      expect(view.container.textContent).toContain("运行中");
      expect(view.container.textContent).not.toContain("等待审批");
    });
    expect(card.isConnected).toBe(true);
    expect(view.container.querySelector('article[data-kind="workflow"]')).toBe(
      card,
    );
  });

  test("点批准步骤拿到 404：等重新拉取完成后再拿掉卡片，中间不闪", async () => {
    const posts: string[] = [];
    let releaseLibrary: ((value: Response) => void) | undefined;
    const libraryPending = new Promise<Response>((resolve) => {
      releaseLibrary = resolve;
    });
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json({ error: "找不到这次运行。" }, { status: 404 });
      }
      if (url.endsWith("/api/workflows")) {
        return libraryPending;
      }
      return Response.json(emptySnapshot());
    }) as typeof fetch;
    const waiting = run({
      status: "waiting_approval",
      steps: [step("a", "succeeded"), step("b", "waiting_approval")],
    });
    const queryClient = staticClient();
    queryClient.setQueryData(taskCenterKeys.snapshot, emptySnapshot());
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [waiting],
    });
    const view = await renderRail(queryClient);
    const card = view.container.querySelector('article[data-kind="workflow"]')!;
    const approve = [
      ...view.container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("批准步骤"))!;
    await act(async () => {
      fireEvent.click(approve);
    });
    await waitFor(() =>
      expect(posts[0]).toContain("/api/workflows/runs/run-1/approve"),
    );
    expect(card.isConnected).toBe(true);
    expect(view.container.textContent).toContain("发布前验收流水线");
    await act(async () => {
      releaseLibrary!(Response.json({ presets: [], mine: [], runs: [] }));
    });
    await waitFor(() =>
      expect(view.container.textContent).not.toContain("发布前验收流水线"),
    );
    expect(card.isConnected).toBe(false);
    expect(
      queryClient.getQueryData<{ runs: { id: string }[] }>(workflowKeys.library)
        ?.runs,
    ).toEqual([]);
  });

  test("点暂停任务拿到 409：立刻重新拉取，卡片从进行中移到最近交付", async () => {
    const posts: string[] = [];
    const ended = {
      ...runningTask,
      status: "cancelled" as const,
      finishedAt: "2026-11-06T16:10:00.000Z",
      summary: "任务已经结束。",
    };
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json({ error: "任务已经结束。" }, { status: 409 });
      }
      if (url.endsWith("/api/task-center")) {
        return Response.json(
          emptySnapshot({
            tasks: [ended],
            counts: { ...emptySnapshot().counts, cancelled: 1 },
          }),
        );
      }
      return Response.json({ presets: [], mine: [], runs: [] });
    }) as typeof fetch;
    const queryClient = staticClient();
    queryClient.setQueryData(
      taskCenterKeys.snapshot,
      emptySnapshot({ tasks: [runningTask] }),
    );
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [],
    });
    const view = await renderRail(queryClient);
    expect(
      view.container.querySelector('article[data-kind="task"]'),
    ).not.toBeNull();
    const pause = [
      ...view.container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("暂停任务"))!;
    await act(async () => {
      fireEvent.click(pause);
    });
    await waitFor(() => {
      expect(
        view.container.querySelector('article[data-kind="task"]') === null,
      ).toBe(true);
      expect(
        view.container.querySelector('article[data-kind="recent"]') !== null,
      ).toBe(true);
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("/api/task-center/tasks/task-1/pause");
    expect(view.container.textContent).toContain("整理本周研发进展报告");
  });

  test("点暂停任务拿到 404：立刻重新拉取，进行中卡片消失", async () => {
    const posts: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json({ error: "任务已经不存在。" }, { status: 404 });
      }
      if (url.endsWith("/api/task-center")) {
        return Response.json(emptySnapshot());
      }
      return Response.json({ presets: [], mine: [], runs: [] });
    }) as typeof fetch;
    const queryClient = staticClient();
    queryClient.setQueryData(
      taskCenterKeys.snapshot,
      emptySnapshot({ tasks: [runningTask] }),
    );
    queryClient.setQueryData(workflowKeys.library, {
      presets: [],
      mine: [],
      runs: [],
    });
    const view = await renderRail(queryClient);
    const pause = [
      ...view.container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("暂停任务"))!;
    await act(async () => {
      fireEvent.click(pause);
    });
    await waitFor(() =>
      expect(view.container.textContent).not.toContain("整理本周研发进展报告"),
    );
    expect(posts[0]).toContain("/api/task-center/tasks/task-1/pause");
  });
});

describe("既有：面板抽屉关闭后焦点回到触发按钮", () => {
  test("panelSheetFinalFocus：打开者还在 → 它；否则 → 重新挂上的把手；都没有 → 交回默认", () => {
    document.body.innerHTML = "";
    expect(panelSheetFinalFocus(null)).toBe(true);

    const handle = document.createElement("button");
    handle.setAttribute("aria-controls", "chisabot-panel-sheet");
    document.body.append(handle);
    expect(panelSheetFinalFocus(null)).toBe(handle);

    const opener = document.createElement("button");
    document.body.append(opener);
    expect(panelSheetFinalFocus(opener)).toBe(opener);

    const sheet = document.createElement("div");
    sheet.id = "chisabot-panel-sheet";
    const inside = document.createElement("button");
    sheet.append(inside);
    document.body.append(sheet);
    expect(panelSheetFinalFocus(inside)).toBe(handle);

    opener.remove();
    expect(panelSheetFinalFocus(opener)).toBe(handle);
    document.body.innerHTML = "";
  });

  test("抽屉接上了 finalFocus，且在打开时记下打开者", () => {
    const rail = readFileSync(
      join(import.meta.dir, "../src/components/panels/panel-rail.tsx"),
      "utf8",
    );
    expect(rail).toContain("finalFocus={sheetFinalFocus}");
    expect(rail).toContain("panelSheetFinalFocus(sheetOpener.current)");
  });
});

describe("既有：实心按钮的图标固定 mix-blend-mode: normal 且无历史液态玻璃 blend 残留", () => {
  test("实心按钮里的 svg 固定 mix-blend-mode: normal，且样式表已彻底清除 --lg-blend", () => {
    const rule = stylesCss.match(
      /\[data-slot="button"\]\[data-variant="default"\] svg,[^{]*\{([^}]*)\}/,
    );
    expect(rule?.[1]).toContain("mix-blend-mode: normal");
    expect(stylesCss).not.toContain("--lg-blend");
    expect(materialsCss).not.toContain("--lg-blend");
    const idx = stylesCss.indexOf(
      '[data-slot="button"][data-variant="default"] svg',
    );
    expect(stylesCss.slice(idx - 400, idx)).toContain(
      '[data-slot="button"][data-variant="link"][data-btn-state="error"]',
    );
  });
});
