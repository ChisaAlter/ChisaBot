import { AsyncLocalStorage } from "node:async_hooks";
import { isPlainRecord } from "../../../shared/record-guards";

export const ALLOWED_THREAD_REASONING_EFFORTS = [
  "default",
  "none",
  "low",
  "medium",
  "high",
] as const;

export type ThreadTurnReasoningEffort =
  (typeof ALLOWED_THREAD_REASONING_EFFORTS)[number];

export type ValidatedThreadTurnOverride = {
  readonly reasoningEffort: ThreadTurnReasoningEffort;
};

export class ThreadTurnOverrideError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409 | 429 = 400,
    readonly code: string = "invalid_thread_override",
  ) {
    super(message);
    this.name = "ThreadTurnOverrideError";
  }
}

const ALLOWED_THREAD_OVERRIDE_KEYS = new Set(["reasoningEffort"]);

export function isAllowedThreadReasoningEffort(
  value: unknown,
): value is ThreadTurnReasoningEffort {
  return (
    typeof value === "string" &&
    (ALLOWED_THREAD_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

/**
 * 严格白名单解析并校验 `forwardedProps.chisabotThreadOverride`。
 * 只接受思考深度枚举，拒绝任何未授权额外字段（如 baseUrl/apiKey/endpoint/model）。
 */
export function parseThreadTurnOverride(
  forwardedProps: unknown,
): ValidatedThreadTurnOverride | null {
  if (
    !isPlainRecord(forwardedProps) ||
    !Object.hasOwn(forwardedProps, "chisabotThreadOverride") ||
    forwardedProps.chisabotThreadOverride === undefined ||
    forwardedProps.chisabotThreadOverride === null
  ) {
    return null;
  }
  const raw = forwardedProps.chisabotThreadOverride;
  if (!isPlainRecord(raw)) {
    throw new ThreadTurnOverrideError(
      "单会话运行参数格式无效。",
      400,
      "invalid_thread_override",
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_THREAD_OVERRIDE_KEYS.has(key)) {
      throw new ThreadTurnOverrideError(
        "单会话运行参数包含未授权字段。",
        400,
        "invalid_thread_override",
      );
    }
  }
  let reasoningEffort: ThreadTurnReasoningEffort = "default";
  if (raw.reasoningEffort !== undefined) {
    if (!isAllowedThreadReasoningEffort(raw.reasoningEffort)) {
      throw new ThreadTurnOverrideError(
        "单会话思考深度档位无效。",
        400,
        "invalid_reasoning_effort",
      );
    }
    reasoningEffort = raw.reasoningEffort;
  }
  return Object.freeze({ reasoningEffort });
}

export function parseSafeThreadTurnOverride(
  forwardedProps: unknown,
): ValidatedThreadTurnOverride | null {
  try {
    return parseThreadTurnOverride(forwardedProps);
  } catch {
    return null;
  }
}

const turnOverrideStorage =
  new AsyncLocalStorage<ValidatedThreadTurnOverride | null>();

export function withThreadTurnOverride<T>(
  override: ValidatedThreadTurnOverride | null,
  run: () => T,
): T {
  return turnOverrideStorage.run(override, run);
}

export function currentThreadTurnOverride(): ValidatedThreadTurnOverride | null {
  return turnOverrideStorage.getStore() ?? null;
}
