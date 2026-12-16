import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { parseMarkdownIntoBlocks } from "streamdown";
import {
  DisplayMath,
  guardCurrencyDollars,
  SmoothStreamdown,
} from "@/components/chat/smooth-markdown";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { ThemeProvider } from "@/components/theme-provider";
import {
  createIncrementalBlockParser,
  mergeDisplayMathBlocks,
} from "@/lib/chat/incremental-blocks";
import { mdCache } from "@/lib/chat/md-cache";
import {
  CHAT_CODE_WRAP_STORAGE_KEY,
  getReadingTypography,
  READING_SIZE_STORAGE_KEY,
  resetReadingTypographyForTest,
  setChatCodeWrap,
  setReadingSize,
} from "@/lib/chat/reading-typography";
import { stabilizeStreamingMarkdown } from "@/lib/chat/smooth-reveal";
import { markdownComponents } from "@/lib/markdown";
import { locateSettingItem } from "@/lib/settings/locate";
import type { SettingsViewer } from "@/lib/settings/registry";
import { searchSettings } from "@/lib/settings/search";

const STANDARD_VIEWER: SettingsViewer = {
  admin: false,
  extras: [],
  accountsUi: true,
};

const OriginalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  mdCache.clear();
  resetReadingTypographyForTest();
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = OriginalResizeObserver;
  resetReadingTypographyForTest();
});

describe("Wave 2 · 阅读排版解耦与局部实时预览", () => {
  test("切换四档阅读字号与代码块自动折行时同步持久化并写入 documentElement，且绝不改动根 html font-size / rem", () => {
    const root = document.documentElement;
    root.style.fontSize = "";

    const initial = getReadingTypography();
    expect(initial.size).toBe("standard");
    expect(initial.sizePx).toBe(15);
    expect(initial.codeWrap).toBe(false);
    expect(root.dataset.chatReadingSize).toBe("standard");
    expect(root.style.getPropertyValue("--chat-reading-size")).toBe("15px");
    expect(root.dataset.chatCodeWrap).toBe("off");
    expect(root.style.fontSize).toBe("");

    setReadingSize("relaxed");
    expect(getReadingTypography().sizePx).toBe(17);
    expect(root.dataset.chatReadingSize).toBe("relaxed");
    expect(root.style.getPropertyValue("--chat-reading-size")).toBe("17px");
    expect(window.localStorage.getItem(READING_SIZE_STORAGE_KEY)).toBe(
      "relaxed",
    );
    expect(root.style.fontSize).toBe("");

    setReadingSize("large");
    expect(getReadingTypography().sizePx).toBe(18);
    expect(root.dataset.chatReadingSize).toBe("large");
    expect(root.style.getPropertyValue("--chat-reading-size")).toBe("18px");

    setReadingSize("compact");
    expect(getReadingTypography().sizePx).toBe(14);
    expect(root.dataset.chatReadingSize).toBe("compact");
    expect(root.style.getPropertyValue("--chat-reading-size")).toBe("14px");

    setChatCodeWrap(true);
    expect(getReadingTypography().codeWrap).toBe(true);
    expect(root.dataset.chatCodeWrap).toBe("on");
    expect(window.localStorage.getItem(CHAT_CODE_WRAP_STORAGE_KEY)).toBe("on");
    expect(root.style.fontSize).toBe("");
  });

  test("AppearancePreferences 渲染对话阅读排版设置与局部 CSS 变量预览，并与设置搜索索引精准联动", () => {
    const { getByTestId } = render(
      <ThemeProvider>
        <main>
          <AppearancePreferences />
        </main>
      </ThemeProvider>,
    );

    const preview = getByTestId("reading-typography-preview");
    const meta = getByTestId("reading-typography-preview-meta");
    expect(preview.getAttribute("data-chat-reading-size")).toBe("standard");
    expect(preview.getAttribute("data-chat-code-wrap")).toBe("off");
    expect(preview.style.getPropertyValue("--chat-reading-size")).toBe("15px");
    expect(meta.textContent).toContain("正文 15px");
    expect(meta.textContent).toContain("代码 13.13px");
    expect(meta.textContent).toContain("横向滚动");

    // 切换至「大字 18px」档位
    fireEvent.click(getByTestId("reading-size-large"));
    expect(preview.getAttribute("data-chat-reading-size")).toBe("large");
    expect(preview.style.getPropertyValue("--chat-reading-size")).toBe("18px");
    expect(
      document.documentElement.style.getPropertyValue("--chat-reading-size"),
    ).toBe("18px");
    expect(document.documentElement.style.fontSize).toBe("");
    expect(meta.textContent).toContain("正文 18px");
    expect(meta.textContent).toContain("代码 15.75px");

    // 切换「代码块自动折行」开关
    const wrapSwitch = getByTestId("chat-code-wrap-switch");
    fireEvent.click(wrapSwitch);
    expect(preview.getAttribute("data-chat-code-wrap")).toBe("on");
    expect(document.documentElement.dataset.chatCodeWrap).toBe("on");
    expect(getByTestId("reading-preview-wrap-state").textContent).toContain(
      "软折行已开启",
    );

    // 恢复默认按钮应将字号与折行同时复原
    fireEvent.click(getByTestId("reading-typography-reset"));
    expect(preview.getAttribute("data-chat-reading-size")).toBe("standard");
    expect(preview.getAttribute("data-chat-code-wrap")).toBe("off");
    expect(
      document.documentElement.style.getPropertyValue("--chat-reading-size"),
    ).toBe("15px");

    // 校验设置搜索注册表与 DOM 锚点定位
    const sizeHits = searchSettings("阅读字号", STANDARD_VIEWER);
    expect(
      sizeHits.some(
        (hit) => hit.page.id === "general" && hit.item?.id === "reading-size",
      ),
    ).toBe(true);
    const wrapHits = searchSettings("代码折行", STANDARD_VIEWER);
    expect(
      wrapHits.some(
        (hit) => hit.page.id === "general" && hit.item?.id === "code-wrap",
      ),
    ).toBe(true);
    expect(
      locateSettingItem(document, "general.reading-size", "阅读字号"),
    ).not.toBeNull();
    expect(
      locateSettingItem(document, "general.code-wrap", "代码块自动折行"),
    ).not.toBeNull();
  });
});

describe("Wave 2 · 单 $ 编程变量/JSON Schema 守卫与合法公式渲染", () => {
  test("$ref / $defs / $schema / $id / $1 / $foo 与货币价格不误配 KaTeX，合法行内公式 $x^2$、$x + y = 1$、$\\alpha$ 正常渲染", async () => {
    const guarded = guardCurrencyDollars(
      "Schema 用 $ref 指向 $defs，配合 $schema、$id、捕获组 $1、变量 $foo 与 foo$bar，价格 $100-$200；同时满足 $x^2$、$x + y = 1$ 与 $\\alpha$。",
    );
    expect(guarded).toContain("\\$ref");
    expect(guarded).toContain("\\$defs");
    expect(guarded).toContain("\\$schema");
    expect(guarded).toContain("\\$id");
    expect(guarded).toContain("\\$1");
    expect(guarded).toContain("\\$foo");
    expect(guarded).toContain("foo\\$bar");
    expect(guarded).toContain("\\$100-\\$200");
    expect(guarded).toContain("$x^2$");
    expect(guarded).toContain("$x + y = 1$");
    expect(guarded).toContain("$\\alpha$");

    const markdown =
      "在 JSON Schema 中通过 $ref 复用 $defs、$schema 与 $id，正则替换 $1 或变量 $foo 均保持原样，而抛物线 $x^2$、方程 $x + y = 1$ 与角 $\\alpha$ 正常排版。";

    const { container } = render(
      <SmoothStreamdown className="chat-prose" streaming={false}>
        {markdown}
      </SmoothStreamdown>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".katex").length).toBe(3);
    });

    const fullText = container.textContent ?? "";
    expect(fullText).toContain("$ref");
    expect(fullText).toContain("$defs");
    expect(fullText).toContain("$schema");
    expect(fullText).toContain("$id");
    expect(fullText).toContain("$1");
    expect(fullText).toContain("$foo");

    const katexTexts = Array.from(container.querySelectorAll(".katex")).map(
      (node) => node.textContent ?? "",
    );
    for (const rendered of katexTexts) {
      expect(rendered).not.toContain("ref");
      expect(rendered).not.toContain("defs");
      expect(rendered).not.toContain("schema");
      expect(rendered).not.toContain("foo");
    }
  });
});

describe("Wave 2 · 中文句内裸链接全角尾标点精确截断", () => {
  test("访问 https://chisabot.com/docs，然后查看（https://example.com/a）的 href 精确剥离中文标点与闭合括号", () => {
    const sample =
      "访问 https://chisabot.com/docs，然后查看（https://example.com/a）。更多说明见《https://example.com/guide》与【https://example.com/faq】！";

    const { container } = render(
      <SmoothStreamdown
        className="chat-prose"
        components={markdownComponents as never}
        streaming={false}
      >
        {sample}
      </SmoothStreamdown>,
    );

    const anchors = Array.from(container.querySelectorAll("a"));
    const hrefs = anchors.map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "https://chisabot.com/docs",
      "https://example.com/a",
      "https://example.com/guide",
      "https://example.com/faq",
    ]);
    expect(anchors[0]?.textContent).toBe("https://chisabot.com/docs");
    expect(anchors[1]?.textContent).toBe("https://example.com/a");

    // 被截出的中文标点必须作为普通正文文本完整保留在段落中
    const renderedText = container.textContent ?? "";
    expect(renderedText).toContain(
      "访问 https://chisabot.com/docs，然后查看（https://example.com/a）。",
    );
  });
});

describe("Wave 2 · 流式未闭合稳定化与超宽块级公式缩放", () => {
  test("流式期缓冲半截代码围栏头部、半截 GFM 表头分隔行及未闭合 \\[... 块级公式，闭合后平滑露出", async () => {
    // 1. 纯函数边界核验
    expect(stabilizeStreamingMarkdown("代码示例：\n```typescript", true)).toBe(
      "代码示例：",
    );
    expect(
      stabilizeStreamingMarkdown("代码示例：\n```typescript\n", true),
    ).toBe("代码示例：");
    expect(
      stabilizeStreamingMarkdown(
        "代码示例：\n```typescript\nconst ok = 1;",
        true,
      ),
    ).toContain("const ok = 1;");

    expect(stabilizeStreamingMarkdown("对比表：\n\n| 指标 | 数值", true)).toBe(
      "对比表：",
    );
    expect(
      stabilizeStreamingMarkdown("对比表：\n\n| 指标 | 数值 |\n| --- |", true),
    ).toBe("对比表：");
    expect(
      stabilizeStreamingMarkdown(
        "对比表：\n\n| 指标 | 数值 |\n| --- | --- |",
        true,
      ),
    ).toContain("| 指标 | 数值 |");

    expect(stabilizeStreamingMarkdown("推导如下：\n\\[\na^2 + b^2", true)).toBe(
      "推导如下：",
    );
    expect(
      stabilizeStreamingMarkdown("推导如下：\n\\[\na^2 + b^2 = c^2\n\\]", true),
    ).toContain("\\]");

    // 2. 增量分块器在跨空行块级公式下保持单块不拆断
    const incParser = createIncrementalBlockParser(parseMarkdownIntoBlocks);
    const multiParaMath = "前文段落\n\n\\[\nx = 1\n\ny = 2\n\\]\n\n后文段落";
    const mergedBlocks = mergeDisplayMathBlocks(
      parseMarkdownIntoBlocks(multiParaMath),
      multiParaMath,
    );
    expect(
      mergedBlocks.some((b) => b.includes("\\[") && b.includes("\\]")),
    ).toBe(true);
    expect(
      incParser(multiParaMath).some(
        (b) => b.includes("\\[") && b.includes("\\]"),
      ),
    ).toBe(true);

    // 3. SmoothStreamdown 组件级流式挂载与闭合转换实测
    const { container, rerender } = render(
      <SmoothStreamdown className="chat-prose" streaming={true}>
        {"准备展示代码：\n```ts"}
      </SmoothStreamdown>,
    );
    expect(container.textContent).toBe("准备展示代码：");
    expect(container.querySelector("pre")).toBeNull();

    rerender(
      <SmoothStreamdown className="chat-prose" streaming={false}>
        {"准备展示代码：\n```ts\nconst ready = true;\n```"}
      </SmoothStreamdown>,
    );
    await waitFor(() => {
      expect(container.textContent).toContain("const ready = true;");
    });

    // 半截 GFM 表头 -> 成型表格
    const tableView = render(
      <SmoothStreamdown className="chat-prose" streaming={true}>
        {"结果如下：\n\n| 方案 | 耗时 |\n| ---"}
      </SmoothStreamdown>,
    );
    expect(tableView.container.textContent).toBe("结果如下：");
    expect(tableView.container.querySelector("table")).toBeNull();

    tableView.rerender(
      <SmoothStreamdown className="chat-prose" streaming={false}>
        {"结果如下：\n\n| 方案 | 耗时 |\n| --- | --- |\n| 增量 | 2ms |"}
      </SmoothStreamdown>,
    );
    await waitFor(() => {
      expect(tableView.container.querySelector("table")).not.toBeNull();
      expect(tableView.container.textContent).toContain("增量");
    });

    // 未闭合 \[... 块级公式 -> 闭合后渲染为 KaTeX Display Math
    const mathView = render(
      <SmoothStreamdown className="chat-prose" streaming={true}>
        {"能量方程：\n\\[\nE = mc^2"}
      </SmoothStreamdown>,
    );
    expect(mathView.container.textContent).toBe("能量方程：");
    expect(mathView.container.querySelector(".katex-display")).toBeNull();

    mathView.rerender(
      <SmoothStreamdown className="chat-prose" streaming={false}>
        {"能量方程：\n\\[\nE = mc^2\n\\]"}
      </SmoothStreamdown>,
    );
    await waitFor(() => {
      expect(mathView.container.querySelector(".katex-display")).not.toBeNull();
      expect(
        mathView.container.querySelector('[data-testid="display-math-fit"]'),
      ).not.toBeNull();
    });
  });

  test("超宽块级数学公式 DisplayMath 通过共享 ResizeObserver 按可用宽度自动等比缩小", () => {
    const observedTargets = new Set<Element>();
    let observerCallback: ResizeObserverCallback | null = null;
    let instanceCount = 0;

    class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        instanceCount += 1;
        observerCallback = cb;
      }
      observe(target: Element) {
        observedTargets.add(target);
      }
      unobserve(target: Element) {
        observedTargets.delete(target);
      }
      disconnect() {
        observedTargets.clear();
      }
    }

    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    const { getAllByTestId, unmount } = render(
      <div>
        <DisplayMath className="katex-display">
          <span className="katex">{"x_1 + x_2 + \\dots + x_{100} = S"}</span>
        </DisplayMath>
        <DisplayMath className="katex-display">
          <span className="katex">{"y_1 + y_2 = T"}</span>
        </DisplayMath>
      </div>,
    );

    // 两个公式实例共享同一个 ResizeObserver，零额外实例开销
    expect(instanceCount).toBe(1);

    const frames = getAllByTestId("display-math-fit");
    const firstFrame = frames[0] as HTMLElement;
    const firstContent = firstFrame.querySelector(
      ".chat-math-fit-content",
    ) as HTMLElement;

    let availableWidth = 300;
    Object.defineProperty(firstFrame, "clientWidth", {
      configurable: true,
      get: () => availableWidth,
    });
    Object.defineProperty(firstContent, "offsetWidth", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(firstContent, "offsetHeight", {
      configurable: true,
      get: () => 40,
    });

    act(() => {
      observerCallback?.(
        [{ target: firstFrame } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    expect(firstFrame.getAttribute("data-math-scale")).toBe("0.5");
    expect(firstFrame.style.height).toBe("20px");
    expect(firstContent.style.transform).toContain("scale(0.5)");

    // 容器变宽后自动恢复 1:1 比例
    availableWidth = 720;
    act(() => {
      observerCallback?.(
        [{ target: firstFrame } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    expect(firstFrame.getAttribute("data-math-scale")).toBe("1");
    expect(firstFrame.style.height).toBe("40px");

    unmount();
    expect(observedTargets.size).toBe(0);
  });
});
