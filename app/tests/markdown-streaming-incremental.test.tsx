import { expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement as h } from "react";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { mdCache } from "@/lib/chat/md-cache";
import { stabilizeStreamingMarkdown } from "@/lib/chat/smooth-reveal";

const COMPONENTS = {};

/**
 * 对比流式增量路径与「稳定化文本整段解析」的 DOM：忽略仅由换行组成的根级空白文本节点
 * （Streamdown 表格组件会把它内部的 HAST 空白节点挂到根上，数量随解析方式略有不同，
 * 不影响布局），保留段落里空格分隔符等有视觉意义的文本。
 */
function normalizedHtml(root: Element): string {
  const clone = root.cloneNode(true) as Element;
  const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
  const drop: Node[] = [];
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement?.tagName;
    const value = node.textContent ?? "";
    if (
      parent !== "PRE" &&
      parent !== "CODE" &&
      /^\s+$/.test(value) &&
      value.includes("\n")
    ) {
      drop.push(node);
    }
    node = walker.nextNode();
  }
  for (const item of drop) item.parentNode?.removeChild(item);
  return clone.innerHTML
    .replace(/ data-streaming="true"/g, "")
    .replace(/ class="word-fading"/g, "")
    .replace(/ word-fading/g, "");
}

function disablePacedReveal(): void {
  try {
    localStorage.setItem("chisabot.pacedReveal", "0");
  } catch {
    // 非 DOM 环境不设置。
  }
}

const SENTENCE =
  "这是一段用于测试流式渲染性能的长回答，包含中文与 English words、行内代码 `const x = 1`、以及 **加粗** 片段。";

function longParagraph(length: number): string {
  let out = "";
  while (out.length < length) out += SENTENCE;
  return out.slice(0, length);
}

function codeBlock(lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, i) => `  const value_${i} = compute(${i}, "chisabot");`,
  ).join("\n");
  return `\`\`\`ts\nexport function run() {\n${body}\n  return true;\n}\n\`\`\``;
}

function table(rows: number): string {
  const head = "| 指标 | 首次 | 改后 |\n| --- | --- | --- |\n";
  const body = Array.from(
    { length: rows },
    (_, i) => `| 项 ${i} | ${i * 3}ms | ${i * 2}ms |`,
  ).join("\n");
  return head + body;
}

function tableWithInlineMarkup(rows: number): string {
  const head = "| 名称 | 代码 | 说明 |\n| --- | --- | --- |\n";
  const body = Array.from(
    { length: rows },
    (_, i) =>
      `| 项 ${i} | \`const x = ${i}\` | **加粗** 与 \`code\` 文本 |`,
  ).join("\n");
  return head + body;
}

function list(items: number, ordered = false): string {
  return Array.from(
    { length: items },
    (_, i) =>
      ordered
        ? `${i + 1}. 第 ${i} 条：${SENTENCE.slice(0, 70)}`
        : `- 第 ${i} 条：${SENTENCE.slice(0, 70)}`,
  ).join("\n");
}

function cases(): Array<[string, string, number]> {
  const mixed = [
    "## 标题",
    "",
    longParagraph(500),
    "",
    table(8),
    "",
    codeBlock(10),
    "",
    list(10),
    "",
    "**未闭合强调",
    "",
    "`半截代码",
    "",
    "[半截链接](https://example.com",
  ].join("\n");
  return [
    ["long-paragraph", longParagraph(1800), 70],
    [
      "paragraph-inline",
      "普通文本 ``code ` tick`` 与 **粗体 *斜体* 结束**，还有 [链接](https://example.com/a_(b)) 以及 &amp; 转义 \\*。 ".repeat(
        25,
      ),
      55,
    ],
    ["code-fence", codeBlock(30), 60],
    ["code-fence-tilde", codeBlock(30).replaceAll("```", "~~~"), 60],
    ["table", table(30), 55],
    ["table-inline", tableWithInlineMarkup(24), 55],
    ["unordered-list", list(25), 55],
    ["ordered-list", list(25, true), 55],
    ["mixed-unclosed", mixed, 55],
    [
      "unsafe-block-marker",
      `${longParagraph(600)}\n\n***\n\n${longParagraph(400)}`,
      45,
    ],
    [
      "setext-fallback",
      `${longParagraph(700)}\n---\n${longParagraph(300)}`,
      45,
    ],
    [
      "inline-triple-emphasis",
      `${longParagraph(600)} *** 中间文字 *** ${longParagraph(400)}`,
      45,
    ],
    [
      "display-math",
      `${longParagraph(600)}\n\n$$\na^2 + b^2 = c^2\n$$\n\n${longParagraph(400)}`,
      40,
    ],
  ];
}

test("streaming incremental markdown stays DOM-equivalent to static parsing at every prefix", () => {
  disablePacedReveal();
  for (const [name, full, maxFrames] of cases()) {
    cleanup();
    mdCache.clear();
    const step = Math.max(23, Math.ceil(full.length / maxFrames));
    const view = render(
      h(SmoothStreamdown, { streaming: true, components: COMPONENTS, children: "" }),
    );
    const cuts: number[] = [];
    for (let end = step; end < full.length; end += step) cuts.push(end);
    cuts.push(full.length);
    for (const end of cuts) {
      const text = full.slice(0, end);
      view.rerender(
        h(SmoothStreamdown, { streaming: true, components: COMPONENTS, children: text }),
      );
      const liveHtml = normalizedHtml(view.container);
      const stableText = stabilizeStreamingMarkdown(text, true);
      const stat = render(
        h(SmoothStreamdown, {
          streaming: false,
          components: COMPONENTS,
          children: stableText,
        }),
      );
      const staticHtml = normalizedHtml(stat.container);
      stat.unmount();
      if (liveHtml !== staticHtml) {
        throw new Error(
          `DOM mismatch for ${name} at cut ${end}/${full.length}`,
        );
      }
    }
  }
  cleanup();
}, 20_000)

test("unclosed code, table, emphasis and math boundaries render without corruption", async () => {
  disablePacedReveal();
  const checks: Array<{
    name: string;
    doc: string;
    assert: (container: HTMLElement) => void;
  }> = [
    {
      name: "unclosed-code",
      doc: `\`\`\`ts
const alpha = 1;
const beta = compute(alpha`,
      assert: (container) => {
        const pre = container.querySelector("pre code");
        expect(pre?.textContent).toContain("const alpha = 1;");
        expect(pre?.textContent).toContain("const beta = compute(alpha");
        expect(container.textContent).not.toContain("```ts");
      },
    },
    {
      name: "unclosed-table",
      doc: `${table(8)}
| 渲染 |`,
      assert: (container) => {
        const rows = Array.from(container.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.children).map((cell) => cell.textContent),
        );
        expect(rows.some((r) => r.join("|") === "解析|12ms")).toBe(false);
        expect(rows.some((r) => r.join("|") === "项 0|0ms|0ms")).toBe(true);
        expect(container.querySelectorAll("tbody tr").length).toBe(9);
      },
    },
    {
      name: "unclosed-emphasis",
      doc: `${longParagraph(400)} 这里有一段 **未闭合强调`,
      assert: (container) => {
        expect(container.textContent).toContain("这里有一段");
        expect(container.textContent).toContain("未闭合强调");
      },
    },
    {
      name: "unclosed-math",
      doc: `${longParagraph(400)}

$$
a^2 + b^2`,
      assert: (container) => {
        expect(container.textContent).toContain("a^2 + b^2");
      },
    },
  ];
  for (const check of checks) {
    cleanup();
    mdCache.clear();
    const view = render(
      h(SmoothStreamdown, { streaming: true, components: COMPONENTS, children: "" }),
    );
    const step = Math.max(19, Math.ceil(check.doc.length / 60));
    for (let end = step; end < check.doc.length; end += step) {
      view.rerender(
        h(SmoothStreamdown, {
          streaming: true,
          components: COMPONENTS,
          children: check.doc.slice(0, end),
        }),
      );
    }
    view.rerender(
      h(SmoothStreamdown, {
        streaming: true,
        components: COMPONENTS,
        children: check.doc,
      }),
    );
    check.assert(view.container);
    const stableText = stabilizeStreamingMarkdown(check.doc, true);
    const stat = render(
      h(SmoothStreamdown, {
        streaming: false,
        components: COMPONENTS,
        children: stableText,
      }),
    );
    await waitFor(() => {
      expect(normalizedHtml(view.container)).toBe(
        normalizedHtml(stat.container),
      );
    });
    stat.unmount();
  }
  cleanup();
});

test("long paragraph separator spaces survive chunk sealing", () => {
  disablePacedReveal();
  cleanup();
  mdCache.clear();
  const doc = `${longParagraph(900)} 以及 **加粗*`;
  const view = render(
    h(SmoothStreamdown, { streaming: true, components: COMPONENTS, children: "" }),
  );
  view.rerender(
    h(SmoothStreamdown, { streaming: true, components: COMPONENTS, children: doc }),
  );
  const strong = view.container.querySelector('[data-streamdown="strong"]');
  expect(strong?.textContent).toContain("加粗");
  const p = view.container.querySelector("p");
  expect(p?.textContent).toContain("以及 加粗");
  cleanup();
});
