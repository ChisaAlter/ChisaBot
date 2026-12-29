import { describe, expect, test } from "bun:test";
import { redactDiagnosticText, redactUrlForLog } from "../src/redaction";

// 密钥形状一律运行时拼接：静态假密钥字面量会命中仓库 leak 扫描。
const fakeToken = (...parts: string[]) => parts.join("");

describe("redactUrlForLog", () => {
  test("redacts sensitive query params but keeps origin and path", () => {
    const token = fakeToken("tok", "en-", "abc123");
    const out = redactUrlForLog(
      `https://example.com/login/callback?code=${token}&state=ok`,
    );
    expect(out.includes(token)).toBe(false);
    expect(out.includes("https://example.com/login/callback")).toBe(true);
    expect(out.includes("state=ok")).toBe(true);
  });

  test("redacts userinfo credentials", () => {
    const out = redactUrlForLog("https://user:p%40ssw0rd@example.com/path");
    expect(out.includes("user")).toBe(false);
    expect(out.includes("p%40ssw0rd")).toBe(false);
    expect(out.includes("example.com/path")).toBe(true);
  });

  test("redacts fragment tokens", () => {
    const secret = fakeToken("secret", "-frag-value");
    const out = redactUrlForLog(
      `https://example.com/app#access_token=${secret}&scope=read`,
    );
    expect(out.includes(secret)).toBe(false);
    expect(out.includes("scope=read")).toBe(true);
  });

  test("redacts every sensitive param name shape", () => {
    for (const param of [
      "token",
      "access_token",
      "api_key",
      "apikey",
      "secret",
      "password",
      "auth",
      "code",
      "sig",
      "session",
      "ticket",
      "nonce",
    ]) {
      const value = fakeToken("val", "ue-", param, "-123456");
      const out = redactUrlForLog(`https://example.com/?${param}=${value}`);
      expect(out.includes(value)).toBe(false);
    }
  });

  test("keeps non-sensitive query params intact", () => {
    const out = redactUrlForLog(
      "https://example.com/search?q=chisabot&page=2&lang=zh",
    );
    expect(out).toBe("https://example.com/search?q=chisabot&page=2&lang=zh");
  });

  test("never logs data: or blob: payloads", () => {
    const out = redactUrlForLog(
      `data:text/html;base64,${Buffer.from("sensitive-document").toString("base64")}`,
    );
    expect(out.includes("sensitive")).toBe(false);
    expect(out).toBe("data:<redacted>");
  });

  test("keeps about: and chrome-error: bare forms", () => {
    expect(redactUrlForLog("about:blank")).toBe("about:blank");
    expect(
      redactUrlForLog("chrome-error://chromewebdata/").startsWith(
        "chrome-error://",
      ),
    ).toBe(true);
  });

  test("truncates overlong urls", () => {
    const out = redactUrlForLog(`https://example.com/${"a".repeat(600)}`);
    expect(out.length).toBeLessThanOrEqual(256);
  });
});

describe("redactDiagnosticText", () => {
  test("redacts urls embedded in error messages", () => {
    const token = fakeToken("sig", "nature-abc123");
    const out = redactDiagnosticText(
      `net::ERR_ABORTED at https://cdn.example.com/download/file.pdf?X-Sign=${token} - failed`,
    );
    expect(out.includes(token)).toBe(false);
    expect(out.includes("cdn.example.com/download/file.pdf")).toBe(true);
    expect(out.includes("ERR_ABORTED")).toBe(true);
  });

  test("redacts bearer credentials", () => {
    const token = fakeToken("abc", "def123456789xyz");
    const out = redactDiagnosticText(`Authorization: Bearer ${token}`);
    expect(out.includes(token)).toBe(false);
    expect(out.includes("Bearer")).toBe(true);
  });

  test("redacts userinfo inside arbitrary schemes", () => {
    const out = redactDiagnosticText(
      "proxy at socks5://worker:hunter22@proxy.internal:1080 refused",
    );
    expect(out.includes("hunter22")).toBe(false);
  });

  test("redacts key-shaped tokens", () => {
    const key = fakeToken("sk", "-", "abcdefghij1234567890");
    const out = redactDiagnosticText(`upstream key ${key} rejected`);
    expect(out.includes(key)).toBe(false);
  });

  test("redacts device tokens and jwt", () => {
    const device = fakeToken("cbd", "_1234567890abcdef");
    const jwt = fakeToken(
      "eyJ",
      "hbGciOiJIUzI1NiIs.",
      "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIiw.",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
    );
    const out = redactDiagnosticText(`${device} and ${jwt}`);
    expect(out.includes(device)).toBe(false);
    expect(out.includes("SflKxw")).toBe(false);
  });

  test("plain text passes through unchanged", () => {
    expect(redactDiagnosticText("browser closed because it was idle")).toBe(
      "browser closed because it was idle",
    );
  });
});


describe("redaction contract", () => {
  test("redacts every credential shape in the single rule table", () => {
    const samples = [
      fakeToken("Basic ", "dXNlcjpwYXNz"),
      fakeToken("Token ", "abcdef123456"),
      fakeToken("api_key=", "abcdef123456"),
      fakeToken("access_token:", "abcdef123456"),
      fakeToken("ghp_", "abcdefghijklmnop"),
      fakeToken("github_pat_", "abcdefghijklmnop"),
      fakeToken("AKIA", "ABCDEFGHIJKLMNOP"),
      fakeToken("AIza", "SyA1234567890abcdefghijklmnop"),
    ];
    for (const sample of samples) {
      const out = redactDiagnosticText(sample);
      expect(out).not.toContain(sample.split(/[ =:]/).at(-1) ?? sample);
      expect(out).toContain("<redacted>");
    }
  });

  test("routes embedded http(s) URLs through redactUrlForLog", () => {
    const url = `https://example.com/callback?code=${fakeToken("abc", "123456")}&state=ok#access_token=${fakeToken("frag", "123456")}`;
    const out = redactDiagnosticText(`failed at ${url} now`);
    expect(out).toBe(`failed at ${redactUrlForLog(url)} now`);
    expect(out).not.toContain("abc123456");
    expect(out).not.toContain("frag123456");
  });

  test("is idempotent, caps long text, and stringifies non-strings", () => {
    const once = redactDiagnosticText(
      `Bearer ${fakeToken("abcdef", "123456")} sk-${fakeToken("abcdefghij", "123456")}`,
    );
    expect(redactDiagnosticText(once)).toBe(once);
    const capped = redactDiagnosticText("x".repeat(2500));
    expect(capped.length).toBe(2000);
    expect(capped.endsWith("…")).toBe(true);
    expect(redactDiagnosticText(null)).toBe("");
    expect(redactDiagnosticText(undefined)).toBe("");
    expect(redactDiagnosticText(42)).toBe("42");
  });
});
