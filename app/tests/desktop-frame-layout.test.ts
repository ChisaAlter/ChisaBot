import { afterEach, describe, expect, test } from "bun:test";

// 与 app/src/main.tsx 中 5 个模块样式表的 import 顺序保持一致
const tokensCss = await Bun.file(
  new URL("../src/styles/tokens.css", import.meta.url),
).text();

const moduleCss = (
  await Promise.all(
    [
      "composer.css",
      "shell-rail.css",
      "settings-dialog.css",
      "transcript.css",
      "misc.css",
    ].map((name) =>
      Bun.file(new URL(`../src/styles/${name}`, import.meta.url)).text(),
    ),
  )
).join("\n");

const railCss = `${tokensCss}\n${moduleCss}`;

/*
 * 桌面窗框的三条布局契约。断言的是 styles/ 下 5 个模块样式表（composer/shell-rail/settings-dialog/transcript/misc）
 * 在给定外壳 DOM 上算出来的结果：改了选择器、或把 no-drag 挖孔写丢，这几条会先红。
 */

let styleEl: HTMLStyleElement | null = null;

function mount(markup: string, platform: "win32" | "darwin" | null): void {
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.textContent = railCss;
    document.head.appendChild(styleEl);
  }
  document.body.innerHTML = markup;
  if (platform) document.documentElement.dataset.desktop = platform;
  else delete document.documentElement.dataset.desktop;
}

function computed(el: Element | null): CSSStyleDeclaration {
  if (!el) throw new Error("element missing");
  return getComputedStyle(el);
}

afterEach(() => {
  document.body.innerHTML = "";
  delete document.documentElement.dataset.desktop;
});

describe("桌面窗框 · 左栏贴窗", () => {
  const shell = `
    <div class="glass-shell">
      <div class="a-monolith" data-has-workbench="true" data-scope="app"></div>
    </div>
  `;

  test("聊天工作台外壳四边贴齐窗口边，无浮层灰缝留白", () => {
    mount(shell, "win32");
    const cs = computed(document.querySelector(".a-monolith"));
    expect(cs.paddingLeft).toBe("0px");
    expect(cs.paddingTop).toBe("0px");
    expect(cs.paddingRight).toBe("0px");
    expect(cs.paddingBottom).toBe("0px");
  });

  test("同一外壳在 macOS 上同样贴左边贴底", () => {
    mount(shell, "darwin");
    const cs = computed(document.querySelector(".a-monolith"));
    expect(cs.paddingLeft).toBe("0px");
    expect(cs.paddingBottom).toBe("0px");
  });
});

describe("桌面窗框 · macOS 红绿灯安全区", () => {
  const preferences = `
    <div class="glass-shell">
      <div class="a-monolith side-collapsed" data-preferences="true">
        <div class="page-scroll">
          <div class="page"><div class="ph"></div></div>
        </div>
      </div>
    </div>
  `;

  test("左栏收起后，设置/管理页头让出左上角红绿灯，返回面包屑不被压住", () => {
    mount(preferences, "darwin");
    expect(computed(document.querySelector(".page > .ph")).paddingLeft).toBe(
      "108px",
    );
  });

  test("Windows 不额外让位，页头仍贴内容边", () => {
    mount(preferences, "win32");
    expect(computed(document.querySelector(".page > .ph")).paddingLeft).toBe(
      "0px",
    );
  });
});

describe("桌面窗框 · 唯一顶栏拖拽区与分栏把手 no-drag", () => {
  const workbench = `
    <div class="glass-shell">
      <div class="a-monolith" data-has-workbench="true" data-scope="app">
        <header class="glass-topbar a-topbar shell-chat-topbar">
          <button class="ico-btn topbar-rail-toggle" type="button"></button>
        </header>
        <div class="glass-body a-body" id="shell-split-group" data-scope="app">
          <div id="shell-left-panel">
            <div data-slot="sidebar" data-variant="sidebar">
              <div data-slot="sidebar-container">
                <div data-slot="sidebar-inner">
                  <section class="glass-card glass-side-card a-sidebar-card" data-surface="bare">
                    <div class="side-env-wrap"><button class="side-env-bar" type="button"></button></div>
                    <div class="side-acct-dock">
                      <button class="acct-row" type="button"><span class="acct-name">Chisa</span></button>
                      <a class="chat-shortcut" aria-label="任务"></a>
                      <a class="chat-shortcut" aria-label="设置"></a>
                    </div>
                  </section>
                </div>
              </div>
            </div>
          </div>
          <div class="shell-split-separator" id="left-rail-resize-handle" role="separator"></div>
          <aside class="glass-rail a-rail" id="chisabot-panel-rail" data-state="expanded">
            <header class="rail-head"></header>
          </aside>
        </div>
      </div>
    </div>
  `;

  test("桌面顶栏整块可拖动，工作台开关与分栏把手显式 no-drag", () => {
    mount(workbench, "win32");
    expect(
      computed(document.querySelector(".shell-chat-topbar")).getPropertyValue(
        "app-region",
      ),
    ).toBe("drag");
    expect(
      computed(document.querySelector(".topbar-rail-toggle")).getPropertyValue(
        "app-region",
      ),
    ).toBe("no-drag");
    const handle = computed(
      document.querySelector("#left-rail-resize-handle"),
    );
    expect(handle.getPropertyValue("app-region")).toBe("no-drag");
    expect(handle.cursor).toBe("col-resize");
    expect(handle.width).toBe("8px");
  });

  test("左栏为内嵌圆角卡片且无描边，右栏平铺贴边保留 1px 分隔线", () => {
    mount(workbench, "darwin");
    const leftContainer = computed(
      document.querySelector('#shell-left-panel [data-slot="sidebar-container"]'),
    );
    expect(leftContainer.borderRadius).toBe("0px");
    expect(leftContainer.padding).toBe("8px");
    expect(leftContainer.borderRightWidth).toBe("0px");
    expect(leftContainer.backgroundColor).toBe("transparent");
    const leftInner = computed(
      document.querySelector('#shell-left-panel [data-slot="sidebar-inner"]'),
    );
    expect(leftInner.borderRadius).toBe("24px");
    expect(leftInner.borderTopWidth).toBe("0px");
    expect(leftInner.backgroundColor).toBe("#ffffff");
    expect(leftInner.boxShadow).toContain("inset");
    const card = computed(
      document.querySelector("#shell-left-panel .a-sidebar-card"),
    );
    expect(card.borderTopWidth).toBe("0px");
    expect(card.backgroundColor).toBe("transparent");
    const rail = computed(document.querySelector("#chisabot-panel-rail"));
    expect(rail.borderRadius).toBe("0px");
    expect(rail.getPropertyValue("border-inline-start")).toContain("solid");
    expect(rail.getPropertyValue("border-inline-start")).toContain("1px");
    const head = computed(document.querySelector("#chisabot-panel-rail .rail-head"));
    expect(head.borderBottomStyle).toBe("solid");
    expect(head.borderBottomWidth).toBe("1px");
  });

  test("左下角账号区统一内边距与分隔线，图标按钮保持 32px 命中区", () => {
    mount(workbench, "darwin");
    const dock = computed(document.querySelector(".side-acct-dock"));
    expect(dock.display).toBe("flex");
    expect(dock.alignItems).toBe("center");
    expect(dock.gap).toBe("4px");
    expect(dock.padding).toBe("8px");
    expect(dock.borderTopWidth).toBe("1px");
    expect(dock.borderTopStyle).toBe("solid");
    const row = computed(document.querySelector(".acct-row"));
    expect(row.display).toBe("flex");
    expect(row.alignItems).toBe("center");
    expect(row.height).toBe("40px");
    expect(row.padding).toBe("0px 8px");
    expect(row.borderRadius).toBe("10px");
    const shortcuts = [
      ...document.querySelectorAll(".side-acct-dock .chat-shortcut"),
    ];
    expect(shortcuts).toHaveLength(2);
    for (const el of shortcuts) {
      const cs = computed(el);
      expect(cs.width).toBe("32px");
      expect(cs.height).toBe("32px");
      expect(cs.borderRadius).toBe("10px");
      expect(cs.display).toBe("inline-flex");
      expect(cs.alignItems).toBe("center");
      expect(cs.justifyContent).toBe("center");
      expect(cs.color).toBe("#253348");
      expect(cs.backgroundColor).toBe("transparent");
    }
    const envWrap = computed(document.querySelector(".side-env-wrap"));
    expect(envWrap.padding).toBe("8px 8px 0px");
    const envBar = computed(document.querySelector(".side-env-bar"));
    expect(envBar.display).toBe("flex");
    expect(envBar.alignItems).toBe("center");
    expect(envBar.height).toBe("32px");
    expect(envBar.padding).toBe("0px 8px");
    expect(envBar.borderRadius).toBe("10px");
  });
});
