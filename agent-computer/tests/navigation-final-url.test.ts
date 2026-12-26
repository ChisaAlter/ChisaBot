import { describe, expect, test } from "bun:test";
import { assertFinalNavigationAllowed } from "../src/navigation";

describe("assertFinalNavigationAllowed", () => {
  test("allows a public https page", () => {
    expect(() =>
      assertFinalNavigationAllowed("https://example.com/article"),
    ).not.toThrow();
  });

  test("refuses a redirect onto loopback", () => {
    expect(() =>
      assertFinalNavigationAllowed("http://127.0.0.1:8080/admin"),
    ).toThrow();
  });

  test("refuses a redirect onto localhost", () => {
    expect(() =>
      assertFinalNavigationAllowed("http://localhost:3000/"),
    ).toThrow();
  });

  test("refuses a redirect onto a cloud metadata address", () => {
    expect(() =>
      assertFinalNavigationAllowed("http://169.254.169.254/latest/meta-data/"),
    ).toThrow();
  });

  test("allows the bot's own workspace origin", () => {
    expect(() =>
      assertFinalNavigationAllowed("https://workspace.local/notes.md"),
    ).not.toThrow();
  });

  test("ignores about:blank and non-http schemes", () => {
    expect(() => assertFinalNavigationAllowed("about:blank")).not.toThrow();
    expect(() =>
      assertFinalNavigationAllowed("chrome-error://chromewebdata/"),
    ).not.toThrow();
  });
});
