import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const miniRailCss = readFileSync(
  path.join(import.meta.dir, "../src/components/layout/mini-rail.css"),
  "utf8",
);
const workingCrewStripTsx = readFileSync(
  path.join(import.meta.dir, "../src/components/layout/working-crew-strip.tsx"),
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
const stylesCss = readFileSync(
  path.join(import.meta.dir, "../src/styles.css"),
  "utf8",
);
const messageScroller = readFileSync(
  path.join(import.meta.dir, "../src/components/ui/message-scroller.tsx"),
  "utf8",
);
const conversationView = readFileSync(
  path.join(import.meta.dir, "../src/components/channels/conversation-view.tsx"),
  "utf8",
);

test("收起左栏把展开按钮留在 flyout 外面，带控件表面且零占位不阻塞对话交互", () => {
  for (const source of [appSidebar, sectionRail]) {
    expect(source).toContain('className="glass-mini-home" data-surface="control"');
    expect(source).toMatch(
      /glass-mini-home[\s\S]*?RosterToggle[\s\S]*?glass-card glass-mini-card/,
    );
  }
  expect(miniRailCss).toMatch(/\.glass-mini\s*\{[\s\S]*?pointer-events:\s*none/);
  expect(miniRailCss).toMatch(
    /\.glass-mini-home\s*\{[\s\S]*?pointer-events:\s*auto/,
  );
  expect(miniRailCss).toMatch(
    /\.glass-mini-card\s*\{[\s\S]*visibility:\s*hidden/,
  );
  expect(miniRailCss).toMatch(
    /\.glass-mini-card\s*\{[\s\S]*pointer-events:\s*none/,
  );
  expect(stylesCss).toMatch(
    /\[data-slot="sidebar"\]\[data-collapsible="icon"\]\s*>\s*\[data-slot="sidebar-gap"\]\s*\{\s*width:\s*0;\s*\}/,
  );
  expect(stylesCss).toMatch(
    /\[data-slot="sidebar"\]\[data-collapsible="icon"\]\s*>\s*\[data-slot="sidebar-container"\]\.glass-sidebar-container\s*\{[\s\S]*?padding:\s*0 0 16px 10px;[\s\S]*?pointer-events:\s*none;/,
  );
  expect(stylesCss).toMatch(
    /\[data-slot="sidebar"\]\[data-collapsible="icon"\]\s*\[data-slot="sidebar-rail"\]\s*\{\s*display:\s*none;\s*\}/,
  );
});

test("条带只在悬停或键盘焦点进入左栏时滑出，且减少动态时退化为淡入", () => {
  expect(miniRailCss).toContain(".glass-mini:hover .glass-mini-card");
  expect(miniRailCss).toContain(".glass-mini:focus-within .glass-mini-card");
  expect(miniRailCss).toContain(".glass-mini:hover .glass-mini-home");
  expect(miniRailCss).toMatch(/translate:\s*-12px 0/);
  expect(miniRailCss).toMatch(/clip-path:\s*inset\(0 100% 0 0 round 24px\)/);
  expect(miniRailCss).toContain("@media (prefers-reduced-motion: reduce)");
});

test("对话视口取消焦点描边并移除顶缘渐变遮罩，避免左缘竖线与亮色横缝", () => {
  expect(messageScroller).toContain("outline-none focus:outline-none");
  expect(conversationView).not.toContain("chat-top-fade");
  expect(stylesCss).not.toContain("chat-top-fade");
});

test("顶栏忙碌状态胶囊文字裁切行盒并禁用纵向裁剪，保持上下光学居中", () => {
  const crewName =
    stylesCss.match(/\.working-crew-name\s*\{([^}]*)\}/)?.[1] ?? "";
  const crewMood =
    stylesCss.match(/\.working-crew-mood\s*\{([^}]*)\}/)?.[1] ?? "";
  const crewMore =
    stylesCss.match(/\.working-crew-more\s*\{([^}]*)\}/)?.[1] ?? "";
  for (const ruleBody of [crewName, crewMood, crewMore]) {
    expect(ruleBody).toContain("text-box: trim-both cap alphabetic;");
    expect(ruleBody).toMatch(/line-height:\s*1;/);
  }
  expect(crewName).toContain("overflow-x: clip;");
  expect(crewName).not.toContain("overflow: hidden;");
  expect(workingCrewStripTsx).toContain(
    "export const WORKING_CREW_VISIBLE_LIMIT = 3;",
  );
  const crewPresence =
    stylesCss.match(/\.working-crew-presence\s*\{([^}]*)\}/)?.[1] ?? "";
  const crewChip =
    stylesCss.match(/\.working-crew-chip\s*\{([^}]*)\}/)?.[1] ?? "";
  expect(crewPresence).toContain("min-width: 0;");
  expect(crewChip).toContain("min-width: 0;");
});

test("桌面顶栏品牌字标带 Chisa 圆形 Logo", () => {
  expect(topbar).toContain("<BrandMark />");
  expect(topbar).not.toContain("<BrandMark avatar={false} />");
});
