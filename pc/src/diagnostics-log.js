"use strict";
/**
 * PC 桌面端环形诊断日志（上限 500 条）与敏感凭据自动脱敏导出器。
 *
 * - 覆盖推送（push）、网络（network）、连接（connection）、桌面桥接（bridge）、本地代理（agent）与系统（system）事件；
 * - 深度脱敏所有 token / cookie / Authorization / X-Device-Token / secret / password / JWT / URL 令牌参数；
 * - 支持原子写入 JSON 排障包（`${dest}.${pid}.${uuid}.tmp` + fsync + rename）。
 *
 * 本文件是 PC 主进程唯一的脱敏实现；PC 与 server 不是同一运行时，不能直接共享
 * server/src/lib/redact.ts，所有凭据形状集中在 REDACTION_RULES。
 */
const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MAX_DIAGNOSTIC_ENTRIES = 500;
const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_RE =
  /(authorization|proxy-authorization|cookie|set-cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|session[-_]?id|credential|private[-_]?key)/i;

/** PEM / OpenSSH / PGP 私钥块整段脱敏（BEGIN … END 配对；未闭合的块打码到结尾）。 */
const PEM_SENSITIVE_LABEL =
  /^(?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?$/i;

function redactPemBlocks(value) {
  const BEGIN = /-{2,}BEGIN ([A-Z ]+)-{2,}/g;
  let out = "";
  let last = 0;
  BEGIN.lastIndex = 0;
  for (let m = BEGIN.exec(value); m; m = BEGIN.exec(value)) {
    const label = String(m[1] || "").trim();
    if (!PEM_SENSITIVE_LABEL.test(label)) continue;
    const endRe = new RegExp(
      `-{2,}END ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-{2,}`,
    );
    const rest = value.slice(BEGIN.lastIndex);
    const end = endRe.exec(rest);
    const blockEnd = end
      ? BEGIN.lastIndex + end.index + end[0].length
      : value.length;
    out += `${value.slice(last, m.index)}${REDACTED}`;
    last = blockEnd;
    BEGIN.lastIndex = blockEnd;
  }
  return last === 0 ? value : out + value.slice(last);
}

/**
 * 文本脱敏规则表：所有凭据形状集中在这里，按顺序应用。
 * 新增一种密钥形态只改这一处，`redactDiagnosticString` 与 `redactDiagnosticValue` 共用。
 */
const REDACTION_RULES = [
  // JSON 引号键值对（如 "cookie":"a=1; sid=SECRET" / "x-api-key":"..."）
  [
    /("(?:authorization|proxy-authorization|cookie|set-cookie|x-device-token|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|session[-_]?id|credential|private[-_]?key)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
    (_m, prefix, _val, suffix) => `${prefix}${REDACTED}${suffix}`,
  ],
  // Authorization / Cookie / Set-Cookie / X-Device-Token / X-Api-Key 等行级 HTTP 头（脱敏至行尾，防多段 Cookie 泄漏）
  [
    /(^|[\r\n\s])(authorization|proxy-authorization|x-device-token|x-api-key|cookie|set-cookie)\s*[:=]\s*([^\r\n]+)/gi,
    (_m, lead, header) => `${lead}${header}: ${REDACTED}`,
  ],
  // URL 内嵌基本认证凭据（https://user:pass@host）
  [
    /(\bhttps?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    (_m, proto) => `${proto}${REDACTED}@`,
  ],
  // Bearer / Basic / Token 前缀凭据
  [
    /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/-]{6,}=*/gi,
    (_m, scheme) => `${scheme} ${REDACTED}`,
  ],
  // ChisaBot 设备令牌 / 常见云服务 API key / GitHub token / AWS & Google 密钥前缀
  [
    /\b(?:cbd|sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp|github_pat)_[A-Za-z0-9_-]{8,}\b/g,
    REDACTED,
  ],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [
    /\b(?:AIza[0-9A-Za-z_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    REDACTED,
  ],
  // 三段式 JWT
  [
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    REDACTED,
  ],
  // URL 查询参数及 #fragment 中的敏感字段
  [
    /([?&#](?:token|access_token|refresh_token|id_token|api_key|apikey|secret|cookie|auth|code|sig)=)([^&#\s]+)/gi,
    (_m, prefix) => `${prefix}${REDACTED}`,
  ],
];

function applyRedactionRules(text) {
  let out = text;
  for (const [pattern, replacement] of REDACTION_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** 对任意纯文本中的常见凭据、请求头、JSON 敏感字段、Cookie、URL 凭据、PEM 私钥块与 JWT 做原地脱敏。 */
function redactDiagnosticString(input) {
  let text = String(input ?? "");
  if (!text) return text;
  text = redactPemBlocks(text);
  text = applyRedactionRules(text);
  return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
}

/** 深度递归脱敏任意诊断详情对象（防止循环引用与敏感键泄漏）。 */
function redactDiagnosticValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactDiagnosticString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth > 6) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    return value
      .slice(0, 64)
      .map((item) => redactDiagnosticValue(item, depth + 1, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 64)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactDiagnosticValue(v, depth + 1, seen);
      }
    }
    return out;
  }
  return redactDiagnosticString(String(value));
}

function createDiagnosticsRingBuffer(options = {}) {
  const maxEntries = Math.max(
    1,
    Math.min(5000, Number(options.maxEntries) || MAX_DIAGNOSTIC_ENTRIES),
  );
  const now = options.now || Date.now;
  const buffer = [];
  let seq = 0;

  function record({
    category = "system",
    level = "info",
    event = "event",
    message = "",
    detail,
  } = {}) {
    const entry = {
      id: ++seq,
      at: new Date(now()).toISOString(),
      category: String(category || "system").slice(0, 32),
      level: ["debug", "info", "warn", "error"].includes(level)
        ? level
        : "info",
      event: redactDiagnosticString(String(event || "event")).slice(0, 120),
      ...(message ? { message: redactDiagnosticString(String(message)) } : {}),
      ...(detail !== undefined
        ? { detail: redactDiagnosticValue(detail) }
        : {}),
    };
    buffer.push(entry);
    while (buffer.length > maxEntries) buffer.shift();
    return entry;
  }

  function entries() {
    return buffer.map((item) => ({ ...item }));
  }

  function clear() {
    buffer.length = 0;
  }

  function buildExportPayload(meta = {}) {
    const list = entries();
    const byCategory = {};
    for (const item of list) {
      byCategory[item.category] = (byCategory[item.category] || 0) + 1;
    }
    return {
      schemaVersion: 1,
      source: "chisabot-pc",
      exportedAt: new Date(now()).toISOString(),
      redacted: true,
      maxEntries,
      count: list.length,
      byCategory,
      runtime: {
        platform: process.platform,
        arch: process.arch,
        release: os.release(),
        nodeVersion: process.version,
        ...(meta ? redactDiagnosticValue(meta) : {}),
      },
      entries: list,
    };
  }

  async function exportToFile(destPath, meta = {}) {
    const resolved = path.resolve(String(destPath || ""));
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    const tmp = `${resolved}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const payload = buildExportPayload(meta);
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    let handle = null;
    let committed = false;
    try {
      handle = await fsp.open(tmp, "wx", 0o600);
      await handle.writeFile(json, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await fsp.rename(tmp, resolved);
      committed = true;
      return { ok: true, path: resolved, count: payload.count };
    } finally {
      if (handle) await handle.close().catch(() => {});
      if (!committed) await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  return {
    maxEntries,
    get size() {
      return buffer.length;
    },
    record,
    entries,
    clear,
    buildExportPayload,
    exportToFile,
  };
}

module.exports = {
  MAX_DIAGNOSTIC_ENTRIES,
  REDACTED,
  redactDiagnosticString,
  redactDiagnosticValue,
  createDiagnosticsRingBuffer,
};
