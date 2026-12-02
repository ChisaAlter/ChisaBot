import { afterAll, afterEach, describe, expect, test } from "bun:test";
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

describe("ComposerDock bottom viewport clip & bottom pill sync", () => {
  test("贴底悬浮时裁切视口底缘防止消息从输入栏下方透出，并给药丸预留安全间距", async () => {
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
    expect(scrollPad.style.paddingBottom).toBe("calc(24px + 150px)");
    expect(viewport.style.clipPath).toBe("inset(0px 0px 22px 0px)");

    // 拖到屏幕中段悬浮（bottomGap > 48）时撤销底缘裁切，下方对话正常显示。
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
    expect(bottomPill.style.getPropertyValue("--chat-composer-h")).toBe("");
  });

  test("滚动区与回到底部药丸晚于 ComposerDock 挂载时通过 MutationObserver 自动补齐高度与裁切", async () => {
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
    expect(scrollPad.style.paddingBottom).toBe("calc(24px + 150px)");
    expect(viewport.style.clipPath).toBe("inset(0px 0px 22px 0px)");
  });
});
