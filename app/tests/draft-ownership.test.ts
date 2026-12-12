import { afterEach, describe, expect, test } from "bun:test";
import { DRAFT_TTL_MS } from "../src/lib/chat/draft-constants";
import { DraftMemory } from "../src/lib/chat/text-draft-memory";
import {
  botUi, flushUiMemory, markDraftSent, moveRememberedText, resetUiMemory, setBotUi, setDraftFileAccount,
  setThreadUi, threadUi, UI_MEMORY_KEY,
} from "../src/lib/chat/ui-memory";

const tab = () => new DraftMemory(window.localStorage, "alice", 80);

afterEach(() => {
  setDraftFileAccount(null);
  resetUiMemory();
  window.localStorage.clear();
});

describe("durable draft ownership", () => {
  test("a stale editor's view preferences and scroll cannot rewrite a peer's text", () => {
    setDraftFileAccount("alice");
    setThreadUi("a", { agent: "bot" });
    const peer = tab();
    peer.patch("a", { draft: ["still editing"] });
    peer.flush();
    setThreadUi("a", { scroll: { atBottom: true, anchor: null, spacer: 8, offset: 0, at: Date.now() } });
    setBotUi("bot", { railOpen: false });
    setThreadUi("b", { draft: ["second"] });
    flushUiMemory();
    resetUiMemory();
    expect(threadUi("a")?.draft).toEqual(["still editing"]);
    expect(threadUi("a")?.scroll?.spacer).toBe(8);
    expect(threadUi("b")?.draft).toEqual(["second"]);
    expect(botUi("bot")?.railOpen).toBe(false);
  });

  test("a delayed send receipt only clears its own version and a late pagehide cannot revive it", () => {
    setDraftFileAccount("alice");
    setThreadUi("chat", { draft: ["old"] });
    flushUiMemory();
    const fresh = tab();
    fresh.patch("chat", { draft: ["new"] });
    fresh.flush();
    markDraftSent("chat", "old");
    expect(tab().get("chat")?.draft).toEqual(["new"]);
    expect(threadUi("chat")?.draft).toEqual(["new"]);
    markDraftSent("chat", "old");
    expect(tab().get("chat")?.draft).toEqual(["new"]);
    const sleeper = tab();
    sleeper.patch("chat", { draft: ["earlier"] });
    fresh.patch("chat", { draft: undefined, sent: "new", sentAt: Date.now() });
    fresh.flush();
    sleeper.flush();
    expect(sleeper.get("chat")?.draft).toBeUndefined();
    expect(tab().get("chat")?.draft).toBeUndefined();
    expect(tab().get("chat")?.sent).toBe("new");
  });

  test("a delayed sent marker cannot restore the previous text over a peer's draft", () => {
    const first = tab();
    first.patch("a", {draft: ["old"]});
    first.flush();
    const peer = tab();
    peer.patch("a", {draft: ["new"]});
    peer.flush();
    first.patch("a", {sent: "old", sentAt: Date.now()});
    first.flush();
    expect(first.get("a")?.draft).toEqual(["new"]);
    first.patch("a", {draft: ["resumed editing"]});
    first.flush();
    expect(tab().get("a")?.draft).toEqual(["resumed editing"]);
  });

  test("recipient switching cannot overwrite a destination edited in a different window", () => {
    setDraftFileAccount("alice");
    setThreadUi("new:a", { draft: ["A"] });
    const peer = tab();
    peer.patch("new:b", { draft: ["B"] });
    peer.flush();
    moveRememberedText("new:a", "new:b");
    flushUiMemory();
    expect(tab().get("new:b")?.draft).toEqual(["B"]);
    expect(tab().get("new:a")?.draft).toEqual(["A"]);
    peer.refresh("new:a");
    peer.patch("new:a", { draft: ["peer edit"] });
    peer.flush();
    moveRememberedText("new:a", "new:c");
    flushUiMemory();
    expect(tab().get("new:a")?.draft).toEqual(["peer edit"]);
    expect(tab().get("new:c")).toBeUndefined();
  });

  test("legacy text migrates once, account switches flush only their old account and expiry still applies", () => {
    const at = Date.now();
    window.localStorage.setItem(UI_MEMORY_KEY, JSON.stringify({
      bots: { bot: { at, railOpen: true } },
      threads: {
        x: { at, draftAt: at, draft: ["migration"] },
        y: { at, draftAt: at - DRAFT_TTL_MS - 100, draft: ["expired"] },
      },
    }));
    setDraftFileAccount("alice");
    expect(threadUi("x")?.draft).toEqual(["migration"]);
    expect(threadUi("y")?.draft).toBeUndefined();
    expect(botUi("bot")?.railOpen).toBe(true);
    setThreadUi("x", { draft: ["edited"] });
    setDraftFileAccount("bob");
    expect(threadUi("x")?.draft).toBeUndefined();
    setThreadUi("x", { draft: ["different"] });
    setDraftFileAccount("alice");
    expect(threadUi("x")?.draft).toEqual(["edited"]);
  });
});
