import { describe, expect, test } from "bun:test";
import { maskNonProseMentions as sharedMaskNonProseMentions } from "../../shared/group-mentions";
import { maskNonProseMentions, mentionedPeers } from "../src/channels/group";

const ROSTER = [
  { id: "ops", name: "Ops" },
  { id: "ops-lead", name: "Ops Lead" },
  { id: "sam", name: "Sam" },
  { id: "cafe", name: "Café" },
  { id: "zh", name: "策划助手" },
] as const;

describe("server group mentions", () => {
  test("re-exports identical maskNonProseMentions from shared/group-mentions", () => {
    expect(maskNonProseMentions).toBe(sharedMaskNonProseMentions);
  });

  test("ignores mentions inside fenced code, unclosed fences, blockquotes, inline code, links, URLs, and paths", () => {
    const reply = [
      "```",
      "@Ops @Sam",
      "```",
      "~~~js",
      "@Ops Lead",
      "~~~",
      "> @Sam quoted",
      "inline `@Ops` and ``@Sam``",
      "[profile](https://example.com/@Ops)",
      "https://example.com/@Sam/bio",
      "/etc/@Ops/config and @Sam/pkg",
      "real prose ＠策划助手 then @Cafe\u0301",
      "````",
      "unclosed fence @Ops",
    ].join("\n");

    const peers = mentionedPeers(reply, ROSTER, "speaker-other");
    expect(peers.map((b) => b.id)).toEqual(["zh", "cafe"]);
  });

  test("resolves longest-name-wins shadowing including speaker shadowing", () => {
    // Person or another bot mentions @Ops Lead -> only Ops Lead, not Ops
    expect(
      mentionedPeers("Ask @Ops Lead to review", ROSTER, "sam").map((b) => b.id),
    ).toEqual(["ops-lead"]);

    // Speaker is Ops Lead and mentions @Ops Lead -> speaker excluded AND still shadows shorter peer Ops
    expect(
      mentionedPeers("I am @Ops Lead taking this", ROSTER, "ops-lead").map(
        (b) => b.id,
      ),
    ).toEqual([]);

    // First @Ops is shadowed by @Ops Lead, second @Ops is standalone -> Ops is still addressed at second position
    expect(
      mentionedPeers(
        "@Ops Lead check first, then @Sam, then @Ops",
        ROSTER,
        "speaker-other",
      ).map((b) => b.id),
    ).toEqual(["ops-lead", "sam", "ops"]);
  });

  test("deduplicates by first non-shadowed occurrence, excludes speaker, and respects word boundaries", () => {
    const reply =
      "jo@sam.com @Opsgenie @Sam first, then @Ops, then @Sam again and ＠Ops";
    expect(mentionedPeers(reply, ROSTER, "zh").map((b) => b.id)).toEqual([
      "sam",
      "ops",
    ]);

    // Speaker is excluded even when named multiple times
    expect(mentionedPeers(reply, ROSTER, "sam").map((b) => b.id)).toEqual([
      "ops",
    ]);
  });

  test("returns empty array when no trigger or no prose mentions exist", () => {
    expect(mentionedPeers("Hello Ops and Sam", ROSTER, "zh")).toEqual([]);
    expect(mentionedPeers("Only `@Ops` here", ROSTER, "zh")).toEqual([]);
    expect(mentionedPeers("@Ops", [], "zh")).toEqual([]);
  });
});
