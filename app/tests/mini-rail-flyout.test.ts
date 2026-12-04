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
const sidebarIsland = readFileSync(
  path.join(import.meta.dir, "../src/components/layout/sidebar-island.tsx"),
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
  path.join(
    import.meta.dir,
    "../src/components/channels/conversation-view.tsx",
  ),
  "utf8",
);

test("收起左栏走顶栏融合浮岛，零横向占位不阻塞对话交互", () => {
  for (const source of [appSidebar, sectionRail]) {
    expect(source).toContain("<SidebarIsland");
    expect(source).not.toContain("glass-mini-home");
    expect(source).not.toContain("glass-mini-card");
  }
  expect(sidebarIsland).toContain('className="glass-mini-island"');
  expect(sidebarIsland).toContain('data-surface="panel"');
  expect(sidebarIsland).toContain('className="glass-mini-peek"');
  expect(sidebarIsland).toContain('data-surface="elevated"');
  expect(sidebarIsland).toContain("inert={peekOpen ? undefined : true}");
  expect(stylesCss).toMatch(
    /\[data-slot="sidebar"\]\[data-collapsible="icon"\]\s*>\s*\[data-slot="sidebar-gap"\]\s*\{\s*width:\s*0;\s*\}/,
  );
  expect(stylesCss).toMatch(
    /\[data-slot="sidebar"\]\[data-collapsible="icon"\]\s*>\s*\[data-slot="sidebar-container"\]\.glass-sidebar-container\s*\{[\s\S]*?pointer-events:\s*none;/,
  );
  expect(stylesCss).toMatch(
    /\[data-slot="sidebar"\]\[data-collapsible="icon"\]\s*\[data-slot="sidebar-rail"\]\s*\{\s*display:\s*none;\s*\}/,
  );
  expect(miniRailCss).not.toContain("backdrop-filter");
  expect(miniRailCss).not.toContain(":has(");
});

test("浮岛快速切换抽屉受状态机与 data-open 控制，并在减少动态时禁用过渡", () => {
  expect(miniRailCss).toContain('.glass-mini-peek[data-open="true"]');
  expect(miniRailCss).toContain('data-peek-state="hover-open"');
  expect(miniRailCss).toContain('data-peek-state="pinned-open"');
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

test("品牌字标带 Chisa 圆形 Logo，并由左栏（整卡与浮岛）承担默认归属，顶栏仅作无侧栏兜底", () => {
  for (const source of [appSidebar, sectionRail, sidebarIsland, topbar]) {
    expect(source).toContain("<BrandMark />");
    expect(source).not.toContain("<BrandMark avatar={false} />");
  }
  expect(topbar).toContain("mobile ? (");
  expect(topbar).toContain(": !sidebar ? (");
});
