#!/usr/bin/env bun
/**
 * Documentation ↔ code configuration consistency check.
 *
 * The failure this exists to prevent: `docs/configuration.md` declaring
 * variables that never existed (`CHISABOT_APP_DIST_DIR`), documenting a
 * removed variable that now refuses startup (`CHISABOT_ORGANIZATION_AUTH_URL`),
 * or omitting variables the server reads (local auth / SMTP / 2FA). Each of
 * those shipped because the doc was maintained by hand against a moving code
 * base with nothing asserting the two agree.
 *
 * This check extracts every environment key the server reads from the
 * TypeScript AST (`scripts/lib/config-keys.ts`, no regex source-scanning —
 * AGENTS.md Rule 7) and asserts a bidirectional match with the keys declared
 * in `docs/configuration.md` and `.env.example`:
 *
 *   code key  ⊆ documented key ∪ internal-runtime key
 *   documented key ⊆ code key ∪ external-doc key ∪ removed key
 *   .env.example key ⊆ documented key
 *
 * The three allowlists are the honest edges of the extraction:
 *  - INTERNAL_RUNTIME_KEYS: OS/runtime variables the process reads but that
 *    are not deployment configuration (PATH, HOME, NODE_ENV, …).
 *  - EXTERNAL_DOC_KEYS: documented deployment keys the AST of `server/src`
 *    cannot see because they are read in `shared/`, `runtime/dsh`, deploy or
 *    host scripts, or through a dynamic name.
 *  - REMOVED_DOC_KEYS: names documented only to say they are gone / never
 *    existed, so misusing them is visible rather than silently ignored.
 *
 * Exit code 1 when any violation is present.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { extractServerEnvKeys } from "./lib/config-keys";

const ROOT = path.resolve(import.meta.dir, "..");
export const CONFIG_DOC_PATH = path.join(ROOT, "docs/configuration.md");
export const ENV_EXAMPLE_PATH = path.join(ROOT, ".env.example");

export type DocsConfigViolationKind =
  | "undocumented-code-key"
  | "phantom-doc-key"
  | "env-example-undocumented"
  | "env-example-removed"
  | "removed-key-not-noted"
  | "stale-registry-key";

export type DocsConfigViolation = {
  kind: DocsConfigViolationKind;
  key: string;
  message: string;
};

/** OS/runtime keys the server reads but that are not deployment configuration. */
export const INTERNAL_RUNTIME_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "COMSPEC",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "HOSTNAME",
  "KUBERNETES_SERVICE_HOST",
  "KUBERNETES_SERVICE_PORT",
]);

/**
 * Documented keys that are part of the deployment contract but are read in
 * code the server AST extraction does not reach: `shared/`, `runtime/dsh`,
 * deploy/host scripts, or through a dynamic name.
 */
export const EXTERNAL_DOC_KEYS: ReadonlySet<string> = new Set([
  "PORT",
  "SERVER_PORT",
  "CHISABOT_ALLOW_FAKE_IP",
  "CHISABOT_AGENT_KERNEL",
  "CHISABOT_DSH_HOME",
  "CHISABOT_NODE_DIR",
  "CHISABOT_DOMAIN",
  "CHISABOT_HTTPS_PORT",
  "CHISABOT_OBSERVER_TIMER",
  "CHISABOT_OBSERVER_DIR",
  "CHISABOT_APP_CONTAINER",
  "CHISABOT_GATEWAY_CONTAINER",
  "CHISABOT_DSH_TELEMETRY",
  "CHISABOT_DSH_SESSION_LOG",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  // Read in deploy scripts / runtime/dsh / agent-computer / app build / local tooling.
  "SL_ENABLED",
  "DO_NOT_TRACK",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "VITE_MAGPIE_MANAGEMENT_URL",
  "ACTION_TIMEOUT_MS",
  "COMPUTER_SHELL_ENV",
  "COMPUTER_BROWSER_BACKEND",
  "COMPUTER_BROWSER_MODE",
  "COMPUTER_BOT_ID",
  "CHISABOT_LOCAL_COMPUTER_DIR",
]);

/**
 * Names documented only to record that they are removed or were never real,
 * so that reusing them fails visibly. Kept in sync with §10 of the doc.
 */
export const REMOVED_DOC_KEYS: ReadonlySet<string> = new Set([
  "CHISABOT_ORGANIZATION_AUTH_URL",
  "CHISABOT_APP_DIST_DIR",
  "CHISABOT_BOT_FACTORY_MAX_DEPTH",
  "CHISABOT_BOT_FACTORY_MAX_PER_USER",
  "CHISABOT_BOT_HANDOFF_MAX_DEPTH",
  "CHISABOT_BOT_HANDOFF_MAX_PER_RUN",
]);

export function parseDocumentedKeys(markdown: string): Set<string> {
  const keys = new Set<string>();
  for (const match of markdown.matchAll(/`([A-Z][A-Z0-9_]{1,})`/g)) {
    keys.add(match[1] as string);
  }
  return keys;
}

export function parseEnvExampleKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const match of text.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]+)=/gm)) {
    keys.add(match[1] as string);
  }
  return keys;
}

export type DocsConfigInput = {
  codeKeys: Iterable<string>;
  documentedKeys: Iterable<string>;
  envExampleKeys: Iterable<string>;
  internalKeys?: ReadonlySet<string>;
  externalKeys?: ReadonlySet<string>;
  removedKeys?: ReadonlySet<string>;
};

export function findDocsConfigViolations(
  input: DocsConfigInput,
): DocsConfigViolation[] {
  const internal = input.internalKeys ?? INTERNAL_RUNTIME_KEYS;
  const external = input.externalKeys ?? EXTERNAL_DOC_KEYS;
  const removed = input.removedKeys ?? REMOVED_DOC_KEYS;
  const code = new Set(input.codeKeys);
  const documented = new Set(input.documentedKeys);
  const example = new Set(input.envExampleKeys);
  const violations: DocsConfigViolation[] = [];

  for (const key of code) {
    if (documented.has(key) || internal.has(key)) continue;
    violations.push({
      kind: "undocumented-code-key",
      key,
      message: `code reads ${key} but docs/configuration.md does not document it (add a row, or add it to INTERNAL_RUNTIME_KEYS if it is not deployment config)`,
    });
  }

  for (const key of documented) {
    if (code.has(key) || external.has(key) || removed.has(key)) continue;
    violations.push({
      kind: "phantom-doc-key",
      key,
      message: `docs/configuration.md declares ${key} but no code reads it (fix the doc, or add it to EXTERNAL_DOC_KEYS if it is read outside server/src)`,
    });
  }

  for (const key of example) {
    if (removed.has(key)) {
      violations.push({
        kind: "env-example-removed",
        key,
        message: `.env.example still lists ${key}, which is documented as removed`,
      });
    }
    if (!documented.has(key)) {
      violations.push({
        kind: "env-example-undocumented",
        key,
        message: `.env.example sets ${key} but docs/configuration.md does not document it`,
      });
    }
  }

  for (const key of removed) {
    if (!documented.has(key)) {
      violations.push({
        kind: "removed-key-not-noted",
        key,
        message: `${key} is registered as removed but docs/configuration.md no longer mentions it (drop it from REMOVED_DOC_KEYS or restore the removal note)`,
      });
    }
  }

  for (const key of external) {
    if (!documented.has(key)) {
      violations.push({
        kind: "stale-registry-key",
        key,
        message: `${key} is in EXTERNAL_DOC_KEYS but is no longer documented (remove it from the registry)`,
      });
    }
  }

  return violations;
}

export function collectRepoViolations(root: string = ROOT): DocsConfigViolation[] {
  return findDocsConfigViolations({
    codeKeys: extractServerEnvKeys(),
    documentedKeys: parseDocumentedKeys(
      readFileSync(path.join(root, "docs/configuration.md"), "utf8"),
    ),
    envExampleKeys: parseEnvExampleKeys(
      readFileSync(path.join(root, ".env.example"), "utf8"),
    ),
  });
}

function main(): number {
  const violations = collectRepoViolations();
  if (violations.length > 0) {
    console.error(
      `docs-config check failed with ${violations.length} violation(s):`,
    );
    for (const violation of violations) {
      console.error(`  [${violation.kind}] ${violation.key} — ${violation.message}`);
    }
    return 1;
  }
  console.log(
    "OK: docs/configuration.md and .env.example match the environment keys the server reads.",
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
