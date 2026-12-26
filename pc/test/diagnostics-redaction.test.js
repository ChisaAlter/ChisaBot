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
