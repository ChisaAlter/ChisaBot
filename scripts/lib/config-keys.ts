/**
 * Extracts the set of environment-variable keys the ChisaBot server actually
 * reads, using the TypeScript AST rather than regex, so documentation can be
 * checked against the code as the single source of truth.
 *
 * Extraction sources (server runtime, not tests or build scripts):
 *  - Direct property reads: `environment.FOO`, `env.FOO`, `process.env.FOO`,
 *    `process.env["FOO"]` where the receiver is an env-shaped object.
 *  - Helper calls in `server/src/config.ts` that take a literal env name:
 *    `optional(environment, "FOO")`, `required(...)`, `booleanFlag(...)`,
 *    `wholeNumber(...)`, `positiveSeconds(...)`, `commaSeparated(...)`,
 *    `url(...)`.
 *  - Template-literal provider expansion: `${provider}_OAUTH_CLIENT_ID` /
 *    `${provider}_OAUTH_CLIENT_SECRET` in `oauthClient` expand over the
 *    `GOOGLE`/`MICROSOFT`/`OKTA` provider union.
 *
 * The extractor does NOT try to be a full runtime model. It produces the
 * documented key surface; the consistency check then asserts that every key
 * documented in `docs/configuration.md` is either extracted here or listed in
 * an explicit allowlist of keys read outside the extraction's reach (shell
 * scripts, updater, host-side tooling, test fixtures). That allowlist is the
 * honest acknowledgement that not every env var flows through `config.ts`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dir, "../..");

export const CONFIG_FILE = path.join(ROOT, "server/src/config.ts");
export const SERVER_SRC_DIR = path.join(ROOT, "server/src");

/**
 * Source trees whose environment reads belong to the documented configuration
 * surface: the server itself, the shared runtime, the agent-computer service,
 * the web app (build-time `VITE_*`), and the desktop PC wrapper.
 */
export const ENV_SCAN_DIRS = ["server/src", "shared"] as const;

const ENV_HELPER_NAMES = new Set([
  "optional",
  "required",
  "booleanFlag",
  "wholeNumber",
  "positiveSeconds",
  "positiveInt",
  "commaSeparated",
  "url",
  "durationMs",
  "optionalRetentionDays",
  "databaseTimeoutMs",
]);

const PROVIDERS = ["GOOGLE", "MICROSOFT", "OKTA"] as const;

function isUpperSnake(name: string): boolean {
  return /^[A-Z][A-Z0-9_]+$/.test(name) && name.length > 1;
}

/**
 * Keys that are genuinely part of the deployment contract but are read in
 * places the static extractor cannot reach (shell scripts, the updater, host
 * monitoring, desktop/PC launcher, Android, deploy-time tooling, or template
 * literals too dynamic to expand). These are documented in configuration.md
 * and verified by hand; listing them here keeps the bidirectional check
 * exhaustive without pretending the AST sees them.
 */
export const KNOWN_UNEXTRACTABLE_KEYS: ReadonlySet<string> = new Set([
  // OAuth provider expansion (template literal `${provider}_OAUTH_*`).
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "MICROSOFT_OAUTH_CLIENT_ID",
  "MICROSOFT_OAUTH_CLIENT_SECRET",
  "OKTA_OAUTH_CLIENT_ID",
  "OKTA_OAUTH_CLIENT_SECRET",
  // Read via process.env in modules outside config.ts.
  "CHISABOT_GATEWAY_SECRET",
  "CHISABOT_GATEWAY_SECRET_FILE",
  "CHISABOT_TRUSTED_PROXY_CIDRS",
  "CHISABOT_SINGLE_USER_ALLOW_REMOTE",
  "CHISABOT_SINGLE_INSTANCE_GUARD",
  "CHISABOT_ACCESS_LOG",
  "CHISABOT_ERROR_WEBHOOK_URL",
  "CHISABOT_API_RATE_LIMIT_PER_MINUTE",
  "CHISABOT_MAX_CONCURRENT_TURNS_PER_USER",
  "CHISABOT_MAX_SSE_PER_PRINCIPAL",
  "CHISABOT_MAX_SSE_TOTAL",
  "CHISABOT_INBOUND_EMAIL_DOMAIN",
  "CHISABOT_INBOUND_EMAIL_SNS_TOPIC_ARNS",
  "MAGPIE_ADMIN_URL",
  "MAGPIE_WEB_KEY_FILE",
  "CHAT_FILE_RETENTION_DAYS",
  "CONVERSATION_ARTIFACT_RETENTION_DAYS",
  "USAGE_EVENT_RETENTION_DAYS",
  "DSH_SESSION_RETENTION_DAYS",
  "CHAT_FILES_USER_QUOTA_BYTES",
  "TRANSCRIPTION_PROVIDER",
  "TRANSCRIPTION_BASE_URL",
  "TRANSCRIPTION_MODEL",
  "TRANSCRIPTION_API_KEY",
  "COMPUTER_SANDBOX_IDLE_AFTER",
  "ATTACHMENTS_USER_QUOTA_BYTES",
]);

function extractFromSourceFile(sf: ts.SourceFile, keys: Set<string>): void {
  const visit = (node: ts.Node): void => {
    // environment.FOO / env.FOO / process.env.FOO
    if (ts.isPropertyAccessExpression(node) && isUpperSnake(node.name.text)) {
      const text = node.expression.getText(sf);
      if (
        text === "environment" ||
        text === "env" ||
        text === "process.env" ||
        text.endsWith(".env") ||
        text === "processEnv"
      ) {
        keys.add(node.name.text);
      }
    }
    // process.env["FOO"] / environment["FOO"]
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      isUpperSnake(node.argumentExpression.text)
    ) {
      const text = node.expression.getText(sf);
      if (text === "environment" || text === "env" || text === "process.env") {
        keys.add(node.argumentExpression.text);
      }
    }
    // optional(environment, "FOO") and friends
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ENV_HELPER_NAMES.has(node.expression.text) &&
      node.arguments.length >= 2
    ) {
      const second = node.arguments[1];
      if (second && ts.isStringLiteral(second) && isUpperSnake(second.text)) {
        keys.add(second.text);
      }
    }
    // wholeNumber(environment, "FOO", default) — name is 2nd arg, covered above.
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** Expands `${provider}_OAUTH_CLIENT_ID/SECRET` for each OAuth provider. */
function expandProviderOAuth(keys: Set<string>): void {
  for (const provider of PROVIDERS) {
    keys.add(`${provider}_OAUTH_CLIENT_ID`);
    keys.add(`${provider}_OAUTH_CLIENT_SECRET`);
  }
}

function collectServerSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      collectServerSourceFiles(full, out);
      continue;
    }
    // Skip tests and fixtures: they read env keys that are not part of the
    // deployment contract and would pollute the extracted surface.
    if (entry.includes(".test.") || entry.includes(".spec.")) continue;
    if (entry.endsWith(".d.ts")) continue;
    if (
      !entry.endsWith(".ts") &&
      !entry.endsWith(".tsx") &&
      !entry.endsWith(".mjs") &&
      !entry.endsWith(".js")
    ) {
      continue;
    }
    out.push(full);
  }
  return out;
}

/**
 * Returns the sorted set of environment keys the server reads, extracted with
 * the TypeScript AST across all of `server/src` (runtime code, excluding
 * tests), plus the OAuth provider expansion.
 *
 * Scanning all of server/src (not just config.ts) matters because a number of
 * keys are read in feature modules — rate limiting, gateway identity, single
 * instance guard, DSH, model fallback, alerts — rather than funnelled through
 * the central loader. Reading those modules keeps the extracted surface
 * honest; the consistency check then fails when a key the code reads is not
 * documented, wherever it is read.
 */
export function extractServerEnvKeys(
  scanDirs: readonly string[] = ENV_SCAN_DIRS,
): string[] {
  const keys = new Set<string>();
  for (const rel of scanDirs) {
    for (const file of collectServerSourceFiles(path.resolve(ROOT, rel))) {
      const source = readFileSync(file, "utf8");
      const sf = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.ES2022,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      extractFromSourceFile(sf, keys);
    }
  }
  expandProviderOAuth(keys);
  return [...keys].sort();
}
