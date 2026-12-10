import { matchBlockedOrigin } from "../../../shared/browser-companion";

export type SelectionQuickAction =
  | "summarize_selection"
  | "explain_selection"
  | "translate_selection"
  | "ask_selection";

export interface SelectionToolbarPolicyInput {
  url: string;
  selectionToolbarEnabled: boolean;
  blockedDomains: readonly string[];
  disabledDomains: readonly string[];
  hudActive: boolean;
}

export interface SelectionPositionInput {
  selectionRect: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
  viewportWidth: number;
  viewportHeight: number;
  toolbarWidth: number;
  toolbarHeight: number;
  margin?: number;
}

export interface SelectionPosition {
  top: number;
  left: number;
  placement: "above" | "below";
}

export const MAX_SELECTION_TEXT_LENGTH = 8_000;
export const MIN_SELECTION_TEXT_LENGTH = 2;

export function isHttpPageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function extractHostname(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isSelectionToolbarAllowed(
  input: SelectionToolbarPolicyInput,
): boolean {
  if (!input.selectionToolbarEnabled) return false;
  if (input.hudActive) return false;
  if (!isHttpPageUrl(input.url)) return false;
  if (matchBlockedOrigin(input.url, input.blockedDomains).blocked) return false;
  if (
    input.disabledDomains.length > 0 &&
    matchBlockedOrigin(input.url, input.disabledDomains).blocked
  ) {
    return false;
  }
  return true;
}

export function isPasswordInputElement(node: Node | null | undefined): boolean {
  if (!node) return false;
  let current: Node | null = node;
  while (current) {
    if (
      current.nodeType === 1 &&
      typeof (current as Element).tagName === "string"
    ) {
      const el = current as Element;
      if (el.tagName.toUpperCase() === "INPUT") {
        const typeAttr = (el.getAttribute("type") ?? "").trim().toLowerCase();
        if (typeAttr === "password") return true;
      }
    }
    current = current.parentNode;
  }
  return false;
}

export function normalizeSelectionText(raw: string): string | null {
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (trimmed.length < MIN_SELECTION_TEXT_LENGTH) return null;
  if (trimmed.length > MAX_SELECTION_TEXT_LENGTH) {
    return `${trimmed.slice(0, MAX_SELECTION_TEXT_LENGTH)}…`;
  }
  return trimmed;
}

export function computeToolbarPosition(
  input: SelectionPositionInput,
): SelectionPosition {
  const margin = input.margin ?? 10;
  const gap = 10;
  const {
    selectionRect,
    viewportWidth,
    viewportHeight,
    toolbarWidth,
    toolbarHeight,
  } = input;

  const preferredTop = selectionRect.top - toolbarHeight - gap;
  let placement: "above" | "below" = "above";
  let top = preferredTop;

  if (preferredTop < margin) {
    const belowTop = selectionRect.bottom + gap;
    if (belowTop + toolbarHeight + margin <= viewportHeight) {
      top = belowTop;
      placement = "below";
    } else {
      top = Math.max(margin, viewportHeight - toolbarHeight - margin);
    }
  }

  const centerX = selectionRect.left + selectionRect.width / 2;
  const rawLeft = centerX - toolbarWidth / 2;
  const maxLeft = Math.max(margin, viewportWidth - toolbarWidth - margin);
  const left = Math.max(margin, Math.min(maxLeft, rawLeft));

  return {
    top: Math.round(top),
    left: Math.round(left),
    placement,
  };
}

export function buildSelectionActionPrompt(
  action: SelectionQuickAction,
  selectionText: string,
): { prompt: string; autoSend: boolean } {
  const quote = selectionText.trim();
  switch (action) {
    case "summarize_selection":
      return {
        prompt: `请总结以下选中内容的核心要点：\n\n> ${quote}`,
        autoSend: true,
      };
    case "explain_selection":
      return {
        prompt: `请用清晰易懂的语言解释以下内容：\n\n> ${quote}`,
        autoSend: true,
      };
    case "translate_selection":
      return {
        prompt: `请将以下内容自然准确地翻译（中文译为英文，非中文译为中文）：\n\n> ${quote}`,
        autoSend: true,
      };
    case "ask_selection":
      return {
        prompt: `关于以下选中内容：\n\n> ${quote}\n\n`,
        autoSend: false,
      };
  }
}
