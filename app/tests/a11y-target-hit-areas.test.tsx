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

type Modules = {
  Checkbox: typeof import("@/components/ui/checkbox").Checkbox;
  TabStrip: typeof import("@/components/computer/browser-tabs").TabStrip;
  setTabsView: typeof import("@/lib/computers/tabs").setTabsView;
  MessageEditor: typeof import("@/components/chat/message-actions").MessageEditor;
  MessageActionsContext: typeof import("@/lib/conversations/regenerate").MessageActionsContext;
};

let mods: Modules;
let registeredHere = false;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [checkbox, browserTabs, tabsLib, messageActions, regenerate] =
    await Promise.all([
      import("@/components/ui/checkbox"),
      import("@/components/computer/browser-tabs"),
      import("@/lib/computers/tabs"),
      import("@/components/chat/message-actions"),
      import("@/lib/conversations/regenerate"),
    ]);

  mods = {
    Checkbox: checkbox.Checkbox,
    TabStrip: browserTabs.TabStrip,
    setTabsView: tabsLib.setTabsView,
    MessageEditor: messageActions.MessageEditor,
    MessageActionsContext: regenerate.MessageActionsContext,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("WCAG 2.2 SC 2.5.8 target hit areas", () => {
  test("Checkbox preserves 16x16 visual box while adding 24x24 ::after hit area and toggling state", () => {
    const changes: boolean[] = [];
    const view = render(
      <mods.Checkbox
        aria-label="允许该插件执行工具"
        onCheckedChange={(checked) => changes.push(Boolean(checked))}
      />,
    );

    const checkbox = view.getByRole("checkbox", { name: "允许该插件执行工具" });
    const cls = checkbox.getAttribute("class") ?? "";
    expect(cls).toContain("relative");
    expect(cls).toContain("size-4");
    expect(cls).toContain("after:absolute");
    expect(cls).toContain("after:-inset-1");
    expect(cls).toContain("outline-none");
    expect(cls).not.toContain("focus-visible:outline-2");
    expect(cls).not.toContain("touch-target");
    expect(checkbox.getAttribute("aria-checked")).toBe("false");

    act(() => {
      fireEvent.click(checkbox);
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(changes).toEqual([true]);

    act(() => {
      fireEvent.click(checkbox);
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(changes).toEqual([true, false]);
  });

  test("TabStrip renders .btab-x as sibling button and closes tab without activating .btab-main", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    mods.setTabsView("comp-target-24", {
      running: true,
      max: 10,
      activeId: "tab-1",
      tabs: [
        {
          id: "tab-1",
          url: "https://example.com/a",
          title: "标签 A",
          active: true,
        },
        {
          id: "tab-2",
          url: "https://example.com/b",
          title: "标签 B",
          active: false,
        },
      ],
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      requests.push({ url, body });
      return new Response(
        JSON.stringify({
          running: true,
          max: 10,
          activeId: "tab-1",
          tabs: [
            {
              id: "tab-1",
              url: "https://example.com/a",
              title: "标签 A",
              active: true,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const view = render(
      <mods.TabStrip
        computerId="comp-target-24"
        driving
        poll={false}
      />,
    );

    const closeBtn = view.getByRole("button", { name: "关闭标签页「标签 B」" });
    expect(closeBtn.classList.contains("btab-x")).toBe(true);
    expect(closeBtn.classList.contains("touch-target")).toBe(false);
    expect(closeBtn.closest(".btab-main")).toBeNull();

    act(() => {
      fireEvent.click(closeBtn);
    });

    await waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    expect(requests[0]?.body.action).toBe("close");
    expect(requests[0]?.body.id).toBe("tab-2");
  });

  test("MessageEditor attachment chip remove button keeps .chat-msg-editor-chip-remove and removes chip", () => {
    const view = render(
      <mods.MessageActionsContext
        value={{
          canAct: true,
          regenerate: async () => undefined,
          edit: async () => undefined,
        }}
      >
        <mods.MessageEditor
          attachments={[{ partIndex: 0, label: "report.pdf" }]}
          initial="请查收附件"
          messageId="msg-chip-1"
          onClose={() => undefined}
        />
      </mods.MessageActionsContext>,
    );

    const removeBtn = view.getByTestId("msg-editor-remove-attachment");
    expect(removeBtn.classList.contains("chat-msg-editor-chip-remove")).toBe(
      true,
    );
    expect(removeBtn.classList.contains("touch-target")).toBe(false);

    act(() => {
      fireEvent.click(removeBtn);
    });
    expect(view.queryByTestId("msg-editor-remove-attachment")).toBeNull();
  });
});
