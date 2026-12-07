import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import { ComposerDock } from "@/components/channels/composer/dock";
import { settleReactWork } from "./settle-react-work";

if (typeof document === "undefined") GlobalRegistrator.register();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister();
});

function rect(top: number, bottom: number, height = bottom - top): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom,
    left: 0,
    right: 672,
    width: 672,
    height,
    toJSON() {
      return {};
    },
  } as DOMRect;
}

describe("ComposerDock dynamic bottom inset & bottom pill sync (no clip-path / no 50px dead gap)", () => {
  test("贴底悬浮时动态同步 --chat-composer-h 与 24px 净空留白，不再施加 clip-path 硬切或隐藏药丸 50px 死占位", async () => {
    const view = render(
      <div data-testid="pane" style={{ position: "relative" }}>
        <div data-slot="message-scroller">
          <div data-slot="message-scroller-viewport">
            <div className="chat-scroll-pad" />
          </div>
          <button type="button" className="chat-bottom-pill">
            回到底部
          </button>
        </div>
        <ComposerDock>
          <div className="composer-frame">
            <form className="glass-composer" data-testid="card" />
          </div>
        </ComposerDock>
      </div>,
    );

    const pane = view.getByTestId("pane");
    const viewport = pane.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    );
    const scrollPad = pane.querySelector<HTMLElement>(".chat-scroll-pad");
    const bottomPill = pane.querySelector<HTMLElement>(".chat-bottom-pill");
    const card = view.getByTestId("card");
    const box = pane.querySelector<HTMLElement>(".chat-composer-box");

    expect(viewport).not.toBeNull();
    expect(scrollPad).not.toBeNull();
    expect(bottomPill).not.toBeNull();
    expect(box).not.toBeNull();
    if (!viewport || !scrollPad || !bottomPill || !box) return;

    pane.getBoundingClientRect = () => rect(0, 800);
    card.getBoundingClientRect = () => rect(700, 784);
    Object.defineProperty(bottomPill, "offsetHeight", {
      configurable: true,
      get: () => 34,
    });

    await act(async () => {
      window.dispatchEvent(new Event("resize"));
      box.click();
      await new Promise((r) => setTimeout(r, 32));
    });

    expect(bottomPill.style.getPropertyValue("--chat-composer-h")).toBe(
      "100px",
    );
    expect(scrollPad.style.getPropertyValue("--dock-h")).toBe("100px");
    expect(scrollPad.style.paddingBottom).toBe("calc(24px + 100px)");
    expect(viewport.style.clipPath).toBe("");

    // 拖到屏幕中段悬浮（bottomGap > 48）时同样不写入任何 clipPath。
    box.dataset.docked = "true";
    card.getBoundingClientRect = () => rect(360, 444);
    await act(async () => {
      box.click();
      await new Promise((r) => setTimeout(r, 32));
    });
    expect(viewport.style.clipPath).toBe("");

    // 卸载时清干净直接写入 DOM 的样式与变量。
    view.unmount();
    expect(viewport.style.clipPath).toBe("");
    expect(scrollPad.style.paddingBottom).toBe("");
    expect(scrollPad.style.getPropertyValue("--dock-h")).toBe("");
    expect(bottomPill.style.getPropertyValue("--chat-composer-h")).toBe("");
  });

  test("滚动区与回到底部药丸晚于 ComposerDock 挂载时通过 MutationObserver 自动补齐高度（零 clip-path）", async () => {
    const view = render(
      <div data-testid="pane" style={{ position: "relative" }}>
        <div data-testid="host" />
        <ComposerDock>
          <div className="composer-frame">
            <form className="glass-composer" data-testid="card" />
          </div>
        </ComposerDock>
      </div>,
    );

    const pane = view.getByTestId("pane");
    const host = view.getByTestId("host");
    const card = view.getByTestId("card");
    pane.getBoundingClientRect = () => rect(0, 800);
    card.getBoundingClientRect = () => rect(700, 784);

    // 模拟骨架屏切换到真实聊天滚动列表（晚挂载 viewport / pad / pill）。
    const viewport = document.createElement("div");
    viewport.setAttribute("data-slot", "message-scroller-viewport");
    const scrollPad = document.createElement("div");
    scrollPad.className = "chat-scroll-pad";
    viewport.appendChild(scrollPad);
    const pill = document.createElement("button");
    pill.className = "chat-bottom-pill";
    Object.defineProperty(pill, "offsetHeight", {
      configurable: true,
      get: () => 34,
    });

    await act(async () => {
      host.append(viewport, pill);
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(pill.style.getPropertyValue("--chat-composer-h")).toBe("100px");
    expect(scrollPad.style.paddingBottom).toBe("calc(24px + 100px)");
    expect(viewport.style.clipPath).toBe("");
  });

  test("隐藏或零高度子节点不污染 --chat-composer-h，且停靠横向拖拽时药丸跟随输入框中心并在还原/卸载时清理", async () => {
    const view = render(
      <div data-testid="pane" style={{ position: "relative" }}>
        <div data-slot="message-scroller">
          <div data-slot="message-scroller-viewport">
            <div className="chat-scroll-pad" />
          </div>
          <button type="button" className="chat-bottom-pill">
            回到底部
          </button>
        </div>
        <ComposerDock>
          <div className="composer-frame">
            <div data-testid="ghost" />
            <form className="glass-composer" data-testid="card" />
          </div>
        </ComposerDock>
      </div>,
    );

    const pane = view.getByTestId("pane");
    const ghost = view.getByTestId("ghost");
    const card = view.getByTestId("card");
    const bottomPill = pane.querySelector<HTMLElement>(".chat-bottom-pill");
    const box = pane.querySelector<HTMLElement>(".chat-composer-box");
    expect(bottomPill).not.toBeNull();
    expect(box).not.toBeNull();
    if (!bottomPill || !box) return;

    pane.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        bottom: 800,
        left: 0,
        right: 1200,
        width: 1200,
        height: 800,
        toJSON: () => ({}),
      }) as DOMRect;
    // 零高占位的隐藏/折叠节点，即使 top=0 也不应把输入框高度撑爆
    ghost.getBoundingClientRect = () => rect(0, 0, 0);
    card.getBoundingClientRect = () =>
      ({
        x: 120,
        y: 720,
        top: 720,
        bottom: 784,
        left: 120,
        right: 520,
        width: 400,
        height: 64,
        toJSON: () => ({}),
      }) as DOMRect;
    Object.defineProperty(bottomPill, "offsetHeight", {
      configurable: true,
      get: () => 34,
    });

    await act(async () => {
      box.click();
      await new Promise((r) => setTimeout(r, 32));
    });

    expect(bottomPill.style.getPropertyValue("--chat-composer-h")).toBe("80px");
    expect(bottomPill.style.insetInlineStart).toBe("");

    // 横向停靠后药丸中心跟随停靠框中心（(120 + 520) / 2 = 320px）
    box.dataset.docked = "true";
    await act(async () => {
      box.click();
      await new Promise((r) => setTimeout(r, 32));
    });
    expect(bottomPill.style.insetInlineStart).toBe("320px");

    // 取消停靠还原时清除 insetInlineStart
    delete box.dataset.docked;
    await act(async () => {
      box.click();
      await new Promise((r) => setTimeout(r, 32));
    });
    expect(bottomPill.style.insetInlineStart).toBe("");

    // 再次停靠后卸载组件，确保清理所有直接写入 DOM 的内联属性
    box.dataset.docked = "true";
    await act(async () => {
      box.click();
      await new Promise((r) => setTimeout(r, 32));
    });
    expect(bottomPill.style.insetInlineStart).toBe("320px");

    view.unmount();
    expect(bottomPill.style.insetInlineStart).toBe("");
    expect(bottomPill.style.getPropertyValue("--chat-composer-h")).toBe("");
  });

  test("桌面端回到底部药丸恢复中心对齐（仅 @media (max-width: 520px) 固定右下圆钮）", () => {
    const stylesCss = readFileSync(
      path.join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    const pillStart = stylesCss.indexOf("button.chat-bottom-pill {");
    expect(pillStart).toBeGreaterThan(-1);
    const pillSection = stylesCss.slice(pillStart);
    const desktopPill =
      pillSection.match(/button\.chat-bottom-pill\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(desktopPill).not.toContain("inset-inline-end");
    expect(desktopPill).not.toContain("--tw-translate-x: 0px");
    const mobileBlock =
      pillSection.match(
        /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?button\.chat-bottom-pill\s*\{([^}]*)\}/,
      )?.[1] ?? "";
    expect(mobileBlock).toContain("inset-inline-end");
    expect(mobileBlock).toContain("width: 36px");
  });
});
