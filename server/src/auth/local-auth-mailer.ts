import nodemailer from "nodemailer";
import type { LocalAuthConfig } from "../config";

import { logger } from "../lib/logger";
export type PendingAuthLinkKind = "reset" | "verify";

type PendingLink = { url: string; expiresAt: number };

/**
 * Links generated while no SMTP server is configured.
 *
 * They are kept in memory for an administrator to retrieve through the admin API, so a deployment
 * without mail can still complete a password reset or verify an address. With SMTP configured the
 * link is mailed and never retained here.
 */
const pendingLinks = new Map<string, PendingLink>();

function pendingKey(kind: PendingAuthLinkKind, email: string): string {
  return `${kind}:${email.trim().toLowerCase()}`;
}

export function takePendingAuthLink(
  kind: PendingAuthLinkKind,
  email: string,
  now = Date.now(),
): string | null {
  const key = pendingKey(kind, email);
  const entry = pendingLinks.get(key);
  if (!entry) return null;
  pendingLinks.delete(key);
  return entry.expiresAt > now ? entry.url : null;
}

export function clearPendingAuthLinks(): void {
  pendingLinks.clear();
}

function rememberPendingLink(
  kind: PendingAuthLinkKind,
  email: string,
  url: string,
  expiresAt: number,
): void {
  pendingLinks.set(pendingKey(kind, email), { url, expiresAt });
  if (pendingLinks.size > 500) {
    const oldest = pendingLinks.keys().next().value;
    if (oldest !== undefined) pendingLinks.delete(oldest);
  }
}

export type LocalAuthMailer = {
  smtpConfigured: boolean;
  sendPasswordReset: (input: {
    email: string;
    name?: string | null;
    token: string;
    expiresInSeconds: number;
  }) => Promise<boolean>;
  sendVerification: (input: {
    email: string;
    name?: string | null;
    token: string;
    expiresInSeconds: number;
  }) => Promise<boolean>;
};

export function createLocalAuthMailer(
  localAuth: LocalAuthConfig,
  appUrl: string,
): LocalAuthMailer {
  const smtp = localAuth.smtp;
  const transport = smtp
    ? nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        ...(smtp.user && smtp.pass
          ? { auth: { user: smtp.user, pass: smtp.pass } }
          : {}),
      })
    : null;
  const base = appUrl.replace(/\/+$/, "");

  async function deliver(
    to: string,
    subject: string,
    text: string,
    html: string,
  ): Promise<boolean> {
    if (!transport || !smtp) return false;
    await transport.sendMail({
      from: smtp.from,
      to,
      subject,
      text,
      html,
    });
    return true;
  }

  return {
    smtpConfigured: Boolean(smtp),
    async sendPasswordReset({ email, name, token, expiresInSeconds }) {
      const url = `${base}/reset-password?token=${encodeURIComponent(token)}`;
      const sent = await deliver(
        email,
        "重置你的 ChisaBot 密码",
        `你好${name ? ` ${name}` : ""}，\n\n请在 ${Math.round(expiresInSeconds / 60)} 分钟内打开下面的链接重置密码：\n${url}\n\n如果不是你本人操作，请忽略这封邮件。`,
        `<p>你好${name ? ` ${name}` : ""}，</p><p>请在 ${Math.round(expiresInSeconds / 60)} 分钟内打开下面的链接重置密码：</p><p><a href="${url}">${url}</a></p><p>如果不是你本人操作，请忽略这封邮件。</p>`,
      );
      if (!sent) {
        rememberPendingLink(
          "reset",
          email,
          url,
          Date.now() + expiresInSeconds * 1000,
        );
        logger.warn(
          JSON.stringify({
            type: "local-auth-mail-unconfigured",
            kind: "reset",
            note: "Set CHISABOT_SMTP_HOST/CHISABOT_SMTP_FROM to mail links, or generate one from the admin API.",
          }),
        );
      }
      return sent;
    },
    async sendVerification({ email, name, token, expiresInSeconds }) {
      const url = `${base}/verify-email?token=${encodeURIComponent(token)}`;
      const sent = await deliver(
        email,
        "验证你的 ChisaBot 邮箱",
        `你好${name ? ` ${name}` : ""}，\n\n请在 ${Math.round(expiresInSeconds / 60)} 分钟内打开下面的链接验证邮箱：\n${url}\n\n如果不是你本人操作，请忽略这封邮件。`,
        `<p>你好${name ? ` ${name}` : ""}，</p><p>请在 ${Math.round(expiresInSeconds / 60)} 分钟内打开下面的链接验证邮箱：</p><p><a href="${url}">${url}</a></p><p>如果不是你本人操作，请忽略这封邮件。</p>`,
      );
      if (!sent) {
        rememberPendingLink(
          "verify",
          email,
          url,
          Date.now() + expiresInSeconds * 1000,
        );
        logger.warn(
          JSON.stringify({
            type: "local-auth-mail-unconfigured",
            kind: "verify",
            note: "Set CHISABOT_SMTP_HOST/CHISABOT_SMTP_FROM to mail links, or generate one from the admin API.",
          }),
        );
      }
      return sent;
    },
  };
}
