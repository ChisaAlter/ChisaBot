import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { useComposerPlaceholder } from "@/components/channels/composer/use-composer-placeholder";

function PlaceholderProbe(params: {
  agentName?: string;
  busySendMode?: "smart" | "queue";
  isBusy?: boolean;
  canQueue?: boolean;
  disabled?: boolean;
  composing?: boolean;
}) {
  const { placeholder } = useComposerPlaceholder({
    agentName: params.agentName,
    canQueue: params.canQueue ?? false,
    composing: params.composing ?? false,
    disabled: params.disabled ?? false,
    isBusy: params.isBusy ?? false,
    busySendMode: params.busySendMode ?? "smart",
  });
  return <output data-testid="placeholder">{placeholder}</output>;
}

afterEach(() => {
  cleanup();
});

describe("composer concise mode-matched placeholder (single path)", () => {
  test("idle placeholder is one short phrase with or without agent name", () => {
    const view = render(<PlaceholderProbe />);
    expect(view.getByTestId("placeholder").textContent).toBe("输入消息…");
    view.rerender(<PlaceholderProbe agentName="助手" />);
    expect(view.getByTestId("placeholder").textContent).toBe("给助手发消息");
  });

  test("busy smart mode uses short typing hint without keyboard shortcut clutter", () => {
    const view = render(<PlaceholderProbe isBusy canQueue busySendMode="smart" />);
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toBe("正在回复，可继续输入…");
    expect(text).not.toContain("Esc");
    expect(text).not.toContain("Ctrl");
    expect(text).not.toContain("⌘");
    expect(text).not.toContain("↵");
  });

  test("busy queue mode placeholder matches delayed-send behavior, not interject", () => {
    const view = render(<PlaceholderProbe isBusy canQueue busySendMode="queue" />);
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toBe("输入后稍后发送…");
    expect(text).not.toContain("⌘");
    expect(text).not.toContain("Esc");
  });

  test("composing hides placeholder; non-queueable busy or disabled falls back to normal prompt", () => {
    const view = render(
      <PlaceholderProbe isBusy canQueue composing busySendMode="smart" />,
    );
    expect(view.getByTestId("placeholder").textContent).toBe("");

    view.rerender(<PlaceholderProbe isBusy={false} canQueue={false} />);
    expect(view.getByTestId("placeholder").textContent).toBe("输入消息…");

    view.rerender(
      <PlaceholderProbe isBusy canQueue={false} busySendMode="queue" />,
    );
    expect(view.getByTestId("placeholder").textContent).toBe("输入消息…");
  });
});
