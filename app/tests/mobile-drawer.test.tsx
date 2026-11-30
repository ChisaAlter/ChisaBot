import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { CSSProperties } from "react";
import { RosterToggle } from "@/components/layout/roster-toggle";
import { Sidebar, SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { settleReactWork } from "./settle-react-work";

/**
 * 手机尺寸左栏抽屉（Hark 手机端）：一层面板、右边一块压暗的遮罩、点遮罩关抽屉、玻璃最多一层。
 *
 * DOM 部分渲染真的 <Sidebar>（窄窗口下它是 Base UI 的 Sheet）；「几层玻璃」要看样式表，这里读 styles.css：
 * 抽屉里只有面板自己的 .glass 会模糊，里面的列表卡片 / 账号卡把旧玻璃层的变量关掉，遮罩不模糊。
 */

const css = readFileSync(
  path.join(import.meta.dir, "../src/styles.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");
const materialsCss = readFileSync(
  path.join(import.meta.dir, "../src/styles/materials.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");
const noblurCss = readFileSync(
  path.join(import.meta.dir, "../src/perf-noblur.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");
const desktopDrawerCss = readFileSync(
  path.join(import.meta.dir, "../src/components/ui/sidebar-desktop-drawer.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  selector: string;
  body: string;
}

function rules(text: string): Rule[] {
  const out: Rule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push({ selector: m[1].trim().replace(/\s+/g, " "), body: m[2] });
  }
  return out;
}

const all = rules(css);
const blurs = (r: Rule) =>
  /(^|[;\s])backdrop-filter:\s*(?!\s|none)[^;]+/.test(r.body);
const DRAWER = /hk-drawer|\[data-mobile="true"\]/;

let originalMatchMedia: typeof window.matchMedia;

beforeAll(() => {
  GlobalRegistrator.register();
  originalMatchMedia = window.matchMedia;
  document.documentElement.setAttribute("data-phone", "");
  // 窄窗口 / 手机：useIsMobile() 为真，<Sidebar> 渲染成抽屉。
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  document.documentElement.setAttribute("data-phone", "");
});

afterAll(async () => {
  await settleReactWork();
  window.matchMedia = originalMatchMedia;
  document.documentElement.removeAttribute("data-phone");
  GlobalRegistrator.unregister();
});

function Opener() {
  const sidebar = useSidebar();
  return (
    <>
      <output>{sidebar.openMobile ? "open" : "closed"}</output>
      <button onClick={() => sidebar.setOpenMobile(true)} type="button">
        {"open"}
      </button>
    </>
  );
}

function renderDrawer() {
  const providerStyle = { "--sidebar-width": "276px" } as CSSProperties;
  const view = render(
    <SidebarProvider defaultOpen={false} style={providerStyle}>
      <Sidebar>
        <section className="glass-card glass-side-card">
          <div className="side-search-row">
            {"search"}
            <RosterToggle scope="app" />
          </div>
          <div className="glass-side-scroll">{"list"}</div>
        </section>
        <div className="glass-card acct-card">{"account"}</div>
      </Sidebar>
      <Opener />
    </SidebarProvider>,
  );
  act(() => {
    fireEvent.click(view.getByText("open"));
  });
  return view;
}

const drawer = () =>
  document.querySelector<HTMLElement>(
    '[data-slot="sidebar"][data-mobile="true"]',
  );
const overlay = () =>
  document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]');

test("the drawer is one panel: the only .glass layer is the panel itself", () => {
  renderDrawer();
  const panel = drawer();
  expect(panel).not.toBeNull();
  expect(panel?.classList.contains("glass")).toBe(true);
  expect(panel?.classList.contains("hk-drawer")).toBe(true);
  expect(panel?.querySelectorAll(".glass").length).toBe(0);
  // 列表、账号、关闭按钮都在同一块面板里。
  expect(panel?.querySelector(".glass-side-card")).not.toBeNull();
  expect(panel?.querySelector(".acct-card")).not.toBeNull();
  expect(
    panel?.querySelector('[data-testid="sidebar-drawer-close"]'),
  ).not.toBeNull();
  expect(panel?.querySelector('[aria-label="收起机器人列表"]')).toBeNull();
});

test("a narrow desktop drawer keeps the wide rail's floating-card shell", () => {
  document.documentElement.removeAttribute("data-phone");
  renderDrawer();
  const panel = drawer();
  expect(panel).not.toBeNull();
  expect(panel?.classList.contains("sidebar-desktop-drawer")).toBe(true);
  expect(panel?.classList.contains("hk-drawer")).toBe(false);
  expect(panel?.getAttribute("data-surface")).toBe("bare");
  expect(panel?.style.getPropertyValue("--sidebar-width")).toBe(
    "min(85vw, 276px)",
  );
  // 手机的右上角 × 不出现；窄桌面沿用宽屏卡片里的收起按钮（默认桌面偏好收起时也仍是“收起”）。
  expect(
    panel?.querySelector('[data-testid="sidebar-drawer-close"]'),
  ).toBeNull();
  expect(
    panel?.querySelector('[aria-label="收起机器人列表"]'),
  ).not.toBeNull();
  expect(desktopDrawerCss).toContain("top: var(--glass-top, 56px);");
  expect(desktopDrawerCss).toContain(
    "bottom: calc(16px + env(safe-area-inset-bottom, 0px));",
  );
  expect(desktopDrawerCss).toContain(
    "padding: 0 0 0 calc(16px + env(safe-area-inset-left, 0px));",
  );
});

test("an overlay dims the page next to the open drawer", () => {
  renderDrawer();
  const dim = overlay();
  expect(dim).not.toBeNull();
  expect(dim?.classList.contains("hk-drawer-overlay")).toBe(true);
});

test("clicking the overlay closes the drawer", async () => {
  const view = renderDrawer();
  expect(view.container.querySelector("output")?.textContent).toBe("open");
  const dim = overlay();
  expect(dim).not.toBeNull();
  await act(async () => {
    if (!dim) return;
    fireEvent.pointerDown(dim, { button: 0, pointerType: "mouse" });
    fireEvent.mouseDown(dim, { button: 0 });
    fireEvent.pointerUp(dim, { button: 0, pointerType: "mouse" });
    fireEvent.mouseUp(dim, { button: 0 });
    fireEvent.click(dim, { button: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(view.container.querySelector("output")?.textContent).toBe("closed");
});

test("at most one blur layer: no drawer rule blurs, the inner cards and the overlay switch blur off", () => {
  // 抽屉在 styles.css 里不写模糊，唯一的模糊来自 materials.css elevated 表面通道。
  expect(
    all
      .filter((r) => DRAWER.test(r.selector) && blurs(r))
      .map((r) => r.selector),
  ).toEqual([]);
  expect(materialsCss).toContain(".hk-drawer");
  // 里面的卡片关掉表面变量（--surface-blur / --surface-bg / --surface-shadow）。
  const inner = all.find((r) =>
    r.selector.includes(".hk-drawer :is(.glass-side-card, .acct-card"),
  );
  expect(inner?.body).toMatch(/--surface-blur:\s*none/);
  expect(inner?.body).toMatch(/--surface-bg:\s*transparent/);
  expect(inner?.body).toMatch(/--surface-shadow:\s*none/);
  // 遮罩只压暗（暗色 alpha <= 0.22），不模糊。
  const dim = all.find(
    (r) => r.selector === '[data-slot="sheet-overlay"].hk-drawer-overlay',
  );
  expect(dim?.body).toMatch(/backdrop-filter:\s*none/);
  expect(dim?.body).toMatch(/background:\s*rgba\(/);
});

test("the drawer slides with transform only, 200ms, and not at all under reduced motion", () => {
  const base = all.find(
    (r) => r.selector === '[data-slot="sidebar"].hk-drawer',
  );
  expect(base?.body).toMatch(/transition-property:\s*transform;/);
  expect(base?.body).toMatch(/transition-duration:\s*200ms;/);
  expect(base?.body).toMatch(
    /border-radius:\s*0 var\(--hk-drawer-radius\) var\(--hk-drawer-radius\) 0;/,
  );
  expect(css).toMatch(
    /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-slot="sidebar"\]\.hk-drawer,\s*\[data-slot="sheet-overlay"\]\.hk-drawer-overlay \{\s*transition: none;/,
  );
  // 实色材质 / 性能模式 / 减少透明度：统一由 perf-noblur.css 落到不透明实底、零模糊，且内嵌子卡透明无重底。
  expect(noblurCss).toContain(".hk-drawer");
  expect(noblurCss).toContain('[data-slot="sidebar"].hk-drawer');
});
