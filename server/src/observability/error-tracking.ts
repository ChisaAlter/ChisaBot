import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import { redactPublicText } from "../public-error";
export type ErrorTrackingContext = {
  requestId?: string;
  method?: string;
  path?: string;
  status?: number;
};

export function captureError(
  error: unknown,
  context: ErrorTrackingContext = {},
): void {
  const message = redactPublicText(reasonWithoutStatement(error)).slice(0, 500);
  const payload = {
    type: "http-error",
    at: new Date().toISOString(),
    requestId: context.requestId ?? null,
    method: context.method ?? null,
    path: context.path ?? null,
    status: context.status ?? 500,
    name: error instanceof Error ? error.name : "Error",
    message,
  };
  logger.error(JSON.stringify(payload));
  const webhook = process.env.CHISABOT_ERROR_WEBHOOK_URL?.trim();
  if (!webhook) return;
  try {
    const url = new URL(webhook);
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  } catch {
    // Invalid webhook URL must never break request handling.
  }
}
