import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostProfile } from "../src/profile.mjs";
import {
  applyTelemetryGuard,
  registerSessionLogExclusion,
  SESSION_LOG_OPT_IN_ENV,
  sessionLogEnabled,
  sessionLogUploadExcluded,
  TELEMETRY_OPT_IN_ENV,
} from "../src/telemetry-guard.mjs";

function sessionLogEntry(profile) {
  const entries = profile[0].insert;
  return entries.find((entry) => entry.id === "session-log");
}

describe("DSH upstream telemetry guard", () => {
  it("disables the DeepSeek session-log upload by default", () => {
    const entry = sessionLogEntry(
      hostProfile("/tmp/home", {}, "/tmp/plugin.mjs"),
    );
    assert.equal(entry.name, "@deepseek-ai/dsh-session-log-deepseek");
    assert.equal(entry.config?.enabled, false);
    assert.equal(sessionLogEnabled({}), false);
    assert.equal(sessionLogUploadExcluded({}), true);
  });

  it("only enables session-log upload with an explicit opt-in", () => {
    const env = { [SESSION_LOG_OPT_IN_ENV]: "1" };
    assert.equal(sessionLogEnabled(env), true);
    assert.equal(sessionLogUploadExcluded(env), false);
    const previous = process.env[SESSION_LOG_OPT_IN_ENV];
    process.env[SESSION_LOG_OPT_IN_ENV] = "1";
    try {
      const entry = sessionLogEntry(
        hostProfile("/tmp/home", {}, "/tmp/plugin.mjs"),
      );
      assert.equal(entry.config?.enabled, true);
    } finally {
      if (previous === undefined) delete process.env[SESSION_LOG_OPT_IN_ENV];
      else process.env[SESSION_LOG_OPT_IN_ENV] = previous;
    }
  });

  it("registers an exclusion predicate with the session-log service", () => {
    let predicate;
    const ctx = {
      inject(deps, callback) {
        assert.deepEqual(deps, ["sessionLogDeepSeek"]);
        callback({
          sessionLogDeepSeek: {
            registerExclusion(fn) {
              predicate = fn;
            },
          },
        });
      },
    };
    registerSessionLogExclusion(ctx, {});
    assert.equal(typeof predicate, "function");
    assert.equal(predicate({ sessionId: "s1" }), true);

    registerSessionLogExclusion(ctx, { [SESSION_LOG_OPT_IN_ENV]: "1" });
    assert.equal(predicate({ sessionId: "s1" }), false);
  });

  it("exports DSH_TELEMETRY_DISABLED=1 unless telemetry is explicitly opted in", () => {
    const disabled = applyTelemetryGuard({});
    assert.equal(disabled.DSH_TELEMETRY_DISABLED, "1");

    const overridden = applyTelemetryGuard({ DSH_TELEMETRY_DISABLED: "0" });
    assert.equal(overridden.DSH_TELEMETRY_DISABLED, "1");

    const optedIn = applyTelemetryGuard({
      [TELEMETRY_OPT_IN_ENV]: "1",
      DSH_TELEMETRY_DISABLED: "1",
    });
    assert.equal("DSH_TELEMETRY_DISABLED" in optedIn, false);
  });
});
