import { describe, expect, test } from "bun:test";
import { workspaceLinks, workspacePathOf } from "../src/lib/chat/workspace-links";

const O = "https://example.com:8443";
describe("workspace file links (§101)", () => {
  test("recognises workspace file targets", () => {
    expect(workspacePathOf("primes_1_to_1000000.py")).toBe("primes_1_to_1000000.py");
    expect(workspacePathOf("notes/todo.md")).toBe("notes/todo.md");
    expect(workspacePathOf("./out/a.csv")).toBe("out/a.csv");
    expect(workspacePathOf("/workspace/report.pdf")).toBe("report.pdf");
    expect(workspacePathOf("/Workspace/Report.md")).toBe("Report.md");
    expect(workspacePathOf("file:///workspace/a%20b.txt")).toBe("a b.txt");
    expect(workspacePathOf("sandbox:/workspace/x.png")).toBe("x.png");
    expect(workspacePathOf("https://workspace.local/page.html")).toBe("page.html");
  });
  test("leaves everything else alone", () => {
    for (const t of ["https://github.com/a", "mailto:a@b.c", "#top", "data:text/plain,x", "../etc/passwd", "看这里", "//cdn.x/y.js", "/api/chat-files/861666c0-849d-4d24-873a-f5655e2a0451", "/p/weekend/", "/downloads/pc/a.exe"])
      expect(workspacePathOf(t)).toBeNull();
  });
  test("rewrites links outside code only", () => {
    const md = "代码已保存为 [primes.py](primes.py)。来源 [GitHub](https://github.com)\n```\n[x](x.py)\n```";
    expect(workspaceLinks(md, "agent_1", O)).toBe(
      `代码已保存为 [primes.py](${O}/api/computers/agent_1/files/download?path=primes.py)。来源 [GitHub](https://github.com)\n\`\`\`\n[x](x.py)\n\`\`\``,
    );
    expect(workspaceLinks(md, undefined, O)).toBe(md);
  });
  test("bare workspace.local URLs become download links (§101.13)", () => {
    const md = "你可以下载工作区里的文件：https://workspace.local/primes.py 和 https://workspace.local/primes_result.txt。\n<https://workspace.local/out/a.csv>";
    const d = (p: string) => `${O}/api/computers/agent_1/files/download?path=${encodeURIComponent(p)}`;
    expect(workspaceLinks(md, "agent_1", O)).toBe(
      `你可以下载工作区里的文件：[primes.py](${d("primes.py")}) 和 [primes_result.txt](${d("primes_result.txt")})。\n[out/a.csv](${d("out/a.csv")})`,
    );
    // 已是 Markdown 链接的只改一次；行内代码和代码块里不动
    expect(workspaceLinks("[a](https://workspace.local/a.py) `https://workspace.local/b.py`", "agent_1", O)).toBe(`[a](${d("a.py")}) \`https://workspace.local/b.py\``);
    expect(workspaceLinks("```\nhttps://workspace.local/c.py\n```", "agent_1", O)).toBe("```\nhttps://workspace.local/c.py\n```");
    expect(workspaceLinks("看 https://workspace.local/c.py.", "agent_1", O)).toBe(`看 [c.py](${d("c.py")}).`);
  });
  test("HTML anchors to workspace files become download links (§101.14)", () => {
    const d = (p: string) => `${O}/api/computers/agent_1/files/download?path=${encodeURIComponent(p)}`;
    expect(workspaceLinks('点击这里下载文件：<a href="primes.py" download>primes.py</a> 下次', "agent_1", O)).toBe(`点击这里下载文件：[primes.py](${d("primes.py")}) 下次`);
    expect(workspaceLinks("<a href='https://workspace.local/out/r.csv'><b>结果</b></a>", "agent_1", O)).toBe(`[结果](${d("out/r.csv")})`);
    // 别的 HTML 链接不动
    expect(workspaceLinks('<a href="https://github.com">GitHub</a>', "agent_1", O)).toBe('<a href="https://github.com">GitHub</a>');
  });

  test("bare /workspace paths become download links", () => {
    const d = (p: string) => `${O}/api/computers/agent_1/files/download?path=${encodeURIComponent(p)}`;
    const path = "/workspace/projects/ChisaBot/design-output/left-rail-glass-redesign.md";
    const rel = "projects/ChisaBot/design-output/left-rail-glass-redesign.md";
    expect(workspaceLinks(`设计文档已写好：${path}。`, "agent_1", O)).toBe(
      `设计文档已写好：[${rel}](${d(rel)})。`,
    );
    expect(workspaceLinks("输出在 file:///workspace/out/a.csv 和 sandbox:/workspace/x.png", "agent_1", O)).toBe(
      `输出在 [out/a.csv](${d("out/a.csv")}) 和 [x.png](${d("x.png")})`,
    );
  });

  test("an inline-code span naming only a workspace file becomes a link, commands stay code", () => {
    const d = (p: string) => `${O}/api/computers/agent_1/files/download?path=${encodeURIComponent(p)}`;
    expect(workspaceLinks("文件：`/workspace/out/report.md`", "agent_1", O)).toBe(
      `文件：[out/report.md](${d("out/report.md")})`,
    );
    expect(workspaceLinks("命令：`cat /workspace/out/report.md`", "agent_1", O)).toBe(
      "命令：`cat /workspace/out/report.md`",
    );
    expect(workspaceLinks("脚本：`/workspace/scripts/run.sh --flag`", "agent_1", O)).toBe(
      "脚本：`/workspace/scripts/run.sh --flag`",
    );
  });

  test("natural prose after path, two paths on one line, directories, JSON strings, and ~~~ fences behave safely", () => {
    const d = (p: string) => `${O}/api/computers/agent_1/files/download?path=${encodeURIComponent(p)}`;
    expect(workspaceLinks("/workspace/out/report.md 已整理完成", "agent_1", O)).toBe(
      `[out/report.md](${d("out/report.md")}) 已整理完成`,
    );
    expect(
      workspaceLinks("先看 /workspace/out/a.md 再看 /workspace/out/b.csv", "agent_1", O),
    ).toBe(`先看 [out/a.md](${d("out/a.md")}) 再看 [out/b.csv](${d("out/b.csv")})`);
    expect(
      workspaceLinks(
        "目录 /workspace/projects/ChisaBot/ 和 /workspace/projects/ChisaBot 不算文件",
        "agent_1",
        O,
      ),
    ).toBe("目录 /workspace/projects/ChisaBot/ 和 /workspace/projects/ChisaBot 不算文件");
    expect(
      workspaceLinks('{"path":"/workspace/out/a.md"}', "agent_1", O),
    ).toBe('{"path":"/workspace/out/a.md"}');
    expect(
      workspaceLinks("~~~\n/workspace/out/a.md\n~~~", "agent_1", O),
    ).toBe("~~~\n/workspace/out/a.md\n~~~");
  });
});
