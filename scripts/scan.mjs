#!/usr/bin/env node
/**
 * Repository leak and hygiene scan.
 *
 * Usage:
 *   bun scripts/scan.mjs            # scan tracked files
 *   bun scripts/scan.mjs --all      # include untracked, non-ignored files
 *   bun scripts/scan.mjs --json     # machine-readable output
 *   bun scripts/scan.mjs --root DIR # scan a specific checkout
 *
 * Exit code 1 when any `must fix` finding is present. Secrets are never printed in full:
 * only a short prefix and length, or `<redacted>`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PLACEHOLDER_VALUE_RE =
  /(?:^|[^a-z0-9])(?:example|placeholder|dummy|redacted|changeme|change[-_]me|x{4,}|your[-_]?(?:key|token|secret|password|api[-_]?key|name)|test[-_]?(?:key|token|secret|value)|fake|sample|mock)(?:[^a-z0-9]|$)/i;
const GENERIC_USERS = new Set([
  "user",
  "users",
  "runner",
  "node",
  "app",
  "ubuntu",
  "root",
  "chisabot",
  "apiuser",
  "pwuser",
  "victim",
  "attacker",
  "owner",
  "other",
  "sandbox",
  "agent",
  "service",
  "www-data",
  "postgres",
  "redis",
  "nobody",
  "daemon",
  "example",
  "test",
  "tester",
  "demo",
  "dev",
  "admin",
  "shared",
  "public",
  "default",
  "me",
  "you",
  "name",
  "username",
  "yourname",
  "your-name",
  "your_user",
  "user_name",
  "%username%",
  "$user",
  "{user}",
  "<user>",
  "...",
]);
const GENERIC_EMAIL_LOCAL = new Set([
  "you",
  "your",
  "yourname",
  "name",
  "user",
  "username",
  "example",
  "test",
  "noreply",
  "no-reply",
  "support",
  "hello",
  "contact",
  "admin",
  "info",
  "security",
  "team",
  "dev",
  "git",
  "chisabot",
  "bot",
  "mail",
  "email",
  "foo",
  "bar",
]);
const PERSONAL_EMAIL_DOMAINS =
  /^(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|icloud|me|mac|protonmail|proton|qq|foxmail|163|126|yeah|sina|sohu|139|189|aliyun)\./i;

const SECRET_RULES = [
  {
    id: "secret-openai",
    pattern: /(?<![A-Za-z0-9])sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g,
    label: "OpenAI-style API key",
  },
  {
    id: "secret-github",
    pattern:
      /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g,
    label: "GitHub token",
  },
  {
    id: "secret-aws",
    pattern: /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/g,
    label: "AWS access key id",
  },
  {
    id: "secret-google",
    pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])/g,
    label: "Google API key",
  },
  {
    id: "secret-slack",
    pattern: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g,
    label: "Slack token",
  },
  {
    id: "secret-private-key",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
    label: "private key block",
  },
  {
    id: "secret-bearer",
    pattern: /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/-]{24,}=*/g,
    label: "Bearer token",
  },
  {
    id: "secret-assignment",
    pattern:
      /(?<![A-Za-z0-9_])(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][A-Za-z0-9._~+/-]{20,}["']/gi,
    label: "hardcoded credential assignment",
  },
];

const PERSONAL_PATH_RE =
  /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]Users[\\/])([A-Za-z0-9._-]+)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const PUBLIC_IP_RE =
  /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g;

const FORBIDDEN_DIRS =
  /(?:^|\/)(?:node_modules|dist|\.data|\.dsh-home|backups?|shots|attachments|workspace|deploy\/private|deploy\/magpie-data)\//;
const FORBIDDEN_EXTENSIONS = /\.(?:pem|key|sqlite|sqlite3|db|p12|pfx|jks|keystore|log)$/i;
const FORBIDDEN_BASENAMES = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|\.env(?:\..+)?)$/i;

const ALLOW_FILES = new Map([
  ["deploy/public/nginx.conf", new Set(["public-ip"])],
  ["agent-computer/src/egress.ts", new Set(["public-ip"])],
  ["shared/net/ssrf.ts", new Set(["public-ip"])],
  ["Dockerfile", new Set(["public-ip"])],
  ["deploy/Dockerfile.zh", new Set(["public-ip"])],
  ["scripts/scan.test.ts", new Set(["personal-path", "personal-email"])],
  // Existing test fixtures with realistic-looking fake credentials. These are explicit per-file
  // allowlist entries for the specific rule only; high-confidence rules stay active everywhere else.
  ["app/tests/crash-recovery.test.tsx", new Set(["secret-bearer"])],
  [
    "server/tests/channel-export-and-shares.test.ts",
    new Set(["secret-openai"]),
  ],
  [
    "server/tests/formal-plugin-store-layers.test.ts",
    new Set(["secret-openai"]),
  ],
  ["server/tests/mcp-server-update.test.ts", new Set(["secret-openai"])],
  ["server/tests/model-discovery.test.ts", new Set(["secret-openai"])],
  [
    "server/tests/personal-sources-security.test.ts",
    new Set(["secret-openai"]),
  ],
  [
    "server/tests/plugins-governance-and-access.test.ts",
    new Set([
      "secret-openai",
      "secret-aws",
      "secret-slack",
      "secret-private-key",
      "secret-bearer",
    ]),
  ],
  [
    "server/tests/workflows-policy-and-format.test.ts",
    new Set(["secret-openai"]),
  ],
  [
    "server/tests/workflows-routes-and-tools.test.ts",
    new Set(["secret-openai"]),
  ],
  ["server/tests/wave2-thinking-scope.test.ts", new Set(["secret-openai"])],
]);

const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const PLACEHOLDER_FILE_RE =
  /(?:^|\/)(?:examples?|fixtures?|__fixtures__|mocks?|samples?)\//i;
const HIGH_CONFIDENCE_SECRET_RULES = new Set([
  "secret-openai",
  "secret-github",
  "secret-aws",
  "secret-google",
  "secret-slack",
  "secret-private-key",
]);

function toPosix(path) {
  return path.split(sep).join("/");
}

export function redactSecret(value) {
  if (value.length <= 6) return `<redacted> (${value.length} chars)`;
  return `${value.slice(0, 6)}… (${value.length} chars)`;
}

function redactEmail(value) {
  const [local, domain] = value.split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

function isPlaceholderValue(value) {
  return PLACEHOLDER_VALUE_RE.test(value);
}

function isPrivateIpv4(octets) {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 88 && octets[2] === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && octets[2] === 100) ||
    (a === 203 && b === 0 && octets[2] === 113) ||
    a >= 224
  );
}

function scanText(text, file, findings) {
  const lines = text.split(/\r?\n/);
  const allow = ALLOW_FILES.get(file) ?? new Set();
  const testFile = TEST_FILE_RE.test(file);
  const placeholderFile = PLACEHOLDER_FILE_RE.test(file);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line) continue;
    const lineNumber = index + 1;

    for (const rule of SECRET_RULES) {
      const highConfidence = HIGH_CONFIDENCE_SECRET_RULES.has(rule.id);
      if (!highConfidence && (testFile || placeholderFile)) continue;
      if (allow.has(rule.id)) continue;
      for (const match of line.matchAll(rule.pattern)) {
        if (isPlaceholderValue(match[0])) continue;
        findings.push({
          severity: "must",
          rule: rule.id,
          file,
          line: lineNumber,
          message: `${rule.label}: ${redactSecret(match[0])}`,
        });
      }
    }

    if (!placeholderFile && !allow.has("personal-path")) {
      for (const match of line.matchAll(PERSONAL_PATH_RE)) {
        const user = match[1];
        if (GENERIC_USERS.has(user.toLowerCase()) || isPlaceholderValue(user))
          continue;
        findings.push({
          severity: "must",
          rule: "personal-path",
          file,
          line: lineNumber,
          message: `personal filesystem path: ${match[0].replace(user, "<redacted>")}`,
        });
      }
    }
    if (!placeholderFile && !allow.has("personal-email")) {
      for (const match of line.matchAll(EMAIL_RE)) {
        const email = match[0];
        const local = email.slice(0, email.indexOf("@")).toLowerCase();
        const domain = match[1];
        if (GENERIC_EMAIL_LOCAL.has(local) || isPlaceholderValue(local))
          continue;
        if (!PERSONAL_EMAIL_DOMAINS.test(domain)) continue;
        findings.push({
          severity: "must",
          rule: "personal-email",
          file,
          line: lineNumber,
          message: `personal email: ${redactEmail(email)}`,
        });
      }
    }

    if (!allow.has("public-ip") && !testFile) {
      for (const match of line.matchAll(PUBLIC_IP_RE)) {
        const octets = match.slice(1, 5).map(Number);
        if (octets.some((value) => value > 255)) continue;
        if (isPrivateIpv4(octets)) continue;
        const after = line.slice(match.index + match[0].length);
        if (after.startsWith("/")) continue;
        if (/VERSION|version|ARG\s/.test(line)) continue;
        findings.push({
          severity: "can-stay",
          rule: "public-ip",
          file,
          line: lineNumber,
          message: `public IPv4 address: ${match[0]}`,
        });
      }
    }
  }
}

function scanForbiddenFile(file, findings) {
  const base = basename(file);
  const forbidden =
    FORBIDDEN_DIRS.test(file) ||
    FORBIDDEN_EXTENSIONS.test(base) ||
    (FORBIDDEN_BASENAMES.test(base) && base !== ".env.example");
  if (forbidden) {
    findings.push({
      severity: "must",
      rule: "forbidden-file",
      file,
      line: 0,
      message: "forbidden file type or directory is tracked",
    });
  }
}

function scanExtraPatterns(text, file, patterns, findings) {
  patterns.forEach(({ pattern }, patternIndex) => {
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line || pattern.test(line) === false) continue;
      findings.push({
        severity: "must",
        rule: "scan-extra",
        file,
        line: index + 1,
        message: `local private pattern #${patternIndex + 1}: <redacted>`,
      });
    }
  });
}

export function scanRepo({
  root,
  files,
  extraPatterns = [],
  checkRootFiles = true,
}) {
  const findings = [];
  const scanned = [];
  for (const file of files) {
    const posix = toPosix(file);
    scanForbiddenFile(posix, findings);
    const abs = join(root, file);
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    let buffer;
    try {
      buffer = readFileSync(abs);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue;
    scanned.push(posix);
    const text = buffer.toString("utf8");
    scanText(text, posix, findings);
    if (extraPatterns.length > 0) {
      scanExtraPatterns(text, posix, extraPatterns, findings);
    }
  }

  if (checkRootFiles) {
    const required = [
      "LICENSE",
      "README.md",
      "AGENTS.md",
      ".gitignore",
      "SECURITY.md",
    ];
    for (const name of required) {
      if (!existsSync(join(root, name))) {
        findings.push({
          severity: "must",
          rule: "root-file",
          file: name,
          line: 0,
          message: `required root file is missing: ${name}`,
        });
      }
    }
    try {
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      for (const field of [
        "name",
        "version",
        "description",
        "license",
        "repository",
      ]) {
        if (!pkg[field]) {
          findings.push({
            severity: "must",
            rule: "package-field",
            file: "package.json",
            line: 0,
            message: `package.json is missing ${field}`,
          });
        }
      }
    } catch {
      findings.push({
        severity: "must",
        rule: "package-field",
        file: "package.json",
        line: 0,
        message: "package.json is missing or invalid",
      });
    }
  }

  const mustFix = findings.filter((item) => item.severity === "must");
  const canStay = findings.filter((item) => item.severity === "can-stay");
  return { mustFix, canStay, scanned };
}

function gitFiles(root, all) {
  const args = all
    ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    : ["ls-files", "-z"];
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr?.trim()}`);
  }
  return result.stdout
    .split("\0")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function loadExtraPatterns(root) {
  const extraPath = join(root, ".scan-extra");
  if (!existsSync(extraPath)) return [];
  const tracked = spawnSync(
    "git",
    ["ls-files", "--error-unmatch", ".scan-extra"],
    {
      cwd: root,
      stdio: "ignore",
    },
  );
  if (tracked.status === 0) {
    throw new Error(
      ".scan-extra is tracked by git; remove it from the index and keep it local-only.",
    );
  }
  const lines = readFileSync(extraPath, "utf8").split(/\r?\n/);
  const patterns = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      patterns.push({ pattern: new RegExp(line, "i") });
    } catch {
      patterns.push({
        pattern: new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
      });
    }
  }
  return patterns;
}

function formatFinding(item) {
  const location = item.line > 0 ? `${item.file}:${item.line}` : item.file;
  return `  ${location} [${item.rule}] ${item.message}`;
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const all = args.includes("--all");
  const rootIndex = args.indexOf("--root");
  const root =
    rootIndex >= 0 && args[rootIndex + 1]
      ? resolve(args[rootIndex + 1])
      : resolve(fileURLToPath(new URL("..", import.meta.url)));
  const files = gitFiles(root, all);
  const extraPatterns = loadExtraPatterns(root);
  const { mustFix, canStay, scanned } = scanRepo({
    root,
    files,
    extraPatterns,
  });

  if (json) {
    console.log(
      JSON.stringify(
        {
          root,
          scanned: scanned.length,
          mustFix,
          canStay,
          summary: { mustFix: mustFix.length, canStay: canStay.length },
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `ChisaBot leak/hygiene scan: ${scanned.length} files (${all ? "tracked + untracked" : "tracked"})`,
    );
    if (mustFix.length > 0) {
      console.log(`\nmust fix (${mustFix.length}):`);
      for (const item of mustFix) console.log(formatFinding(item));
    } else {
      console.log("\nmust fix: none");
    }
    if (canStay.length > 0) {
      console.log(`\ncan stay (${canStay.length}):`);
      for (const item of canStay) console.log(formatFinding(item));
    }
    console.log(
      `\nSummary: must fix ${mustFix.length}, can stay ${canStay.length}`,
    );
  }
  process.exitCode = mustFix.length > 0 ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    console.error(
      `scan: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
