import { posix } from "node:path";
import type {
  AppPackageValidationIssue,
  ChisaAppPackage,
  LocalizedText,
} from "../../../shared/app-packages";
import { checkPublicUrl } from "../../../shared/net/ssrf";
import { isRecordObject } from "../../../shared/record-guards";
import { sha256Hex } from "../lib/runtime-helpers";

export const RESERVED_APP_IDS: ReadonlySet<string> = new Set([
  "app-builder",
  "executor",
  "preview",
  "import",
  "export",
  "oauth",
  "callback",
  "admin",
  "system",
  "validate",
]);

export const APP_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const CONFIG_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,100}$/;
export const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

const RESERVED_ENV_PREFIXES = [
  "NODE_",
  "LD_",
  "DYLD_",
  "BUN_",
  "CHISABOT_",
  "GROKBOT_",
] as const;

const RESERVED_ENV_EXACT: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SHELL",
  "COMSPEC",
  "SYSTEMROOT",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DATABASE_URL",
  "KEY_ENCRYPTION_KEY",
  "BETTER_AUTH_SECRET",
  "OAUTH_STATE_SECRET",
]);

export const FORBIDDEN_HEADER_NAMES: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "cookie",
  "set-cookie",
]);

export const RESERVED_OAUTH_PARAMS: ReadonlySet<string> = new Set([
  "client_id",
  "redirect_uri",
  "response_type",
  "state",
  "code_challenge",
  "code_challenge_method",
]);

export const FORBIDDEN_OAUTH_SECRET_KEYS: ReadonlySet<string> = new Set([
  "clientSecret",
  "client_secret",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "apiKey",
  "api_key",
  "token",
  "secret",
  "password",
]);

const FORBIDDEN_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)node_modules(?:\/|$)/i,
  /\.(?:pem|key|p12|pfx|jks|sqlite|sqlite3|db)$/i,
];

const EMBEDDED_SECRET_PATTERNS: readonly { label: string; pattern: RegExp }[] =
  [
    {
      label: "PEM 私钥",
      pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    },
    {
      label: "OpenAI/Anthropic 密钥",
      pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/,
    },
    {
      label: "GitHub 个人令牌",
      pattern: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/,
    },
    {
      label: "AWS Access Key",
      pattern: /\bAKIA[0-9A-Z]{16}\b/,
    },
    {
      label: "Google API Key",
      pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
    },
  ];

export const MAX_CONFIG_VALUE_LENGTH = 16_384;
export const MAX_PREVIEW_CHARS = 32_000;
export const OAUTH_REFRESH_SKEW_MS = 60_000;

export class AppPackageError extends Error {
  readonly status: 400 | 403 | 404 | 409;
  readonly code: string;

  constructor(
    message: string,
    status: 400 | 403 | 404 | 409 = 400,
    code = "app_package_error",
  ) {
    super(message);
    this.name = "AppPackageError";
    this.status = status;
    this.code = code;
  }
}

export function normalizeLocalizedText(
  raw: unknown,
  maxLength: number,
  fieldPath: string,
  issues: AppPackageValidationIssue[],
  fallback?: LocalizedText,
): LocalizedText {
  if (raw === undefined && fallback) return fallback;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > maxLength || /[\0]/.test(trimmed)) {
      issues.push({
        path: fieldPath,
        code: "invalid_text",
        message: `${fieldPath} 必须为 1–${maxLength} 个字符的非空字符串。`,
        severity: "error",
      });
      return { en: "", "zh-CN": "" };
    }
    return { en: trimmed, "zh-CN": trimmed };
  }
  if (isRecordObject(raw)) {
    const enRaw =
      typeof raw.en === "string"
        ? raw.en.trim()
        : typeof raw["zh-CN"] === "string"
          ? raw["zh-CN"].trim()
          : "";
    const zhRaw =
      typeof raw["zh-CN"] === "string"
        ? raw["zh-CN"].trim()
        : typeof raw.en === "string"
          ? raw.en.trim()
          : "";
    if (
      !enRaw ||
      !zhRaw ||
      enRaw.length > maxLength ||
      zhRaw.length > maxLength ||
      /[\0]/.test(enRaw) ||
      /[\0]/.test(zhRaw)
    ) {
      issues.push({
        path: fieldPath,
        code: "invalid_localized_text",
        message: `${fieldPath} 必须提供 1–${maxLength} 字符的 en / zh-CN 文案。`,
        severity: "error",
      });
      return { en: "", "zh-CN": "" };
    }
    return { en: enRaw, "zh-CN": zhRaw };
  }
  issues.push({
    path: fieldPath,
    code: "invalid_text",
    message: `${fieldPath} 必须为字符串或 { en, "zh-CN" } 对象。`,
    severity: "error",
  });
  return { en: "", "zh-CN": "" };
}

/** 校验并规整包内相对 POSIX 路径，严禁 `..`、绝对路径、盘符、反斜杠、控制字符与敏感文件。 */
export function validateSafePackagePath(rawPath: unknown): {
  ok: boolean;
  path?: string;
  reason?: string;
} {
  if (typeof rawPath !== "string") {
    return { ok: false, reason: "文件路径必须是字符串。" };
  }
  if (rawPath.length === 0 || rawPath.length > 240) {
    return { ok: false, reason: "文件路径长度必须在 1–240 字符之间。" };
  }
  // 通过字符编码检查控制字符，避免正则控制字符 lint 告警
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, reason: "文件路径不能包含控制字符或空字节。" };
    }
  }
  if (rawPath.includes("\\")) {
    return { ok: false, reason: "文件路径必须使用 POSIX 正斜杠 '/'。" };
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    return { ok: false, reason: "禁止绝对路径或盘符路径。" };
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return {
        ok: false,
        reason: "路径中禁止包含空段、'.' 或 '..' 目录穿越。",
      };
    }
  }
  const normalized = posix.normalize(rawPath);
  if (
    normalized !== rawPath ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized === ".."
  ) {
    return { ok: false, reason: "文件路径未通过规范化安全校验。" };
  }
  for (const forbidden of FORBIDDEN_FILE_PATTERNS) {
    if (forbidden.test(normalized)) {
      return {
        ok: false,
        reason: `禁止打包敏感或依赖目录文件：${normalized}`,
      };
    }
  }
  return { ok: true, path: normalized };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (isRecordObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/** 计算确定性 `packageDigest`（SHA-256 十六进制），不受输入字段顺序影响，且不包含任何用户凭据。 */
export function computePackageDigest(
  pkg: Omit<ChisaAppPackage, "packageDigest">,
): string {
  const canonicalPayload = {
    format: pkg.format,
    id: pkg.id,
    version: pkg.version,
    name: pkg.name,
    description: pkg.description,
    publisher: pkg.publisher,
    license: pkg.license,
    ...(pkg.icon ? { icon: pkg.icon } : {}),
    runtime: pkg.runtime,
    files: [...pkg.files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({
        path: f.path,
        encoding: f.encoding,
        content: f.content,
      })),
    configSchema: [...pkg.configSchema].sort((a, b) =>
      a.key.localeCompare(b.key),
    ),
    ...(pkg.oauth ? { oauth: pkg.oauth } : {}),
    skills: [...pkg.skills].sort((a, b) => a.id.localeCompare(b.id)),
    permissions: {
      network: [...pkg.permissions.network].sort(),
      workspace: pkg.permissions.workspace,
    },
    ...(pkg.dependencies && Object.keys(pkg.dependencies).length > 0
      ? { dependencies: pkg.dependencies }
      : {}),
  };
  return sha256Hex(JSON.stringify(canonicalizeValue(canonicalPayload)));
}

export function isReservedConfigKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (RESERVED_ENV_EXACT.has(upper)) return true;
  return RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function validateHttpsPublicUrl(
  rawUrl: unknown,
  fieldPath: string,
  issues: AppPackageValidationIssue[],
): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    issues.push({
      path: fieldPath,
      code: "invalid_url",
      message: `${fieldPath} 必须为有效的 HTTPS 地址。`,
      severity: "error",
    });
    return null;
  }
  const verdict = checkPublicUrl(rawUrl.trim());
  if (!verdict.ok) {
    issues.push({
      path: fieldPath,
      code: "blocked_url",
      message: `${fieldPath} 未通过安全校验：${verdict.reason}`,
      severity: "error",
    });
    return null;
  }
  if (verdict.url.protocol !== "https:") {
    issues.push({
      path: fieldPath,
      code: "https_required",
      message: `${fieldPath} 必须使用 https:// 协议。`,
      severity: "error",
    });
    return null;
  }
  return verdict.url.toString();
}

export function checkEmbeddedSecretsInText(
  text: string,
  filePath: string,
  issues: AppPackageValidationIssue[],
): void {
  for (const rule of EMBEDDED_SECRET_PATTERNS) {
    if (rule.pattern.test(text)) {
      issues.push({
        path: `files[${filePath}]`,
        code: "embedded_secret",
        message: `文件 ${filePath} 疑似包含硬编码凭据（${rule.label}），请改为通过 configSchema 或 Host 托管 OAuth 注入。`,
        severity: "error",
      });
    }
  }
}

/** 静态结构与安全校验 `chisabot-app/v1` 单 JSON 应用包；纯函数、无任何副作用或代码执行。 */
