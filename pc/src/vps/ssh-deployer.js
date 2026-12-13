"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  formatHostKeySha256,
  hostKeysEqual,
  normalizeHostKeySha256,
  parseHostKeyAlgorithm,
} = require("./ssh-tunnel");

const DEFAULT_REPO_URL = "https://github.com/ChisaAlter/ChisaBot.git";
const DEFAULT_BRANCH = "main";
const DEFAULT_DIR = "/opt/chisabot";
const DEFAULT_HTTPS_PORT = 8443;
const DEFAULT_TLS_MODE = "letsencrypt";
const DEFAULT_CERT_DIR = "/etc/letsencrypt";
const DEFAULT_TIMEOUT_MS = 15_000;

const STEP_LINE_RE =
  /^::CHISA_STEP::([a-z0-9_-]+)::(start|ok|warn|error)::(.*)$/;
const RESULT_LINE_RE = /^::CHISA_RESULT::(.+)$/;
const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@=-]+$/;

function defaultCreateClient() {
  const { Client } = require("ssh2");
  return new Client();
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function shellQuote(value) {
  const str = String(value);
  if (str.length === 0) return "''";
  if (SAFE_SHELL_TOKEN_RE.test(str)) return str;
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

function safeCloseClient(client) {
  if (!client) return;
  try {
    if (typeof client.end === "function") client.end();
  } catch {
    // ignore
  }
  try {
    if (typeof client.destroy === "function") client.destroy();
  } catch {
    // ignore
  }
}

/**
 * Parses a structured `::CHISA_STEP::<stage>::<start|ok|warn|error>::<message>` line.
 */
function parseStepLine(line) {
  if (typeof line !== "string") return null;
  const cleaned = line.replace(/\r/g, "").trim();
  const match = STEP_LINE_RE.exec(cleaned);
  if (!match) return null;
  return {
    step: match[1],
    status: match[2],
    message: match[3].trim(),
  };
}

/**
 * Parses a structured `::CHISA_RESULT::<json>` line into a plain object.
 */
function parseResultLine(line) {
  if (typeof line !== "string") return null;
  const cleaned = line.replace(/\r/g, "").trim();
  const match = RESULT_LINE_RE.exec(cleaned);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Replaces every non-empty secret string (length >= 4) and `CHISA_SECRET_*`
 * assignment with `[REDACTED]`.
 */
function redactDeployLog(line, secrets) {
  let out = typeof line === "string" ? line : String(line ?? "");
  out = out.replace(
    /(CHISA_SECRET_(?:ADMIN_PASSWORD|MODEL_API_KEY)=)([^\s'"]+)/g,
    "$1[REDACTED]",
  );
  if (!secrets) return out;

  const unique = [];
  const seen = new Set();
  for (const item of secrets) {
    if (typeof item !== "string" || item.length < 4) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    unique.push(item);
  }
  unique.sort((a, b) => b.length - a.length);
  for (const sec of unique) {
    if (out.includes(sec)) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  return out;
}

function assertCleanToken(value, label) {
  if (typeof value !== "string" || !value.trim() || hasControlChars(value)) {
    throw new Error(`${label}格式无效`);
  }
  return value.trim();
}

function validateBranch(branch) {
  const val = assertCleanToken(branch || DEFAULT_BRANCH, "Git 分支");
  if (!/^[A-Za-z0-9_./-]+$/.test(val) || val.startsWith("-")) {
    throw new Error(`Git 分支名格式无效：${val}`);
  }
  return val;
}

function validateDir(dir, label) {
  const val = assertCleanToken(dir, label);
  if (
    !val.startsWith("/") ||
    val.includes("..") ||
    !/^[A-Za-z0-9_./-]+$/.test(val)
  ) {
    throw new Error(`${label}必须是合法的绝对路径：${val}`);
  }
  return val;
}

function validateDomain(domain) {
  const val = assertCleanToken(domain, "域名").toLowerCase();
  if (
    val.length > 253 ||
    !/^[a-z0-9.-]+$/.test(val) ||
    !val.includes(".") ||
    val.startsWith(".") ||
    val.endsWith(".") ||
    val.startsWith("-") ||
    val.endsWith("-") ||
    val.includes("..")
  ) {
    throw new Error(`域名格式无效（需为完整 FQDN，不含协议与端口）：${val}`);
  }
  return val;
}

function validatePort(port, fallback, label) {
  const raw =
    port === undefined || port === null || port === ""
      ? fallback
      : Number(port);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new Error(`${label}必须是 1-65535 的整数`);
  }
  return raw;
}

function buildBootstrapArgs(plan = {}, { nonInteractive = false } = {}) {
  const mode = plan.mode || "ssh-tunnel";
  if (mode !== "ssh-tunnel" && mode !== "domain") {
    throw new Error(`不支持的部署模式：${mode}`);
  }

  const args = [`--mode=${mode}`];

  if (plan.dir) {
    args.push(`--dir=${shellQuote(validateDir(plan.dir, "安装目录"))}`);
  }
  if (plan.repo && plan.repo !== DEFAULT_REPO_URL) {
    const repo = assertCleanToken(plan.repo, "仓库地址");
    if (/\s/.test(repo)) throw new Error("仓库地址不能包含空白字符");
    args.push(`--repo=${shellQuote(repo)}`);
  }
  if (plan.branch && plan.branch !== DEFAULT_BRANCH) {
    args.push(`--branch=${shellQuote(validateBranch(plan.branch))}`);
  }

  if (mode === "domain") {
    const domain = validateDomain(plan.domain);
    args.push(`--domain=${shellQuote(domain)}`);

    const httpsPort = validatePort(
      plan.httpsPort,
      DEFAULT_HTTPS_PORT,
      "HTTPS 端口",
    );
    args.push(`--https-port=${httpsPort}`);

    const tls = plan.tls || DEFAULT_TLS_MODE;
    if (tls !== "letsencrypt" && tls !== "existing") {
      throw new Error(`不支持的 TLS 模式：${tls}`);
    }
    args.push(`--tls=${tls}`);

    if (plan.certDir && plan.certDir !== DEFAULT_CERT_DIR) {
      args.push(
        `--cert-dir=${shellQuote(validateDir(plan.certDir, "证书目录"))}`,
      );
    } else if (tls === "existing" && plan.certDir) {
      args.push(
        `--cert-dir=${shellQuote(validateDir(plan.certDir, "证书目录"))}`,
      );
    }

    if (plan.certName) {
      const certName = assertCleanToken(plan.certName, "证书目录名");
      if (!/^[A-Za-z0-9_.-]+$/.test(certName) || certName.includes("..")) {
        throw new Error(`证书目录名格式无效：${certName}`);
      }
      args.push(`--cert-name=${shellQuote(certName)}`);
    }

    if (plan.adminUser) {
      const adminUser = assertCleanToken(plan.adminUser, "管理员账号");
      if (adminUser.length > 64 || /\s|["'\\]/.test(adminUser)) {
        throw new Error("管理员账号包含非法字符或超出长度限制");
      }
      args.push(`--admin-user=${shellQuote(adminUser)}`);
    }
  }

  if (plan.provider) {
    if (plan.provider !== "openai" && plan.provider !== "anthropic") {
      throw new Error(`不支持的模型协议：${plan.provider}`);
    }
    args.push(`--provider=${plan.provider}`);
  }

  if (plan.baseUrl) {
    const baseUrl = assertCleanToken(plan.baseUrl, "模型接口地址");
    if (
      /\s/.test(baseUrl) ||
      (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://"))
    ) {
      throw new Error("模型接口地址必须是合法的 HTTP(S) URL");
    }
    args.push(`--base-url=${shellQuote(baseUrl)}`);
  }

  if (plan.model) {
    const model = assertCleanToken(plan.model, "模型名称");
    if (model.length > 200 || /\s/.test(model)) {
      throw new Error("模型名称不能包含空白或超过 200 字符");
    }
    args.push(`--model=${shellQuote(model)}`);
  }

  if (nonInteractive) {
    args.push("--non-interactive");
  }

  return args;
}

/**
 * Builds a copy-pasteable, completely secret-free shell bootstrap command for
 * manual execution in the user's own terminal.
 */
function buildManualCommand(plan = {}) {
  const branch = validateBranch(plan.branch || DEFAULT_BRANCH);
  const scriptUrl = `https://raw.githubusercontent.com/ChisaAlter/ChisaBot/${branch}/deploy/vps-bootstrap.sh`;
  const args = buildBootstrapArgs(plan, { nonInteractive: false });
  return `curl -fsSL ${shellQuote(scriptUrl)} | sh -s -- ${args.join(" ")}`;
}

function buildSshConnectConfig(conn, fsImpl, timeoutMs) {
  if (!conn || typeof conn !== "object") {
    throw new Error("缺少 SSH 连接参数");
  }
  const host = assertCleanToken(conn.host, "SSH 主机地址");
  if (/\s/.test(host)) {
    throw new Error("SSH 主机地址不能包含空白");
  }
  const port = validatePort(conn.port, 22, "SSH 端口");
  const username =
    typeof conn.username === "string" && conn.username.trim()
      ? assertCleanToken(conn.username, "SSH 用户名")
      : "root";

  const authMethod =
    conn.authMethod ||
    (conn.privateKey || conn.privateKeyPath
      ? "key"
      : conn.password || conn.secret
        ? "password"
        : "agent");

  if (
    authMethod !== "key" &&
    authMethod !== "password" &&
    authMethod !== "agent"
  ) {
    throw new Error(`不支持的 SSH 认证方式：${authMethod}`);
  }

  const config = {
    host,
    port,
    username,
    readyTimeout: timeoutMs,
  };

  if (authMethod === "password") {
    const password =
      typeof conn.password === "string"
        ? conn.password
        : typeof conn.secret === "string"
          ? conn.secret
          : "";
    if (!password) {
      throw new Error("SSH 密码认证缺少密码");
    }
    config.password = password;
  } else if (authMethod === "key") {
    if (conn.privateKey) {
      config.privateKey = conn.privateKey;
    } else if (
      typeof conn.privateKeyPath === "string" &&
      conn.privateKeyPath.trim()
    ) {
      config.privateKey = fsImpl.readFileSync(conn.privateKeyPath.trim());
    } else {
      throw new Error("SSH 密钥认证需要提供私钥路径或私钥内容");
    }
    const passphrase =
      typeof conn.passphrase === "string"
        ? conn.passphrase
        : typeof conn.secret === "string"
          ? conn.secret
          : "";
    if (passphrase) {
      config.passphrase = passphrase;
    }
  } else if (authMethod === "agent") {
    config.agent = conn.agent || process.env.SSH_AUTH_SOCK || "";
  }

  return config;
}

function connectSshWithTofu(
  conn,
  { createClient, fsImpl, timeoutMs, signal },
) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        ok: false,
        cancelled: true,
        error: "部署已取消。",
      });
      return;
    }

    let connectConfig;
    try {
      connectConfig = buildSshConnectConfig(conn, fsImpl, timeoutMs);
    } catch (err) {
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const expectedHostKeySha256 = normalizeHostKeySha256(
      conn.expectedHostKeySha256 || "",
    );
    const trustNewHostKey = Boolean(conn.trustNewHostKey);

    const client = createClient();
    let settled = false;
    let hostKeySha256 = "";
    let hostKeyAlgorithm = "unknown";
    let hostKeyMismatch = false;
    let needsTrust = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      client.removeListener("ready", onReady);
      client.removeListener("error", onError);
      client.removeListener("close", onClose);
      if (!outcome.ok) {
        safeCloseClient(client);
      }
      resolve(outcome);
    };

    const onAbort = () => {
      finish({
        ok: false,
        cancelled: true,
        hostKeySha256,
        hostKeyAlgorithm,
        error: "部署已取消。",
      });
    };

    const makeHandshakeFailure = (err) => {
      if (hostKeyMismatch) {
        return {
          ok: false,
          hostKeyMismatch: true,
          hostKeySha256,
          hostKeyAlgorithm,
          expectedHostKeySha256,
          error: `SSH 服务器主机指纹变更：当前为 ${hostKeySha256}，与已记录指纹 ${expectedHostKeySha256} 不一致`,
        };
      }
      if (needsTrust) {
        return {
          ok: false,
          needsTrust: true,
          hostKeySha256,
          hostKeyAlgorithm,
        };
      }
      return {
        ok: false,
        hostKeySha256,
        hostKeyAlgorithm,
        error:
          err instanceof Error && err.message ? err.message : "SSH 连接失败",
      };
    };

    const onReady = () => {
      finish({
        ok: true,
        client,
        hostKeySha256,
        hostKeyAlgorithm,
      });
    };

    const onError = (err) => {
      finish(makeHandshakeFailure(err));
    };

    const onClose = () => {
      finish(makeHandshakeFailure(new Error("SSH 连接在握手完成前关闭")));
    };

    client.once("ready", onReady);
    client.once("error", onError);
    client.once("close", onClose);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    connectConfig.hostVerifier = (keyBuf) => {
      hostKeySha256 = formatHostKeySha256(keyBuf);
      hostKeyAlgorithm = parseHostKeyAlgorithm(keyBuf);
      if (expectedHostKeySha256) {
        if (!hostKeysEqual(hostKeySha256, expectedHostKeySha256)) {
          hostKeyMismatch = true;
          return false;
        }
        return true;
      }
      if (!trustNewHostKey) {
        needsTrust = true;
        return false;
      }
      return true;
    };

    try {
      client.connect(connectConfig);
    } catch (err) {
      finish(makeHandshakeFailure(err));
    }
  });
}

function execCollect(client, command) {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      let stdout = "";
      let stderr = "";
      stream.on("data", (chunk) => {
        stdout += Buffer.isBuffer(chunk)
          ? chunk.toString("utf8")
          : String(chunk);
      });
      if (stream.stderr) {
        stream.stderr.on("data", (chunk) => {
          stderr += Buffer.isBuffer(chunk)
            ? chunk.toString("utf8")
            : String(chunk);
        });
      }
      stream.once("error", (streamErr) => reject(streamErr));
      stream.once("close", (code) => {
        resolve({ code: code ?? 0, stdout, stderr });
      });
    });
  });
}

function buildPreflightProbeCommand(deploymentDir) {
  const probeScript = [
    "dir=$1",
    'os=$( ( . /etc/os-release 2>/dev/null && if [ -n "$PRETTY_NAME" ]; then printf "%s" "$PRETTY_NAME"; elif [ -n "$NAME" ]; then printf "%s" "$NAME"; else uname -s; fi ) || uname -s )',
    "arch=$(uname -m 2>/dev/null || printf unknown)",
    "mem_kb=$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || printf 0)",
    'chk="$dir"',
    'while [ ! -d "$chk" ] && [ "$chk" != "/" ]; do chk=$(dirname "$chk"); done',
    "avail_kb=$(df -Pk \"$chk\" 2>/dev/null | awk 'NR==2 { print $4 }' || printf 0)",
    "has_docker=0",
    "if command -v docker >/dev/null 2>&1; then has_docker=1; fi",
    "has_compose=0",
    'if [ "$has_docker" = 1 ] && docker compose version >/dev/null 2>&1; then has_compose=1; fi',
    "existing=0",
    'if [ -f "$dir/deploy/.env" ]; then existing=1; fi',
    'printf "__CHISA_PROBE__OS=%s\\n" "$os"',
    'printf "__CHISA_PROBE__ARCH=%s\\n" "$arch"',
    'printf "__CHISA_PROBE__MEM_KB=%s\\n" "$mem_kb"',
    'printf "__CHISA_PROBE__AVAIL_KB=%s\\n" "$avail_kb"',
    'printf "__CHISA_PROBE__HAS_DOCKER=%s\\n" "$has_docker"',
    'printf "__CHISA_PROBE__HAS_COMPOSE=%s\\n" "$has_compose"',
    'printf "__CHISA_PROBE__EXISTING=%s\\n" "$existing"',
  ].join("; ");
  return `/bin/sh -c ${shellQuote(probeScript)} sh ${shellQuote(deploymentDir)}`;
}

function parsePreflightOutput(stdout) {
  const fields = {};
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const idx = rawLine.indexOf("__CHISA_PROBE__");
    if (idx === -1) continue;
    const body = rawLine.slice(idx + "__CHISA_PROBE__".length);
    const eq = body.indexOf("=");
    if (eq === -1) continue;
    const key = body.slice(0, eq).trim();
    const val = body.slice(eq + 1).trim();
    fields[key] = val;
  }
  const memKb = Number.parseInt(fields.MEM_KB || "0", 10) || 0;
  const availKb = Number.parseInt(fields.AVAIL_KB || "0", 10) || 0;
  return {
    os: fields.OS || "Linux",
    arch: fields.ARCH || "unknown",
    memMb: Math.floor(memKb / 1024),
    diskFreeGb: Math.floor((availKb / 1_048_576) * 10) / 10,
    hasDocker: fields.HAS_DOCKER === "1",
    hasCompose: fields.HAS_COMPOSE === "1",
    existingInstall: fields.EXISTING === "1",
  };
}

/**
 * Connects over SSH to verify host key (TOFU / pinned mismatch protection) and
 * gather read-only host environment facts before deploying.
 */
async function preflightVps(conn, opts = {}) {
  const createClient = opts.createClient || defaultCreateClient;
  const fsImpl = opts.fsImpl || fs;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const secrets = [conn?.password, conn?.passphrase, conn?.secret];

  let deploymentDir;
  try {
    deploymentDir = validateDir(conn?.deploymentDir || DEFAULT_DIR, "部署目录");
  } catch (err) {
    return {
      ok: false,
      error: redactDeployLog(
        err instanceof Error ? err.message : String(err),
        secrets,
      ),
    };
  }

  const connResult = await connectSshWithTofu(conn, {
    createClient,
    fsImpl,
    timeoutMs,
  });
  if (!connResult.ok) {
    return {
      ...connResult,
      ...(connResult.error
        ? { error: redactDeployLog(connResult.error, secrets) }
        : {}),
    };
  }

  const { client, hostKeySha256, hostKeyAlgorithm } = connResult;
  try {
    const cmd = buildPreflightProbeCommand(deploymentDir);
    const execResult = await execCollect(client, cmd);
    if (execResult.code !== 0) {
      return {
        ok: false,
        hostKeySha256,
        hostKeyAlgorithm,
        error: redactDeployLog(
          execResult.stderr.trim() ||
            `服务器环境检测命令失败（exit ${execResult.code}）`,
          secrets,
        ),
      };
    }
    const probe = parsePreflightOutput(execResult.stdout);
    return {
      ok: true,
      hostKeySha256,
      hostKeyAlgorithm,
      ...probe,
    };
  } catch (err) {
    return {
      ok: false,
      hostKeySha256,
      hostKeyAlgorithm,
      error: redactDeployLog(
        err instanceof Error ? err.message : String(err),
        secrets,
      ),
    };
  } finally {
    safeCloseClient(client);
  }
}

function resolveBootstrapScriptPath(overridePath, fsImpl) {
  if (overridePath) return overridePath;
  const candidates = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, "local-server", "vps-bootstrap.sh"),
    );
    candidates.push(
      path.join(process.resourcesPath, "deploy", "vps-bootstrap.sh"),
    );
  }
  candidates.push(
    path.resolve(__dirname, "..", "..", "..", "deploy", "vps-bootstrap.sh"),
  );
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // try next
    }
  }
  return candidates[candidates.length - 1];
}

function createBootstrapMarker(scriptSource) {
  for (let i = 0; i < 8; i += 1) {
    const marker = `__CHISA_BOOTSTRAP_END_${crypto.randomBytes(18).toString("hex")}__`;
    if (!scriptSource.includes(marker)) return marker;
  }
  throw new Error("无法生成唯一的部署脚本分隔标记");
}

function buildRemoteExecCommand(marker, args) {
  const wrapper =
    'umask 077; _t=$(mktemp /tmp/chisa-bootstrap.XXXXXX) || exit 1; trap \'rm -f "$_t"\' EXIT INT TERM; while IFS= read -r _l; do [ "$_l" = "$1" ] && break; printf "%s\\n" "$_l"; done > "$_t" && shift && /bin/sh "$_t" "$@"';
  return `/bin/sh -c ${shellQuote(wrapper)} sh ${shellQuote(marker)} ${args.join(" ")}`;
}

function buildBootstrapStdinStream(scriptSource, marker, secretPayload) {
  const normalized = String(scriptSource).replace(/\r\n/g, "\n");
  const scriptWithNewline = normalized.endsWith("\n")
    ? normalized
    : `${normalized}\n`;
  return `${scriptWithNewline}${marker}\n${secretPayload || ""}`;
}

function buildSecretStdinPayload(plan) {
  const lines = [];
  if (typeof plan.adminPassword === "string" && plan.adminPassword.length > 0) {
    if (/[\r\n]/.test(plan.adminPassword)) {
      throw new Error("管理员密码不能包含换行符");
    }
    lines.push(`CHISA_SECRET_ADMIN_PASSWORD=${plan.adminPassword}`);
  }
  if (typeof plan.modelApiKey === "string" && plan.modelApiKey.length > 0) {
    if (/[\r\n]/.test(plan.modelApiKey)) {
      throw new Error("模型 API Key 不能包含换行符");
    }
    lines.push(`CHISA_SECRET_MODEL_API_KEY=${plan.modelApiKey}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function createLineSplitter(onLine) {
  let buffer = "";
  return {
    push(chunk) {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        onLine(line);
        idx = buffer.indexOf("\n");
      }
    },
    flush() {
      if (buffer.length > 0) {
        const rem = buffer;
        buffer = "";
        onLine(rem);
      }
    },
  };
}

/**
 * Executes `deploy/vps-bootstrap.sh` on the remote VPS over SSH, feeding
 * secrets strictly through stdin (never CLI argv), redacting all streamed
 * output, and parsing structured `::CHISA_STEP::` / `::CHISA_RESULT::` events.
 */
function deployVps(conn, plan = {}, onEvent, opts = {}) {
  const createClient = opts.createClient || defaultCreateClient;
  const fsImpl = opts.fsImpl || fs;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const accessMode = plan.mode || "ssh-tunnel";

  const secrets = [
    plan.adminPassword,
    plan.modelApiKey,
    conn?.password,
    conn?.passphrase,
    conn?.secret,
  ];

  let cancelled = false;
  let activeClient = null;
  let activeStream = null;
  let forceCancelDone = null;
  const connectAbort = new AbortController();

  const emit = (ev) => {
    if (typeof onEvent !== "function") return;
    try {
      onEvent({ ts: Date.now(), ...ev });
    } catch {
      // never break deployment because of a UI listener error
    }
  };

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    try {
      connectAbort.abort();
    } catch {
      // ignore
    }
    if (activeStream) {
      try {
        if (typeof activeStream.signal === "function") {
          activeStream.signal("TERM");
        }
      } catch {
        // ignore
      }
      try {
        if (typeof activeStream.close === "function") activeStream.close();
      } catch {
        // ignore
      }
      try {
        if (typeof activeStream.destroy === "function") activeStream.destroy();
      } catch {
        // ignore
      }
    }
    safeCloseClient(activeClient);
    if (typeof forceCancelDone === "function") {
      forceCancelDone();
    }
  }

  const promise = (async () => {
    let args;
    let stdinPayload;
    let scriptSource;
    try {
      args = buildBootstrapArgs(plan, { nonInteractive: true });
      stdinPayload = buildSecretStdinPayload(plan);
      const scriptPath = resolveBootstrapScriptPath(
        opts.bootstrapScriptPath,
        fsImpl,
      );
      scriptSource = fsImpl.readFileSync(scriptPath, "utf8");
    } catch (err) {
      return {
        ok: false,
        accessMode,
        hostKeySha256: "",
        error: redactDeployLog(
          err instanceof Error ? err.message : String(err),
          secrets,
        ),
      };
    }

    if (cancelled) {
      return {
        ok: false,
        cancelled: true,
        accessMode,
        hostKeySha256: "",
        error: "部署已取消。",
      };
    }

    const connResult = await connectSshWithTofu(conn, {
      createClient,
      fsImpl,
      timeoutMs,
      signal: connectAbort.signal,
    });
    if (!connResult.ok) {
      if (connResult.cancelled || cancelled) {
        return {
          ok: false,
          cancelled: true,
          accessMode,
          hostKeySha256: connResult.hostKeySha256 || "",
          error: "部署已取消。",
        };
      }
      return {
        ...connResult,
        accessMode,
        hostKeySha256: connResult.hostKeySha256 || "",
        error: connResult.error
          ? redactDeployLog(connResult.error, secrets)
          : connResult.needsTrust
            ? "请先确认并信任服务器 SSH 主机指纹"
            : "SSH 连接失败",
      };
    }

    const { client, hostKeySha256 } = connResult;
    activeClient = client;

    if (cancelled) {
      safeCloseClient(client);
      return {
        ok: false,
        cancelled: true,
        accessMode,
        hostKeySha256,
        error: "部署已取消。",
      };
    }

    const marker = createBootstrapMarker(scriptSource);
    const command = buildRemoteExecCommand(marker, args);
    const combinedStdin = buildBootstrapStdinStream(
      scriptSource,
      marker,
      stdinPayload,
    );
    let resultPayload = null;
    let lastStepError = "";

    const handleStdoutLine = (rawLine) => {
      const step = parseStepLine(rawLine);
      if (step) {
        const safeMessage = redactDeployLog(step.message, secrets);
        if (step.status === "error" && safeMessage) {
          lastStepError = safeMessage;
        }
        emit({
          type: "step",
          step: step.step,
          status: step.status,
          message: safeMessage,
        });
        return;
      }
      const res = parseResultLine(rawLine);
      if (res) {
        resultPayload = res;
        emit({ type: "result", result: res });
        return;
      }
      const cleanLine = rawLine.replace(/\r$/, "");
      if (cleanLine.length > 0) {
        emit({
          type: "log",
          stream: "stdout",
          line: redactDeployLog(cleanLine, secrets),
        });
      }
    };

    const handleStderrLine = (rawLine) => {
      const cleanLine = rawLine.replace(/\r$/, "");
      if (cleanLine.length > 0) {
        emit({
          type: "log",
          stream: "stderr",
          line: redactDeployLog(cleanLine, secrets),
        });
      }
    };

    const stdoutSplitter = createLineSplitter(handleStdoutLine);
    const stderrSplitter = createLineSplitter(handleStderrLine);

    return new Promise((resolve) => {
      let finished = false;
      const done = (outcome) => {
        if (finished) return;
        finished = true;
        forceCancelDone = null;
        activeStream = null;
        activeClient = null;
        safeCloseClient(client);
        resolve(outcome);
      };

      forceCancelDone = () => {
        done({
          ok: false,
          cancelled: true,
          accessMode,
          hostKeySha256,
          error: "部署已取消。",
        });
      };

      client.exec(command, (execErr, stream) => {
        if (execErr) {
          done({
            ok: false,
            cancelled,
            accessMode,
            hostKeySha256,
            error: redactDeployLog(
              execErr instanceof Error ? execErr.message : String(execErr),
              secrets,
            ),
          });
          return;
        }

        activeStream = stream;

        if (cancelled) {
          cancel();
          done({
            ok: false,
            cancelled: true,
            accessMode,
            hostKeySha256,
            error: "部署已取消。",
          });
          return;
        }

        stream.on("data", (chunk) => stdoutSplitter.push(chunk));
        if (stream.stderr) {
          stream.stderr.on("data", (chunk) => stderrSplitter.push(chunk));
        }
        stream.once("error", (streamErr) => {
          stdoutSplitter.flush();
          stderrSplitter.flush();
          if (cancelled) {
            done({
              ok: false,
              cancelled: true,
              accessMode,
              hostKeySha256,
              error: "部署已取消。",
            });
            return;
          }
          done({
            ok: false,
            accessMode,
            hostKeySha256,
            error: redactDeployLog(
              streamErr instanceof Error
                ? streamErr.message
                : String(streamErr),
              secrets,
            ),
          });
        });

        stream.once("close", (code, signal) => {
          stdoutSplitter.flush();
          stderrSplitter.flush();
          if (cancelled) {
            done({
              ok: false,
              cancelled: true,
              accessMode,
              hostKeySha256,
              error: "部署已取消。",
            });
            return;
          }
          if (code === 0) {
            const fallbackEndpoint =
              accessMode === "domain" && plan.domain
                ? plan.httpsPort && Number(plan.httpsPort) !== 443
                  ? `https://${plan.domain.toLowerCase()}:${Number(plan.httpsPort)}`
                  : plan.httpsPort && Number(plan.httpsPort) === 443
                    ? `https://${plan.domain.toLowerCase()}`
                    : `https://${plan.domain.toLowerCase()}:${DEFAULT_HTTPS_PORT}`
                : "http://127.0.0.1:3001";
            done({
              ok: true,
              accessMode: resultPayload?.accessMode || accessMode,
              endpoint: resultPayload?.endpoint || fallbackEndpoint,
              version: resultPayload?.version || "",
              commit: resultPayload?.commit || "",
              hostKeySha256,
            });
            return;
          }
          done({
            ok: false,
            accessMode,
            hostKeySha256,
            exitCode: code,
            error: redactDeployLog(
              lastStepError ||
                `远程部署脚本异常退出（exit ${code ?? signal ?? "unknown"}）`,
              secrets,
            ),
          });
        });

        try {
          stream.write(combinedStdin);
          stream.end();
        } catch (writeErr) {
          if (!cancelled) {
            done({
              ok: false,
              accessMode,
              hostKeySha256,
              error: redactDeployLog(
                writeErr instanceof Error ? writeErr.message : String(writeErr),
                secrets,
              ),
            });
          }
        }
      });
    });
  })();

  return { cancel, promise };
}

module.exports = {
  parseStepLine,
  parseResultLine,
  redactDeployLog,
  buildManualCommand,
  preflightVps,
  deployVps,
  shellQuote,
  buildBootstrapArgs,
};
