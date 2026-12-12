import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";

type SkyglassModule = typeof import("../src/components/ui/skyglass");

let skyglassMod: SkyglassModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  skyglassMod = await import("../src/components/ui/skyglass");
}, 20_000);

afterEach(() => {
  cleanup();
  for (const el of document.querySelectorAll(".glass-main")) {
    el.remove();
  }
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("SaveBar inert and aria-hidden accessibility behavior", () => {
  test("sets inert and aria-hidden='true' when show={false} and omits both when show={true}", () => {
    const { SaveBar } = skyglassMod;

    const { container, rerender } = render(
      <SaveBar show={false}>
        <button type="button">放弃</button>
        <button type="button">保存</button>
      </SaveBar>,
    );

    const bar = container.querySelector<HTMLElement>(".sg-savebar");
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("role")).toBe("region");
    expect(bar?.hasAttribute("inert")).toBe(true);
    expect(bar?.getAttribute("aria-hidden")).toBe("true");
    expect(bar?.classList.contains("is-shown")).toBe(false);

    rerender(
      <SaveBar show={true}>
        <button type="button">放弃</button>
        <button type="button">保存</button>
      </SaveBar>,
    );

    expect(bar?.hasAttribute("inert")).toBe(false);
    expect(bar?.getAttribute("aria-hidden")).toBeNull();
    expect(bar?.classList.contains("is-shown")).toBe(true);

    rerender(
      <SaveBar show={false}>
        <button type="button">放弃</button>
        <button type="button">保存</button>
      </SaveBar>,
    );

    expect(bar?.hasAttribute("inert")).toBe(true);
    expect(bar?.getAttribute("aria-hidden")).toBe("true");
    expect(bar?.classList.contains("is-shown")).toBe(false);
  });

  test("preserves inert and aria-hidden toggling when portalled into .glass-main", () => {
    const { SaveBar } = skyglassMod;
    const host = document.createElement("div");
    host.className = "glass-main";
    document.body.appendChild(host);

    const { rerender } = render(
      <SaveBar message="有未保存的配置" show={false}>
        <button type="button">放弃</button>
        <button type="button">保存</button>
      </SaveBar>,
    );

    const bar = host.querySelector<HTMLElement>(".sg-savebar");
    expect(bar).not.toBeNull();
    expect(bar?.hasAttribute("inert")).toBe(true);
    expect(bar?.getAttribute("aria-hidden")).toBe("true");
    expect(bar?.classList.contains("is-shown")).toBe(false);

    rerender(
      <SaveBar message="有未保存的配置" show={true}>
        <button type="button">放弃</button>
        <button type="button">保存</button>
      </SaveBar>,
    );

    expect(bar?.hasAttribute("inert")).toBe(false);
    expect(bar?.getAttribute("aria-hidden")).toBeNull();
    expect(bar?.classList.contains("is-shown")).toBe(true);
  });
});
