import { describe, expect, test } from "bun:test";
import { hostOf } from "../src/computer/gateway";

describe("server/src/computer/gateway hostOf", () => {
  test("preserves port and returns empty string on invalid URLs", () => {
    expect(hostOf("https://internal.example:8443/api")).toBe(
      "internal.example:8443",
    );
    expect(hostOf("https://www.example.com/path")).toBe("www.example.com");
    expect(hostOf("about:blank")).toBe("");
    expect(hostOf("not-a-url")).toBe("");
  });
});
