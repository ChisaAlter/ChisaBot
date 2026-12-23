import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";

const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_ENTRIES = 200;
const TTL_MS = 10 * 60_000;

/**
 * 沙箱文档自己的 CSP：即使被直接打开在顶层标签页，`sandbox allow-scripts` 也会把它放进不透明来源，
 * 读不到本站 Cookie / 存储；脚本与样式只允许内联，网络、表单、base 全部关闭。
 */
export const SANDBOX_DOCUMENT_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: https:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

type Entry = {
  html: string;
  tokenHash: Buffer;
  expiresAt: number;
};

function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * HTML 微应用卡片 / 产物预览的独立文档端点。
 *
 * 以前用 srcdoc iframe：srcdoc 会继承父页面的 CSP，强制 CSP 后卡片里的内联脚本会被拦截。
 * 这里把文档存成短时效、带随机能力令牌的同源 URL，由响应自己的 CSP 约束，父页面 CSP 不再作用于它。
 */
export function createSandboxRenderRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();
  const entries = new Map<string, Entry>();

  function prune(now = Date.now()): void {
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(id);
    }
    while (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  app.post("/", requireUser, async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      html?: unknown;
    } | null;
    const html = typeof body?.html === "string" ? body.html : "";
    if (!html) {
      return context.json({ error: "缺少要渲染的 HTML 文档。" }, 400);
    }
    if (Buffer.byteLength(html, "utf8") > MAX_DOCUMENT_BYTES) {
      return context.json({ error: "HTML 文档过大。" }, 413);
    }
    prune();
    const id = randomBytes(16).toString("hex");
    const token = randomBytes(24).toString("base64url");
    entries.set(id, {
      html,
      tokenHash: tokenHash(token),
      expiresAt: Date.now() + TTL_MS,
    });
    return context.json({
      url: `/api/sandbox/render/${id}?token=${encodeURIComponent(token)}`,
    });
  });

  app.get("/:id", (context) => {
    const entry = entries.get(context.req.param("id"));
    const token = context.req.query("token") ?? "";
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) entries.delete(context.req.param("id"));
      return context.json({ error: "文档不存在或已过期。" }, 404);
    }
    const given = tokenHash(token);
    if (
      given.length !== entry.tokenHash.length ||
      !timingSafeEqual(given, entry.tokenHash)
    ) {
      return context.json({ error: "文档不存在或已过期。" }, 404);
    }
    return new Response(entry.html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": SANDBOX_DOCUMENT_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    });
  });

  return app;
}
