import { describe, expect, test } from "bun:test";
import { scanSecretsInText } from "../src/sharing/package";

// 假凭据在运行时拼接，避免静态字面量命中仓库 leak 扫描。
const fake = (...parts: string[]) => parts.join("");

describe("sharing package secret findings", () => {
  test("detects each secret rule and never echoes the full secret in the excerpt", () => {
    const samples: Array<{ rule: string; text: string; secret: string }> = [
      {
        rule: "secret-pem-private-key",
        text: fake("-----BEGIN ", "PRIVATE KEY-----"),
        secret: "PRIVATE KEY",
      },
      {
        rule: "secret-anthropic-key",
        text: fake("sk-ant-api03-", "abcdefghijklmnopqrstuvwxyz"),
        secret: fake("sk-ant-api03-", "abcdefghijklmnopqrstuvwxyz"),
      },
      {
        rule: "secret-openai-key",
        text: fake("sk-proj-", "abcdefghijklmnopqrstuvwxyz"),
        secret: fake("sk-proj-", "abcdefghijklmnopqrstuvwxyz"),
      },
      {
        rule: "secret-github-token",
        text: fake("ghp_", "abcdefghijklmnopqrstuvwxyz"),
        secret: fake("ghp_", "abcdefghijklmnopqrstuvwxyz"),
      },
      {
        rule: "secret-aws-access-key",
        text: fake("AKIA", "ABCDEFGHIJKLMNOP"),
        secret: fake("AKIA", "ABCDEFGHIJKLMNOP"),
      },
      {
        rule: "secret-google-api-key",
        text: fake("AIza", "SyA1234567890abcdefghijklmnopqrstuv"),
        secret: fake("AIza", "SyA1234567890abcdefghijklmnopqrstuv"),
      },
      {
        rule: "secret-jwt-token",
        text: fake(
          "eyJhbGciOiJIUzI1NiJ9.",
          "eyJzdWIiOiIxMjM0NTY3ODkwIn0.",
          "abcdefghijklmnop",
        ),
        secret: fake(
          "eyJhbGciOiJIUzI1NiJ9.",
          "eyJzdWIiOiIxMjM0NTY3ODkwIn0.",
          "abcdefghijklmnop",
        ),
      },
      {
        rule: "secret-platform-token",
        text: fake("xoxb-", "1234567890-abcdefghijkl"),
        secret: fake("xoxb-", "1234567890-abcdefghijkl"),
      },
      {
        rule: "secret-auth-bearer",
        text: fake("Bearer ", "abcdefghijklmnopqrstuvwxyz"),
        secret: fake("abcdefghijklmnopqrstuvwxyz"),
      },
      {
        rule: "secret-credential-assignment",
        text: fake("api_key=", "abcdefghijklmnop"),
        secret: fake("abcdefghijklmnop"),
      },
      {
        rule: "secret-database-url",
        text: fake("postgres://user:", "password123@host/db"),
        secret: fake("password123"),
      },
    ];

    for (const sample of samples) {
      const findings = scanSecretsInText(sample.text, "测试");
      const finding = findings.find((item) => item.rule === sample.rule);
      expect(finding, `${sample.rule} should be detected`).toBeDefined();
      expect(finding?.excerpt).toBeDefined();
      expect(finding?.excerpt?.includes(sample.secret)).toBe(false);
      expect(finding?.excerpt?.length).toBeLessThanOrEqual(7);
      expect(finding?.message.includes(sample.secret)).toBe(false);
    }
  });

  test("keeps the partial excerpt shape for long matches", () => {
    const longSecret = fake("sk-proj-", "abcdefghijklmnopqrstuvwxyz");
    const longFinding = scanSecretsInText(longSecret).find(
      (item) => item.rule === "secret-openai-key",
    );
    expect(longFinding?.excerpt).toBe(
      `${longSecret.slice(0, 4)}…${longSecret.slice(-2)}`,
    );
  });

  test("ignores placeholder assignments and clean text", () => {
    expect(scanSecretsInText("api_key=placeholder")).toEqual([]);
    expect(scanSecretsInText("api_key=<your-key>")).toEqual([]);
    expect(scanSecretsInText("plain text with no secrets")).toEqual([]);
  });
});
