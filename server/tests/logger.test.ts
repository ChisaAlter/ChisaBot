import { afterEach, describe, expect, test } from "bun:test";
import { logger } from "../src/lib/logger";
import { runWithRequestContext } from "../src/observability/request-context";

type Captured = {
  level: string;
  line: string;
  parsed: Record<string, unknown>;
};

function captureLogs(fn: () => void): Captured[] {
  const captured: Captured[] = [];
  const original = {
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const record = (level: string) => (line: unknown) => {
    const text = String(line);
    captured.push({ level, line: text, parsed: JSON.parse(text) });
  };
  console.info = record("info");
  console.warn = record("warn");
  console.error = record("error");
  console.debug = record("debug");
  try {
    fn();
  } finally {
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
    console.debug = original.debug;
  }
  return captured;
}

const originalLevel = process.env.CHISABOT_LOG_LEVEL;
afterEach(() => {
  if (originalLevel === undefined) delete process.env.CHISABOT_LOG_LEVEL;
  else process.env.CHISABOT_LOG_LEVEL = originalLevel;
});

describe("server logger", () => {
  test("writes one structured JSON line per call with level, timestamp, message and fields", () => {
    const logs = captureLogs(() => {
      logger.warn("worker delivery failed", { workerId: "w1", attempt: 2 });
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("warn");
    expect(logs[0]?.parsed).toMatchObject({
      level: "warn",
      msg: "worker delivery failed",
      workerId: "w1",
      attempt: 2,
    });
    expect(typeof logs[0]?.parsed.ts).toBe("string");
    expect(Number.isNaN(Date.parse(String(logs[0]?.parsed.ts)))).toBe(false);
  });

  test("keeps fields from pre-serialized JSON log lines", () => {
    const logs = captureLogs(() => {
      logger.info(JSON.stringify({ type: "schedule-sweep", fired: 3 }));
    });
    expect(logs[0]?.parsed).toMatchObject({
      level: "info",
      type: "schedule-sweep",
      fired: 3,
    });
  });

  test("redacts credentials, internal addresses and SQL in messages and fields", () => {
    const logs = captureLogs(() => {
      logger.error("connect failed", {
        url: "https://user:secret@example.com/path?token=abc123",
        host: "10.0.0.5:5432",
        query: "SELECT * FROM users WHERE password = 'hunter2'",
        error: new Error("dial tcp 192.168.1.9:6379 failed"),
      });
    });
    const line = logs[0]?.line ?? "";
    expect(line).not.toContain("secret");
    expect(line).not.toContain("abc123");
    expect(line).not.toContain("10.0.0.5");
    expect(line).not.toContain("192.168.1.9");
    expect(line).not.toContain("hunter2");
    expect(line).not.toContain("SELECT * FROM users");
    expect(logs[0]?.parsed.error).toMatchObject({ name: "Error" });
  });

  test("attaches the requestId from the active request context", () => {
    const logs = captureLogs(() => {
      runWithRequestContext(
        { requestId: "req-12345678", method: "GET", path: "/api/x", route: "" },
        () => logger.info("inside request"),
      );
    });
    expect(logs[0]?.parsed.requestId).toBe("req-12345678");
  });

  test("honors CHISABOT_LOG_LEVEL", () => {
    process.env.CHISABOT_LOG_LEVEL = "warn";
    const logs = captureLogs(() => {
      logger.debug("hidden debug");
      logger.info("hidden info");
      logger.warn("shown warn");
      logger.error("shown error");
    });
    expect(logs.map((entry) => entry.parsed.msg)).toEqual([
      "shown warn",
      "shown error",
    ]);
  });
});
