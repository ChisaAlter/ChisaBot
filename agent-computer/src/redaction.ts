/**
 * 日志与诊断里的 URL / 文本脱敏（容器 stdout 与排障导出共用的最后一条防线）。
 *
 * 这台计算机的浏览器装着真实登录：一个带 `?token=`、`?code=`、`user:pass@` 的 URL 写进容器日志，
 * 谁拿到日志谁就拿走了会话的一部分。页面地址本身是排障需要的（哪个站、哪条路径崩了），所以
 * 打码只动凭据与敏感 query/fragment，不动 origin 与路径——与 DS-Bot #4527 同一思路，独立实现。
 *
 * 这个模块不碰浏览器，纯函数，测试不需要 Chromium。它是 agent-computer 运行时唯一的脱敏实现；
 * 与 server/src/lib/redact.ts 跨运行时不能直接共享，规则集中在本文件的 TEXT_REDACTION_RULES。
 */

/** 敏感 query / fragment 参数名（小写子串匹配，与 server 端 activity-redact 同一口径）。 */
const SENSITIVE_PARAM =
  /(token|key|code|secret|password|passwd|pwd|auth|sig|signature|session|credential|ticket|otp|nonce)/i;

export const REDACTED = "<redacted>";
const MAX_URL_CHARS = 256;

/**
 * URL 脱敏：userinfo 整段隐藏、敏感 query 参数值隐藏、fragment 里的敏感参数隐藏。
 * 非 http(s)（about:、chrome-error:、data:…）只保留 scheme 之后无凭据形态；
 * 解析不了的串只走文本级脱敏（{@link redactDiagnosticText} 的调用方职责），这里原样截断返回。
 */
export function redactUrlForLog(rawUrl: string): string {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed.length > MAX_URL_CHARS
      ? `${trimmed.slice(0, MAX_URL_CHARS - 1)}…`
      : trimmed;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (parsed.username || parsed.password) {
      parsed.username = REDACTED;
      parsed.password = "";
    }
    for (const name of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(name)) parsed.searchParams.set(name, REDACTED);
    }
    if (parsed.hash) {
      parsed.hash = parsed.hash.replace(
        /((?:access_|id_|refresh_)?(?:token|code|key|secret|auth|sig|session)[^=&]*=)[^&]*/gi,
        `$1${REDACTED}`,
      );
    }
    let out = parsed.toString();
    // URL 编码器会把 <> 编成 %3C%3E，展示时还原成占位符本体。
    out = out.replaceAll(encodeURIComponent(REDACTED), REDACTED);
    if (out.length > MAX_URL_CHARS) {
      out = `${out.slice(0, MAX_URL_CHARS - 1)}…`;
    }
    return out;
  }
  if (parsed.protocol === "about:" || parsed.protocol === "chrome-error:") {
    const out = parsed.href.split(/[?#]/)[0] ?? parsed.href;
    return out.length > MAX_URL_CHARS
      ? `${out.slice(0, MAX_URL_CHARS - 1)}…`
      : out;
  }
  // data:、blob:、file:、ws(s): 等：scheme 之外一概不落日志（data: 可携带整份文档）。
  return `${parsed.protocol}${REDACTED}`;
}

/**
 * 文本脱敏规则表：所有凭据形状集中在这里，按顺序应用。
 * 新增一种密钥形态只改这一处；URL 整段仍交给 {@link redactUrlForLog}。
 */
type TextRedactionReplacement =
  | string
  | ((substring: string, ...args: string[]) => string);

const TEXT_REDACTION_RULES: ReadonlyArray<
  readonly [RegExp, TextRedactionReplacement]
> = [
  // userinfo（带 scheme）：https://user:pass@host → https://<redacted>@host
  [
    /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    (_m, proto) => `${proto}${REDACTED}@`,
  ],
  // http(s) URL 整段：解析成功后按 redactUrlForLog 重写。
  [/https?:\/\/[^\s"'<>\])}]+/gi, (url) => redactUrlForLog(url)],
  // Bearer / Basic / Token 前缀凭据。
  [
    /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/-]{6,}=*/g,
    (_m, scheme) => `${scheme} ${REDACTED}`,
  ],
  // token=/api_key=/access_token= 等裸片段（非 URL 上下文，如 JSON 报错文本）。
  [
    /((?:access_|id_|refresh_)?(?:token|api[-_]?key|secret|code|sig|session)[=:])([A-Za-z0-9._~+/-]{6,})/gi,
    (_m, prefix) => `${prefix}${REDACTED}`,
  ],
  // 常见密钥形状（ChisaBot 设备令牌 / OpenAI / GitHub / AWS / Google / JWT）。
  [
    /\b(?:cbd|sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp|github_pat)_[A-Za-z0-9_-]{8,}\b/g,
    REDACTED,
  ],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [
    /\b(?:AIza[0-9A-Za-z_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    REDACTED,
  ],
  [
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    REDACTED,
  ],
];

function applyTextRedactionRules(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TEXT_REDACTION_RULES) {
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement);
  }
  return out;
}

/**
 * 任意诊断文本脱敏：能解析出的 http(s) URL 过 {@link redactUrlForLog}；
 * bearer/basic 凭据、userinfo、token= 片段与常见密钥形状原地打码。
 * 用于错误消息与异常文本——它们会引用上游 URL、请求头与令牌，原样写日志就是泄漏。
 */
export function redactDiagnosticText(input: unknown): string {
  const text = String(input ?? "");
  if (!text) return "";
  const redacted = applyTextRedactionRules(text);
  return redacted.length > 2000 ? `${redacted.slice(0, 1999)}…` : redacted;
}
