import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { SimpleMarkdown } from "../src/sidepanel/markdown";

afterEach(() => {
  cleanup();
});

describe("SimpleMarkdown sidepanel renderer", () => {
  test("renders ATX headings h1-h6 with inline formatting", () => {
    const md = [
      "# 主标题 **加粗**",
      "## 二级标题",
      "### 三级 `code`",
      "#### 四级",
      "##### 五级",
      "###### 六级",
    ].join("\n");
    const { container } = render(<SimpleMarkdown content={md} />);
    expect(container.querySelector("h1")?.textContent).toBe("主标题 加粗");
    expect(container.querySelector("h1 strong")?.textContent).toBe("加粗");
    expect(container.querySelector("h2")?.textContent).toBe("二级标题");
    expect(container.querySelector("h3 code")?.textContent).toBe("code");
    expect(container.querySelector("h4")?.textContent).toBe("四级");
    expect(container.querySelector("h5")?.textContent).toBe("五级");
    expect(container.querySelector("h6")?.textContent).toBe("六级");
  });

  test("renders ordered lists with dot and paren markers and preserves start index", () => {
    const md = ["1. 第一步 **检查**", "2. 第二步", "", "3) 第三步", "4) 第四步"].join(
      "\n",
    );
    const { container } = render(<SimpleMarkdown content={md} />);
    const lists = container.querySelectorAll("ol");
    expect(lists.length).toBe(2);
    expect(lists[0]?.querySelectorAll("li").length).toBe(2);
    expect(lists[0]?.querySelector("strong")?.textContent).toBe("检查");
    expect(lists[1]?.getAttribute("start")).toBe("3");
    expect(lists[1]?.querySelectorAll("li").length).toBe(2);
  });

  test("renders aligned GFM tables while respecting escaped pipes and inline code pipes", () => {
    const md = [
      "前面段落",
      "| 字段 | 表达式 | 数值 |",
      "| :--- | :---: | ---: |",
      "| A \\| B | `x | y` | **42** |",
      "| C | [文档](https://example.com) | 100 |",
    ].join("\n");

    const { container } = render(<SimpleMarkdown content={md} />);
    expect(container.querySelector("p")?.textContent).toBe("前面段落");
    const wrap = container.querySelector(".sp-md-table-wrap");
    expect(wrap).toBeTruthy();

    const ths = wrap?.querySelectorAll("thead th") ?? [];
    expect(ths.length).toBe(3);
    expect((ths[0] as HTMLElement).style.textAlign).toBe("left");
    expect((ths[1] as HTMLElement).style.textAlign).toBe("center");
    expect((ths[2] as HTMLElement).style.textAlign).toBe("right");

    const rows = wrap?.querySelectorAll("tbody tr") ?? [];
    expect(rows.length).toBe(2);
    const firstRowCells = rows[0]?.querySelectorAll("td") ?? [];
    expect(firstRowCells[0]?.textContent).toBe("A | B");
    expect(firstRowCells[1]?.querySelector("code")?.textContent).toBe("x | y");
    expect(firstRowCells[2]?.querySelector("strong")?.textContent).toBe("42");

    const link = rows[1]?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com");
  });

  test("renders code block header with language label and copy button feedback, degrading silently on clipboard failure", async () => {
    const originalClipboard = navigator.clipboard;
    let copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedText = text;
        },
      },
    });

    try {
      const md = "```sql\nSELECT * FROM users;\n```";
      const { container } = render(<SimpleMarkdown content={md} />);
      expect(container.querySelector(".sp-md-code-lang")?.textContent).toBe(
        "sql",
      );
      const btn = container.querySelector(
        ".sp-md-code-copy",
      ) as HTMLButtonElement;
      expect(btn.textContent).toBe("复制");

      await act(async () => {
        fireEvent.click(btn);
        await Promise.resolve();
      });
      expect(copiedText).toBe("SELECT * FROM users;");
      expect(btn.textContent).toBe("已复制");

      // Failure path degrades silently without throwing
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("Permission denied");
          },
        },
      });
      await act(async () => {
        fireEvent.click(btn);
        await Promise.resolve();
      });
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  test("safely renders streaming partial inputs and escapes raw HTML without dangerouslySetInnerHTML", () => {
    const partialPipe = "| col1 | col2 |";
    const { container: c1 } = render(<SimpleMarkdown content={partialPipe} />);
    expect(c1.querySelector("table")).toBeNull();
    expect(c1.querySelector("p")?.textContent).toBe("| col1 | col2 |");

    const unclosedFence = "```ts\nconst a = 1;";
    const { container: c2 } = render(<SimpleMarkdown content={unclosedFence} />);
    expect(c2.querySelector(".sp-md-code-lang")?.textContent).toBe("ts");
    expect(c2.querySelector("pre code")?.textContent).toBe("const a = 1;");

    const xss = "# <img src=x onerror=alert(1)>\n\n<script>alert(1)</script>";
    const { container: c3 } = render(<SimpleMarkdown content={xss} />);
    expect(c3.querySelector("script")).toBeNull();
    expect(c3.querySelector("img")).toBeNull();
    expect(c3.querySelector("h1")?.textContent).toBe(
      "<img src=x onerror=alert(1)>",
    );
  });
});
