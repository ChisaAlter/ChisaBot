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

describe("桌面窗框 · 无普通流顶栏、右上浮层窗控与材质卡片", () => {
  const workbench = `
    <div class="glass-shell">
      <div class="a-monolith" data-has-workbench="true" data-scope="app">
        <div class="glass-body a-body" id="shell-split-group" data-app-cards="true" data-scope="app">
          <div id="shell-left-panel">
            <div data-slot="sidebar" data-variant="sidebar">
              <div data-slot="sidebar-container">
                <div data-slot="sidebar-inner">
                  <div class="left-rail-shell" data-surface="panel">
                    <div class="left-rail-stack">
                      <div class="left-rail-pane">
                        <section class="glass-card glass-side-card a-sidebar-card" data-surface="bare">
                          <div class="chat-sidebar-caption">
                            <button class="chat-shortcut" type="button"></button>
                          </div>
                          <div class="chat-wordmark">
                            <span class="chat-bloom"></span>
                            <button class="brand-mark-btn" type="button">
                              <span class="brand-mark">
                                <span class="brand-mark-accent">Chisa</span><span class="brand-mark-rest">Bot</span>
                              </span>
                            </button>
                          </div>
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
              </div>
            </div>
          </div>
          <div class="shell-split-separator" id="left-rail-resize-handle" role="separator"></div>
          <div class="shell-stage-panel" id="shell-stage-panel">
            <div aria-hidden="true" class="shell-stage-card" data-surface="panel"></div>
            <div class="shell-stage-content">
              <main class="glass-main a-stage">
                <div class="chat-topic-bar"></div>
                <header class="glass-topbar a-topbar chat-window-controls">
                  <div class="glass-topbar-end a-top-right">
                    <button class="ico-btn topbar-rail-toggle" type="button"></button>
                  </div>
                </header>
              </main>
            </div>
          </div>
          <div class="shell-split-separator" id="right-rail-resize-handle" role="separator"></div>
          <div class="shell-right-panel" id="shell-right-panel">
            <div class="shell-right-card" data-surface="panel">
              <aside class="glass-rail a-rail" id="chisabot-panel-rail" data-state="expanded">
                <header class="rail-head"></header>
              </aside>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  test("桌面聊天不再有普通流顶栏；窗控浮层不占普通流且按钮 no-drag，拖拽区在标题/左栏/右栏头", () => {
    mount(workbench, "win32");
    expect(railCss).not.toContain(".shell-chat-topbar");
    expect(document.querySelector(".shell-chat-topbar")).toBeNull();
    const overlay = computed(document.querySelector(".chat-window-controls"));
    expect(overlay.position).toBe("absolute");
    expect(overlay.top).toBe("0px");
    expect(overlay.right).toBe("16px");
    expect(overlay.height).toBe("44px");
    expect(overlay.pointerEvents).toBe("none");
    expect(overlay.getPropertyValue("app-region")).toBe("no-drag");
    const toggle = computed(document.querySelector(".topbar-rail-toggle"));
    expect(toggle.getPropertyValue("app-region")).toBe("no-drag");
    expect(toggle.pointerEvents).toBe("auto");
    expect(
      computed(
        document.querySelector(".chat-sidebar-caption"),
      ).getPropertyValue("app-region"),
    ).toBe("drag");
    expect(
      computed(
        document.querySelector("#chisabot-panel-rail .rail-head"),
      ).getPropertyValue("app-region"),
    ).toBe("drag");
    const handle = computed(document.querySelector("#left-rail-resize-handle"));
    expect(handle.getPropertyValue("app-region")).toBe("no-drag");
    expect(handle.cursor).toBe("col-resize");
    expect(handle.width).toBe("8px");
  });

  test("左栏、舞台与右栏走同一套圆角材质卡片且无描边/无平铺分隔线", () => {
    mount(workbench, "darwin");
    const leftSidebar = computed(
      document.querySelector('#shell-left-panel [data-slot="sidebar"]'),
    );
    expect(leftSidebar.display).toBe("block");
    const leftContainer = computed(
      document.querySelector(
        '#shell-left-panel [data-slot="sidebar-container"]',
      ),
    );
    expect(leftContainer.display).toBe("flex");
    expect(leftContainer.borderRadius).toBe("0px");
    expect(leftContainer.paddingTop).toBe("8px");
    expect(leftContainer.paddingLeft).toBe("8px");
    expect(leftContainer.paddingRight).toBe("4px");
    expect(leftContainer.paddingBottom).toBe("8px");
    expect(leftContainer.borderRightWidth).toBe("0px");
    expect(leftContainer.backgroundColor).toBe("transparent");
    const leftInner = computed(
      document.querySelector('#shell-left-panel [data-slot="sidebar-inner"]'),
    );
    expect(leftInner.borderRadius).toBe("0px");
    expect(leftInner.borderTopWidth).toBe("0px");
    expect(leftInner.backgroundColor).toBe("transparent");
    expect(leftInner.boxShadow).toBe("none");
    const leftCardEl = document.querySelector(
      "#shell-left-panel .left-rail-shell",
    );
    expect(leftCardEl?.getAttribute("data-surface")).toBe("panel");
    const leftCard = computed(leftCardEl);
    expect(leftCard.borderRadius).toBe("24px");
    expect(leftCard.borderTopWidth).toBe("0px");
    expect(leftCard.overflow).toBe("hidden");
    const card = computed(
      document.querySelector("#shell-left-panel .a-sidebar-card"),
    );
    expect(card.borderTopWidth).toBe("0px");
    expect(card.backgroundColor).toBe("transparent");
    expect(card.position).toBe("relative");
    const wordmark = computed(document.querySelector(".chat-wordmark"));
    expect(wordmark.display).toBe("flex");
    expect(wordmark.position).toBe("absolute");
    expect(wordmark.top).toBe("8px");
    expect(wordmark.left).toBe("8px");
    expect(wordmark.height).toBe("32px");
    const wordmarkBrand = computed(
      document.querySelector(".chat-wordmark .brand-mark"),
    );
    expect(wordmarkBrand.fontSize).toBe("18px");
    const stageCardEl = document.querySelector(".shell-stage-card");
    expect(stageCardEl?.getAttribute("data-surface")).toBe("panel");
    const stageCard = computed(stageCardEl);
    expect(stageCard.borderRadius).toBe("24px");
    expect(stageCard.borderTopWidth).toBe("0px");
    expect(stageCard.overflow).toBe("hidden");
    expect(
      document
        .querySelector(".shell-stage-card")
        ?.contains(document.querySelector(".glass-main.a-stage")),
    ).toBe(false);
    const stage = computed(
      document.querySelector(".shell-stage-content > .glass-main.a-stage"),
    );
    expect(stage.backgroundColor).toBe("transparent");
    expect(stage.borderTopWidth).toBe("0px");
    expect(stage.borderRadius).toBe("0px");
    expect(stage.boxShadow).toBe("none");
    const rightCardEl = document.querySelector(".shell-right-card");
    expect(rightCardEl?.getAttribute("data-surface")).toBe("panel");
    const rightCard = computed(rightCardEl);
    expect(rightCard.borderRadius).toBe("24px");
    expect(rightCard.borderTopWidth).toBe("0px");
    expect(rightCard.overflow).toBe("hidden");
    const rail = computed(document.querySelector("#chisabot-panel-rail"));
    expect(rail.borderRadius).toBe("0px");
    expect(rail.backgroundColor).toBe("transparent");
    expect(rail.boxShadow).toBe("none");
    expect(rail.getPropertyValue("border-inline-start")).not.toContain("solid");
    expect(rail.getPropertyValue("border-inline-start")).not.toContain("1px");
    const head = computed(
      document.querySelector("#chisabot-panel-rail .rail-head"),
    );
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
