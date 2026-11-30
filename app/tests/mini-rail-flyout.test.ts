import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const miniRailCss = readFileSync(
  path.join(import.meta.dir, "../src/components/layout/mini-rail.css"),
  "utf8",
);
const appSidebar = readFileSync(
  path.join(import.meta.dir, "../src/components/app-sidebar/app-sidebar.tsx"),
  "utf8",
);
const sectionRail = readFileSync(
  path.join(import.meta.dir, "../src/components/layout/section-rail.tsx"),
  "utf8",
);
const topbar = readFileSync(
  path.join(import.meta.dir, "../src/components/layout/glass-topbar.tsx"),
  "utf8",
);

test("收起左栏把展开按钮留在 flyout 外面，条带本体默认不可交互", () => {
  for (const source of [appSidebar, sectionRail]) {
    expect(source).toContain('className="glass-mini-home"');
    expect(source).toMatch(
      /glass-mini-home[\s\S]*?RosterToggle[\s\S]*?glass-card glass-mini-card/,
    );
  }
  expect(miniRailCss).toMatch(
    /\.glass-mini-card\s*\{[\s\S]*visibility:\s*hidden/,
  );
  expect(miniRailCss).toMatch(
    /\.glass-mini-card\s*\{[\s\S]*pointer-events:\s*none/,
  );
});

test("条带只在悬停或键盘焦点进入左栏时滑出，且减少动态时退化为淡入", () => {
  expect(miniRailCss).toContain(".glass-mini:hover .glass-mini-card");
  expect(miniRailCss).toContain(".glass-mini:focus-within .glass-mini-card");
  expect(miniRailCss).toMatch(/translate:\s*-12px 0/);
  expect(miniRailCss).toMatch(/clip-path:\s*inset\(0 100% 0 0 round 24px\)/);
  expect(miniRailCss).toContain("@media (prefers-reduced-motion: reduce)");
});

test("桌面顶栏品牌字标带 Chisa 圆形 Logo", () => {
  expect(topbar).toContain("<BrandMark />");
  expect(topbar).not.toContain("<BrandMark avatar={false} />");
});
