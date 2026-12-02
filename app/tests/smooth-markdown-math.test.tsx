import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import {
  createIncrementalMarkdownPreprocess,
  guardCurrencyDollars,
  preprocessMarkdownText,
  SmoothStreamdown,
} from "@/components/chat/smooth-markdown";
import { mdCache } from "@/lib/chat/md-cache";
import { settleReactWork } from "./settle-react-work";

if (typeof document === "undefined") GlobalRegistrator.register();

afterEach(() => {
  cleanup();
  mdCache.clear();
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister();
});

describe("SmoothStreamdown LaTeX math & currency protection", () => {
  test("行内公式 $E=mc^2$ 与块级公式 $$...$$ 正确渲染出 .katex", () => {
    const view = render(
      <SmoothStreamdown streaming={false}>
        {
          "质能方程 $E=mc^2$，以及含数字开头公式 $2x + 3y = 5$。\n\n$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$"
        }
      </SmoothStreamdown>,
    );
    const katexNodes = view.container.querySelectorAll(".katex");
    expect(katexNodes.length).toBe(3);
    expect(view.container.querySelector(".katex-display")).not.toBeNull();
    expect(view.container.textContent).toContain("E=mc");
  });

  test("普通美元价格如 $100 / $50 / 区间 $100-$200 绝不被误渲染为公式", () => {
    const view = render(
      <SmoothStreamdown streaming={false}>
        {
          "单价 $100。商品 A 售价 $100，商品 B 售价 $50。\n\nPrice is $100 and $50, range $100-$200, ($19.99) ($1,200.50), 折扣从$100降到$50。"
        }
      </SmoothStreamdown>,
    );
    expect(view.container.querySelectorAll(".katex").length).toBe(0);
    const text = view.container.textContent ?? "";
    expect(text).toContain("$100");
    expect(text).toContain("$50");
    expect(text).toContain("$100-$200");
    expect(text).toContain("$19.99");
    expect(text).toContain("$1,200.50");
  });

  test("同行混排价格与公式时，$100 保持纯文本而 $E=mc^2$ 正常渲染为公式", () => {
    const view = render(
      <SmoothStreamdown streaming={false}>
        {"预算 $100，计算公式 $E=mc^2$ 仍应正常渲染。"}
      </SmoothStreamdown>,
    );
    expect(view.container.querySelectorAll(".katex").length).toBe(1);
    const text = view.container.textContent ?? "";
    expect(text).toContain("$100");
    expect(text).not.toContain("\\$100");
  });

  test("行内代码 `$100`、代码块与链接 URL 中的 $100 不会被误加反斜杠", () => {
    const raw =
      "行内代码 `$100` 与链接 [报价](/files/$100.pdf)\n\n```txt\nprice=$100 to $50\n```";
    expect(guardCurrencyDollars(raw)).toBe(raw);
    const view = render(
      <SmoothStreamdown streaming={false}>{raw}</SmoothStreamdown>,
    );
    expect(view.container.querySelectorAll(".katex").length).toBe(0);
    expect(view.container.querySelector("code")?.textContent).toContain("$100");
    expect(view.container.textContent).not.toContain("\\$100");
  });

  test("同一段落内纯数字公式如 $1 + 1 = 2$ 与 $0$ 仍可正常渲染", () => {
    const view = render(
      <SmoothStreamdown streaming={false}>
        {"算式 $1 + 1 = 2$ 与零值 $0$。"}
      </SmoothStreamdown>,
    );
    expect(view.container.querySelectorAll(".katex").length).toBe(2);
  });

  test("含美元符号与公式的增量预处理与整段预处理严格等价，且多次渲染命中缓存不报错", () => {
    const doc = [
      "第一段价格 $100 和 $50，不含公式。",
      "",
      "第二段行内公式 $a^2 + b^2 = c^2$ 与块级公式：",
      "",
      "$$E = mc^2$$",
    ].join("\n");

    const inc = createIncrementalMarkdownPreprocess();
    let streamed = "";
    for (let i = 0; i < doc.length; i += 17) {
      streamed = inc(doc.slice(0, i), undefined, "", true);
    }
    streamed = inc(doc, undefined, "", true);
    expect(streamed).toBe(preprocessMarkdownText(doc, undefined, ""));

    const first = render(
      <SmoothStreamdown streaming={false}>{doc}</SmoothStreamdown>,
    );
    expect(first.container.querySelectorAll(".katex").length).toBe(2);
    first.unmount();

    const second = render(
      <SmoothStreamdown streaming={false}>{doc}</SmoothStreamdown>,
    );
    expect(second.container.querySelectorAll(".katex").length).toBe(2);
  });
});
