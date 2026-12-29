import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Browser, Page } from "playwright";
import { startScreencast } from "../src/screencast";
import {
  classifyTypingTarget,
  focusedTextPieces,
  MAX_KEYED_RICH_TEXT,
  MAX_KEYED_TEXT,
  needsRichTextKeys,
  planTyping,
  TypingVerificationError,
  typedTextMatches,
  typeIntoField,
} from "../src/typing";

const chromiumCandidates = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  "/usr/local/bin/chromium",
  "/usr/bin/google-chrome",
].filter((candidate): candidate is string => Boolean(candidate));
const chromiumPath = chromiumCandidates.find((candidate) =>
  existsSync(candidate),
);

let browser: Browser | undefined;
let page: Page | undefined;

afterEach(async () => {
  await page?.close().catch(() => undefined);
  page = undefined;
  await browser?.close().catch(() => undefined);
  browser = undefined;
});

async function openPage(html: string): Promise<Page> {
  const { chromium } = await import("playwright");
  browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: true,
  });
  page = await browser.newPage();
  await page.setContent(html);
  return page;
}

describe("typing plan", () => {
  test("keys Chinese, Korean and Japanese characters instead of one insert", () => {
    for (const text of [
      "你好世界",
      "각 서비스에 로그인해 주세요.",
      "各サービスにログインしてください。 OK",
    ]) {
      const steps = planTyping(text, { richText: true });
      expect(steps.every((step) => step.kind === "key")).toBe(true);
      expect(steps.map((step) => (step.kind === "key" ? step.character : ""))).toEqual([
        ...text,
      ]);
    }
  });

  test("uses one insert for text a code editor would complete or that exceeds the keyed limit", () => {
    for (const text of [
      "a(b)",
      'say "hi"',
      "line1\nline2",
      "a".repeat(MAX_KEYED_TEXT + 1),
      "你".repeat(MAX_KEYED_RICH_TEXT + 1),
    ]) {
      expect(planTyping(text, { richText: true })).toEqual([
        { kind: "insert", text },
      ]);
    }
  });

  test("inserts combining-script runs and keys the rest", () => {
    const steps = planTyping("สวัสดี ok", { richText: true });
    expect(steps).toEqual([
      { kind: "insert", text: "สวัสดี" },
      { kind: "key", character: " " },
      { kind: "key", character: "o" },
      { kind: "key", character: "k" },
    ]);
    expect(focusedTextPieces("สวัสดี ok")).toEqual([
      { text: "สวัสดี", combining: true },
      { text: " ok", combining: false },
    ]);
  });

  test("inputs and text areas do not need a keyed plan", () => {
    expect(planTyping("你好", { richText: false })).toEqual([
      { kind: "insert", text: "你好" },
    ]);
    expect(needsRichTextKeys("hello")).toBe(false);
    expect(needsRichTextKeys("你好")).toBe(true);
  });
});

describe("typed text verification", () => {
  test("accepts exact text and page-side formatting, rejects dropped characters", () => {
    expect(typedTextMatches("你好世界", "你好世界")).toBe(true);
    expect(typedTextMatches("你好世界", "你 好 世 界")).toBe(true);
    expect(typedTextMatches("abc", "a-b-c")).toBe(true);
    expect(typedTextMatches("a b", "ab")).toBe(true);
    expect(typedTextMatches("你好世界", "你好界")).toBe(false);
    expect(typedTextMatches("abc", "acb")).toBe(false);
    expect(typedTextMatches("", "")).toBe(true);
    expect(typedTextMatches("", " \n")).toBe(true);
    expect(typedTextMatches("", "x")).toBe(false);
  });
});

describe("typing into a real Chromium page", () => {
  test.skipIf(!chromiumPath)(
    "types Chinese, Korean and Japanese into a rich-text editor that reads key events without dropping characters",
    async () => {
      const target = await openPage(`
        <div id="keyed" contenteditable="true"></div>
        <script>
          const keyed = document.getElementById("keyed");
          let model = "";
          keyed.addEventListener("keypress", (event) => {
            if (event.key === "Enter") return;
            event.preventDefault();
            model += event.key;
            keyed.textContent = model;
          });
          keyed.addEventListener("input", () => {
            if (keyed.textContent !== model) keyed.textContent = model;
          });
          window.getModel = () => model;
          window.reset = () => { model = ""; keyed.textContent = ""; };
        </script>
      `);
      const locator = target.locator("#keyed");
      expect(await classifyTypingTarget(locator)).toBe("rich-text");
      for (const text of [
        "你好世界",
        "각 서비스에 로그인해 주세요.",
        "各サービスにログインしてください。 OK",
      ]) {
        await target.evaluate(() => {
          (window as unknown as { reset: () => void }).reset();
        });
        const result = await typeIntoField(target, locator, text, {
          timeout: 5_000,
        });
        expect(result).toEqual({ characters: text.length, verified: true });
        expect(
          await target.evaluate(() =>
            (window as unknown as { getModel: () => string }).getModel(),
          ),
        ).toBe(text);
        expect(await locator.textContent()).toBe(text);
      }
    },
    30_000,
  );

  test.skipIf(!chromiumPath)(
    "reports a verification failure when a rich-text editor drops the first character",
    async () => {
      const target = await openPage(`
        <div id="dropping" contenteditable="true"></div>
        <script>
          const dropping = document.getElementById("dropping");
          let model = "";
          dropping.addEventListener("keypress", (event) => {
            event.preventDefault();
            if (model === "" && event.key === "你") return;
            model += event.key;
            dropping.textContent = model;
          });
          window.getModel = () => model;
        </script>
      `);
      const locator = target.locator("#dropping");
      let caught: unknown;
      try {
        await typeIntoField(target, locator, "你好世界", { timeout: 5_000 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypingVerificationError);
      expect(
        await target.evaluate(() =>
          (window as unknown as { getModel: () => string }).getModel(),
        ),
      ).toBe("好世界");
    },
    30_000,
  );

  test.skipIf(!chromiumPath)(
    "reports a verification failure when an input truncates the typed value",
    async () => {
      const target = await openPage(`
        <input id="trunc" />
        <script>
          const input = document.getElementById("trunc");
          input.addEventListener("input", () => {
            input.value = input.value.slice(0, 2);
          });
        </script>
      `);
      const locator = target.locator("#trunc");
      expect(await classifyTypingTarget(locator)).toBe("field");
      let caught: unknown;
      try {
        await typeIntoField(target, locator, "你好世界", { timeout: 5_000 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypingVerificationError);
      expect(await locator.inputValue()).toBe("你好");
    },
    30_000,
  );

  test.skipIf(!chromiumPath)(
    "sends non-ASCII live-screen keys as rawKeyDown + char so key-reading editors keep them",
    async () => {
      const target = await openPage(`
        <div id="keyed" contenteditable="true"></div>
        <script>
          const keyed = document.getElementById("keyed");
          let model = "";
          keyed.addEventListener("keypress", (event) => {
            if (event.key === "Enter") return;
            event.preventDefault();
            model += event.key;
            keyed.textContent = model;
          });
          window.getModel = () => model;
        </script>
      `);
      const cast = await startScreencast(target, () => {});
      try {
        await target.locator("#keyed").click();
        for (const character of "你好世界") {
          await cast.send({
            type: "key",
            event: "down",
            key: character,
            code: "",
            text: character,
          });
          await cast.send({
            type: "key",
            event: "up",
            key: character,
            code: "",
          });
        }
        expect(
          await target.evaluate(() =>
            (window as unknown as { getModel: () => string }).getModel(),
          ),
        ).toBe("你好世界");
        expect(await target.locator("#keyed").textContent()).toBe("你好世界");
      } finally {
        await cast.stop();
      }
    },
    30_000,
  );

  test.skipIf(!chromiumPath)(
    "replaces existing rich-text content and clears when text is empty",
    async () => {
      const target = await openPage(
        '<div id="ce" contenteditable="true">旧内容</div>',
      );
      const locator = target.locator("#ce");
      await typeIntoField(target, locator, "你好世界", { timeout: 5_000 });
      expect(await locator.textContent()).toBe("你好世界");
      await typeIntoField(target, locator, "", { timeout: 5_000 });
      expect(await locator.textContent()).toBe("");
    },
    30_000,
  );

  test.skipIf(!chromiumPath)(
    "types Chinese into an input and a textarea and verifies the value",
    async () => {
      const target = await openPage(
        '<input id="inp" /><textarea id="ta"></textarea>',
      );
      const input = target.locator("#inp");
      const textarea = target.locator("#ta");
      expect(await classifyTypingTarget(input)).toBe("field");
      expect(await classifyTypingTarget(textarea)).toBe("field");
      await typeIntoField(target, input, "你好世界", { timeout: 5_000 });
      await typeIntoField(target, textarea, "第一行\n第二行", {
        timeout: 5_000,
      });
      expect(await input.inputValue()).toBe("你好世界");
      expect(await textarea.inputValue()).toBe("第一行\n第二行");
    },
    30_000,
  );
});
