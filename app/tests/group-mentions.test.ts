import { describe, expect, test } from "bun:test";
import {
  findGroupMentionHits,
  getMentionRegex,
  MENTION_REGEX_CACHE_MAX,
  maskNonProseMentions,
} from "../../shared/group-mentions";
import {
  type GroupBotMember,
  maskNonProseMentions as clientMaskNonProseMentions,
  splitGroupMentionSegments,
} from "../src/lib/channels/group-api";

describe("shared/group-mentions", () => {
  test("re-exports identical maskNonProseMentions from client group-api", () => {
    expect(clientMaskNonProseMentions).toBe(maskNonProseMentions);
  });

  test("maskNonProseMentions masks all five non-prose stages while preserving length and newlines", () => {
    const input = [
      "Hi @Ops, check these:",
      "```ts",
      "const ignored = '@Ops';",
      "```",
      "~~~",
      "tilde @Ops",
      "~~~",
      "  > quoted @Ops",
      "inline `@Ops` and ``@Ops with `tick` ``",
      "[label](https://example.com/@Ops/(nested)/\\)still-link)",
      "plain url https://example.com/@Ops/profile and http://foo@Ops/bar",
      "paths /repo/@Ops/file.ts C:\\work\\@Ops\\a.ts @Ops/pkg ＠Ops/pkg",
      "final prose ＠Ops!",
    ].join("\n");

    const masked = maskNonProseMentions(input);
    expect(masked.length).toBe(input.length);
    expect(masked.split("\n").length).toBe(input.split("\n").length);

    // Only the opening prose @Ops and closing prose ＠Ops remain visible
    const remaining = [...masked.matchAll(/[@＠]Ops/g)].map((m) => m[0]);
    expect(remaining).toEqual(["@Ops", "＠Ops"]);
  });

  test("maskNonProseMentions handles unclosed fences, mismatched fence lengths, and CRLF", () => {
    const unclosed =
      "before @Ops\r\n````md\r\ninside @Ops\r\n```\r\nstill @Ops";
    const masked = maskNonProseMentions(unclosed);
    expect(masked.length).toBe(unclosed.length);
    expect(masked.includes("\r\n")).toBe(true);
    expect([...masked.matchAll(/@Ops/g)]).toHaveLength(1);
    expect(masked.startsWith("before @Ops\r\n")).toBe(true);
  });

  test("maskNonProseMentions leaves unclosed inline backticks and blank-line-broken links unmasked", () => {
    const text = "unclosed ` @Ops\n[broken](target\n\nprose @Ops)";
    const masked = maskNonProseMentions(text);
    expect([...masked.matchAll(/@Ops/g)]).toHaveLength(2);
  });

  test("getMentionRegex caches patterns, resets lastIndex, escapes metacharacters, and enforces max cache size", () => {
    const first = getMentionRegex("Bot (v2)+");
    const second = getMentionRegex("Bot (v2)+");
    expect(first).toBe(second);
    expect(first.lastIndex).toBe(0);

    expect(first.test("ping @Bot (v2)+ now")).toBe(true);
    expect(first.lastIndex).toBeGreaterThan(0);
    // Calling getMentionRegex again resets lastIndex
    expect(getMentionRegex("Bot (v2)+").lastIndex).toBe(0);

    // Fill cache past MENTION_REGEX_CACHE_MAX to exercise bounded eviction
    for (let i = 0; i <= MENTION_REGEX_CACHE_MAX; i++) {
      getMentionRegex(`CacheBot_${i}`);
    }
    const rebuilt = getMentionRegex("Bot (v2)+");
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.source).toBe(first.source);
  });

  test("findGroupMentionHits enforces NFC normalization, full-width ＠, and word boundaries", () => {
    const bots = [
      { id: "cafe", name: "Café" },
      { id: "ops", name: "Ops" },
      { id: "sam", name: "Sam" },
      { id: "empty", name: "   " },
    ];
    // NFD decomposed "Cafe\u0301" should match NFC "Café"
    const text =
      "jo@sam.com @Opsgenie @Ops_2 @Cafe\u0301 ＠ops `@Sam` [a](/@Sam) @Sam!";
    const hits = findGroupMentionHits(text, bots);
    expect(
      hits.map((h) => ({
        id: h.bot.id,
        start: h.start,
        end: h.end,
        rosterIndex: h.rosterIndex,
      })),
    ).toEqual([
      { id: "cafe", start: 28, end: 33, rosterIndex: 0 },
      { id: "ops", start: 34, end: 38, rosterIndex: 1 },
      { id: "sam", start: 57, end: 61, rosterIndex: 2 },
    ]);
  });

  test("findGroupMentionHits returns empty array early when roster is empty or no @/＠ exists", () => {
    expect(findGroupMentionHits("hello @Ops", [])).toEqual([]);
    expect(
      findGroupMentionHits("hello Ops without trigger", [
        { id: "ops", name: "Ops" },
      ]),
    ).toEqual([]);
    expect(
      findGroupMentionHits("only `@Ops` in code", [{ id: "ops", name: "Ops" }]),
    ).toEqual([]);
  });
});

describe("splitGroupMentionSegments", () => {
  const bots: GroupBotMember[] = [
    { id: "bot-ops", name: "Ops" },
    { id: "bot-ops-lead", name: "Ops Lead" },
    { id: "bot-zh", name: "策划助手" },
  ];

  test("returns empty array for empty text and single text segment when no bots or no hits", () => {
    expect(splitGroupMentionSegments("", bots)).toEqual([]);
    expect(splitGroupMentionSegments("plain text", [])).toEqual([
      { kind: "text", text: "plain text", key: "0:text" },
    ]);
    expect(splitGroupMentionSegments("no mentions here", bots)).toEqual([
      { kind: "text", text: "no mentions here", key: "0:text" },
    ]);
  });

  test("resolves longest-name-wins shadowing for overlapping bot names", () => {
    const segments = splitGroupMentionSegments(
      "请 @Ops Lead 和 ＠Ops 一起看下 `@Ops Lead`",
      bots,
    );
    expect(segments).toEqual([
      { kind: "text", text: "请 ", key: "0:text" },
      {
        kind: "mention",
        text: "@Ops Lead",
        bot: { id: "bot-ops-lead", name: "Ops Lead" },
        key: "2:mention:bot-ops-lead",
      },
      { kind: "text", text: " 和 ", key: "11:text" },
      {
        kind: "mention",
        text: "＠Ops",
        bot: { id: "bot-ops", name: "Ops" },
        key: "14:mention:bot-ops",
      },
      { kind: "text", text: " 一起看下 `@Ops Lead`", key: "18:text" },
    ]);
  });

  test("breaks equal-length ties by rosterIndex and ignores non-prose mentions", () => {
    const duplicateRoster: GroupBotMember[] = [
      { id: "first", name: "Helper" },
      { id: "second", name: "helper" },
    ];
    const text =
      "```\n@Helper\n```\n> @Helper\nping @helper and https://a.co/@Helper";
    const segments = splitGroupMentionSegments(text, duplicateRoster);
    const mentions = segments.filter((s) => s.kind === "mention");
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toEqual({
      kind: "mention",
      text: "@helper",
      bot: { id: "first", name: "Helper" },
      key: "31:mention:first",
    });
    expect(segments.map((s) => s.text).join("")).toBe(text);
  });

  test("normalizes NFD input to NFC and highlights full-width ＠ CJK mentions on non-letter boundaries", () => {
    const text = "Cafe\u0301，＠策划助手，请确认";
    const segments = splitGroupMentionSegments(text, bots);
    expect(segments).toEqual([
      { kind: "text", text: "Café，", key: "0:text" },
      {
        kind: "mention",
        text: "＠策划助手",
        bot: { id: "bot-zh", name: "策划助手" },
        key: "5:mention:bot-zh",
      },
      { kind: "text", text: "，请确认", key: "10:text" },
    ]);

    // Adjacent CJK letters count as \p{L} and do not trigger a boundary match
    expect(splitGroupMentionSegments("请＠策划助手确认", bots)).toEqual([
      { kind: "text", text: "请＠策划助手确认", key: "0:text" },
    ]);
  });
});
