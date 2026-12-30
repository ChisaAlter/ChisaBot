import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h, useState } from "react";

import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "../src/components/ui/dialog";
import { Switch } from "../src/components/ui/switch";

afterEach(() => {
  cleanup();
});

function getParts(container: ParentNode) {
  const root = container.querySelector('[data-slot="switch"]') as HTMLElement;
  const thumb = container.querySelector(
    '[data-slot="switch-thumb"]',
  ) as HTMLElement;
  expect(root).not.toBeNull();
  expect(thumb).not.toBeNull();
  expect(root.getAttribute("role")).toBe("switch");
  return { root, thumb };
}

describe("ui/switch canonical primitive", () => {
  test("toggles aria-checked and state attributes on click in uncontrolled and controlled modes", () => {
    const uncontrolled = render(
      h(Switch, { "aria-label": "非受控开关", defaultChecked: false }),
    );
    const u = getParts(uncontrolled.container);
    expect(u.root.getAttribute("aria-checked")).toBe("false");
    expect(u.root.hasAttribute("data-unchecked")).toBe(true);
    expect(u.root.hasAttribute("data-checked")).toBe(false);

    fireEvent.click(u.root);
    expect(u.root.getAttribute("aria-checked")).toBe("true");
    expect(u.root.hasAttribute("data-checked")).toBe(true);
    expect(u.root.hasAttribute("data-unchecked")).toBe(false);

    fireEvent.click(u.root);
    expect(u.root.getAttribute("aria-checked")).toBe("false");
    uncontrolled.unmount();

    const seen: boolean[] = [];
    function ControlledHarness() {
      const [on, setOn] = useState(true);
      return h(Switch, {
        "aria-label": "受控开关",
        checked: on,
        onCheckedChange: (next) => {
          seen.push(next);
          setOn(next);
        },
      });
    }
    const controlled = render(h(ControlledHarness));
    const c = getParts(controlled.container);
    expect(c.root.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(c.root);
    expect(seen).toEqual([false]);
    expect(c.root.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(c.root);
    expect(seen).toEqual([false, true]);
    expect(c.root.getAttribute("aria-checked")).toBe("true");
  });

  test("keyboard Space toggles the focused switch and disabled switch rejects activation", () => {
    const changes: boolean[] = [];
    const { container } = render(
      h(Switch, {
        "aria-label": "键盘开关",
        defaultChecked: false,
        onCheckedChange: (next) => changes.push(next),
      }),
    );
    const { root } = getParts(container);
    root.focus();
    expect(document.activeElement).toBe(root);
    fireEvent.keyDown(root, { key: " ", code: "Space" });
    fireEvent.keyUp(root, { key: " ", code: "Space" });
    expect(changes).toEqual([true]);
    expect(root.getAttribute("aria-checked")).toBe("true");
    cleanup();

    const disabledChanges: boolean[] = [];
    const disabledView = render(
      h(Switch, {
        "aria-label": "禁用开关",
        defaultChecked: false,
        disabled: true,
        onCheckedChange: (next) => disabledChanges.push(next),
      }),
    );
    const d = getParts(disabledView.container).root;
    fireEvent.click(d);
    expect(disabledChanges).toEqual([]);
    expect(d.getAttribute("aria-checked")).toBe("false");
  });

  test("renders identical root and thumb classes across size props, states, containers and Dialog body portal", async () => {
    const plain = render(h(Switch, { "aria-label": "普通开关" }));
    const base = getParts(plain.container);
    const baseRootClass = base.root.className;
    const baseThumbClass = base.thumb.className;
    expect(baseRootClass).not.toContain("lg-switch");
    expect(baseThumbClass).not.toContain("lg-switch-thumb");
    expect(baseRootClass).toContain("w-[var(--sw-w)]");
    expect(baseRootClass).toContain("h-[var(--sw-h)]");
    expect(baseRootClass).toContain("rounded-[var(--r-pill)]");
    expect(baseThumbClass).toContain("h-[var(--sw-thumb)]");
    expect(baseThumbClass).toContain("w-[var(--sw-thumb)]");
    expect(baseThumbClass).toContain("rounded-[var(--r-pill)]");
    expect(baseRootClass).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    expect(baseThumbClass).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    plain.unmount();

    const sizeSm = render(
      h(Switch, { "aria-label": "sm 调用", size: "sm", checked: true }),
    );
    const smParts = getParts(sizeSm.container);
    expect(smParts.root.className).toBe(baseRootClass);
    expect(smParts.thumb.className).toBe(baseThumbClass);
    sizeSm.unmount();

    const scoped = render(
      h(
        "div",
        { className: "a-monolith", "data-preferences": "true" },
        h("div", { "data-slot": "card" }, h(Switch, { "aria-label": "设置卡片开关" })),
      ),
    );
    const sParts = getParts(scoped.container);
    expect(sParts.root.closest(".a-monolith[data-preferences]")).not.toBeNull();
    expect(sParts.root.className).toBe(baseRootClass);
    expect(sParts.thumb.className).toBe(baseThumbClass);
    scoped.unmount();

    const dialogView = render(
      h(
        Dialog,
        { open: true },
        h(
          DialogContent,
          null,
          h(DialogTitle, null, "开关测试弹窗"),
          h(Switch, { "aria-label": "弹窗开关", defaultChecked: true }),
        ),
      ),
    );
    await dialogView.findByRole("switch", { name: "弹窗开关" });
    const dRoot = document.querySelector(
      '[data-slot="dialog-content"] [data-slot="switch"]',
    ) as HTMLElement;
    const dThumb = dRoot.querySelector(
      '[data-slot="switch-thumb"]',
    ) as HTMLElement;
    expect(document.body.contains(dRoot)).toBe(true);
    expect(dRoot.closest(".a-monolith[data-preferences]")).toBeNull();
    expect(dRoot.className).toBe(baseRootClass);
    expect(dThumb.className).toBe(baseThumbClass);

    fireEvent.click(dRoot);
    expect(dRoot.getAttribute("aria-checked")).toBe("false");
  });

  test("caller className merges without dropping canonical geometry classes", () => {
    const { container } = render(
      h(Switch, { "aria-label": "自定义类开关", className: "caller-extra-class" }),
    );
    const { root } = getParts(container);
    expect(root.classList.contains("caller-extra-class")).toBe(true);
    expect(root.classList.contains("w-[var(--sw-w)]")).toBe(true);
    expect(root.classList.contains("rounded-[var(--r-pill)]")).toBe(true);
  });
});
