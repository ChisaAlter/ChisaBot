import { afterEach, describe, expect, test } from "bun:test";

// 与 app/src/main.tsx 中 5 个模块样式表的 import 顺序保持一致
const railCss = (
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

  test("聊天工作台外壳左侧不再留白，左栏贴着窗边", () => {
    mount(shell, "win32");
    const cs = computed(document.querySelector(".a-monolith"));
    expect(cs.paddingLeft).toBe("0px");
    expect(cs.paddingTop).toBe("0px");
    expect(cs.paddingRight).toBe("8px");
    expect(cs.paddingBottom).toBe("8px");
  });

  test("同一外壳在 macOS 上同样贴左边", () => {
    mount(shell, "darwin");
    expect(computed(document.querySelector(".a-monolith")).paddingLeft).toBe(
      "0px",
    );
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

describe("桌面窗框 · 右栏头部不吞掉窗口按钮的点击", () => {
  const workbench = `
    <div class="glass-shell">
      <div class="a-monolith" data-has-workbench="true" data-scope="app">
        <div class="a-body">
          <aside class="glass-rail" data-state="expanded">
            <header class="rail-head"><span class="rail-head-drag-guard"></span></header>
          </aside>
        </div>
        <header class="glass-topbar chat-window-controls">
          <div class="win-ctrls"><button class="win-ctrl"></button></div>
        </header>
      </div>
    </div>
  `;

  test("窗控那一块的 guard 必须标成 no-drag，把右栏头部的拖动矩形挖回去", () => {
    mount(workbench, "win32");
    const guard = computed(document.querySelector(".rail-head-drag-guard"));
    expect(guard.getPropertyValue("app-region")).toBe("no-drag");
    // guard 不挡命中测试（按钮本身才接事件），宽度与顶栏窗控预留宽度同源。
    expect(guard.pointerEvents).toBe("none");
    expect(guard.width).toBe("132px");
  });

  test("guard 在右栏头部里排最后，绘制顺序落在头部拖动矩形之后", () => {
    mount(workbench, "win32");
    const head = document.querySelector(".rail-head");
    expect(head?.lastElementChild?.classList.contains("rail-head-drag-guard")).toBe(
      true,
    );
  });

  test("macOS 走原生红绿灯，不需要这段 guard", () => {
    mount(workbench, "darwin");
    expect(
      computed(document.querySelector(".rail-head-drag-guard")).getPropertyValue(
        "app-region",
      ),
    ).toBe("");
  });
});
