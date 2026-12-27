import { describe, expect, test } from "bun:test";
import {
  collectRepoViolations,
  findDocsConfigViolations,
  parseDocumentedKeys,
  parseEnvExampleKeys,
} from "./check-docs-config";
import { extractServerEnvKeys } from "./lib/config-keys";

const noAllowlists = {
  internalKeys: new Set<string>(),
  externalKeys: new Set<string>(),
  removedKeys: new Set<string>(),
};

describe("configuration doc ↔ code parity", () => {
  test("extracts backticked env keys from markdown and ignores prose", () => {
    const keys = parseDocumentedKeys(
      "Use `CHISABOT_FOO` and `CHISABOT_BAR_2`.\nThe `server` and `foo` tokens are not env keys.",
    );
    expect([...keys].sort()).toEqual(["CHISABOT_BAR_2", "CHISABOT_FOO"]);
  });

  test("reads active and commented assignments from .env.example", () => {
    const keys = parseEnvExampleKeys(
      "DATABASE_URL=postgres://x\n# CHISABOT_LOCAL_AUTH=1\n\n# a comment\nCHISABOT_BIND_HOST=127.0.0.1\n",
    );
    expect([...keys].sort()).toEqual([
      "CHISABOT_BIND_HOST",
      "CHISABOT_LOCAL_AUTH",
      "DATABASE_URL",
    ]);
  });

  test("code key that is not documented fails", () => {
    const violations = findDocsConfigViolations({
      codeKeys: ["CHISABOT_A", "CHISABOT_B"],
      documentedKeys: ["CHISABOT_A"],
      envExampleKeys: [],
      ...noAllowlists,
    });
    expect(violations).toEqual([
      expect.objectContaining({
        kind: "undocumented-code-key",
        key: "CHISABOT_B",
      }),
    ]);
  });

  test("documented key no code reads fails unless allowlisted", () => {
    const violations = findDocsConfigViolations({
      codeKeys: [],
      documentedKeys: ["CHISABOT_APP_DIST_DIR"],
      envExampleKeys: [],
      ...noAllowlists,
    });
    expect(violations).toEqual([
      expect.objectContaining({ kind: "phantom-doc-key", key: "CHISABOT_APP_DIST_DIR" }),
    ]);

    const allowlisted = findDocsConfigViolations({
      codeKeys: [],
      documentedKeys: ["CHISABOT_APP_DIST_DIR"],
      envExampleKeys: [],
      internalKeys: new Set(),
      externalKeys: new Set(),
      removedKeys: new Set(["CHISABOT_APP_DIST_DIR"]),
    });
    expect(allowlisted).toEqual([]);
  });

  test(".env.example must only carry documented, non-removed keys", () => {
    const violations = findDocsConfigViolations({
      codeKeys: ["CHISABOT_A"],
      documentedKeys: ["CHISABOT_A", "CHISABOT_GONE"],
      envExampleKeys: ["CHISABOT_A", "CHISABOT_SECRET_NEW", "CHISABOT_GONE"],
      internalKeys: new Set(),
      externalKeys: new Set(),
      removedKeys: new Set(["CHISABOT_GONE"]),
    });
    expect(violations.map((v) => `${v.kind}:${v.key}`).sort()).toEqual([
      "env-example-removed:CHISABOT_GONE",
      "env-example-undocumented:CHISABOT_SECRET_NEW",
    ]);
  });

  test("a removed key that drops out of the doc, or a stale registry entry, fails", () => {
    const violations = findDocsConfigViolations({
      codeKeys: [],
      documentedKeys: ["CHISABOT_CURRENT"],
      envExampleKeys: [],
      internalKeys: new Set(),
      externalKeys: new Set(["CHISABOT_STALE", "CHISABOT_CURRENT"]),
      removedKeys: new Set(["CHISABOT_GONE"]),
    });
    expect(violations.map((v) => `${v.kind}:${v.key}`).sort()).toEqual([
      "removed-key-not-noted:CHISABOT_GONE",
      "stale-registry-key:CHISABOT_STALE",
    ]);
  });

  test("the AST extraction finds real, non-literal keys", () => {
    const keys = new Set(extractServerEnvKeys());
    expect(keys.has("CHISABOT_LOCAL_AUTH")).toBe(true);
    expect(keys.has("CHISABOT_SMTP_HOST")).toBe(true);
    expect(keys.has("BOT_HANDOFF_MAX_DEPTH")).toBe(true);
    expect(keys.has("APP_DIST_DIR")).toBe(true);
    expect(keys.has("CHISABOT_APP_DIST_DIR")).toBe(false);
    expect(keys.has("CHISABOT_BOT_HANDOFF_MAX_DEPTH")).toBe(false);
  });

  test("the repository passes the check", () => {
    expect(collectRepoViolations()).toEqual([]);
  });
});
