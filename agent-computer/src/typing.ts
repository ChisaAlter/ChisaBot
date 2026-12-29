/**
 * Typing text into a page field, including rich-text boxes that read key events.
 *
 * `locator.fill()` is right for `<input>` and `<textarea>`: it sets the value and fires `input`.
 * For a contenteditable rich-text box Playwright implements `fill` as `Input.insertText`, which
 * carries no key events. Editors that build their model from `keydown`/`keypress` (Google Sheets,
 * Google Sites, and many rich-text editors) can then drop words while the tool still reports
 * success (OpenBot #43169).
 *
 * This module types rich-text boxes character by character as key events, using `rawKeyDown` +
 * `char` + `keyUp` so the page's key handlers see every character before Chrome inserts it. Text
 * that a code editor would auto-complete (quotes, brackets, newlines), text over the keyed limit,
 * and runs of combining scripts (Thai, Hindi, Arabic, …) go in as one `Input.insertText` — the same
 * IME-commit path a person's input method uses. Inputs and text areas keep `fill`.
 *
 * After typing, the field is read back and checked. A mismatch throws instead of reporting success:
 * a tool that says "typed" when the page dropped characters is worse than one that says it failed.
 */

import type { CDPSession, Locator, Page } from "playwright";

export type TypingTargetKind = "field" | "rich-text" | "other";

export const MAX_KEYED_TEXT = 128;
export const MAX_KEYED_RICH_TEXT = 500;

const SHIFT_MODIFIER = 8;

type UsKey = { code: string; keyCode: number; shift: boolean };

const US_SYMBOL_KEYS: ReadonlyArray<
  readonly [plain: string, shifted: string, code: string, keyCode: number]
> = [
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
  ["1", "!", "Digit1", 49],
  ["2", "@", "Digit2", 50],
  ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52],
  ["5", "%", "Digit5", 53],
  ["6", "^", "Digit6", 54],
  ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56],
  ["9", "(", "Digit9", 57],
  ["0", ")", "Digit0", 48],
];

const US_KEYS: ReadonlyMap<string, UsKey> = new Map<string, UsKey>([
  [" ", { code: "Space", keyCode: 32, shift: false }],
  ...[..."abcdefghijklmnopqrstuvwxyz"].flatMap(
    (letter): Array<[string, UsKey]> => {
      const upper = letter.toUpperCase();
      const key = { code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
      return [
        [letter, { ...key, shift: false }],
        [upper, { ...key, shift: true }],
      ];
    },
  ),
  ...US_SYMBOL_KEYS.flatMap(
    ([plain, shifted, code, keyCode]): Array<[string, UsKey]> => [
      [plain, { code, keyCode, shift: false }],
      [shifted, { code, keyCode, shift: true }],
    ],
  ),
]);

/**
 * Scripts whose combining marks need an IME commit rather than separate key events. Han, Kana,
 * Hangul, Bopomofo and Latin are excluded: they are keyed character by character.
 */
const COMBINING_SCRIPT =
  /(?![\p{Script=Latin}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Variation_Selector}])[\p{Lo}\p{Mn}\p{Mc}]/u;

/** Text a code editor would auto-complete, or that needs a paste/insert rather than keys. */
const EDITOR_COMPLETED_TEXT = /[\n\r\t([{'"`<]/;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type FocusedTextPiece = { text: string; combining: boolean };

/** Split text into keyed runs and combining-script runs that must go in as one insert. */
export function focusedTextPieces(text: string): FocusedTextPiece[] {
  if (!COMBINING_SCRIPT.test(text)) return [{ text, combining: false }];
  const runs: Array<{ text: string; pressed: boolean }> = [];
  for (const { segment } of graphemes.segment(text)) {
    const pressed =
      segment === "\n" || segment === "\t" || US_KEYS.has(segment);
    const last = runs.at(-1);
    if (last?.pressed === pressed) last.text += segment;
    else runs.push({ text: segment, pressed });
  }
  return runs.map((run) => ({
    text: run.text,
    combining: !run.pressed && COMBINING_SCRIPT.test(run.text),
  }));
}

/** Whether a rich-text box needs key events for this text (it has a non-US-keyboard character). */
export function needsRichTextKeys(text: string): boolean {
  return (
    !COMBINING_SCRIPT.test(text) &&
    [...text].some((character) => !US_KEYS.has(character))
  );
}

export type TypingStep =
  | { kind: "key"; character: string }
  | { kind: "insert"; text: string };

/**
 * How to enter `text` into a rich-text box. Inputs and text areas use `fill` and do not need a plan.
 *
 * The limits mirror the OpenBot fix: 500 characters when non-US characters need keys, 128 for text
 * a US keyboard can type, and one insert for text a code editor would complete.
 */
export function planTyping(
  text: string,
  options: { richText: boolean },
): TypingStep[] {
  if (!text) return [];
  if (!options.richText) return [{ kind: "insert", text }];
  const limit = needsRichTextKeys(text)
    ? MAX_KEYED_RICH_TEXT
    : MAX_KEYED_TEXT;
  if (text.length > limit || EDITOR_COMPLETED_TEXT.test(text)) {
    return [{ kind: "insert", text }];
  }
  const steps: TypingStep[] = [];
  for (const piece of focusedTextPieces(text)) {
    if (piece.combining) {
      steps.push({ kind: "insert", text: piece.text });
      continue;
    }
    for (const character of [...piece.text]) {
      steps.push({ kind: "key", character });
    }
  }
  return steps;
}

/** Send one character as a real key sequence: rawKeyDown, char, keyUp. */
export async function dispatchTextKey(
  client: CDPSession,
  character: string,
): Promise<void> {
  const usKey = US_KEYS.get(character);
  const key = {
    key: character,
    code: usKey?.code ?? "Unidentified",
    ...(usKey
      ? {
          windowsVirtualKeyCode: usKey.keyCode,
          modifiers: usKey.shift ? SHIFT_MODIFIER : 0,
        }
      : {}),
  };
  await client.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    ...key,
    text: character,
    unmodifiedText: character,
  });
  await client.send("Input.dispatchKeyEvent", {
    type: "char",
    ...key,
    text: character,
    unmodifiedText: character,
  });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

export function normalizeTypedText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/\u200b/g, "");
}

function isSubsequence(expected: string, actual: string): boolean {
  const expectedChars = [...expected];
  let index = 0;
  for (const character of actual) {
    if (character === expectedChars[index]) index += 1;
    if (index === expectedChars.length) return true;
  }
  return index === expectedChars.length;
}

/**
 * Whether the field holds what was typed. Exact match first; otherwise every expected character
 * must appear in order, which allows page-side formatting (spaces, separators) but catches any
 * dropped character.
 */
export function typedTextMatches(expected: string, actual: string): boolean {
  const wanted = normalizeTypedText(expected);
  const got = normalizeTypedText(actual);
  if (wanted === got) return true;
  if (!wanted.trim()) return got.trim() === "";
  return isSubsequence(wanted.replace(/\s+/g, ""), got.replace(/\s+/g, ""));
}

export class TypingVerificationError extends Error {
  constructor(
    readonly expectedCharacters: number,
    readonly actualCharacters: number,
  ) {
    super(
      `Typing did not land in the field: expected ${expectedCharacters} characters, the field holds ${actualCharacters}. The action was not reported as successful.`,
    );
    this.name = "TypingVerificationError";
  }
}

export async function classifyTypingTarget(
  locator: Locator,
): Promise<TypingTargetKind> {
  return await locator.evaluate((el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") return "field";
    if (el instanceof HTMLElement && el.isContentEditable) return "rich-text";
    const editable = el.getAttribute("contenteditable");
    if (editable !== null && editable.toLowerCase() !== "false")
      return "rich-text";
    return "other";
  });
}

async function readBackTypedText(
  locator: Locator,
  kind: TypingTargetKind,
): Promise<string> {
  if (kind === "field") return await locator.inputValue();
  return await locator.evaluate((el) => {
    if (el instanceof HTMLElement) {
      // biome-ignore lint/performance/useDomNodeTextContent: contenteditable line breaks are only visible through innerText.
      const inner = el.innerText;
      if (inner) return inner;
    }
    return el.textContent ?? "";
  });
}

async function readBackWithRetry(
  locator: Locator,
  kind: TypingTargetKind,
  expected: string,
): Promise<string> {
  let actual = await readBackTypedText(locator, kind);
  if (typedTextMatches(expected, actual)) return actual;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    actual = await readBackTypedText(locator, kind);
    if (typedTextMatches(expected, actual)) return actual;
  }
  return actual;
}

async function typeIntoRichText(
  page: Page,
  locator: Locator,
  text: string,
  acting: { timeout: number; signal?: AbortSignal },
): Promise<void> {
  if (!text) {
    await locator.fill("", acting);
    return;
  }
  let client: CDPSession | undefined;
  try {
    client = await page.context().newCDPSession(page);
  } catch {
    client = undefined;
  }
  if (!client) {
    await locator.fill(text, acting);
    return;
  }
  try {
    await locator.selectText(acting);
    for (const step of planTyping(text, { richText: true })) {
      if (step.kind === "insert") {
        await client.send("Input.insertText", { text: step.text });
      } else {
        await dispatchTextKey(client, step.character);
      }
    }
  } finally {
    await client.detach().catch(() => undefined);
  }
}

/**
 * Put `text` into a field and verify the page actually holds it. Throws
 * {@link TypingVerificationError} when characters were dropped or the field refused them.
 */
export async function typeIntoField(
  page: Page,
  locator: Locator,
  text: string,
  options: { timeout?: number; signal?: AbortSignal } = {},
): Promise<{ characters: number; verified: true }> {
  const timeout = options.timeout ?? 10_000;
  const acting = {
    timeout,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const kind = await classifyTypingTarget(locator);
  if (kind === "rich-text") {
    await typeIntoRichText(page, locator, text, acting);
  } else {
    await locator.fill(text, acting);
  }
  const actual = await readBackWithRetry(locator, kind, text);
  if (!typedTextMatches(text, actual)) {
    throw new TypingVerificationError(text.length, actual.length);
  }
  return { characters: text.length, verified: true };
}
