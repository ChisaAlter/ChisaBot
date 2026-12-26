import { describe, expect, test } from "bun:test";
import { redactText } from "../src/computer/activity-redact";
import { redactPublicText } from "../src/public-error";

/**
 * 诊断日志凭据脱敏清单（竞品借鉴 R3-5.2，DS-Bot #4658）：
 * URL userinfo、敏感 query/fragment、Bearer/Basic、JWT、API key、PEM 私钥块、
 * 独立 key-value 凭据与 Cookie 都必须隐藏；公钥证书不算敏感。
 */
const L = "-".repeat(5);
function pem(label: string, body: string) {
  return `${L}BEGIN ${label}${L}\n${body}\n${L}END ${label}${L}`;
}
const BODY = "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAt3y5";

describe("diagnostic credential redaction", () => {
  test("PEM private key blocks are fully hidden, body included", () => {
    for (const label of [
      "PRIVATE KEY",
      "RSA PRIVATE KEY",
      "EC PRIVATE KEY",
      "OPENSSH PRIVATE KEY",
      "ENCRYPTED PRIVATE KEY",
      "PGP PRIVATE KEY BLOCK",
    ]) {
      const input = pem(label, BODY);
      const out = redactText(input);
      expect(out.includes(BODY)).toBe(false);
      expect(out.includes("BEGIN")).toBe(false);
      expect(out).toContain("••••");
    }
  });

  test("public certificates are not credentials and stay readable", () => {
    const cert = "MIIDXTCCAkWgAwIBAgIJaaaa1111";
    const input = pem("CERTIFICATE", cert);
    expect(redactText(input)).toBe(input);
  });

  test("inline PEM inside surrounding log text is hidden without eating neighbors", () => {
    const input = `prefix ${pem("PRIVATE KEY", BODY)} suffix`;
    const out = redactText(input);
    expect(out.includes(BODY)).toBe(false);
    expect(out).toContain("prefix");
    expect(out).toContain("suffix");
  });

  test("unterminated PEM block hides everything after BEGIN", () => {
    const input = `${L}BEGIN PRIVATE KEY${L}\nMIIBunterminatedmaterial123`;
    const out = redactText(input);
    expect(out.includes("MIIBunterminatedmaterial123")).toBe(false);
  });

  test("cookie and set-cookie headers hide every cookie value but keep attributes", () => {
    const input =
      "Set-Cookie: sess=tok123456789abcdef; Path=/api; HttpOnly; Max-Age=3600";
    const out = redactText(input);
    expect(out.includes("tok123456789abcdef")).toBe(false);
    expect(out).toContain("Path=/api");
    expect(out).toContain("Max-Age=3600");
    const plain = redactText("Cookie: sid=abc123456789sessiontokenvalue; other=x");
    expect(plain.includes("abc123456789sessiontokenvalue")).toBe(false);
  });

  test("redaction applies inside multi-line diagnostic output", () => {
    const input = [
      "2026-12-26 ERROR connect failed",
      "headers: Cookie: session=deadbeefcafe12345678; x=1",
      pem("RSA PRIVATE KEY", BODY),
      "tail line",
    ].join("\n");
    const out = redactText(input);
    expect(out.includes("deadbeefcafe12345678")).toBe(false);
    expect(out.includes(BODY)).toBe(false);
    expect(out).toContain("tail line");
  });

  test("public error redaction inherits PEM and cookie coverage", () => {
    const input = `dial failed\n${pem("PRIVATE KEY", BODY)}\nCookie: sid=zzz123456789token`;
    const out = redactPublicText(input);
    expect(out.includes(BODY)).toBe(false);
    expect(out.includes("zzz123456789token")).toBe(false);
  });

  test("existing categories still redact: userinfo, bearer, jwt, api keys, query, kv", () => {
    // 假 token 运行时构造：静态字面量会命中仓库 leak 扫描（scripts/scan.mjs），
    // 这里只是形状像的测试夹具，绝不能算作真凭据。
    const fakeOpenAiKey = `sk-${"abc123def456"}${"ghi789jkl"}`;
    const fakeGithubToken = `ghp_${"1234567890abcdefghij"}${"1234567890"}`;
    const jwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlfUPjzTHs",
    ].join(".");
    const input = [
      "https://user:passw0rd@example.com/x",
      "Authorization: Bearer abcdef1234567890XYZ",
      jwt,
      fakeOpenAiKey,
      "https://api.example.com/v1?access_token=tok123456&x=1",
      `OPENAI_API_KEY=${fakeOpenAiKey}`,
      fakeGithubToken,
    ].join("\n");
    const out = redactText(input);
    expect(out).not.toContain("passw0rd");
    expect(out).not.toContain("abcdef1234567890XYZ");
    expect(out).not.toContain("eyJhbGci");
    expect(out).not.toContain(fakeOpenAiKey);
    expect(out).not.toContain("tok123456");
    expect(out).not.toContain(fakeGithubToken);
  });

  test("prose with dashes and BEGIN words is not mangled", () => {
    const input = "click BEGIN PRIVATE KEYgen here, well-known fact";
    expect(redactText(input)).toBe(input);
  });

  test("redaction is linear-time on large input (ReDoS guard)", () => {
    const noise = "x".repeat(2000);
    const big = `${noise}\n${pem("PRIVATE KEY", BODY)}\n${noise}`.repeat(20);
    const started = Date.now();
    const out = redactText(big);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out.includes(BODY)).toBe(false);
  });
});
