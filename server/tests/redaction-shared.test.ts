import { describe, expect, test } from "bun:test";
import {
  isSensitiveConfigName,
  looksLikeSecret,
  MASK,
  redactUrl as redactActivityUrl,
  redactDetail,
  redactText,
  redactUserinfo,
} from "../src/computer/activity-redact";
import * as sharedRedact from "../src/lib/redact";
import { redactUrl as redactLinkUrl } from "../src/link-preview/service";
import {
  looksLikePlaintextSecret,
  redactSecretValues,
} from "../src/live-panels/sources";
import { redactSecretText } from "../src/workflows/format";

// 假凭据在运行时拼接，避免静态字面量命中仓库 leak 扫描。
const fakeSk = `sk-${"abc123def456"}${"ghi789jkl"}`;
const fakeCbp = `cbp_${"1234567890"}${"abcdef"}`;
const fakeCbd = `cbd_${"abcdef1234"}${"567890"}`;
const fakeBearer = `Bearer ${"abcdef1234567890"}XYZ`;

describe("shared redaction behavior contracts", () => {
  test("activity profile keeps •••• placeholder and its existing rules", () => {
    expect(redactText(fakeSk)).toBe(MASK);
    expect(redactText(fakeBearer)).toBe(`Bearer ${MASK}`);
    expect(redactText("https://bob:pa55word@host.io/p")).toBe(
      `https://${MASK}:${MASK}@host.io/p`,
    );
    expect(
      redactText("https://api.example.com/v1?access_token=tok123456&x=1"),
    ).toBe(`https://api.example.com/v1?access_token=${MASK}&x=1`);
    expect(redactText("OPENAI_API_KEY=secret_value_123")).toBe(
      `OPENAI_API_KEY=${MASK}`,
    );
    expect(redactText('API_KEY="secret_value_123"')).toBe(`API_KEY=${MASK}`);
    expect(redactText("plain text with no secrets")).toBe(
      "plain text with no secrets",
    );
    expect(
      redactActivityUrl(
        "https://user:pass@example.com/a?token=abc#access_token=xyz",
      ),
    ).toBe(
      `https://${MASK}:${MASK}@example.com/a?token=${MASK}#access_token=${MASK}`,
    );
    expect(redactUserinfo("https://bob:pa55word@host.io/p")).toBe(
      `https://${MASK}:${MASK}@host.io/p`,
    );
    expect(isSensitiveConfigName("OPENAI_API_KEY")).toBe(true);
    expect(isSensitiveConfigName("CACHE_KEY_PREFIX")).toBe(false);
    expect(isSensitiveConfigName("SSHPASS")).toBe(true);
    expect(isSensitiveConfigName("IMA_OPENAPI_BASE_URL")).toBe(false);
    expect(isSensitiveConfigName("TOKENIZER")).toBe(false);
    expect(redactDetail({ a: fakeSk, b: [fakeBearer] })).toEqual({
      a: MASK,
      b: [`Bearer ${MASK}`],
    });
    expect(looksLikeSecret("abcdef1234567890XYZ")).toBe(true);
  });

  test("workflow profile keeps <REDACTED> placeholder and its existing rules", () => {
    expect(redactSecretText(fakeSk)).toBe("<REDACTED>");
    expect(redactSecretText(fakeCbp)).toBe("<REDACTED>");
    expect(redactSecretText(fakeCbd)).toBe("<REDACTED>");
    expect(redactSecretText(fakeBearer)).toBe("Bearer <REDACTED>");
    expect(redactSecretText("https://user:pass@api.example.com/v1")).toBe(
      "https://<REDACTED>@api.example.com/v1",
    );
    expect(redactSecretText("OPENAI_API_KEY=secret_value_123")).toBe(
      "OPENAI_API_KEY=<REDACTED>",
    );
    expect(redactSecretText('API_KEY="secret_value_123"')).toBe(
      'API_KEY="<REDACTED>"',
    );
    expect(redactSecretText("TOKEN=supersecret")).toBe("TOKEN=<REDACTED>");
    expect(
      redactSecretText("https://api.example.com/v1?access_token=tok123456&x=1"),
    ).toBe("https://api.example.com/v1?access_token=<REDACTED>");
    expect(redactSecretText("plain text with no secrets")).toBe(
      "plain text with no secrets",
    );
    const once = redactSecretText(
      `${fakeSk} ${fakeCbp} ${fakeBearer} https://bob:pa55word@host.io/p OPENAI_API_KEY=secret_value_123`,
    );
    expect(redactSecretText(once)).toBe(once);
  });

  test("live-panel profile keeps •••• placeholder and its existing thresholds", () => {
    expect(looksLikePlaintextSecret(fakeSk)).toBe(true);
    expect(looksLikePlaintextSecret("Bearer {{secret:token}}")).toBe(false);
    expect(looksLikePlaintextSecret("plain text")).toBe(false);
    expect(looksLikePlaintextSecret("z".repeat(40))).toBe(false);
    expect(looksLikePlaintextSecret("a1".repeat(16))).toBe(true);
    expect(
      looksLikePlaintextSecret("a1".repeat(16), { genericTokens: false }),
    ).toBe(false);
    expect(redactSecretValues(fakeSk)).toBe(MASK);
    expect(redactSecretValues(`prefix ${fakeSk} suffix`)).toBe(
      `prefix ${MASK} suffix`,
    );
    expect(redactSecretValues("a".repeat(40))).toBe(MASK);
    expect(redactSecretValues("short")).toBe("short");
  });

  test("link-preview log URL keeps origin + pathname only", () => {
    expect(redactLinkUrl("https://example.com/path?q=1")).toBe(
      "https://example.com/path?…",
    );
    expect(redactLinkUrl("https://example.com/path")).toBe(
      "https://example.com/path",
    );
    expect(
      redactLinkUrl(
        "https://user:pass@example.com/a?token=abc#access_token=xyz",
      ),
    ).toBe("https://example.com/a?…");
    expect(redactLinkUrl("not a url")).toBe("(invalid url)");
  });

  test("all call sites resolve to the single shared implementation", () => {
    expect(redactText).toBe(sharedRedact.redactText);
    expect(redactActivityUrl).toBe(sharedRedact.redactUrl);
    expect(redactUserinfo).toBe(sharedRedact.redactUserinfo);
    expect(redactDetail).toBe(sharedRedact.redactDetail);
    expect(redactSecretText).toBe(sharedRedact.redactSecretText);
    expect(looksLikePlaintextSecret).toBe(
      sharedRedact.looksLikePlaintextSecret,
    );
    expect(redactSecretValues).toBe(sharedRedact.redactSecretValues);
    expect(redactLinkUrl).toBe(sharedRedact.redactUrlForLog);
  });

  test("placeholders are parameterized without changing defaults", () => {
    expect(redactSecretText(fakeSk, "[X]")).toBe("[X]");
    expect(redactSecretValues(fakeSk, "[X]")).toBe("[X]");
  });
});
