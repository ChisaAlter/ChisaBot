import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

type PopoverComponent =
  typeof import("@/components/channels/composer/prompt-template-popover").PromptTemplatePopover;
type TestingLib = typeof import("@testing-library/react");

let PromptTemplatePopover: PopoverComponent;
let rtl: TestingLib;
let registeredHere = false;

describe("PromptTemplatePopover", () => {
  beforeAll(async () => {
    if (
      typeof window === "undefined" ||
      typeof globalThis.getComputedStyle !== "function"
    ) {
      GlobalRegistrator.register({ url: "http://localhost/" });
      registeredHere = true;
    }
    rtl = await import("@testing-library/react");
    ({ PromptTemplatePopover } = await import(
      "@/components/channels/composer/prompt-template-popover"
    ));
  });

  afterEach(() => {
    rtl.cleanup();
  });

  afterAll(async () => {
    await rtl.act(async () => {});
    if (registeredHere) {
      await GlobalRegistrator.unregister();
      registeredHere = false;
    }
  });

  const sampleTemplate = {
    id: "tpl-review",
    slug: "review",
    title: "代码审查清单",
    description: "PR 评审",
    content:
      "请基于 {{language|TypeScript}} 代码审查清单进行评审，重点关注：{{focus|安全与性能}}。",
  };

  test("pre-populates defaults, updates live preview, and inserts on Enter", () => {
    const inserted: string[] = [];
    const view = rtl.render(
      <PromptTemplatePopover
        onCancel={() => undefined}
        onInsert={(resolved) => inserted.push(resolved)}
        template={sampleTemplate}
      />,
    );

    const langInput = view.getByTestId(
      "prompt-template-var-language",
    ) as HTMLInputElement;
    const focusInput = view.getByTestId(
      "prompt-template-var-focus",
    ) as HTMLInputElement;
    const preview = view.getByTestId("prompt-template-preview");

    expect(langInput.value).toBe("TypeScript");
    expect(focusInput.value).toBe("安全与性能");
    expect(preview.textContent).toBe(
      "请基于 TypeScript 代码审查清单进行评审，重点关注：安全与性能。",
    );

    rtl.act(() => {
      rtl.fireEvent.change(langInput, { target: { value: "Rust" } });
      rtl.fireEvent.change(focusInput, { target: { value: "并发与内存安全" } });
    });
    expect(preview.textContent).toBe(
      "请基于 Rust 代码审查清单进行评审，重点关注：并发与内存安全。",
    );

    rtl.act(() => {
      rtl.fireEvent.keyDown(focusInput, { key: "Enter" });
    });
    expect(inserted).toEqual([
      "请基于 Rust 代码审查清单进行评审，重点关注：并发与内存安全。",
    ]);
  });

  test("cancels on Escape without bubbling to parent handlers", () => {
    let cancelled = 0;
    let parentEscapes = 0;

    const view = rtl.render(
      // biome-ignore lint/a11y/noStaticElementInteractions: test wrapper verifies Escape does not bubble out of dialog
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") parentEscapes += 1;
        }}
      >
        <PromptTemplatePopover
          onCancel={() => {
            cancelled += 1;
          }}
          onInsert={() => undefined}
          template={sampleTemplate}
        />
      </div>,
    );

    const langInput = view.getByTestId("prompt-template-var-language");
    rtl.fireEvent.keyDown(langInput, { key: "Escape" });

    expect(cancelled).toBe(1);
    expect(parentEscapes).toBe(0);
  });
});
