import { describe, expect, test } from "bun:test";
import { splitBubbles } from "../../shared/chat-bubbles";
import {
  DOC_BODY_PAD_Y,
  DOC_COLLAPSED_PX,
  docIsTall,
  normalizeDirectiveCards,
  parseStatusCardsFence,
} from "../src/components/chat/bot-bubbles";

describe("splitBubbles（1A 全列宽统一文档流）", () => {
  test("普通多段正文合并为单一全列宽文档块，不再按空行锯成多个碎片气泡", () => {
    const s = splitBubbles("东京现在 13:15。\n\n要我做个世界时钟面板吗？");
    expect(s).toEqual([
      {
        kind: "text",
        text: "东京现在 13:15。\n\n要我做个世界时钟面板吗？",
        wide: true,
      },
    ]);
  });

  test("空文本没有分段", () => {
    expect(splitBubbles("  \n\n ")).toEqual([]);
  });

  test("普通代码块与前后正文保持在同一个统一文档流中，共享列宽基线", () => {
    const md =
      "回文判断：\n\n```python\ndef f(s):\n\n    return s == s[::-1]\n```\n\n要忽略大小写吗？";
    const s = splitBubbles(md);
    expect(s).toHaveLength(1);
    expect(s[0]?.kind).toBe("text");
    expect(s[0]?.text).toContain("回文判断：");
    expect(s[0]?.text).toContain("return s == s[::-1]");
    expect(s[0]?.text).toContain("要忽略大小写吗？");
    expect(s[0]?.wide).toBe(true);
  });

  test("流式时没闭合的普通代码块不拆分，保持单一文档块", () => {
    const s = splitBubbles("看这个：\n\n```ts\nconst a = 1;\n\nconst b");
    expect(s).toHaveLength(1);
    expect(s[0]?.kind).toBe("text");
    expect(s[0]?.text).toContain("const b");
    expect(s[0]?.wide).toBe(true);
  });

  test("```draft = 草稿卡，标题行拿出来，前后正文各自统一", () => {
    const s = splitBubbles(
      "写好了，可以直接发：\n\n```draft\n标题：给房东\n房东您好，厨房水管漏水了。\n\n周六上午方便来修吗？\n```\n\n要更客气一点吗？",
    );
    expect(s.map((x) => x.kind)).toEqual(["text", "draft", "text"]);
    expect(s[1]?.title).toBe("给房东");
    expect(s[1]?.text).toBe(
      "房东您好，厨房水管漏水了。\n\n周六上午方便来修吗？",
    );
  });

  test("回复开头引用提取为 reply quote；纯引用段落和正文中间引用按标准 Markdown 保留", () => {
    const s = splitBubbles("> 只要 256G 的价格\n256GB 就是 8999 元。");
    expect(s).toHaveLength(1);
    expect(s[0]?.quote).toBe("只要 256G 的价格");
    expect(s[0]?.text).toBe("256GB 就是 8999 元。");

    const midQuote = splitBubbles(
      "iPhone 17 Pro 起售价 8999 元。\n\n> 只要 256G 的价格\n256GB 就是 8999 元。",
    );
    expect(midQuote).toHaveLength(1);
    expect(midQuote[0]?.quote).toBeUndefined();
    expect(midQuote[0]?.text).toContain("> 只要 256G 的价格");

    const only = splitBubbles("> 一句名言");
    expect(only[0]?.quote).toBeUndefined();
    expect(only[0]?.text).toBe("> 一句名言");
  });

  test("引用行后面空一行也算回复引用", () => {
    const s = splitBubbles("> 只要国行\n\n国行 256GB 8999 元。");
    expect(s).toHaveLength(1);
    expect(s[0]?.quote).toBe("只要国行");
    expect(s[0]?.text).toBe("国行 256GB 8999 元。");
  });

  test("列表、表格、标题与多段长文全部合并为单一全列宽文档块，无 2→3 项跳宽或 6 段硬切", () => {
    const listMd =
      "主要配置：\n\n- A19 Pro\n\n- 6.3 英寸\n\n- 三摄\n\n要对比 Pro Max 吗？";
    const listSegs = splitBubbles(listMd);
    expect(listSegs).toHaveLength(1);
    expect(listSegs[0]?.text).toContain("主要配置：");
    expect(listSegs[0]?.text).toContain("- 三摄");
    expect(listSegs[0]?.text).toContain("要对比 Pro Max 吗？");
    expect(listSegs[0]?.wide).toBe(true);

    const tableSegs = splitBubbles("对比：\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(tableSegs).toHaveLength(1);
    expect(tableSegs[0]?.wide).toBe(true);

    const headingSegs = splitBubbles("## 价格\n\n8999 元起。");
    expect(headingSegs).toHaveLength(1);

    const parts = Array.from({ length: 9 }, (_, i) => `第 ${i + 1} 段。`);
    const longSegs = splitBubbles(parts.join("\n\n"));
    expect(longSegs).toHaveLength(1);
    expect(longSegs[0]?.text).toContain("第 1 段。");
    expect(longSegs[0]?.text).toContain("第 9 段。");
    expect(longSegs[0]?.wide).toBe(true);
  });

  test("```doc / ```summary = 文档卡（§76）：标题行拿出来，正文 Markdown 原样（含空行、列表）", () => {
    const s = splitBubbles(
      "React 19 主要是表单和异步更省事。\n\n```doc\n标题：React 19 新特性\n## Actions\n- useActionState\n- useFormStatus\n\n## 其他\nref 可以当 prop。\n```\n\n要我按升级顺序再排一下吗？",
    );
    expect(s.map((x) => x.kind)).toEqual(["text", "doc", "text"]);
    expect(s[1]?.title).toBe("React 19 新特性");
    expect(s[1]?.text).toBe(
      "## Actions\n- useActionState\n- useFormStatus\n\n## 其他\nref 可以当 prop。",
    );
    expect(s[1]?.wide).toBe(true);
    expect(splitBubbles("```summary\n要点一\n```")[0]?.kind).toBe("doc");
  });

  test("流式时没闭合的 ```doc 也是文档卡", () => {
    const s = splitBubbles(
      "先说结论。\n\n```doc\n标题：笔记\n第一点\n\n第二点",
    );
    expect(s.map((x) => x.kind)).toEqual(["text", "doc"]);
    expect(s[1]?.text).toBe("第一点\n\n第二点");
  });

  test("标题行 + 草稿 / 文档卡：标题当卡片标题，不塞进正文", () => {
    const s = splitBubbles("## 给房东的消息\n\n```draft\n房东您好。\n```");
    expect(s).toEqual([
      { kind: "draft", text: "房东您好。", title: "给房东的消息", wide: true },
    ]);
    const d = splitBubbles(
      "### 学习计划\n```doc\n标题：Rust 四周\n第一周\n```",
    );
    expect(d[0]?.kind).toBe("doc");
    expect(d[0]?.title).toBe("Rust 四周");
    expect(d[0]?.text).toBe("第一周");
  });

  test("长正文后接文档卡：所有前序段落合并为 1 段正文，文档卡保持独立不退化", () => {
    const parts = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 段。`);
    const s = splitBubbles(
      [...parts, "```doc\n标题：附录\n内容\n```"].join("\n\n"),
    );
    expect(s.map((x) => x.kind)).toEqual(["text", "doc"]);
    expect(s[0]?.text).toContain("第 8 段。");
    expect(s[1]?.title).toBe("附录");
  });

  test("````doc 里面可以放 ``` 代码块（收尾围栏至少一样长）", () => {
    const s = splitBubbles(
      "````doc\n标题：用法\n```ts\nconst a = 1;\n```\n说明\n````\n\n好了。",
    );
    expect(s.map((x) => x.kind)).toEqual(["doc", "text"]);
    expect(s[0]?.text).toBe("```ts\nconst a = 1;\n```\n说明");
  });

  test(":::group 与 :::card 指令块归一化并解析为原生状态卡片组", () => {
    const raw = [
      "已为你整理外部服务全景：",
      "",
      ":::group",
      ':::card{title="📬 邮件与日历" status="2 项已连"}',
      "- 电子邮箱（已连接）",
      "- 日历日程（已连接）",
      ":::",
      ':::card{title="🔔 随手推与入站触发" status="随时可用"}',
      "- Webhook（已就绪）",
      ":::",
      ":::",
      "",
      "还需要连接哪个？",
    ].join("\n");
    const normalized = normalizeDirectiveCards(raw);
    const segments = splitBubbles(normalized);
    expect(segments.map((x) => x.kind)).toEqual(["text", "code", "text"]);
    const cards = parseStatusCardsFence(segments[1]?.text ?? "");
    expect(cards).toEqual([
      {
        title: "📬 邮件与日历",
        status: "2 项已连",
        body: "- 电子邮箱（已连接）\n- 日历日程（已连接）",
      },
      {
        title: "🔔 随手推与入站触发",
        status: "随时可用",
        body: "- Webhook（已就绪）",
      },
    ]);
    // 模型少写外层收尾 ::: 时，后面的段落不会被吞进 cards 围栏
    const singleClose = normalizeDirectiveCards(
      ':::group\n:::card{title="GitHub"}\n已连接\n:::\n\n接着说。',
    );
    const singleSegs = splitBubbles(singleClose);
    expect(singleSegs.map((x) => x.kind)).toEqual(["code", "text"]);
    expect(singleSegs[1]?.text).toBe("接着说。");
  });

  test("多小节正文在流式增长时保持单一连续 Markdown 文档流，不拆段也不变折叠文档", () => {
    const raw = [
      "我已经把今天下午的执行清单整理好了，重点都标出来了：",
      "",
      "## 下午执行总览",
      "### 1. 优先处理事项",
      "- **客户邮件回复**：确认 Q4 报价单细节",
      "- **技术方案评审**：15:00 与后端团队对齐接口",
      "",
      "### 2. 待跟进任务",
      "- 检查生产环境日志告警",
      "- 更新项目排期表",
      "",
      "需要的话，我可以帮你直接起草客户邮件的回复。",
    ].join("\n");
    const normalized = normalizeDirectiveCards(raw);
    const segments = splitBubbles(normalized);
    expect(normalized).toBe(raw);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.kind).toBe("text");
    expect(segments[0]?.text).toContain("### 1. 优先处理事项");
    expect(segments[0]?.text).toContain(
      "需要的话，我可以帮你直接起草客户邮件的回复。",
    );
    for (let end = 1; end <= raw.length; end++) {
      expect(normalizeDirectiveCards(raw.slice(0, end))).toBe(
        raw.slice(0, end),
      );
    }
  });

  test("代码里的卡片指令和站内链接保持原样", () => {
    const raw =
      '```markdown\n:::card{title="示例"}\n说明\n:::\n[连接 Google](/settings/connected-accounts)\n```';
    for (let end = raw.indexOf("\n") + 1; end <= raw.length; end++) {
      expect(normalizeDirectiveCards(raw.slice(0, end))).toBe(
        raw.slice(0, end),
      );
    }
    expect(splitBubbles(normalizeDirectiveCards(raw))).toHaveLength(1);
  });

  test("Hark 站内操作胶囊行：自动拆分为独立段落供 HarkActionPill 渲染", () => {
    const raw = [
      "你目前还没有连接 Google 日历与邮箱，连接后我就能直接帮你读取今日日程。",
      "[连接 Google](/settings/connected-accounts)",
    ].join("\n");
    const normalized = normalizeDirectiveCards(raw);
    const segments = splitBubbles(normalized);
    expect(segments.map((x) => x.text)).toEqual([
      "你目前还没有连接 Google 日历与邮箱，连接后我就能直接帮你读取今日日程。",
      "[连接 Google](/settings/connected-accounts)",
    ]);
  });

  test("正文提及 /settings/connected-accounts/github 时自动补出独立连接胶囊", () => {
    const screenshotSentence =
      "到时候要么你连一下 GitHub（`/settings/connected-accounts/github`），要么我在你本地推。";
    const normalized = normalizeDirectiveCards(screenshotSentence);
    expect(normalized).toBe(
      `${screenshotSentence}\n\n[连接 GitHub](/settings/connected-accounts/github)`,
    );
    expect(splitBubbles(normalized).map((x) => x.text)).toEqual([
      screenshotSentence,
      "[连接 GitHub](/settings/connected-accounts/github)",
    ]);

    const barePathMultiParagraph = [
      "先在 /settings/connected-accounts/github 粘贴令牌。",
      "",
      "连好之后我直接帮你推。",
    ].join("\n");
    expect(
      splitBubbles(normalizeDirectiveCards(barePathMultiParagraph)).map(
        (x) => x.text,
      ),
    ).toEqual([
      "先在 /settings/connected-accounts/github 粘贴令牌。",
      "[连接 GitHub](/settings/connected-accounts/github)",
      "连好之后我直接帮你推。",
    ]);

    const inlineMarkdownLink =
      "你可以先点 [这里](/settings/connected-accounts/github) 连接后再继续。";
    expect(
      splitBubbles(normalizeDirectiveCards(inlineMarkdownLink)).map(
        (x) => x.text,
      ),
    ).toEqual([
      inlineMarkdownLink,
      "[连接 GitHub](/settings/connected-accounts/github)",
    ]);
  });

  test("围栏代码块内的 /settings/connected-accounts/github 不误触发补出胶囊", () => {
    const backtickFence = [
      "```text",
      "示例路径：/settings/connected-accounts/github",
      "```",
    ].join("\n");
    expect(normalizeDirectiveCards(backtickFence)).toBe(backtickFence);

    const tildeFence = [
      "~~~bash",
      "echo /settings/connected-accounts/github",
      "~~~",
    ].join("\n");
    expect(normalizeDirectiveCards(tildeFence)).toBe(tildeFence);
  });

  test("消息已含独立 /settings/connected-accounts/github 胶囊时不重复追加", () => {
    const withAfter = [
      "请前往 `/settings/connected-accounts/github` 连接：",
      "",
      "[连接 GitHub](/settings/connected-accounts/github)",
    ].join("\n");
    const afterSegs = splitBubbles(normalizeDirectiveCards(withAfter));
    expect(afterSegs.map((x) => x.text)).toEqual([
      "请前往 `/settings/connected-accounts/github` 连接：",
      "[连接 GitHub](/settings/connected-accounts/github)",
    ]);

    const withBeforeCustomLabel = [
      "[更换 GitHub 令牌](/settings/connected-accounts/github)",
      "",
      "也可以在 `/settings/connected-accounts/github` 里管理令牌。",
    ].join("\n");
    const beforeSegs = splitBubbles(
      normalizeDirectiveCards(withBeforeCustomLabel),
    );
    expect(beforeSegs.map((x) => x.text)).toEqual([
      "[更换 GitHub 令牌](/settings/connected-accounts/github)",
      "也可以在 `/settings/connected-accounts/github` 里管理令牌。",
    ]);
  });

  test("正文提及账号连接或插件管理站内路径时泛化补出独立胶囊，外链与代码块不误触发", () => {
    const accountLine =
      "请先去账号连接设置（`/settings/connected-accounts`）完成配置。";
    expect(
      splitBubbles(normalizeDirectiveCards(accountLine)).map((x) => x.text),
    ).toEqual([accountLine, "[打开账号连接](/settings/connected-accounts)"]);

    const connectorLine =
      "Notion 需要你点 `/settings/connected-accounts/notion` 授权，并在 `/admin/plugins` 启用。";
    expect(
      splitBubbles(normalizeDirectiveCards(connectorLine)).map((x) => x.text),
    ).toEqual([
      connectorLine,
      "[去连接 notion 账号](/settings/connected-accounts/notion)",
      "[管理插件与 MCP](/admin/plugins)",
    ]);

    const directoryLine =
      "你可以到国内应用目录（/admin/plugins/directory）逛逛。";
    expect(
      splitBubbles(normalizeDirectiveCards(directoryLine)).map((x) => x.text),
    ).toEqual([directoryLine, "[浏览国内应用目录](/admin/plugins/directory)"]);

    // 带域名外链与围栏代码块中的同后缀路径不误触发
    const externalUrl =
      "参考文档：https://docs.example.com/settings/connected-accounts";
    expect(normalizeDirectiveCards(externalUrl)).toBe(externalUrl);
    const fenced = "```text\n/admin/plugins/notion\n```";
    expect(normalizeDirectiveCards(fenced)).toBe(fenced);
  });
});

describe("DocCard 收起阈值（FIX-PLAN 4c：RO 量内容高度，不再读 scrollHeight）", () => {
  test("内容高度 + padding 与以前的 scrollHeight 阈值等价", () => {
    const limit = DOC_COLLAPSED_PX + 20 - DOC_BODY_PAD_Y;
    expect(docIsTall(limit)).toBe(false);
    expect(docIsTall(limit + 0.5)).toBe(true);
    expect(docIsTall(0)).toBe(false);
  });
  test("组件里不再读 scrollHeight", async () => {
    const src = await Bun.file(
      new URL("../src/components/chat/bot-bubbles.tsx", import.meta.url),
    ).text();
    const doc = src.slice(
      src.indexOf("export function DocCard"),
      src.indexOf('const heading = title || "文档"'),
    );
    expect(doc).not.toContain(".scrollHeight");
    expect(doc).toContain("new ResizeObserver");
  });
});
