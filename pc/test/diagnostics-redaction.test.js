"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  redactDiagnosticString,
  redactDiagnosticValue,
  createDiagnosticsRingBuffer,
} = require("../src/diagnostics-log");

const L = "-".repeat(5);
function pem(label, body) {
  return `${L}BEGIN ${label}${L}\n${body}\n${L}END ${label}${L}`;
}
const BODY = "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAt3y5";

describe("diagnostics credential redaction", () => {
  it("hides PEM private key blocks entirely, body included", () => {
    for (const label of [
      "PRIVATE KEY",
      "RSA PRIVATE KEY",
      "OPENSSH PRIVATE KEY",
      "PGP PRIVATE KEY BLOCK",
    ]) {
      const out = redactDiagnosticString(pem(label, BODY));
      assert.equal(out.includes(BODY), false, `${label} body must not leak`);
      assert.equal(out.includes("BEGIN"), false);
      assert.equal(out.includes("[REDACTED]"), true);
    }
  });

  it("preserves public certificates", () => {
    const cert = "MIIDXTCCAkWgAwIBAgIJaaaa1111";
    const input = pem("CERTIFICATE", cert);
    assert.equal(redactDiagnosticString(input), input);
  });

  it("redacts inline PEM inside surrounding text without eating neighbors", () => {
    const input = `prefix ${pem("PRIVATE KEY", BODY)} suffix`;
    const out = redactDiagnosticString(input);
    assert.equal(out.includes(BODY), false);
    assert.equal(out.includes("prefix"), true);
    assert.equal(out.includes("suffix"), true);
  });

  it("still redacts bearer tokens, userinfo, jwt, device tokens and query credentials", () => {
    const input = [
      "Authorization: Bearer abcdef1234567890XYZ",
      "https://user:passw0rd@example.com/x",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlfUPjzTHs",
      "cbd_1234567890abcdef",
      "https://api.example.com/v1?access_token=tok123456&x=1",
    ].join("\n");
    const out = redactDiagnosticString(input);
    assert.equal(out.includes("abcdef1234567890XYZ"), false);
    assert.equal(out.includes("passw0rd"), false);
    assert.equal(out.includes("eyJhbGci"), false);
    assert.equal(out.includes("cbd_1234567890abcdef"), false);
    assert.equal(out.includes("tok123456"), false);
  });

  it("redacts PEM inside ring buffer entries and export payload", () => {
    const buffer = createDiagnosticsRingBuffer({ maxEntries: 10 });
    buffer.record({
      category: "system",
      level: "error",
      event: "crash",
      message: `failure: ${pem("RSA PRIVATE KEY", BODY)}`,
      detail: { keyMaterial: pem("PRIVATE KEY", BODY) },
    });
    const payload = buffer.buildExportPayload({});
    const entry = payload.entries[0];
    assert.equal(JSON.stringify(entry).includes(BODY), false);
    assert.equal(payload.redacted, true);
  });

  it("redacts PEM in nested diagnostic detail objects", () => {
    const detail = redactDiagnosticValue({
      nested: { deep: { pem: pem("OPENSSH PRIVATE KEY", BODY) } },
    });
    assert.equal(JSON.stringify(detail).includes(BODY), false);
  });
});


describe("diagnostics redaction contract", () => {
  it("redacts JSON fields, HTTP headers, URL credentials, tokens, JWT and query params", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijklmnop"].join(".");
    const deviceToken = ["cbd_", "1234567890abcdef"].join("");
    const skKey = ["sk-", "abcdefghijklmnop"].join("");
    const googleKey = ["AIza", "SyA1234567890abcdefghijklmnop"].join("");
    const awsKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const input = [
      '{"cookie":"a=1; sid=SECRET","x-api-key":"key123456"}',
      "Authorization: Bearer abcdef1234567890",
      "Cookie: a=1; b=2",
      "https://user:passw0rd@example.com/x",
      "Basic dXNlcjpwYXNz",
      "Token abcdef123456",
      deviceToken,
      skKey,
      googleKey,
      awsKey,
      jwt,
      "https://api.example.com/v1?access_token=tok123456&x=1#code=abc123",
    ].join("\n");
    const out = redactDiagnosticString(input);
    for (const secret of [
      "SECRET",
      "key123456",
      "abcdef1234567890",
      "passw0rd",
      "dXNlcjpwYXNz",
      "abcdef123456",
      deviceToken,
      skKey,
      googleKey,
      awsKey,
      jwt,
      "tok123456",
      "abc123",
    ]) {
      assert.equal(out.includes(secret), false, `${secret} must not leak`);
    }
    assert.ok(out.includes("[REDACTED]"));
  });

  it("is idempotent and caps long text", () => {
    const once = redactDiagnosticString(
      "Authorization: Bearer abcdef1234567890\nhttps://user:pass@example.com/?token=abc123456",
    );
    assert.equal(redactDiagnosticString(once), once);
    const capped = redactDiagnosticString("x".repeat(2500));
    assert.equal(capped.length, 2000);
    assert.equal(capped.endsWith("…"), true);
  });

  it("redacts sensitive keys and survives circular detail objects", () => {
    const detail = { authorization: "Bearer abcdef123456", nested: { token: "tok123456" } };
    const out = redactDiagnosticValue(detail);
    assert.equal(JSON.stringify(out).includes("abcdef123456"), false);
    assert.equal(JSON.stringify(out).includes("tok123456"), false);
    const circular = { name: "ok" };
    circular.self = circular;
    assert.equal(redactDiagnosticValue(circular).self, "[CIRCULAR]");
  });
});
