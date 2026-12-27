# ChisaBot Security Whitepaper

> **Template notice**: This is a security whitepaper template for customer security reviews and procurement questionnaires, describing controls currently enforced by the code. Before public release, the operating entity should complete deployment forms, certification status, and contact information. Where documentation and code disagree, the code and tests prevail; report issues through [SECURITY.md](../../../SECURITY.md). [简体中文](../SECURITY_WHITEPAPER.md)

## 1. Product and deployment forms

ChisaBot is a server-centric, self-hosted AI workspace:

1. **Server deployment**: Hono API + PostgreSQL/pgvector (or embedded PGlite) + DSH runtime + browser/computer control service; the Web frontend is served by the same service, with PC/Android/browser extension clients connecting to it.
2. **Desktop local mode**: the Electron PC shell starts an embedded local server (PGlite + DSH) that listens only on loopback and uses a one-time local token and origin checks.
3. **Multi-client access**: Web, PC, Android, browser extension, IM adapters, device nodes, federation nodes, external MCP services, and plugins.

## 2. Authentication and authorization

- **OIDC single sign-on**: Better Auth enables Google / Microsoft / Okta OIDC (optional email domain restrictions); SSO deployments inherit the IdP's MFA policy.
- **Local sign-in gateway**: a standalone login service (`deploy/public/auth/server.ts`) provides argon2id password verification, `__Host-` session cookies (Secure / HttpOnly / SameSite=Lax), sign-in rate limiting, and one-time invite/reset links; in multi-account mode it passes identity and role version to the app through HMAC-signed identity headers.
- **Roles and least privilege**: `admin` / `user` roles; admin endpoints uniformly use `requireAdmin`; bot tool grants use the three-layer Grant → Policy → Audit store; federation strictly forbids remote auto-approval.
- **Single-user mode**: desktop local mode validates loopback origin and local token; single-user server mode accepts only loopback Host by default and rejects requests with forwarding headers, allowing remote access only with explicit `CHISABOT_SINGLE_USER_ALLOW_REMOTE=1`.

## 3. Data protection

- **Transport encryption**: public deployments provide HTTPS/TLS through a reverse proxy; under HTTPS the app sends HSTS, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, and an enforced CSP.
- **Encryption at rest**: deployment-level `KEY_ENCRYPTION_KEY` uses AES-256-GCM (random 12-byte IV) to encrypt model/connector/IM/MCP/push credentials and federation identity private keys; credential files use 0600 permissions, with atomic writes and symlink protection enforced by `file-hygiene.ts`.
- **Redaction**: public error text strips secrets, URL userinfo, internal addresses, and SQL; activity records are masked before storage; browser input/snapshots mask secrets; audit payloads recursively replace sensitive keys (token, password, secret, content, etc.) with `[REDACTED]`.
- **Data export and deletion**: users can export personal data as JSON (secrets, tokens, passwords, and binary content are excluded) and permanently delete their account; deletion cleans personal data in a transaction, while audit logs are retained under the retention policy and record `account.deleted`.

## 4. Audit and observability

- **Append-only audit**: the `audit_events` table is protected by database triggers that reject UPDATE and ordinary DELETE; expired rows may only be cleaned within a transaction that declares a retention window.
- **Coverage**: computer/browser actions (allow, deny, failure, stop), approval and rule changes, credential creation/rotation/revocation, bot lifecycle and handoff, MCP calls and discovery, component grants, workflows, account export/deletion, sign-in and denials, quota changes, audit export and retention policy changes, and sign-in gateway account/invite/password-reset operations (the gateway writes to local `gateway_audit` and pushes to the app audit table with automatic retry on failure).
- **Query and export**: administrators can filter by date range, actor, target type/ID, event type, and initiator type with cursor pagination; streaming export supports CSV / JSON / JSONL, and the export action itself is written as `audit.exported`.
- **Retention policy**: 365 days by default; administrators can change it in the admin console (1–3650 days) or explicitly keep data permanently; `AUDIT_RETENTION_DAYS` can override the default. Retention sweeps are coordinated by a single-instance advisory lock to avoid duplicate deletion across instances.
- **Health and budget**: `GET /api/admin/health` aggregates app, database, Magpie, computer nodes, DSH runtime, assistant signals, and budget counters; the admin Version & updates page provides a read-only health panel.

## 5. Untrusted content and outbound security

- **Prompt injection protection**: web pages, IM messages, connector responses, memory imports, and tool results are wrapped in `untrusted_data` envelopes and marked with turn taint; high-risk actions must pass approval gates.
- **Markdown rendering**: `rehype-harden` blocks remote images and `data:` images by default, allowing only same-origin paths to prevent leaking conversation content through image URLs.
- **SSRF and egress**: `guardedFetch` validates protocol, DNS resolution, and private addresses; the vault sends only to bound domains without following redirects and redacts secrets from responses; agent-computer provides site blocks, download, and egress policies.
- **Search and telemetry**: built-in DuckDuckGo/Bing HTML fetching is off by default; DSH upstream telemetry and session logs are off by default and sent only with explicit opt-in.

## 6. Supply chain and release security

- **Dependencies and images**: base image digests are pinned, `npm ci --ignore-scripts` is used, containers run as non-root; `bun audit` and repository leak scanning are part of local gates.
- **Update signature verification**: PC update manifests use Ed25519 verification; server auto-updates verify the target commit signature or signed release manifest before building; Android updates verify SHA-256 and signatures.
- **Release checksums**: release assets provide `SHA256SUMS.txt` and build provenance information.

## 7. Incident response and compliance

- See [Incident Response and Breach Notification](INCIDENT_RESPONSE.md) for incident triage, containment, investigation, notification, recovery, and retrospective.
- See the [Subprocessor List](SUBPROCESSORS.md) and [DPA](DPA.md) for subprocessors and cross-border transfers.
- See [Data retention and account deletion](../../data-retention.md) (Chinese) for retention and deletion.
- See the [Trust Center](TRUST.md) for the compliance roadmap (SOC 2 / ISO 27001 / MLPS / ICP).

## 8. Security verification

The repository provides local, repeatable security gates and tests (not dependent on hosted CI):

```sh
bun run check                 # 7 parallel steps: typecheck, Biome lint, AST architecture gate, i18n, version parity, leak scan, data format
bun run audit                 # dependency vulnerability gate
bun run check:leak            # repository leak/hygiene scan
bun run check:containers      # Dockerfile/trust-boundary static checks
bun run test:formal           # BFS model checking for high-risk state machines
bun run test:server           # server tests (audit, auth, SSRF, data format, etc.)
bun run test:app              # frontend tests
```

## 9. Contact and reporting

Report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/ChisaAlter/ChisaBot/security/advisories/new) or email `security@chisabot.dev` (PGP details in [SECURITY.md](../../../SECURITY.md)).
