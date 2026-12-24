import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import nodemailer from "nodemailer";

import { logger } from "../lib/logger";
export type AlertStatus = "firing" | "reminder" | "resolved";

export type AlertMessage = {
  id: string;
  status: AlertStatus;
  title: string;
  message: string;
  incidentId: string;
  checks: string[];
  startedAt: string;
  changedAt: string;
  recoveredAt: string | null;
};

export type AlertChannelResult = {
  channel: string;
  ok: boolean;
  error?: string;
};

export type AlertChannels = {
  configured: boolean;
  dispatch: (alert: AlertMessage) => Promise<AlertChannelResult[]>;
};

type AlertState = {
  version: 1;
  sent: Record<string, string[]>;
};

type MailInput = {
  host: string;
  port: number;
  user?: string;
  pass?: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  messageId: string;
};

type SendMail = (input: MailInput) => Promise<void>;

async function defaultSendMail(input: MailInput): Promise<void> {
  const transport = nodemailer.createTransport({
    host: input.host,
    port: input.port,
    secure: input.port === 465,
    ...(input.user
      ? { auth: { user: input.user, pass: input.pass ?? "" } }
      : {}),
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 10_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    await transport.sendMail({
      from: input.from,
      to: input.to.join(", "),
      subject: input.subject,
      text: input.text,
      messageId: input.messageId,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  } finally {
    transport.close();
  }
}

function parseRecipients(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function parsePort(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : 587;
}

function defaultStatePath(env: Record<string, string | undefined>): string {
  const metricsPath = env.CHISABOT_OPS_METRICS_PATH?.trim();
  if (metricsPath) return join(dirname(metricsPath), "alert-state.json");
  return "/workspace/.chisabot-ops/alert-state.json";
}

async function loadState(path: string): Promise<AlertState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as AlertState;
    if (parsed?.version === 1 && parsed.sent && typeof parsed.sent === "object")
      return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { version: 1, sent: {} };
}

async function saveState(path: string, state: AlertState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.new.${process.pid}`;
  await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(temp, path);
}

/**
 * Host incident alert fan-out: generic JSON webhook, Slack incoming webhook and SMTP email.
 * Delivery state is persisted so a restart does not resend an already delivered alert.
 */
export function createAlertChannels(options: {
  env: Record<string, string | undefined>;
  statePath?: string;
  fetchImpl?: typeof fetch;
  sendMail?: SendMail;
  log?: (line: string) => void;
}): AlertChannels {
  const env = options.env;
  const webhookUrl = env.CHISABOT_ALERT_WEBHOOK_URL?.trim() || "";
  const slackUrl = env.CHISABOT_ALERT_SLACK_WEBHOOK_URL?.trim() || "";
  const emailTo = parseRecipients(env.CHISABOT_ALERT_EMAIL_TO);
  const emailFrom = env.CHISABOT_ALERT_EMAIL_FROM?.trim() || "";
  const smtpHost = env.CHISABOT_ALERT_SMTP_HOST?.trim() || "";
  const smtpPort = parsePort(env.CHISABOT_ALERT_SMTP_PORT);
  const smtpUser = env.CHISABOT_ALERT_SMTP_USER?.trim() || undefined;
  const smtpPass = env.CHISABOT_ALERT_SMTP_PASS;
  const emailConfigured = Boolean(
    emailTo.length && emailFrom && smtpHost,
  );
  const statePath = options.statePath ?? defaultStatePath(env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sendMail = options.sendMail ?? defaultSendMail;
  const log = options.log ?? ((line: string) => logger.warn(line));

  const channels: Array<{
    name: string;
    send: (alert: AlertMessage) => Promise<void>;
  }> = [];
  if (webhookUrl) {
    channels.push({
      name: "webhook",
      send: async (alert) => {
        const response = await fetchImpl(webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": alert.id,
          },
          body: JSON.stringify({
            source: "chisabot",
            type: "host-incident",
            ...alert,
          }),
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok)
          throw new Error(`webhook returned HTTP ${response.status}`);
      },
    });
  }
  if (slackUrl) {
    channels.push({
      name: "slack",
      send: async (alert) => {
        const response = await fetchImpl(slackUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: `*${alert.title}*\n${alert.message}`,
          }),
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok)
          throw new Error(`slack webhook returned HTTP ${response.status}`);
      },
    });
  }
  if (emailConfigured) {
    channels.push({
      name: "email",
      send: async (alert) => {
        await sendMail({
          host: smtpHost,
          port: smtpPort,
          ...(smtpUser ? { user: smtpUser } : {}),
          ...(smtpPass ? { pass: smtpPass } : {}),
          from: emailFrom,
          to: emailTo,
          subject: `[ChisaBot] ${alert.title}`,
          text: alert.message,
          messageId: `<${Buffer.from(alert.id).toString("base64url")}@chisabot.local>`,
        });
      },
    });
  }

  return {
    configured: channels.length > 0,
    async dispatch(alert) {
      if (!channels.length) return [];
      let state: AlertState;
      try {
        state = await loadState(statePath);
      } catch (error) {
        log(
          JSON.stringify({
            type: "alert-channel",
            channel: "state",
            id: alert.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        state = { version: 1, sent: {} };
      }
      for (const [id, at] of Object.entries(state.sent)) {
        if (!Array.isArray(at)) delete state.sent[id];
      }
      const already = new Set(state.sent[alert.id] ?? []);
      const results: AlertChannelResult[] = [];
      let changed = false;
      for (const channel of channels) {
        if (already.has(channel.name)) {
          results.push({ channel: channel.name, ok: true });
          continue;
        }
        try {
          await channel.send(alert);
          already.add(channel.name);
          results.push({ channel: channel.name, ok: true });
          changed = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          results.push({ channel: channel.name, ok: false, error: message });
          log(
            JSON.stringify({
              type: "alert-channel",
              channel: channel.name,
              id: alert.id,
              ok: false,
              error: message,
            }),
          );
        }
      }
      if (changed) {
        state.sent[alert.id] = [...already];
        const keys = Object.keys(state.sent);
        if (keys.length > 500) {
          for (const key of keys.slice(0, keys.length - 500))
            delete state.sent[key];
        }
        try {
          await saveState(statePath, state);
        } catch (error) {
          log(
            JSON.stringify({
              type: "alert-channel",
              channel: "state",
              id: alert.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
      return results;
    },
  };
}
