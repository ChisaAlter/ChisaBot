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
import type { Segment, TriggerConfig } from "prompt-area";
import { useState } from "react";
import {
  agentTrigger,
  buildTriggers,
  slashCommandTrigger,
} from "@/components/channels/composer/triggers";

type PortalPromptAreaComponent =
  typeof import("@/components/channels/composer/portal-prompt-area").PortalPromptArea;

let PortalPromptArea: PortalPromptAreaComponent;
let registeredHere = false;

const MOCK_RECT: DOMRect = {
  x: 48,
  y: 240,
  left: 48,
  top: 240,
  right: 348,
  bottom: 264,
  width: 300,
  height: 24,
  toJSON: () => ({}),
};

function stubEditorGeometry(editor: HTMLElement): () => void {
  const originalEditorRect = editor.getBoundingClientRect;
  editor.getBoundingClientRect = () => MOCK_RECT;

  const originalRangeRect = Range.prototype.getBoundingClientRect;
  Range.prototype.getBoundingClientRect = () => MOCK_RECT;

  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = () => {};

  return () => {
    editor.getBoundingClientRect = originalEditorRect;
    Range.prototype.getBoundingClientRect = originalRangeRect;
    Element.prototype.scrollIntoView = originalScrollIntoView;
  };
}

function typeInEditor(editor: HTMLElement, text: string): void {
  editor.focus();
  editor.textContent = text;
  const textNode = editor.firstChild;
  const selection = window.getSelection();
  if (selection && textNode) {
    const range = document.createRange();
    range.setStart(textNode, text.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  fireEvent.input(editor);
}

function ControlledPortalPromptArea({
  triggers,
  onChipAdd,
}: {
  triggers?: TriggerConfig[];
  onChipAdd?: (chip: {
    trigger: string;
    value: string;
    displayText: string;
  }) => void;
}) {
  const [value, setValue] = useState<Segment[]>([]);
  return (
    <PortalPromptArea
      aria-label="消息"
      onChange={setValue}
      onChipAdd={onChipAdd}
      triggers={triggers}
      value={value}
    />
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  ({ PortalPromptArea } = await import(
    "@/components/channels/composer/portal-prompt-area"
  ));
});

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

describe("PortalPromptArea combobox ARIA and click support", () => {
  test("exposes textbox with aria-multiline when no dropdown triggers are configured", () => {
    const view = render(
      <PortalPromptArea aria-label="消息" onChange={() => {}} value={[]} />,
    );

    const editor = view.getByRole("textbox", { name: "消息" });
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    expect(editor.getAttribute("dir")).toBe("auto");
    expect(editor.getAttribute("aria-haspopup")).toBeNull();
    expect(editor.getAttribute("aria-autocomplete")).toBeNull();
    expect(editor.getAttribute("aria-expanded")).toBeNull();
    expect(editor.getAttribute("aria-controls")).toBeNull();
    expect(editor.getAttribute("aria-activedescendant")).toBeNull();
  });

  test("exposes collapsed combobox attributes without aria-multiline when dropdown triggers exist", () => {
    const triggers = buildTriggers({
      agents: [{ id: "bot-1", name: "千早", description: "主助手" }],
      commands: [{ id: "cmd-1", name: "help", description: "查看帮助" }],
    });

    const view = render(<ControlledPortalPromptArea triggers={triggers} />);
    const editor = view.getByRole("combobox", { name: "消息" });

    expect(editor.getAttribute("aria-haspopup")).toBe("listbox");
    expect(editor.getAttribute("aria-autocomplete")).toBe("list");
    expect(editor.getAttribute("aria-expanded")).toBe("false");
    expect(editor.getAttribute("aria-controls")).toBeNull();
    expect(editor.getAttribute("aria-activedescendant")).toBeNull();
    expect(editor.getAttribute("aria-multiline")).toBeNull();

    const liveRegion = view.container.querySelector<HTMLElement>(
      '[role="status"][aria-live="polite"]',
    );
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe("");
  });

  test("opens @ and / listboxes with linked ARIA IDs, navigates with Arrow keys, and dismisses with Escape", async () => {
    const triggers = buildTriggers({
      agents: [
        { id: "bot-1", name: "千早", description: "主助手" },
        { id: "bot-2", name: "小爱", description: "代码审查" },
        { id: "bot-3", name: "星野", description: "文档整理" },
      ],
      commands: [
        { id: "cmd-1", name: "help", description: "查看帮助" },
        { id: "cmd-2", name: "clear", description: "清空上下文" },
      ],
    });

    const view = render(<ControlledPortalPromptArea triggers={triggers} />);
    const editor = view.getByRole("combobox", { name: "消息" });
    const restoreGeometry = stubEditorGeometry(editor);

    try {
      act(() => {
        typeInEditor(editor, "@");
      });

      const listbox = await waitFor(() => {
        const el = document.body.querySelector<HTMLElement>('[role="listbox"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });

      const listboxId = listbox.getAttribute("id");
      expect(listboxId).toBeTruthy();
      expect(listbox.getAttribute("aria-label")).toBe("agent suggestions");
      expect(editor.getAttribute("aria-expanded")).toBe("true");
      expect(editor.getAttribute("aria-controls")).toBe(listboxId);

      const options = Array.from(
        listbox.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      );
      expect(options).toHaveLength(3);
      expect(options[0]?.getAttribute("id")).toBe(`${listboxId}-option-0`);
      expect(options[1]?.getAttribute("id")).toBe(`${listboxId}-option-1`);
      expect(options[2]?.getAttribute("id")).toBe(`${listboxId}-option-2`);
      for (const option of options) {
        expect(option.getAttribute("tabindex")).toBe("-1");
      }

      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      expect(editor.getAttribute("aria-activedescendant")).toBe(
        `${listboxId}-option-0`,
      );

      const liveRegion = view.container.querySelector<HTMLElement>(
        '[role="status"][aria-live="polite"]',
      );
      expect(liveRegion?.textContent).toBe("共 3 项建议");

      // Navigate down to second option
      act(() => {
        fireEvent.keyDown(editor, { key: "ArrowDown" });
      });
      expect(options[0]?.getAttribute("aria-selected")).toBe("false");
      expect(options[1]?.getAttribute("aria-selected")).toBe("true");
      expect(editor.getAttribute("aria-activedescendant")).toBe(
        `${listboxId}-option-1`,
      );
      expect(document.activeElement).toBe(editor);

      // Navigate up back to first option
      act(() => {
        fireEvent.keyDown(editor, { key: "ArrowUp" });
      });
      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      expect(editor.getAttribute("aria-activedescendant")).toBe(
        `${listboxId}-option-0`,
      );

      // Filter suggestions to 1 match
      act(() => {
        typeInEditor(editor, "@小爱");
      });
      await waitFor(() => {
        expect(
          listbox.querySelectorAll<HTMLButtonElement>('[role="option"]'),
        ).toHaveLength(1);
      });
      expect(liveRegion?.textContent).toBe("共 1 项建议");

      // Dismiss with Escape
      act(() => {
        fireEvent.keyDown(editor, { key: "Escape" });
      });
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();
      expect(editor.getAttribute("aria-expanded")).toBe("false");
      expect(editor.getAttribute("aria-controls")).toBeNull();
      expect(editor.getAttribute("aria-activedescendant")).toBeNull();
      expect(liveRegion?.textContent).toBe("");

      // Open slash command trigger
      act(() => {
        typeInEditor(editor, "/");
      });
      const cmdListbox = await waitFor(() => {
        const el = document.body.querySelector<HTMLElement>('[role="listbox"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      expect(cmdListbox.getAttribute("aria-label")).toBe("command suggestions");
      expect(editor.getAttribute("aria-controls")).toBe(
        cmdListbox.getAttribute("id"),
      );
    } finally {
      restoreGeometry();
    }
  });

  test("selects an option on click without requiring mousedown, and mousedown only prevents default", async () => {
    const addedChips: Array<{
      trigger: string;
      value: string;
      displayText: string;
    }> = [];
    const triggers = [
      agentTrigger([
        { id: "bot-1", name: "千早", description: "主助手" },
        { id: "bot-2", name: "小爱", description: "代码审查" },
      ]),
    ];

    const view = render(
      <ControlledPortalPromptArea
        onChipAdd={(chip) => addedChips.push(chip)}
        triggers={triggers}
      />,
    );
    const editor = view.getByRole("combobox", { name: "消息" });
    const restoreGeometry = stubEditorGeometry(editor);

    try {
      // 1) Pure click (voice control / screen reader virtual cursor / touch)
      act(() => {
        typeInEditor(editor, "@");
      });

      const firstOption = await waitFor(() => {
        const options =
          document.body.querySelectorAll<HTMLButtonElement>('[role="option"]');
        expect(options.length).toBeGreaterThan(0);
        return options[0] as HTMLButtonElement;
      });

      act(() => {
        fireEvent.click(firstOption);
      });

      expect(addedChips).toHaveLength(1);
      expect(addedChips[0]).toMatchObject({
        trigger: "@",
        value: "bot-1",
        displayText: "千早",
      });
      expect(editor.getAttribute("aria-expanded")).toBe("false");

      // 2) Pointer mousedown + click: mousedown prevents default without selecting, click selects once
      act(() => {
        typeInEditor(editor, "@");
      });

      const secondOption = await waitFor(() => {
        const options =
          document.body.querySelectorAll<HTMLButtonElement>('[role="option"]');
        expect(options.length).toBe(2);
        return options[1] as HTMLButtonElement;
      });

      const mouseDownEvent = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        secondOption.dispatchEvent(mouseDownEvent);
      });
      expect(mouseDownEvent.defaultPrevented).toBe(true);
      // mousedown alone must not trigger selection
      expect(addedChips).toHaveLength(1);

      act(() => {
        fireEvent.click(secondOption);
      });
      expect(addedChips).toHaveLength(2);
      expect(addedChips[1]).toMatchObject({
        trigger: "@",
        value: "bot-2",
        displayText: "小爱",
      });
    } finally {
      restoreGeometry();
    }
  });

  test("clears aria-activedescendant and announces loading, empty, and error states without duplicate output elements", async () => {
    let resolveSearch:
      | ((items: Array<{ value: string; label: string }>) => void)
      | null = null;
    let rejectSearch: ((err: Error) => void) | null = null;
    let mode: "loading-then-empty" | "error" = "loading-then-empty";

    const asyncTrigger: TriggerConfig = {
      ...slashCommandTrigger([]),
      emptyMessage: "没有匹配的指令",
      onSearch: () =>
        new Promise((resolve, reject) => {
          if (mode === "error") {
            rejectSearch = reject;
          } else {
            resolveSearch = resolve;
          }
        }),
    };

    const view = render(
      <ControlledPortalPromptArea triggers={[asyncTrigger]} />,
    );
    const editor = view.getByRole("combobox", { name: "消息" });
    const restoreGeometry = stubEditorGeometry(editor);

    try {
      const liveRegion = view.container.querySelector<HTMLElement>(
        '[role="status"][aria-live="polite"]',
      );

      // Loading state
      act(() => {
        typeInEditor(editor, "/");
      });

      const listbox = await waitFor(() => {
        const el = document.body.querySelector<HTMLElement>('[role="listbox"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });

      expect(listbox.querySelector("output")).toBeNull();
      expect(editor.getAttribute("aria-expanded")).toBe("true");
      expect(editor.getAttribute("aria-activedescendant")).toBeNull();
      expect(liveRegion?.textContent).toBe("正在加载…");

      // Empty state after resolving to []
      await act(async () => {
        resolveSearch?.([]);
      });

      await waitFor(() => {
        expect(liveRegion?.textContent).toBe("没有匹配的指令");
      });
      expect(listbox.querySelector("output")).toBeNull();
      expect(editor.getAttribute("aria-activedescendant")).toBeNull();

      // Dismiss and trigger error state
      act(() => {
        fireEvent.keyDown(editor, { key: "Escape" });
      });
      expect(liveRegion?.textContent).toBe("");

      mode = "error";
      act(() => {
        typeInEditor(editor, "/x");
      });

      await waitFor(() => {
        expect(rejectSearch).not.toBeNull();
      });
      await act(async () => {
        rejectSearch?.(new Error("加载失败"));
      });

      const alertEl = await waitFor(() => {
        const el = document.body.querySelector<HTMLElement>(
          '[role="listbox"] [role="alert"]',
        );
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      expect(alertEl.textContent).toContain("加载失败");
      expect(editor.getAttribute("aria-activedescendant")).toBeNull();
      // Polite live region stays empty for errors so role="alert" is not duplicated
      expect(liveRegion?.textContent).toBe("");
    } finally {
      restoreGeometry();
    }
  });

  test("keeps aria-expanded false when no emptyMessage is configured and search returns empty, and isolates listbox IDs across instances", async () => {
    const noEmptyMessageTrigger: TriggerConfig = {
      char: "@",
      position: "any",
      mode: "dropdown",
      onSearch: (query) =>
        query === "none" ? [] : [{ value: "bot-1", label: "千早" }],
    };

    const view = render(
      <div>
        <ControlledPortalPromptArea triggers={[noEmptyMessageTrigger]} />
        <ControlledPortalPromptArea triggers={[noEmptyMessageTrigger]} />
      </div>,
    );
    const editors = view.getAllByRole("combobox", { name: "消息" });
    const firstEditor = editors[0] as HTMLElement;
    const secondEditor = editors[1] as HTMLElement;
    const restoreFirst = stubEditorGeometry(firstEditor);
    const restoreSecond = stubEditorGeometry(secondEditor);

    try {
      act(() => {
        typeInEditor(firstEditor, "@none");
      });
      await waitFor(() => {
        expect(firstEditor.getAttribute("aria-expanded")).toBe("false");
      });
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();
      expect(firstEditor.getAttribute("aria-controls")).toBeNull();
      expect(firstEditor.getAttribute("aria-activedescendant")).toBeNull();

      // Open on first instance, record listbox ID, dismiss, then open on second instance
      act(() => {
        typeInEditor(firstEditor, "@");
      });
      const firstListboxId = await waitFor(() => {
        const id = firstEditor.getAttribute("aria-controls");
        expect(id).toBeTruthy();
        return id as string;
      });
      expect(
        document.body
          .querySelector(`[id="${firstListboxId}"]`)
          ?.getAttribute("aria-label"),
      ).toBe("@ suggestions");

      act(() => {
        fireEvent.keyDown(firstEditor, { key: "Escape" });
      });

      act(() => {
        typeInEditor(secondEditor, "@");
      });
      const secondListboxId = await waitFor(() => {
        const id = secondEditor.getAttribute("aria-controls");
        expect(id).toBeTruthy();
        return id as string;
      });

      expect(secondListboxId).not.toBe(firstListboxId);
    } finally {
      restoreSecond();
      restoreFirst();
    }
  });
});
