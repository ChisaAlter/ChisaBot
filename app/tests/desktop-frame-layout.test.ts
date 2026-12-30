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
                <div data-slot="sidebar-inner"></div>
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

  test("左栏与右栏平铺贴边、1px 分隔线、无浮空圆角", () => {
    mount(workbench, "darwin");
    const leftContainer = computed(
      document.querySelector('[data-slot="sidebar-container"]'),
    );
    expect(leftContainer.borderRadius).toBe("0px");
    expect(leftContainer.padding).toBe("0px");
    const rail = computed(document.querySelector("#chisabot-panel-rail"));
    expect(rail.borderRadius).toBe("0px");
    expect(rail.getPropertyValue("border-inline-start")).toContain("solid");
    expect(rail.getPropertyValue("border-inline-start")).toContain("1px");
    const head = computed(document.querySelector("#chisabot-panel-rail .rail-head"));
    expect(head.borderBottomStyle).toBe("solid");
    expect(head.borderBottomWidth).toBe("1px");
  });
});
