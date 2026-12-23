import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { installHappyDomInspectGuards } from "./preload-dom";

type SelectModule = typeof import("../src/components/ui/select");

let selectMod: SelectModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  installHappyDomInspectGuards();
  selectMod = await import("../src/components/ui/select");
}, 20_000);

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

async function openSelectOptions(trigger: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    fireEvent.click(trigger);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function selectOption(option: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.pointerMove(option);
    fireEvent.mouseMove(option);
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

function SelectHarness({
  onValueChange,
}: {
  onValueChange?: (value: string | null) => void;
}) {
  const [value, setValue] = useState<string | null>(null);
  const { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } =
    selectMod;
  return (
    <Select
      items={{ alpha: "Alpha", beta: "Beta" }}
      onValueChange={(next) => {
        const normalized = next == null ? null : String(next);
        setValue(normalized);
        onValueChange?.(normalized);
      }}
      value={value}
    >
      <SelectTrigger aria-label="示例选择">
        <SelectValue placeholder="请选择" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="alpha">Alpha</SelectItem>
        <SelectItem value="beta">Beta</SelectItem>
      </SelectContent>
    </Select>
  );
}

describe("Select primitive behavior", () => {
  test("shows the placeholder when empty and updates the displayed value on selection", async () => {
    const changes: Array<string | null> = [];
    const view = render(
      <SelectHarness onValueChange={(value) => changes.push(value)} />,
    );
    const trigger = view.getByLabelText("示例选择");
    expect(trigger.textContent).toContain("请选择");

    const options = await openSelectOptions(trigger);
    expect(options.map((option) => option.textContent)).toEqual([
      "Alpha",
      "Beta",
    ]);

    await selectOption(options[1] as HTMLElement);
    await waitFor(() => expect(changes).toEqual(["beta"]));
    expect(trigger.textContent).toContain("Beta");
    expect(trigger.textContent).not.toContain("请选择");
  });

  test("a disabled trigger does not open the option list", async () => {
    const { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } =
      selectMod;
    const view = render(
      <Select disabled items={{ alpha: "Alpha" }}>
        <SelectTrigger aria-label="禁用选择" disabled>
          <SelectValue placeholder="请选择" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="alpha">Alpha</SelectItem>
        </SelectContent>
      </Select>,
    );
    const trigger = view.getByLabelText("禁用选择");
    expect(
      trigger.hasAttribute("disabled") ||
        trigger.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    await act(async () => {
      fireEvent.click(trigger);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(document.querySelectorAll('[role="option"]').length).toBe(0);
  });
});
