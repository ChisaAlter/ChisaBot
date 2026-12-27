/**
 * What a person said, in the shape a chat model reads. Read by both Bots.
 *
 * A message is a string until somebody attaches a file. Then the composer sends a list of parts —
 * what the person typed, then the file — and `conversation-runtime.ts` resolves each file before the run leaves
 * the server: a text file becomes a text part carrying its contents, an image an `image` part
 * carrying its bytes. Both Bots read `content` with `String()`, which for that list is
 * `[object Object],[object Object]`, so that is what the model was sent in place of the question and
 * the file both.
 *
 * ONE DECLARATION FOR BOTH BOTS, for the reason `bot-prompt.ts` gives for `NO_ANSWER_CAME`. The two
 * shapes returned are the ones OpenAI's chat completions take, and LangChain's OpenAI, Anthropic and
 * Google converters read the same two blocks, so one answer serves `agent-bot` and `agent-langgraph`
 * alike and the two cannot drift.
 *
 * A part neither shape can carry is NAMED, not dropped, which is the rule `resultText` in
 * `server/src/plugins/mcp.ts` follows for a tool result: a model told "[audio]" can say something was
 * attached that it cannot hear, and a model handed nothing answers as though nothing was attached.
 */
export type UserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export function userContent(content: unknown): string | UserContentPart[] {
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((part): UserContentPart => {
    const item = (part ?? {}) as {
      type?: unknown;
      text?: unknown;
      source?: { type?: unknown; value?: unknown; mimeType?: unknown } | null;
    };
    if (item.type === "text" && typeof item.text === "string") {
      return { type: "text", text: item.text };
    }
    const source = item.source;
    // The mime type reaches a `data:` URL sent to model providers. Allowlisted to images and
    // base64-shape-checked, so `text/html` (or whitespace/quotes/CRLF smuggling) and empty values
    // degrade to a named part instead of a provider payload.
    if (
      item.type === "image" &&
      source?.type === "data" &&
      typeof source.value === "string" &&
      source.value.trim() &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(source.value.replace(/\s/g, "")) &&
      typeof source.mimeType === "string" &&
      ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
        source.mimeType.trim().toLowerCase(),
      )
    ) {
      return {
        type: "image_url",
        image_url: {
          url: `data:${source.mimeType.trim().toLowerCase()};base64,${source.value}`,
        },
      };
    }
    const name =
      typeof item.type === "string" && item.type ? item.type : "unknown";
    return { type: "text", text: `[${name}]` };
  });
}

/** Check whether a string contains ASCII control characters (0x00-0x1F or 0x7F). */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const HIDDEN_CHAR_NAMES: ReadonlyArray<{
  test: (code: number) => boolean;
  label: string;
}> = [
  { test: (code) => code === 0x20, label: "空格" },
  { test: (code) => code === 0x0a, label: "换行符" },
  { test: (code) => code === 0x0d, label: "回车符" },
  { test: (code) => code === 0x09, label: "制表符" },
  {
    test: (code) => code === 0x00a0 || code === 0x202f || code === 0x3000 || (code >= 0x2000 && code <= 0x200a) || code === 0x1680,
    label: "不可见空格（如不间断空格）",
  },
  {
    test: (code) => (code >= 0x200b && code <= 0x200f) || code === 0x202a || (code >= 0x202b && code <= 0x202e) || code === 0x2060 || code === 0xfeff,
    label: "零宽字符",
  },
  { test: (code) => code < 0x20 || code === 0x7f, label: "控制字符" },
];

/**
 * Describe hidden characters that make a credential invalid when pasted:
 * spaces, line breaks, tabs, non-breaking/unicode spaces, zero-width characters,
 * and other control characters. Returns null when the value is clean.
 * Positions are 1-based character indexes so the error can say exactly where.
 */
export function describeHiddenCharacters(value: string): string | null {
  const found = new Map<string, number[]>();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    for (const { test, label } of HIDDEN_CHAR_NAMES) {
      if (test(code)) {
        const positions = found.get(label) ?? [];
        if (positions.length < 3) positions.push(i + 1);
        found.set(label, positions);
        break;
      }
    }
  }
  if (found.size === 0) return null;
  const parts: string[] = [];
  for (const [label, positions] of found) {
    parts.push(`${label}（第 ${positions.join("、")} 个字符）`);
  }
  return parts.join("、");
}
