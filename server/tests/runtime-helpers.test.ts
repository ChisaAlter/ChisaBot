import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/lib/runtime-helpers";

describe("sha256Hex", () => {
  test("computes known SHA-256 hex digests for empty, ASCII, and multibyte UTF-8 strings", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("你好，ChisaBot")).toBe(
      "6e2b3c4a44282421b11c681a5488746a55db264bf3fc883335e3cc2b48e1b372",
    );
  });

  test("hashes Uint8Array and Buffer raw bytes identically to UTF-8 strings and supports binary bytes", () => {
    const text = "你好，ChisaBot";
    const encoded = new TextEncoder().encode(text);
    const buf = Buffer.from(text, "utf8");
    expect(sha256Hex(encoded)).toBe(sha256Hex(text));
    expect(sha256Hex(buf)).toBe(sha256Hex(text));

    const binary = new Uint8Array([0x00, 0xff, 0x10, 0xab]);
    expect(sha256Hex(binary)).toBe(sha256Hex(Buffer.from(binary)));
    expect(sha256Hex(binary)).toMatch(/^[0-9a-f]{64}$/);
  });
});
