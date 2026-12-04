import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * #374 回退（电脑端布局）：顶栏只有品牌文字和 PC 窗口按钮。
 * 身份只在左栏底部的账号卡；搜索会话在左栏卡片顶部；左栏开关长在左栏上（和右栏「面板」开关对称）。
 */
const read = (rel: string) =>
  readFileSync(path.join(import.meta.dir, "../src", rel), "utf8");
const topbar = read("components/layout/glass-topbar.tsx");
const shell = read("components/layout/glass-shell.tsx");
const account = read("components/layout/account-menu.tsx");
const sidebar = read("components/app-sidebar/app-sidebar.tsx");
const sectionRail = read("components/layout/section-rail.tsx");
const sidebarIsland = read("components/layout/sidebar-island.tsx");
const search = read("components/layout/sidebar-search-field.tsx");
const css = read("styles.css");

test("顶栏不放头像、账号菜单、搜索框或左栏开关", () => {
  expect(topbar).not.toContain("BrandAvatar");
  expect(topbar).not.toContain("SidebarSearchField");
  expect(topbar).not.toContain("TopBarSearch");
  expect(topbar).not.toContain("RosterToggle");
});

test("顶栏（电脑与手机）都不再渲染头像与账号菜单，身份统一在整卡与浮岛底部账号停靠区", () => {
  expect(shell).toMatch(/<GlassTopBar\s+scope=\{scope\}\s*\/>/);
  expect(shell).not.toContain("AccountMenu");
  expect(shell).not.toContain("placement");
  expect(topbar).toMatch(
    /\{mobile \? <MobileSearchButton scope=\{scope\} \/> : null\}/,
  );
  expect(topbar).not.toContain("account");
  expect(topbar).not.toContain("hk-avatar-btn");
  expect(topbar).toContain("<MobileDrawerPendingDot />");
  expect(account).not.toContain("hk-avatar-btn");
  expect(account).not.toContain("placement");
  expect(account).toContain("export function AccountDock");
  expect(account).not.toContain("AccountCard");
  expect(sidebar).toContain("<AccountDock");
  expect(sectionRail).toContain("<AccountDock");
  expect(sidebarIsland).toContain("<AccountDock");
});

test("电脑上左栏整卡拥有顶部品牌头与搜索行，左栏开关在展开整卡和收起浮岛上", () => {
  expect(sidebar).toMatch(
    /<div className="side-brand-head">[\s\S]*?<BrandMark \/>[\s\S]*?<RosterToggle scope="app" \/>/,
  );
  expect(sidebar).toMatch(
    /<div className="side-search-row">\s*<SidebarSearchField \/>/,
  );
  expect(sidebarIsland).toContain(
    '<RosterToggle className="glass-mini-toggle" scope={scope} />',
  );
  expect(sectionRail).toMatch(
    /<div className="side-brand-head">[\s\S]*?<BrandMark \/>[\s\S]*?<RosterToggle scope=\{scope\} \/>/,
  );
  expect(search).not.toContain("topbar");
});

test("styles.css 为桌面端整卡顶部与收起浮岛显式声明 no-drag，不被无边框标题栏吞点击", () => {
  expect(css).toMatch(
    /html\[data-desktop\]\s*:is\(\s*\.glass-side-card,[\s\S]*?\.glass-mini-island,[\s\S]*?\.glass-mini-peek[\s\S]*?\),[\s\S]*?\.glass-mini-peek::before\s*\{\s*-webkit-app-region:\s*no-drag;\s*app-region:\s*no-drag;/,
  );
  expect(css).not.toContain(".side-search-row .glass-roster-toggle");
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
