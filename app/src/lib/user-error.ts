import { ClientError } from "@/lib/client";
import { t } from "@/lib/i18n";

export type UserFacingError = {
  summary: string;
  detail?: string;
  code?: string;
  status?: number;
};

export type PresentErrorOptions = {
  fallback?: string;
};

const TIMEOUT_PATTERN =
  /\b(aborted|abort(?:error)?|timeout(?:error)?|timed?\s*out|etimedout|deadline\s+exceeded)\b/i;

const NETWORK_PATTERN =
  /\b(failed to fetch|network\s*error|load failed|fetch failed|econnrefused|econnreset|enotfound|eai_again|ehostunreach|enetunreach|socket hang up|err_network|err_internet_disconnected)\b/i;

const TECHNICAL_PATTERN =
  /(?:\n\s*at\s+|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|PostgresError|DrizzleError|ZodError|SQLITE_[A-Z_]+|EACCES|ENOENT|EPERM|EISDIR|EMFILE|EADDRINUSE|ERR_[A-Z0-9_]+|HTTP\s+[45]\d\d|status\s+code\s+[45]\d\d|COMPOSIO_API_KEY|mcp-last-good|node-stdio|fail-closed)\b|relation\s+"[^"]+"|column\s+"[^"]+"|^\s*[{[][\s\S]*[}\]]\s*$)/i;

const LEADING_PREFIX_PATTERN =
  /^(?:(?:Error|ClientError|TypeError|SyntaxError)\s*:\s*|(?:HTTP\s*)?[45]\d\d(?:\s+[A-Za-z][A-Za-z\s-]{0,30})?\s*[:：-]\s*|\[[A-Z0-9_.-]{2,40}\]\s*)+/i;

const TRAILING_CODE_PATTERN =
  /\s*(?:\([A-Z][A-Z0-9_.-]{2,40}\)|\[[A-Z][A-Z0-9_.-]{2,40}\])$/;

const CJK_PATTERN = /[\u3400-\u9fff]/;

function extractRawInfo(error: unknown): {
  rawMessage: string;
  name?: string;
  status?: number;
  code?: string;
} {
  if (error instanceof ClientError) {
    return {
      rawMessage: error.message.trim(),
      name: error.name,
      status: error.status,
      code: error.code,
    };
  }
  if (error instanceof Error) {
    const withStatus = error as Error & { status?: unknown; code?: unknown };
    return {
      rawMessage: error.message.trim(),
      name: error.name,
      status:
        typeof withStatus.status === "number" ? withStatus.status : undefined,
      code: typeof withStatus.code === "string" ? withStatus.code : undefined,
    };
  }
  if (typeof error === "string") {
    return { rawMessage: error.trim() };
  }
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const rawMessage =
      typeof record.message === "string"
        ? record.message.trim()
        : typeof record.error === "string"
          ? record.error.trim()
          : "";
    const status =
      typeof record.status === "number" ? record.status : undefined;
    const code = typeof record.code === "string" ? record.code : undefined;
    if (rawMessage || status !== undefined || code) {
      return { rawMessage, status, code };
    }
    try {
      const serialized = JSON.stringify(error);
      return { rawMessage: serialized === "{}" ? "" : serialized };
    } catch {
      return { rawMessage: "" };
    }
  }
  if (
    typeof error === "number" ||
    typeof error === "boolean" ||
    typeof error === "bigint"
  ) {
    return { rawMessage: String(error) };
  }
  return { rawMessage: "" };
}

function stripRawDecoration(raw: string): string {
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? "";
  return firstLine
    .replace(LEADING_PREFIX_PATTERN, "")
    .replace(TRAILING_CODE_PATTERN, "")
    .trim();
}

const MACHINE_CODE_TOKEN_PATTERN =
  /^(?:[a-z][a-z0-9_]{2,64}|[A-Za-z][A-Za-z0-9]*Error)$/;

function knownCodeSummary(code: string | undefined): string | undefined {
  switch (code) {
    case "run_still_active":
      return t("errors.runStillActive");
    case "workspace_conflict":
      return t("errors.workspaceConflict");
    case "restore_window_expired":
      return t("errors.restoreWindowExpired");
    case "APPROVAL_ALREADY_DECIDED":
      return t("errors.approvalAlreadyDecided");
    case "QUESTION_ALREADY_ANSWERED":
      return t("errors.questionAlreadyAnswered");
    case "ApprovalRefusedError":
      return t("errors.approvalRefused");
    default:
      return undefined;
  }
}

function isClearUserMessage(cleaned: string, raw: string): boolean {
  if (!cleaned || cleaned.length > 160) return false;
  if (!CJK_PATTERN.test(cleaned)) return false;
  if (TECHNICAL_PATTERN.test(cleaned)) return false;
  if (TIMEOUT_PATTERN.test(cleaned) || NETWORK_PATTERN.test(cleaned)) {
    return false;
  }
  // If raw had a stack trace, still allow a clean Chinese first line (stack goes to detail).
  void raw;
  return true;
}

function buildDetail(input: {
  summary: string;
  rawMessage: string;
  status?: number;
  code?: string;
}): string | undefined {
  const tags: string[] = [];
  if (input.status !== undefined) {
    tags.push(`HTTP ${input.status}`);
  }
  if (input.code) {
    tags.push(input.code);
  }
  const hasDifferentRaw =
    Boolean(input.rawMessage) && input.rawMessage !== input.summary;
  if (tags.length === 0 && !hasDifferentRaw) {
    return undefined;
  }
  const prefix = tags.length > 0 ? `[${tags.join(" · ")}]` : "";
  if (prefix && hasDifferentRaw) {
    return `${prefix} ${input.rawMessage}`;
  }
  return prefix || input.rawMessage || undefined;
}

/**
 * 将任意前端异常、HTTP `ClientError` 或网络超时整理为面向用户的平实中文摘要，
 * 同时把 HTTP 状态码、内部错误码和原始异常信息收入可选的 `detail` 字段供折叠查看。
 */
export function presentUserError(
  error: unknown,
  options: PresentErrorOptions = {},
): UserFacingError {
  const fallback = options.fallback?.trim() || t("errors.fallback");
  const { rawMessage, name, status, code } = extractRawInfo(error);
  const cleaned = stripRawDecoration(rawMessage);

  const finalize = (summary: string): UserFacingError => {
    const detail = buildDetail({ summary, rawMessage, status, code });
    return {
      summary,
      ...(detail ? { detail } : {}),
      ...(code ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  };

  const mappedByCode =
    knownCodeSummary(code) ??
    (MACHINE_CODE_TOKEN_PATTERN.test(cleaned)
      ? knownCodeSummary(cleaned)
      : undefined);
  if (mappedByCode) return finalize(mappedByCode);

  if (status !== undefined) {
    if (status === 401) {
      return finalize(t("errors.http401"));
    }
    if (status === 403) {
      return finalize(t("errors.http403"));
    }
    if (status === 404) {
      if (cleaned.includes("服务端版本") && isClearUserMessage(cleaned, rawMessage)) {
        return finalize(cleaned);
      }
      return finalize(t("errors.http404"));
    }
    if (status === 429) {
      return finalize(t("errors.http429"));
    }
    if (status >= 500) {
      return finalize(t("errors.http5xx"));
    }
    if (status >= 400) {
      if (isClearUserMessage(cleaned, rawMessage)) {
        return finalize(cleaned);
      }
      return finalize(options.fallback?.trim() || t("errors.http4xx"));
    }
  }

  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    TIMEOUT_PATTERN.test(rawMessage)
  ) {
    return finalize(t("errors.timeout"));
  }

  if (NETWORK_PATTERN.test(rawMessage)) {
    return finalize(t("errors.network"));
  }

  if (isClearUserMessage(cleaned, rawMessage)) {
    return finalize(cleaned);
  }

  return finalize(fallback);
}

/** 返回面向用户的平实中文错误摘要，适用于 toast、行内提示和错误横幅。 */
export function formatUserError(error: unknown, fallback?: string): string {
  return presentUserError(error, fallback ? { fallback } : undefined).summary;
}
