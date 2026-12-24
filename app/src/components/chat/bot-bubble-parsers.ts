import { Children, isValidElement, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import {
  type BubbleSegment,
  isActionPillText,
} from "../../../../shared/chat-bubbles";
import {
  type InteractionBlockSpec,
  isInteractionBlockSpec,
} from "../../../../shared/interaction-protocol";

export type HastNodeLike = {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNodeLike[];
};

/**
 * 判定 Markdown 段落是否为独占粗体小节头（例如 `<p><strong>小节</strong></p>`）：
 * 在渲染层打标 `data-prose-lead="true"`，触发 `chat-prose.css` 18px/6px 上疏下密节奏（零 `:has()`）。
 */
export function isStandaloneBoldParagraph(
  children: ReactNode,
  node?: HastNodeLike,
): boolean {
  if (Array.isArray(node?.children) && node.children.length > 0) {
    const meaningful = node.children.filter(
      (child) =>
        !(child.type === "text" && (child.value ?? "").trim().length === 0),
    );
    if (meaningful.length === 1) {
      const only = meaningful[0];
      return only?.type === "element" && only.tagName === "strong";
    }
    return false;
  }
  const items = Children.toArray(children).filter(
    (child) => !(typeof child === "string" && child.trim().length === 0),
  );
  if (items.length !== 1) return false;
  const only = items[0];
  if (!isValidElement(only)) return false;
  if (only.type === "strong") return true;
  const props = only.props as Record<string, unknown> | null | undefined;
  return props?.["data-streamdown"] === "strong";
}

const INTERACTION_FENCE_OPEN = /^\s{0,3}(```+|~~~+)\s*interaction\b[^\n]*$/i;

/**
 * 解析并校验 ```interaction JSON 围栏，返回通过 `isInteractionBlockSpec` 校验的版本化信封。
 * 流式未闭合或 JSON 非法时安全返回 null，避免误报或白屏。
 */
export function parseInteractionBlockFence(
  rawText: string,
): InteractionBlockSpec | null {
  const trimmed = rawText.trim();
  const lines = trimmed.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length < 3) return null;
  const openMatch = INTERACTION_FENCE_OPEN.exec(lines[0] ?? "");
  if (!openMatch?.[1]) return null;
  const marker = openMatch[1];
  const closeLine = (lines[lines.length - 1] ?? "").trim();
  const closed =
    closeLine.length >= marker.length &&
    closeLine.startsWith(marker[0]?.repeat(3) ?? "```") &&
    closeLine.replace(/[`~]/g, "") === "";
  if (!closed) return null;
  const body = lines.slice(1, -1).join("\n").trim();
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return isInteractionBlockSpec(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 将普通 Markdown 文本段内嵌的 ```interaction JSON 围栏拆为独立 `code` 段，
 * 使版本化 `InteractionBlockSpec`（含声明式 `LearnedCardTemplate` 与未来未知版本降级卡）
 * 在真实对话生产流中直接进入 `InteractionBlockRenderer`。
 */
export function splitInteractionFences(
  segments: readonly BubbleSegment[],
): BubbleSegment[] {
  const out: BubbleSegment[] = [];
  for (const seg of segments) {
    if (
      seg.kind !== "text" ||
      !/(?:```+|~~~+)\s*interaction\b/i.test(seg.text)
    ) {
      out.push(seg);
      continue;
    }
    const lines = seg.text.replace(/\r\n?/g, "\n").split("\n");
    let proseBuf: string[] = [];
    let quotePending = seg.quote;
    const flushProse = () => {
      const joined = proseBuf.join("\n").trim();
      proseBuf = [];
      if (!joined) return;
      out.push({
        kind: "text",
        text: joined,
        ...(quotePending ? { quote: quotePending } : {}),
        wide: seg.wide,
      });
      quotePending = undefined;
    };
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const openMatch = INTERACTION_FENCE_OPEN.exec(line);
      if (!openMatch?.[1]) {
        proseBuf.push(line);
        continue;
      }
      flushProse();
      const marker = openMatch[1];
      const fenceLines: string[] = [line];
      for (i = i + 1; i < lines.length; i += 1) {
        const inner = lines[i] ?? "";
        fenceLines.push(inner);
        const close = inner.trim();
        if (
          close.length >= marker.length &&
          close.startsWith(marker[0]?.repeat(3) ?? "```") &&
          close.replace(/[`~]/g, "") === ""
        ) {
          break;
        }
      }
      out.push({
        kind: "code",
        text: fenceLines.join("\n"),
        ...(quotePending ? { quote: quotePending } : {}),
        wide: true,
      });
      quotePending = undefined;
    }
    flushProse();
  }
  return out.map((seg, idx) => {
    const canJoin =
      seg.kind === "text" && !seg.wide && !isActionPillText(seg.text);
    if (!canJoin) return seg;
    const prev = out[idx - 1];
    const next = out[idx + 1];
    const joinTop = Boolean(
      prev &&
        prev.kind === "text" &&
        !prev.wide &&
        !isActionPillText(prev.text),
    );
    const joinBottom = Boolean(
      next &&
        next.kind === "text" &&
        !next.wide &&
        !isActionPillText(next.text),
    );
    if (!joinTop && !joinBottom) {
      const { joinTop: _t, joinBottom: _b, ...rest } = seg;
      return rest;
    }
    return {
      ...seg,
      ...(joinTop ? { joinTop: true } : { joinTop: undefined }),
      ...(joinBottom ? { joinBottom: true } : { joinBottom: undefined }),
    };
  });
}

export type ParsedStatusCard = {
  title: string;
  status?: string;
  body: string;
};

export const GITHUB_CONNECT_HREF = "/settings/connected-accounts/github";
const CONNECTED_ACCOUNTS_PREFIX = "/settings/connected-accounts";
const ADMIN_PLUGINS_PREFIX = "/admin/plugins";
const STANDALONE_ACTION_PILL_RE =
  /^\[([^\]]{2,32})\]\((\/[a-zA-Z0-9/_?=&#-]*)\)$/;
const ACTION_PATH_MENTION_RE =
  /(\/settings\/connected-accounts\/(?:github|[a-z0-9][a-z0-9_-]*)|\/settings\/connected-accounts|\/admin\/plugins\/(?:directory|[a-z0-9][a-z0-9_-]*)|\/admin\/plugins)(?=$|[^a-zA-Z0-9_/-])/g;

function actionPillForPath(href: string): string {
  let label: string;
  if (href === GITHUB_CONNECT_HREF) {
    label = t("bubbles.connectGithub");
  } else if (href === CONNECTED_ACCOUNTS_PREFIX) {
    label = t("bubbles.openConnectedAccounts");
  } else if (href.startsWith(`${CONNECTED_ACCOUNTS_PREFIX}/`)) {
    const key = href.slice(CONNECTED_ACCOUNTS_PREFIX.length + 1);
    const candidate = t("bubbles.connectAccount", { key });
    label =
      candidate.length <= 32 ? candidate : t("bubbles.connectAccountShort");
  } else if (href === "/admin/plugins/directory") {
    label = t("bubbles.browseAppDirectory");
  } else if (href === ADMIN_PLUGINS_PREFIX) {
    label = t("bubbles.managePluginsMcp");
  } else {
    const key = href.slice(ADMIN_PLUGINS_PREFIX.length + 1);
    const candidate = t("bubbles.managePluginSettings", { key });
    label =
      candidate.length <= 32
        ? candidate
        : t("bubbles.managePluginSettingsShort");
  }
  return `[${label}](${href})`;
}

function collectActionPaths(line: string): string[] {
  const found: string[] = [];
  ACTION_PATH_MENTION_RE.lastIndex = 0;
  for (
    let m = ACTION_PATH_MENTION_RE.exec(line);
    m !== null;
    m = ACTION_PATH_MENTION_RE.exec(line)
  ) {
    const href = m[1];
    if (!href) continue;
    const prev = m.index > 0 ? (line[m.index - 1] ?? "") : "";
    if (prev && /[a-zA-Z0-9._/-]/.test(prev)) continue;
    found.push(href);
  }
  return found;
}

export function normalizeDirectiveCards(raw: string): string {
  // 快速路径：不含 CR、指令块、站内操作胶囊或已知站内连接/插件路径时与原文逐字符等价，跳过逐行 split 与正则扫描。
  if (
    !raw.includes("\r") &&
    !raw.includes(":::") &&
    !raw.includes("](/") &&
    !raw.includes(CONNECTED_ACCOUNTS_PREFIX) &&
    !raw.includes(ADMIN_PLUGINS_PREFIX)
  ) {
    return raw;
  }
  const normalizedNewlines = raw.replace(/\r\n?/g, "\n");
  const rawLines = normalizedNewlines.split("\n");
  const step1: string[] = [];
  let i = 0;
  const standaloneHrefs = new Set<string>();
  const pendingParagraphHrefs = new Set<string>();
  const firstMentionByHref = new Map<string, number>();

  const closeMentionParagraph = () => {
    if (pendingParagraphHrefs.size === 0) return;
    for (const href of pendingParagraphHrefs) {
      if (!firstMentionByHref.has(href)) {
        firstMentionByHref.set(href, step1.length);
      }
    }
    pendingParagraphHrefs.clear();
  };

  while (i < rawLines.length) {
    const rawLine = rawLines[i];
    if (rawLine === undefined) break;
    const line = rawLine.trim();
    // Directives inside a Markdown fence are literal code, including doc/card examples.
    // Ordinary streaming answers keep their Markdown structure throughout the turn.
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (fence?.[1]) {
      closeMentionParagraph();
      const marker = fence[1];
      step1.push(rawLine);
      i++;
      while (i < rawLines.length) {
        const raw = rawLines[i++];
        if (raw === undefined) break;
        step1.push(raw);
        const close = raw.trim();
        if (
          close.length >= marker.length &&
          [...close].every((c) => c === marker[0])
        )
          break;
      }
      continue;
    }

    if (line === ":::group") {
      closeMentionParagraph();
      const groupLines: string[] = [rawLine];
      i++;
      let inCard = false;
      while (i < rawLines.length) {
        const raw = rawLines[i] ?? "";
        const cur = raw.trim();
        if (cur.startsWith(":::card")) {
          inCard = true;
          groupLines.push(raw);
          i++;
        } else if (cur === ":::") {
          groupLines.push(raw);
          i++;
          if (inCard) {
            inCard = false;
          } else {
            break;
          }
        } else if (!inCard && cur !== "") {
          break;
        } else {
          groupLines.push(raw);
          i++;
        }
      }
      step1.push("```cards", ...groupLines, "```");
      continue;
    }

    if (line.startsWith(":::card")) {
      closeMentionParagraph();
      const cardLines: string[] = [rawLine];
      i++;
      while (i < rawLines.length) {
        const raw = rawLines[i];
        if (raw === undefined) break;
        const cur = raw.trim();
        cardLines.push(raw);
        i++;
        if (cur === ":::") break;
      }
      step1.push("```cards", ...cardLines, "```");
      continue;
    }

    // 独立一行的站内操作胶囊（如 `[连接 Google](/settings/connected-accounts)`）自动前后留空行，拆成独立胶囊段
    const pillMatch = STANDALONE_ACTION_PILL_RE.exec(line);
    if (pillMatch) {
      if (pillMatch[2]) standaloneHrefs.add(pillMatch[2]);
      closeMentionParagraph();
      if (step1.length > 0 && step1[step1.length - 1]?.trim() !== "") {
        step1.push("");
      }
      step1.push(line);
      if (i + 1 < rawLines.length && rawLines[i + 1]?.trim() !== "") {
        step1.push("");
      }
      i++;
      continue;
    }

    if (line === "") {
      closeMentionParagraph();
      step1.push(rawLine);
      i++;
      continue;
    }

    for (const href of collectActionPaths(rawLine)) {
      pendingParagraphHrefs.add(href);
    }

    step1.push(rawLine);
    i++;
  }

  closeMentionParagraph();

  const pillsByIndex = new Map<number, string[]>();
  for (const [href, insertAt] of firstMentionByHref) {
    if (standaloneHrefs.has(href)) continue;
    const list = pillsByIndex.get(insertAt) ?? [];
    list.push(actionPillForPath(href));
    pillsByIndex.set(insertAt, list);
  }
  const indices = [...pillsByIndex.keys()].sort((a, b) => b - a);
  for (const insertAt of indices) {
    const pills = pillsByIndex.get(insertAt);
    if (!pills?.length) continue;
    const insert: string[] = [];
    if (insertAt > 0 && step1[insertAt - 1]?.trim() !== "") {
      insert.push("");
    }
    for (let idx = 0; idx < pills.length; idx++) {
      if (idx > 0) insert.push("");
      const pill = pills[idx];
      if (pill) insert.push(pill);
    }
    if (insertAt < step1.length && step1[insertAt]?.trim() !== "") {
      insert.push("");
    }
    step1.splice(insertAt, 0, ...insert);
  }

  return step1.join("\n");
}

export function parseStatusCardsFence(
  rawText: string,
): ParsedStatusCard[] | null {
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  const first = (lines[0] ?? "").trim();
  if (!/^```+cards\b/i.test(first)) return null;
  const inner = lines.slice(1);
  if (
    inner.length > 0 &&
    /^```+$/.test((inner[inner.length - 1] ?? "").trim())
  ) {
    inner.pop();
  }

  const cards: ParsedStatusCard[] = [];
  let curCard: { title: string; status?: string; bodyLines: string[] } | null =
    null;

  for (const rawLine of inner) {
    const trimmed = rawLine.trim();
    if (trimmed === ":::group") continue;
    if (trimmed.startsWith(":::card")) {
      if (curCard) {
        cards.push({
          title: curCard.title,
          ...(curCard.status ? { status: curCard.status } : {}),
          body: curCard.bodyLines.join("\n").trim(),
        });
      }
      const titleMatch = /title="([^"]+)"/.exec(trimmed);
      const statusMatch = /status="([^"]+)"/.exec(trimmed);
      curCard = {
        title: titleMatch?.[1]?.trim() || t("bubbles.infoCard"),
        status: statusMatch?.[1]?.trim(),
        bodyLines: [],
      };
      continue;
    }
    if (trimmed === ":::") {
      if (curCard) {
        cards.push({
          title: curCard.title,
          ...(curCard.status ? { status: curCard.status } : {}),
          body: curCard.bodyLines.join("\n").trim(),
        });
        curCard = null;
      }
      continue;
    }
    if (curCard) {
      curCard.bodyLines.push(rawLine);
    }
  }
  if (curCard) {
    cards.push({
      title: curCard.title,
      ...(curCard.status ? { status: curCard.status } : {}),
      body: curCard.bodyLines.join("\n").trim(),
    });
  }
  return cards.length > 0 ? cards : null;
}

export type ParsedArtifactFence = {
  lang: "mermaid" | "svg" | "html";
  title: string;
  code: string;
  rawMarkdown: string;
  /** 结尾的 ``` 已经到了。流式还没写完的 Mermaid 先按代码显示，不画半张图。 */
  closed: boolean;
};

export function parseArtifactFence(
  rawText: string,
): ParsedArtifactFence | null {
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  let heading: string | undefined;
  let fenceStart = -1;
  let lang = "";
  let marker = "```";

  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] ?? "").trim();
    if (!l) continue;
    const hm = /^#{1,6}\s+(.+)$/.exec(l);
    if (hm && fenceStart === -1) {
      heading = hm[1]?.trim();
      continue;
    }
    const fm = /^(```+|~~~+)\s*([^\s`]*)?/.exec(l);
    if (fm) {
      fenceStart = i;
      marker = fm[1] ?? "```";
      lang = (fm[2] ?? "").toLowerCase();
      break;
    }
    break;
  }

  if (fenceStart === -1) return null;
  if (lang !== "mermaid" && lang !== "svg" && lang !== "html") return null;

  const bodyLines = lines.slice(fenceStart + 1);
  while (
    bodyLines.length > 0 &&
    (bodyLines[bodyLines.length - 1] ?? "").trim() === ""
  )
    bodyLines.pop();
  let closed = false;
  if (bodyLines.length > 0) {
    const last = (bodyLines[bodyLines.length - 1] ?? "").trim();
    if (last.length >= marker.length && last.replace(/[`~]/g, "") === "") {
      bodyLines.pop();
      closed = true;
    }
  }

  let title = heading;
  const firstBody = (bodyLines[0] ?? "").trim();
  const tm =
    /^(?:<!--\s*(?:标题|title)\s*[：:]\s*(.+?)\s*-->|(?:%%|\/\/)\s*(?:标题|title)\s*[：:]\s*(.+)|(?:标题|title)\s*[：:]\s*(.+))$/i.exec(
      firstBody,
    );
  if (tm) {
    title = (tm[1] ?? tm[2] ?? tm[3] ?? "").trim().slice(0, 44);
    bodyLines.shift();
  }

  const code = bodyLines.join("\n").trim();
  if (!code) return null;

  // 对 html 代码块：只对包含实际 HTML 标签的片段启用微应用预览
  if (lang === "html" && !/<[a-z][\s\S]*>/i.test(code)) {
    return null;
  }

  const defaultTitle =
    lang === "mermaid"
      ? t("bubbles.artifact.mermaid")
      : lang === "svg"
        ? t("bubbles.artifact.svg")
        : t("bubbles.artifact.html");

  return {
    lang,
    title: title || defaultTitle,
    code,
    rawMarkdown: rawText,
    closed,
  };
}

export function parseActionPillSegment(
  rawText: string,
): { label: string; href: string } | null {
  const trimmed = rawText.trim();
  const match = STANDALONE_ACTION_PILL_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  const label = match[1].replace(/[*_`~]+/g, "").trim();
  const href = match[2].trim();
  if (!label || !href) return null;
  return { label, href };
}
