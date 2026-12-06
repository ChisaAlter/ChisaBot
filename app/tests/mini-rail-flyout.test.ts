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

test("方案 A v9.3 收起左栏走 B 方案 58px 水晶微轨（零左侧黑竖杠），同时保留 SidebarIsland 独立模块零滤镜契约", () => {
  for (const source of [appSidebar, sectionRail]) {
    expect(source).toContain("a-mini-rail");
    expect(source).toContain("mini-rail-bot");
    expect(source).toContain("mini-tool-group");
    expect(source).toContain("mini-bot-track");
    expect(source).toContain("mini-lens");
    expect(source).not.toContain("glass-mini-home");
    expect(source).not.toContain("glass-mini-card");
  }
  expect(sidebarIsland).toContain('className="glass-mini-island"');
  expect(sidebarIsland).toContain('data-surface="panel"');
  expect(sidebarIsland).toContain('className="glass-mini-peek"');
  expect(sidebarIsland).toContain('data-surface="elevated"');
  expect(sidebarIsland).toContain("inert={peekOpen ? undefined : true}");
  expect(stylesCss).toContain(".a-mini-rail");
  expect(stylesCss).toContain(".mini-rail-bot");
  expect(stylesCss).toContain(".mini-tool-group");
  expect(stylesCss).toContain(".mini-bot-track");
  expect(stylesCss).toContain(".mini-lens");
  expect(stylesCss).not.toContain(".mini-rail-bot.is-on::before");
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

test("顶部灵动岛紧凑态文字裁切行盒并禁用纵向裁剪，保持严格上下光学对称居中", () => {
  const crewName =
    stylesCss.match(/\.dyn-name,\s*\n\.working-crew-name\s*\{([^}]*)\}/)?.[1] ??
    "";
  const crewMood =
    stylesCss.match(
      /\.dyn-activity,\s*\n\.working-crew-mood\s*\{([^}]*)\}/,
    )?.[1] ?? "";
  const crewMore =
    stylesCss.match(/\.dyn-multi-count\s*\{([^}]*)\}/)?.[1] ?? "";
  for (const ruleBody of [crewName, crewMood, crewMore]) {
    expect(ruleBody).toContain("text-box: trim-both cap alphabetic;");
    expect(ruleBody).toMatch(/line-height:\s*1;/);
  }
  expect(crewName).toContain("overflow-x: clip;");
  expect(crewName).not.toContain("overflow: hidden;");
  expect(workingCrewStripTsx).toContain(
    "export const WORKING_CREW_VISIBLE_LIMIT = 3;",
  );
  const crewChip =
    stylesCss.match(
      /\.dyn-compact-view,\s*\n\.working-crew-chip\s*\{([^}]*)\}/,
    )?.[1] ?? "";
  expect(crewChip).toContain("min-width: 0;");
});

test("品牌字标带 Chisa 圆形 Logo，由 48px 通体顶带左槽统一呈现并在移动端抽屉保留兜底", () => {
  for (const source of [appSidebar, sectionRail, sidebarIsland, topbar]) {
    expect(source).toContain("<BrandMark />");
    expect(source).not.toContain("<BrandMark avatar={false} />");
  }
  expect(topbar).toContain("mobile ? (");
  expect(topbar).toContain("a-top-brand-slot");
});
