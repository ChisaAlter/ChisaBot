import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * 方案 A 连体窗格（v5 锁定基线）电脑端布局契约：
 * - 48px 通体顶带左品牌槽承载 BrandMark + 左栏折叠开关，中左舞台区纯净留白，正中灵动岛，右侧工作台开关 + 透明 PC 窗口控制键；
 * - 顶栏不放账号菜单或搜索框；身份统一在左栏底部账号停靠区（已彻底移除环境模式切换行与精简模式）；
 * - 桌面端无边框标题栏支持空白拖动，交互控件与灵动岛全部声明 no-drag。
 */
const read = (rel: string) =>
  readFileSync(path.join(import.meta.dir, "../src", rel), "utf8");
const topbar = read("components/layout/glass-topbar.tsx");
const shell = read("components/layout/glass-shell.tsx");
const account = read("components/layout/account-menu.tsx");
const sidebar = read("components/app-sidebar/app-sidebar.tsx");
const sectionRail = read("components/layout/section-rail.tsx");
const search = read("components/layout/sidebar-search-field.tsx");
const css = read("styles.css");

test("顶栏不放账号菜单、搜索框或话题标题下拉，品牌槽与工作台开关归位 48px 通体顶带", () => {
  expect(topbar).not.toContain("SidebarSearchField");
  expect(topbar).not.toContain("TopBarSearch");
  expect(topbar).toContain("a-top-brand-slot");
  expect(topbar).toContain("a-top-stage-bar");
  expect(topbar).toContain("<BrandMark />");
  expect(topbar).toContain("TopBarWorkbenchToggle");
  expect(topbar).toContain("<RosterToggle");
});

test("顶栏不渲染账号菜单，左栏底部保留纯净账号停靠区并彻底移除环境模式行与精简模式", () => {
  expect(shell).toMatch(/<GlassTopBar\s+scope=\{scope\}\s*\/>/);
  expect(shell).toContain("<WorkingCrewStrip />");
  expect(shell).toContain('data-testid="workspace-monolith"');
  expect(shell).not.toContain("AccountMenu");
  expect(topbar).toContain("<MobileSearchButton scope={scope} />");
  expect(topbar).not.toContain("account");
  expect(topbar).not.toContain("hk-avatar-btn");
  expect(topbar).toContain("<MobileDrawerPendingDot />");
  expect(account).not.toContain("hk-avatar-btn");
  expect(account).not.toContain("PcEnvironmentPill");
  expect(account).not.toContain("pc-env-pill");
  expect(account).not.toContain("simpleMode");
  expect(account).toContain("export function AccountDock");
  expect(sidebar).toContain("<AccountDock");
  expect(sidebar).not.toContain("useSimpleMode");
  expect(sectionRail).toContain("<AccountDock");
});

test("桌面端左栏全宽搜索行 + 分组标题行归属连体侧栏，收起态切换为 B 方案 58px 水晶微轨", () => {
  expect(sidebar).toContain("side-search-wrap");
  expect(sidebar).toContain("side-sec-label");
  expect(sidebar).toContain("我的 AI 伙伴");
  expect(sidebar).toContain("a-mini-rail");
  expect(sidebar).toContain("mini-tool-group");
  expect(sidebar).toContain("mini-bot-track");
  expect(sidebar).toContain("GlassLens");
  expect(sectionRail).toContain("a-mini-rail");
  expect(sectionRail).toContain("mini-tool-group");
  expect(sectionRail).toContain("GlassLens");
  expect(shell).toContain('iconWidth="58px"');
  expect(search).not.toContain("topbar");
});

test("styles.css 为桌面端 48px 顶带启用拖拽并为顶栏控件、灵动岛与收起轨显式声明 no-drag", () => {
  expect(css).toMatch(
    /html\[data-desktop\]\s+\.a-monolith\s+\.a-topbar\s*\{[\s\S]*?-webkit-app-region:\s*drag;/,
  );
  expect(css).toMatch(
    /html\[data-desktop\]\s+\.a-monolith\s+\.dyn-shell[\s\S]*?-webkit-app-region:\s*no-drag;/,
  );
  expect(css).not.toContain(".side-search-row .glass-roster-toggle");
});

test("styles.css 在 <768px 小窗下对齐 .desk-strip 与 .a-top-mobile-bar 尺寸，消除抽屉展开时顶栏按钮重叠", () => {
  const mobileBlock = css.slice(css.lastIndexOf("@media (max-width: 767px)"));
  expect(mobileBlock).toContain("body[data-has-sheet] .desk-strip .win-ctrl");
  expect(mobileBlock).toContain("width: 28px;");
  expect(mobileBlock).toContain("height: 28px;");
  expect(mobileBlock).toMatch(
    /body\[data-has-sheet\]\s+\.desk-strip\s*\{[^}]*padding:\s*0 10px;/,
  );
  expect(mobileBlock).toMatch(
    /\.a-monolith\s+\.a-top-mobile-bar\s*\{[^}]*padding:\s*0 10px;/,
  );
  expect(mobileBlock).toContain(".a-monolith.rail-closed .glass-main.a-stage");
  expect(mobileBlock).toContain("border-top-right-radius: 12px;");
});

test("v9.3 精修契约：中性头像与顶栏激活态、可滚微轨 Fixed 气泡、224px GlassTabs 账号弹层及死样式清理", () => {
  expect(sidebar).not.toContain("side-sec-add glass-list-add");
  expect(sidebar).toContain("MiniTipPortal");
  expect(sectionRail).toContain("MiniTipPortal");
  expect(account).toContain("w-[224px]");
  expect(account).toContain("<GlassTabs");
  expect(account).not.toContain("sg-segmented");
  expect(css).not.toContain("#f6c1d8");
  expect(css).toContain("--avatar-bg");
  expect(css).toMatch(/\.ico-btn\.is-active\s*\{[^}]*rgba\(0,\s*0,\s*0,\s*0\.07\)/);
  expect(css).toMatch(/\.mini-rail-list\s*\{[^}]*overflow-y:\s*auto;/);
  expect(css).toContain(".mini-tip-fixed");
  expect(css).toMatch(
    /\.a-monolith\s+\.a-sidebar-card\s+\.rail-foot\s*\{[^}]*border-top:\s*0;/,
  );
  expect(css).not.toContain(".a-monolith .chat-composer-box:not([data-docked])::before");
});

test("styles.css 没有顶栏搜索胶囊 / 主页圆钮 / 顶栏头像的残留样式", () => {
  for (const dead of [
    ".hk-topbar",
    ".hk-search",
    ".hk-home",
    ".hk-brand",
    ".hk-avatar-btn",
    ".glass-topbar .glass-avatar",
  ]) {
    expect(css).not.toContain(dead);
  }
});
