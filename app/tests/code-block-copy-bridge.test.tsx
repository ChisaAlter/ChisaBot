import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";

const originalBridge = window.chisabotClipboard;
const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

afterEach(() => {
  cleanup();
  if (originalBridge) {
    window.chisabotClipboard = originalBridge;
  } else {
    Reflect.deleteProperty(window, "chisabotClipboard");
  }
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  }
});

describe("code block copy through unified clipboard bridge (unit branch test)", () => {
  test("code block copy button calls @/lib/clipboard desktop bridge with exact code text", async () => {
    const written: string[] = [];
    window.chisabotClipboard = {
      writeText: async (text: string) => {
        written.push(text);
      },
      readText: async () => "",
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("raw navigator.clipboard must not be used by code copy");
        },
      },
    });

    const { container, getByLabelText } = render(
      <SmoothStreamdown streaming={false}>
        {
          "使用行内 `inlineVal` 说明。\n\n```ts\nexport const answer = 'bridge-code-copy';\nconsole.log(answer);\n```"
        }
      </SmoothStreamdown>,
    );

    await waitFor(() => {
      expect(container.querySelector('code[data-streamdown="inline-code"]')).not.toBeNull();
    });
    expect(container.querySelector('code[data-streamdown="inline-code"]')?.textContent).toBe(
      "inlineVal",
    );

    const btn = getByLabelText("复制代码");
    expect(btn.getAttribute("data-streamdown")).toBe("code-block-copy-button");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(written).toEqual([
        "export const answer = 'bridge-code-copy';\nconsole.log(answer);\n",
      ]);
    });
  });
});
