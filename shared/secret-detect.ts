/**
 * 明文密钥形状检测（纯函数，浏览器与服务器共用，无任何 I/O 与运行时依赖）。
 * 与 server/src/lib/redact.ts 中的 looksLikePlaintextSecret 同一规则；后端线将其改为 re-export 本模块。
 */

const SECRET_PLACEHOLDER =
  /\{\{\s*secret:([a-z0-9][a-z0-9_-]{0,38}[a-z0-9])\s*\}\}/g;

/** 一个看起来是明文密钥的值：长 token、sk- 开头、Bearer 后面的长串等。 */
export function looksLikePlaintextSecret(
  value: string,
  options: { genericTokens?: boolean } = {},
): boolean {
  const text = value.replace(SECRET_PLACEHOLDER, " ").trim();
  if (!text) return false;
  if (/(?:^|[^A-Za-z0-9])(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/.test(text))
    return true;
  if (
    /(?:gh[pousr]_|github_pat_|xox[baprs]-|glpat-|npm_|pypi-)[A-Za-z0-9_-]{8,}/.test(
      text,
    )
  )
    return true;
  if (/\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/.test(text)) return true;
  if (/\bAIza[0-9A-Za-z_-]{20,}\b/.test(text)) return true;
  if (/\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*/i.test(text)) return true;
  if (options.genericTokens === false) return false;
  for (const token of text.match(/[A-Za-z0-9_\-+/=.]{32,}/g) ?? []) {
    if (/[A-Za-z]/.test(token) && /\d/.test(token)) return true;
    if (/^[0-9a-f]{40,}$/i.test(token)) return true;
  }
  return false;
}
