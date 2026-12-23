import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecret, scanRepo } from "./scan.mjs";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "chisabot-scan-"));
  for (const [name, content] of Object.entries(files)) {
    const abs = join(root, name);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const ROOT_FILES = {
  LICENSE: "MIT\n",
  "README.md": "# ChisaBot\n",
  "AGENTS.md": "# AGENTS\n",
  ".gitignore": "node_modules\n",
  "SECURITY.md": "# Security\n",
  "package.json": JSON.stringify({
    name: "chisabot",
    version: "0.1.0",
    description: "test",
    license: "MIT",
    repository: { type: "git", url: "https://example.com/repo.git" },
  }),
};

describe("repository leak/hygiene scan", () => {
  test("flags real-looking secrets but redacts the printed value", () => {
    const root = fixture({
      ...ROOT_FILES,
      "src/config.ts": `const key = "sk-proj-${"a".repeat(32)}";\n`,
    });
    try {
      const result = scanRepo({ root, files: ["src/config.ts"] });
      expect(result.mustFix).toHaveLength(1);
      expect(result.mustFix[0]?.rule).toBe("secret-openai");
      expect(result.mustFix[0]?.message).toContain("sk-pro…");
      expect(result.mustFix[0]?.message).not.toContain("a".repeat(32));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("allows placeholders and test fixtures", () => {
    const root = fixture({
      ...ROOT_FILES,
      "src/example.ts": `// example\nconst key = "sk-proj-${"a".repeat(32)}";\n`,
      "server/tests/fake.test.ts": `const key = "sk-proj-${"b".repeat(32)}";\n`,
    });
    try {
      const result = scanRepo({
        root,
        files: ["src/example.ts", "server/tests/fake.test.ts"],
      });
      expect(result.mustFix).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("flags personal paths and emails, but not generic service users or placeholders", () => {
    const root = fixture({
      ...ROOT_FILES,
      "src/paths.ts": [
        'const a = "/home/alice/project";',
        'const b = "/home/apiuser/app";',
        'const c = "C:/Users/tester/work";',
        'const d = "alice@gmail.com";',
        'const e = "you@qq.com";',
      ].join("\n"),
    });
    try {
      const result = scanRepo({ root, files: ["src/paths.ts"] });
      const rules = result.mustFix.map((item) => item.rule);
      expect(rules).toContain("personal-path");
      expect(rules).toContain("personal-email");
      expect(result.mustFix).toHaveLength(2);
      expect(result.mustFix.map((item) => item.message).join("\n")).not.toContain(
        "alice",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("flags forbidden tracked files and missing root files", () => {
    const root = fixture({
      ...ROOT_FILES,
      ".env": "SECRET=1\n",
      "certs/server.pem": "-----BEGIN CERTIFICATE-----\n",
    });
    try {
      const result = scanRepo({
        root,
        files: [".env", "certs/server.pem"],
        checkRootFiles: true,
      });
      expect(
        result.mustFix.filter((item) => item.rule === "forbidden-file"),
      ).toHaveLength(2);
      expect(
        result.mustFix.filter((item) => item.rule === "root-file"),
      ).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports public IPs as can stay and applies local extra patterns redacted", () => {
    const root = fixture({
      ...ROOT_FILES,
      "src/net.ts": [
        'const publicIp = "93.184.216.34";',
        'const privateIp = "192.168.1.10";',
        'const host = "secret-host.internal";',
      ].join("\n"),
    });
    try {
      const result = scanRepo({
        root,
        files: ["src/net.ts"],
        extraPatterns: [
          { pattern: /secret-host\.internal/i, source: "secret-host" },
        ],
      });
      expect(result.canStay.map((item) => item.rule)).toEqual(["public-ip"]);
      expect(result.mustFix).toHaveLength(1);
      expect(result.mustFix[0]?.rule).toBe("scan-extra");
      expect(result.mustFix[0]?.message).toContain("<redacted>");
      expect(result.mustFix[0]?.message).not.toContain("secret-host.internal");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("redactSecret never returns the full value", () => {
    expect(redactSecret("sk-proj-1234567890")).toBe("sk-pro… (18 chars)");
    expect(redactSecret("abc")).toBe("<redacted> (3 chars)");
  });
});
