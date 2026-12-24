import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "../src/db/client";
import { createAlertChannels } from "../src/delivery/alert-channels";
import { createHostNotifications } from "../src/delivery/host-notifications";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function tempDir() {
  const root = await mkdtemp(join(tmpdir(), "cb-host-alerts-"));
  roots.push(root);
  return root;
}

function fakeDatabase(connected: boolean) {
  return {
    $client: {
      unsafe: async () => (connected ? [{ owner_user_id: "owner-1" }] : []),
    },
  } as unknown as Database;
}

describe("alert channels", () => {
  test("fans out to generic webhook, Slack and email with persisted dedupe", async () => {
    const root = await tempDir();
    const statePath = join(root, "alert-state.json");
    const requests: Array<{ url: string; body: unknown }> = [];
    const mails: Array<{ to: string[]; subject: string }> = [];
    const channels = createAlertChannels({
      env: {
        CHISABOT_ALERT_WEBHOOK_URL: "https://hooks.example.test/generic",
        CHISABOT_ALERT_SLACK_WEBHOOK_URL: "https://hooks.slack.test/services/1",
        CHISABOT_ALERT_EMAIL_TO: "ops@example.test, oncall@example.test",
        CHISABOT_ALERT_EMAIL_FROM: "chisabot@example.test",
        CHISABOT_ALERT_SMTP_HOST: "smtp.example.test",
        CHISABOT_ALERT_SMTP_PORT: "465",
        CHISABOT_ALERT_SMTP_USER: "mailer",
        CHISABOT_ALERT_SMTP_PASS: "secret",
      },
      statePath,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
      sendMail: async (input) => {
        mails.push({ to: input.to, subject: input.subject });
      },
    });
    expect(channels.configured).toBe(true);
    const alert = {
      id: "host:incident-1:failed:1",
      status: "firing" as const,
      title: "ChisaBot 服务需要处理",
      message: "核心服务异常",
      incidentId: "incident-1",
      checks: ["app"],
      startedAt: "2026-12-24T00:00:00.000Z",
      changedAt: "2026-12-24T00:00:00.000Z",
      recoveredAt: null,
    };
    const first = await channels.dispatch(alert);
    expect(first.every((result) => result.ok)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body).toMatchObject({
      source: "chisabot",
      type: "host-incident",
      id: alert.id,
      status: "firing",
    });
    expect(requests[1]?.body).toEqual({
      text: `*${alert.title}*\n${alert.message}`,
    });
    expect(mails).toEqual([
      { to: ["ops@example.test", "oncall@example.test"], subject: `[ChisaBot] ${alert.title}` },
    ]);

    const second = await channels.dispatch(alert);
    expect(second.every((result) => result.ok)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(mails).toHaveLength(1);
  });

  test("retries only the failed channel on the next sweep", async () => {
    const root = await tempDir();
    const statePath = join(root, "alert-state.json");
    let slackCalls = 0;
    let webhookCalls = 0;
    const channels = createAlertChannels({
      env: {
        CHISABOT_ALERT_WEBHOOK_URL: "https://hooks.example.test/generic",
        CHISABOT_ALERT_SLACK_WEBHOOK_URL: "https://hooks.slack.test/services/1",
      },
      statePath,
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes("slack")) {
          slackCalls += 1;
          return new Response("fail", { status: 500 });
        }
        webhookCalls += 1;
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    const alert = {
      id: "host:incident-2:failed:1",
      status: "firing" as const,
      title: "t",
      message: "m",
      incidentId: "incident-2",
      checks: ["app"],
      startedAt: "2026-12-24T00:00:00.000Z",
      changedAt: "2026-12-24T00:00:00.000Z",
      recoveredAt: null,
    };
    const first = await channels.dispatch(alert);
    expect(first).toEqual([
      { channel: "webhook", ok: true },
      { channel: "slack", ok: false, error: "slack webhook returned HTTP 500" },
    ]);
    expect(webhookCalls).toBe(1);
    expect(slackCalls).toBe(1);
    const second = await channels.dispatch(alert);
    expect(second).toEqual([
      { channel: "webhook", ok: true },
      { channel: "slack", ok: false, error: "slack webhook returned HTTP 500" },
    ]);
    expect(webhookCalls).toBe(1);
    expect(slackCalls).toBe(2);
  });
});

describe("host notification sweep", () => {
  async function observationFile(root: string, incident: unknown) {
    await mkdir(join(root, "state"), { recursive: true });
    await writeFile(
      join(root, "state", "host-monitor.json"),
      JSON.stringify({ owner: "owner-1", incident }),
    );
  }

  test("alerts channels even without a personal webhook connection", async () => {
    const root = await tempDir();
    await observationFile(root, {
      id: "incident-1",
      startedAt: "2026-12-24T00:00:00.000Z",
      changedAt: "2026-12-24T00:00:00.000Z",
      revision: 1,
      failures: ["app"],
      recoveredAt: null,
    });
    const delivered: string[] = [];
    const alerts: string[] = [];
    const sweep = createHostNotifications({
      updaterDir: root,
      database: fakeDatabase(false),
      deliver: async (notice) => {
        delivered.push(notice.id);
      },
      alerts: {
        configured: true,
        dispatch: async (alert) => {
          alerts.push(`${alert.status}:${alert.id}`);
          return [];
        },
      },
      now: () => Date.parse("2026-12-24T00:00:00.000Z"),
    });
    await sweep();
    expect(delivered).toEqual([]);
    expect(alerts).toEqual(["firing:host:incident-1:failed:1"]);
  });

  test("delivers firing, repeat reminder and recovery to personal and channels", async () => {
    const root = await tempDir();
    const started = Date.parse("2026-12-24T00:00:00.000Z");
    await observationFile(root, {
      id: "incident-2",
      startedAt: new Date(started).toISOString(),
      changedAt: new Date(started).toISOString(),
      revision: 1,
      failures: ["app", "disk"],
      recoveredAt: null,
    });
    const delivered = new Set<string>();
    const alerts = new Set<string>();
    let current = started;
    const sweep = createHostNotifications({
      updaterDir: root,
      database: fakeDatabase(true),
      deliver: async (notice) => {
        delivered.add(notice.id);
      },
      alerts: {
        configured: true,
        dispatch: async (alert) => {
          alerts.add(`${alert.status}:${alert.id}`);
          return [];
        },
      },
      repeatMinutes: 60,
      now: () => current,
    });
    await sweep();
    expect([...delivered]).toEqual(["host:incident-2:failed:1"]);
    expect([...alerts]).toEqual(["firing:host:incident-2:failed:1"]);

    current = started + 30 * 60_000;
    await sweep();
    expect(alerts.size).toBe(1);

    current = started + 61 * 60_000;
    await sweep();
    expect([...delivered]).toContain("host:incident-2:reminder:1");
    expect([...alerts]).toContain("reminder:host:incident-2:reminder:1");

    await observationFile(root, {
      id: "incident-2",
      startedAt: new Date(started).toISOString(),
      changedAt: new Date(started).toISOString(),
      revision: 1,
      failures: ["app", "disk"],
      recoveredAt: new Date(current).toISOString(),
    });
    await sweep();
    expect([...delivered]).toContain("host:incident-2:recovered");
    expect([...alerts]).toContain("resolved:host:incident-2:recovered");
  });

  test("repeat reminders can be disabled", async () => {
    const root = await tempDir();
    const started = Date.parse("2026-12-24T00:00:00.000Z");
    await observationFile(root, {
      id: "incident-3",
      startedAt: new Date(started).toISOString(),
      changedAt: new Date(started).toISOString(),
      revision: 1,
      failures: ["app"],
      recoveredAt: null,
    });
    const delivered: string[] = [];
    const sweep = createHostNotifications({
      updaterDir: root,
      database: fakeDatabase(true),
      deliver: async (notice) => {
        delivered.push(notice.id);
      },
      repeatMinutes: 0,
      now: () => started + 5 * 3600_000,
    });
    await sweep();
    expect(delivered).toEqual(["host:incident-3:failed:1"]);
  });
});
