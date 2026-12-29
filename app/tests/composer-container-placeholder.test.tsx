import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  COMPOSER_PLACEHOLDER_NARROW_PX,
  useComposerPlaceholder,
} from "@/components/channels/composer/use-composer-placeholder";

function PlaceholderProbe(params: {
  containerWidth: number;
  busySendMode?: "smart" | "queue";
}) {
  const { placeholder } = useComposerPlaceholder({
    canQueue: true,
    compact: false,
    composing: false,
    disabled: false,
    isBusy: true,
    containerWidth: params.containerWidth,
    busySendMode: params.busySendMode ?? "smart",
  });
  return <output data-testid="placeholder">{placeholder}</output>;
}

afterEach(() => {
  cleanup();
});

describe("composer busy placeholder follows container width, not viewport (F3)", () => {
  test("wide container uses the long hint with shortcut and Esc", () => {
    const view = render(<PlaceholderProbe containerWidth={744} />);
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toContain("排队");
    expect(text).toContain("Esc");
  });

  test("narrow three-column container switches to the short hint", () => {
    const narrowWidth = COMPOSER_PLACEHOLDER_NARROW_PX - 100;
    const view = render(<PlaceholderProbe containerWidth={narrowWidth} />);
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toBe("正在回复，可继续输入…");
    expect(text).not.toContain("Esc");
  });

  test("boundary width exactly at the threshold stays on the long hint", () => {
    const view = render(
      <PlaceholderProbe containerWidth={COMPOSER_PLACEHOLDER_NARROW_PX} />,
    );
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toContain("Esc");
  });

  test("queue mode narrow container uses the short queue hint", () => {
    const view = render(
      <PlaceholderProbe containerWidth={460} busySendMode="queue" />,
    );
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toBe("输入后稍后发送…");
  });

  test("unmeasured container (width 0) keeps the wide copy, matching the old behavior", () => {
    const view = render(<PlaceholderProbe containerWidth={0} />);
    const text = view.getByTestId("placeholder").textContent ?? "";
    expect(text).toContain("Esc");
  });
});
