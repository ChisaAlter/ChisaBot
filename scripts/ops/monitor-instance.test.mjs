import assert from "node:assert/strict";
import test from "node:test";
import { countLine, evaluateHealth } from "./monitor-instance.mjs";

test("only classified counts survive the input boundary", () => {
  const counts = {};
  for (const line of [
    '192.0.2.1 "POST /api/threads/private/truncate?data=private HTTP/2.0" 500 21',
    '192.0.2.1 "GET /auth/secret HTTP/1.1" 502 3',
    '192.0.2.1 "GET /assets/a.js HTTP/1.1" 200 128',
  ])
    countLine(counts, "gateway", line);
  countLine(
    counts,
    "app",
    '{"type":"channel-summary-gave-up","channelId":"private","reason":"Thread not found"}',
  );
  countLine(
    counts,
    "app",
    '{"type":"thread-truncate-failed","mode":"edit","code":"42P01"}',
  );
  countLine(
    counts,
    "app",
    '{"type":"thread-truncate-failed","mode":"private","code":"sensitive"}',
  );
  assert.deepEqual(counts, {
    "truncate.500": 1,
    "auth.502": 1,
    "summary.missing": 1,
    "history.edit.42P01": 1,
  });
});

test("a newly completed batch neither erases nor extends prior offsite coverage", () => {
  const now = 1730000000;
  const backup = {
    ok: true,
    details: {
      local: "ready",
      offsite: "ready",
      completedAt: new Date(now * 1000).toISOString(),
    },
  };
  const first = evaluateHealth({ backup }, null, now);
  assert.equal(first.status.offsite, true);
  backup.details.offsite = "missing";
  const next = evaluateHealth({ backup }, first.copiedAt, now + 86400);
  assert.equal(next.latestCopied, false);
  assert.equal(next.status.offsite, true);
  assert.equal(
    evaluateHealth({ backup }, next.copiedAt, now + 31 * 3600).status.offsite,
    false,
  );
  assert.equal(evaluateHealth({}, null, now).status.app, false);
});

test("unconfigured optional observations are neutral instead of failing", () => {
  const now = 1730000000;
  const result = evaluateHealth(
    {
      app: { ok: true },
      dsh: { ok: true },
      assistant: { ok: null, state: "not_selected" },
      backup: {
        ok: true,
        details: {
          local: "ready",
          offsite: "ready",
          completedAt: new Date(now * 1000).toISOString(),
        },
      },
      certificate: { ok: null, state: "unconfigured" },
      disk: { ok: true },
    },
    null,
    now,
  );
  assert.equal(result.status.assistant, null);
  assert.equal(result.status.certificate, null);
  assert.equal(Object.values(result.status).includes(false), false);
});

test("DSH disabled and no bound owner keep assistant neutral", () => {
  const now = 1730000000;
  const backup = {
    ok: true,
    details: {
      local: "ready",
      offsite: "ready",
      completedAt: new Date(now * 1000).toISOString(),
    },
  };
  const disabled = evaluateHealth(
    {
      app: { ok: true },
      dsh: { ok: true, state: "not_selected" },
      assistant: { ok: null, state: "not_selected" },
      backup,
      certificate: { ok: null, state: "unconfigured" },
      disk: { ok: true },
    },
    null,
    now,
  );
  assert.equal(disabled.status.dsh, true);
  assert.equal(disabled.status.assistant, null);
  assert.equal(disabled.status.certificate, null);

  const unbound = evaluateHealth(
    {
      app: { ok: true },
      dsh: { ok: true, state: "ready" },
      assistant: { ok: null, state: "not_bound", owners: 0 },
      backup,
      certificate: { ok: null, state: "unconfigured" },
      disk: { ok: true },
    },
    null,
    now,
  );
  assert.equal(unbound.status.assistant, null);
  assert.equal(Object.values(unbound.status).includes(false), false);
});
