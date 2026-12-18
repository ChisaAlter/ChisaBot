import { botsTarget, isBotsChatPath } from "@/lib/bots-location";
import { desktopWindow } from "@/lib/desktop-window";

export const MAX_SINGLE_QUOTE_CHARS = 2_000;
export const MAX_TOTAL_QUOTES_CHARS = 4_000;

export type ComposerQuoteMode = "focus" | "append";

export type ComposerQuotePayload = {
  text: string;
  source?: string | undefined;
  messageId?: string | undefined;
  prompt?: string | undefined;
  mode?: ComposerQuoteMode | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
};

export function normalizeComposerQuoteText(
  raw: string,
  maxChars = MAX_SINGLE_QUOTE_CHARS,
): string {
  return raw
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, Math.max(0, maxChars))
    .trimEnd();
}

export function composerQuoteDedupKey(
  quote: Pick<ComposerQuotePayload, "messageId" | "text">,
): string {
  return `${(quote.messageId ?? "").trim()}\0${quote.text.replace(/\s+/g, " ").trim()}`;
}

export function mergeComposerQuotes(
  existing: readonly ComposerQuotePayload[],
  incoming: ComposerQuotePayload,
): {
  quotes: ComposerQuotePayload[];
  duplicate: boolean;
  overBudget: boolean;
} {
  const cleaned = normalizeComposerQuoteText(
    incoming.text,
    MAX_SINGLE_QUOTE_CHARS,
  );
  if (!cleaned) {
    return { quotes: [...existing], duplicate: false, overBudget: false };
  }
  const incomingKey = composerQuoteDedupKey({
    messageId: incoming.messageId,
    text: cleaned,
  });
  if (existing.some((item) => composerQuoteDedupKey(item) === incomingKey)) {
    return { quotes: [...existing], duplicate: true, overBudget: false };
  }
  const usedChars = existing.reduce((sum, item) => sum + item.text.length, 0);
  const remaining = MAX_TOTAL_QUOTES_CHARS - usedChars;
  if (remaining <= 0) {
    return { quotes: [...existing], duplicate: false, overBudget: true };
  }
  const boundedText =
    cleaned.length > remaining
      ? cleaned.slice(0, remaining).trimEnd()
      : cleaned;
  if (!boundedText) {
    return { quotes: [...existing], duplicate: false, overBudget: true };
  }
  const nextQuote: ComposerQuotePayload = {
    ...incoming,
    text: boundedText,
  };
  return {
    quotes: [...existing, nextQuote],
    duplicate: false,
    overBudget: cleaned.length > remaining,
  };
}

function quoteSourcePrefix(source: string | undefined): string {
  if (
    !source ||
    source === "引用回复" ||
    source === "我的消息" ||
    source === "机器人回复"
  ) {
    return "";
  }
  return `[${source}] `;
}

export function formatComposerQuotesForPrompt(
  quotes: readonly ComposerQuotePayload[],
): string {
  if (quotes.length === 0) return "";
  if (quotes.length === 1) {
    const single = quotes[0];
    if (!single) return "";
    const prefix = quoteSourcePrefix(single.source);
    const lines = single.text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter(
        (line, idx, arr) =>
          line.length > 0 || (idx > 0 && idx < arr.length - 1),
      );
    if (lines.length === 0) return "";
    const formattedLines = lines.map((line, idx) =>
      idx === 0 ? `> ${prefix}${line}` : line ? `> ${line}` : ">",
    );
    return `${formattedLines.join("\n")}\n\n`;
  }
  const blocks: string[] = [];
  quotes.forEach((item, index) => {
    const prefix = quoteSourcePrefix(item.source);
    const lines = item.text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter(
        (line, idx, arr) =>
          line.length > 0 || (idx > 0 && idx < arr.length - 1),
      );
    if (lines.length === 0) return;
    const blockLines = lines.map((line, idx) =>
      idx === 0
        ? `> [${index + 1}] ${prefix}${line}`
        : line
          ? `> ${line}`
          : ">",
    );
    blocks.push(blockLines.join("\n"));
  });
  return blocks.length > 0 ? `${blocks.join("\n>\n")}\n\n` : "";
}

export type ComposerInput =
  | { kind: "quote"; quote: ComposerQuotePayload }
  | { kind: "prefill"; text: string }
  | { kind: "open-model-picker" };

export const CHISABOT_QUOTE_EVENT = "chisabot-quote";
export const CHISABOT_SPOTLIGHT_EVENT = "chisabot-spotlight";

type PendingInput = { targetPath: string; input: ComposerInput };
type Consumer = {
  targetPath: string;
  active(): boolean;
  consume(input: ComposerInput): void;
};
const pending: PendingInput[] = [];
const consumers = new Set<Consumer>();

/** Input waiting for navigation belongs to the current signed-in session. */
export function clearComposerInputs() {
  pending.length = 0;
}

/** Current route identity, including the Bot selected on the new-topic page. */
export function currentChatTargetPath(): string {
  if (typeof window === "undefined") return "/";
  const path = window.location.pathname;
  if (path === "/channel/new") {
    const agent = new URLSearchParams(window.location.search).get("agent");
    return agent ? `${path}?agent=${encodeURIComponent(agent)}` : path;
  }
  return path;
}

export function composerTargetPath(
  channelId?: string,
  draftKey?: string,
): string {
  if (channelId) return `/channel/${encodeURIComponent(channelId)}`;
  if (draftKey?.startsWith("new:"))
    return `/channel/new?agent=${encodeURIComponent(draftKey.slice(4))}`;
  return "/channel/new";
}

function targetForChat(): string {
  const current = currentChatTargetPath();
  if (isBotsChatPath(current)) return current;
  const target = botsTarget();
  if (target.to === "/channel/new" && typeof target.search?.agent === "string")
    return `${target.to}?agent=${encodeURIComponent(target.search.agent)}`;
  return target.to;
}

/** A retained hidden Composer cannot consume or steal another conversation's input. */
function drain() {
  const current = currentChatTargetPath();
  if (!isBotsChatPath(current)) return;
  const atCurrentRoute = (item: PendingInput) => item.targetPath === current;
  for (
    let item = pending.find(atCurrentRoute);
    item;
    item = pending.find(atCurrentRoute)
  ) {
    const consumer = [...consumers].find(
      (candidate) => candidate.targetPath === current && candidate.active(),
    );
    if (!consumer) return;
    pending.splice(pending.indexOf(item), 1);
    consumer.consume(item.input);
  }
}

/** A real route redirect carries only inputs addressed to that source route. */
export function transferComposerInputs(from: string, to: string): void {
  if (from === to) return;
  for (const item of pending) {
    if (item.targetPath === from) item.targetPath = to;
  }
  drain();
}

export function receiveComposerInputs(consumer: Consumer) {
  consumers.add(consumer);
  drain();
  return {
    flush: drain,
    dispose: () => consumers.delete(consumer),
  };
}

function enqueue(input: ComposerInput, targetPath = targetForChat()) {
  pending.push({ targetPath, input });
  drain();
  return targetPath;
}

export function openQuickSpotlight(): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(CHISABOT_SPOTLIGHT_EVENT));
}

/** Store the target before navigation; the target Composer consumes once when ready. */
export function dispatchComposerQuote(payload: ComposerQuotePayload): void {
  if (typeof window === "undefined") return;
  const cleaned = normalizeComposerQuoteText(
    payload.text,
    MAX_SINGLE_QUOTE_CHARS,
  );
  if (!cleaned) return;
  const quote: ComposerQuotePayload = { ...payload, text: cleaned };
  const targetPath = enqueue({ kind: "quote", quote });
  window.dispatchEvent(
    new CustomEvent(CHISABOT_QUOTE_EVENT, {
      detail: { ...quote, targetPath },
    }),
  );
}

export function dispatchComposerPrefill(text: string): void {
  const trimmed = text.trim();
  if (trimmed && typeof window !== "undefined")
    enqueue({ kind: "prefill", text: trimmed });
}

export function tryOpenActiveModelPicker(): void {
  if (typeof window === "undefined") return;
  const current = currentChatTargetPath();
  if (!isBotsChatPath(current)) return;
  const consumer = [...consumers].find(
    (candidate) => candidate.targetPath === current && candidate.active(),
  );
  consumer?.consume({ kind: "open-model-picker" });
}

export function dispatchChatAsk(text: string): void {
  const trimmed = text.trim();
  if (trimmed && typeof window !== "undefined")
    window.dispatchEvent(
      new CustomEvent("chisabot-ask", {
        detail: { text: trimmed, targetPath: currentChatTargetPath() },
      }),
    );
}

export function sendPromptToChat(
  navigate: (opts: never) => unknown,
  text: string,
  sourceLabel?: string,
): void {
  const trimmed = text.trim();
  if (!trimmed || typeof window === "undefined") return;
  const desktop = desktopWindow();
  if (desktop?.settingsWindow && desktop.prefillChat) {
    void desktop.prefillChat(trimmed, sourceLabel);
    return;
  }
  const targetPath = targetForChat();
  enqueue(
    sourceLabel
      ? {
          kind: "quote",
          quote: {
            text: normalizeComposerQuoteText(trimmed, MAX_SINGLE_QUOTE_CHARS),
            source: sourceLabel,
          },
        }
      : { kind: "prefill", text: trimmed },
    targetPath,
  );
  if (!isBotsChatPath(window.location.pathname))
    void navigate(botsTarget() as never);
}
