import { describe, expect, test } from "bun:test";
import { OPS_CODES, opsLogLine } from "../../shared/ops-codes";

function parse(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

describe("opsLogLine", () => {
  test("serializes event code and mixed field value types", () => {
    const line = opsLogLine(OPS_CODES.HEALTH_DEGRADED, {
      failed: "database,magpie",
      count: 3,
      ok: false,
      detail: null,
    });
    expect(parse(line)).toEqual({
      type: "ops",
      code: "OPS_HEALTH_DEGRADED",
      failed: "database,magpie",
      count: 3,
      ok: false,
      detail: null,
    });
  });

  test("omits undefined fields while preserving null and booleans", () => {
    const line = opsLogLine(OPS_CODES.SEND_HANG, {
      skipped: undefined,
      empty: null,
      retryable: true,
      attempts: 0,
    });
    const body = parse(line);
    expect(body).toEqual({
      type: "ops",
      code: "SEND_HANG",
      empty: null,
      retryable: true,
      attempts: 0,
    });
    expect("skipped" in body).toBe(false);
  });

  test("redacts sensitive field names regardless of case or variant", () => {
    const line = opsLogLine(OPS_CODES.HEALTH_DB, {
      accessToken: "tok-1",
      client_secret: "sec-1",
      PASSWORD: "pw-1",
      apiKey: "key-1",
      API_KEY: "key-2",
      Authorization: "Bearer abc",
      "Set-Cookie": "session=xyz",
      emptyToken: "",
      tokenCount: 2,
    });
    expect(parse(line)).toEqual({
      type: "ops",
      code: "OPS_HEALTH_DB",
      accessToken: "[REDACTED]",
      client_secret: "[REDACTED]",
      PASSWORD: "[REDACTED]",
      apiKey: "[REDACTED]",
      API_KEY: "[REDACTED]",
      Authorization: "[REDACTED]",
      "Set-Cookie": "[REDACTED]",
      emptyToken: "",
      tokenCount: 2,
    });
  });

  test("truncates strings over 512 characters and leaves the boundary intact", () => {
    const exact = "a".repeat(512);
    const over = `${"b".repeat(512)}tail`;
    const line = opsLogLine(OPS_CODES.HEALTH_DSH, {
      exact,
      over,
    });
    const body = parse(line);
    expect(body.exact).toBe(exact);
    expect(body.over).toBe(`${"b".repeat(512)}…[truncated]`);
  });
});
