<p align="center">
  <img src="docs/images/logo.png" width="132" height="132" alt="ChisaBot logo">
</p>

<h1 align="center">ChisaBot</h1>

<p align="center"><b>Self-hosted AI workspace</b><br>Organize everyday work through persistent Bot contacts, tool approvals, local agents, and cloud browser execution.<br>Available on Web · Windows / macOS desktop · Android · browser extension.</p>

<p align="center"><a href="README.md">简体中文</a> · English</p>

---

## What is it

ChisaBot is an AI workspace you can deploy on your own server or computer. Each Bot is a long-lived contact that keeps conversations, memories, skills, and scheduled tasks. When it needs to act, it can call local agents, cloud browsers, connectors, and device capabilities, and asks for your approval before high-risk actions.

It fits scenarios such as:

- **Personal and team assistant**: keep everyday Q&A, research, writing, and coding collaboration in one workspace, with exportable and deletable history and memories.
- **Automation and scheduled tasks**: let Bots inspect, summarize, or remind you through scheduled tasks, event triggers, and workflows.
- **Controlled execution**: browser actions, file and command execution, and external connector calls go through policies, approvals, and audit logs; by default no data is sent to disabled telemetry endpoints.
- **Multi-platform use**: the Web workspace, Windows / macOS desktop app (local PGlite or remote server), Android app, and browser extension share the same account and data.

## Feature overview

- **Bot contacts**: multiple Bots, conversation threads, streaming replies, queues and interruptions, approval and question cards, attachments and previews.
- **Skills and memory**: built-in skill packs (engineering, research, verification, and user manual), custom skills, standing instructions, and long-term memory.
- **Automation**: scheduled tasks, event triggers, workflows, and task center.
- **Connections and extensions**: IM channels, MCP / connectors, model providers and fallbacks, browser extension.
- **Execution environment**: local agents, DSH runtime, policy-controlled browser, and sandbox workspace.
- **Account and data**: export personal data and delete your account from Settings; see [Data retention](docs/data-retention.md) for retention and audit policies.
- **Self-hosting and updates**: Docker Compose, PostgreSQL / PGlite, online updates, desktop and Android distribution.

> Screenshots and UI previews: the repository currently ships only `docs/images/logo.png`; release pages and the docs site will add UI screenshots with each release rather than keeping stale images in the README.

## Download and install

- **Desktop / Android / browser extension**: download the latest assets from [GitHub Releases](https://github.com/ChisaAlter/ChisaBot/releases) (Windows NSIS, macOS DMG, split Android APKs, extension package, and `SHA256SUMS.txt`).
- **Self-hosted server**: use `deploy/compose.yaml` in the repository or follow the [deployment guide](docs/deploy.md) (Chinese) to deploy manually.
- **Upgrading from an older version**: read the [upgrade guide](docs/upgrade.md) and [data retention](docs/data-retention.md) first, then follow [online updates](docs/online-update.md) (Chinese).

## Quick start

### Requirements

- **Bun** `1.3.14`
- **Node.js** `>= 24.9` (DSH runtime and desktop packaging)
- **PostgreSQL** (with the `pgvector` extension; desktop local mode can use built-in PGlite)

### Local development

```sh
# 1. Install workspace dependencies (--linker hoisted is required for shared/ resolution)
bun install --frozen-lockfile --omit=peer --linker hoisted

# 2. Standalone subprojects are outside the root workspace. agent-computer participates in bun run check.
(cd agent-computer && bun install --frozen-lockfile --omit=peer)
npm ci --prefix runtime/dsh
# Desktop tests also need PC dependencies
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix pc

# 3. Prepare environment variables and run database migrations (including runtime tables)
[ -f .env ] || cp .env.example .env
# Set DATABASE_URL in the root .env; make sure the database exists and supports the vector extension
bun --env-file=.env server/scripts/migrate.ts

# 4. Start the frontend and backend dev servers
bun run dev
```

Open `http://localhost:3010` by default; the dev proxy forwards API requests to `3001`. Dev servers and migrations share the root `.env`. Container deployments read `deploy/.env`; see the [deployment guide](docs/deploy.md) (Chinese) for database modes and [configuration reference](docs/configuration.md) (Chinese) for all environment variables.

### Quality gates and tests

Running `bun install --frozen-lockfile --omit=peer --linker hoisted` locally (or `.agents/setup.sh`) runs the cross-platform `prepare` script `bun scripts/setup-githooks.ts`, which enables the repository's `.githooks/pre-commit` when `core.hooksPath` is not customized. On each `git commit` it runs `bun scripts/pre-commit.ts` against staged files with `biome check --formatter-enabled=false --error-on-warnings` and `bun run check:arch`. To keep commits fast the hook skips full `typecheck`; still run `bun run check` before opening a PR.

```sh
# Enable or rerun the pre-commit hook manually
git config core.hooksPath .githooks
bun scripts/pre-commit.ts

# Full static check before a PR: 7 steps in parallel (typecheck, 0-warning Biome lint, AST architecture gate, i18n, version parity, leak scan, data format)
bun run check

# Formal BFS proofs and property tests for high-risk state machines
bun run test:formal

# Per-surface unit and regression tests
bun run test:server
bun run test:app
bun run test:pc

# Frontend production build (generate:app-config + Vite bundle)
bun run --filter app build

# Third-party license report and compliance check
bun run license:report
bun run check:licenses
```

## Documentation

| Document | Scope |
| --- | --- |
| [Help center (English)](docs/help/en/README.md) | Getting started, features, FAQ, troubleshooting, and known issues |
| [Getting started](docs/help/en/getting-started.md) · [Features](docs/help/en/features.md) | First sign-in, onboarding, Bot chats, skills, automation, and settings |
| [FAQ](docs/help/en/faq.md) · [Troubleshooting](docs/help/en/troubleshooting.md) | Sign-in, models, connectors, updates, and data issues |
| [Configuration reference](docs/configuration.md) (Chinese) | Environment variables, defaults, scopes, and security guidance |
| [Architecture](docs/architecture.md) (Chinese) | Dependency boundaries across Web, server, DSH plugins, device nodes, and Android |
| [IM integration](docs/im.md) · [Automation](docs/automation.md) (Chinese) | Message channels, scheduled tasks, event triggers, and workflows |
| [Online updates](docs/online-update.md) · [Upgrade guide](docs/upgrade.md) (Chinese) | Check the current version and distinguish web refresh, client install, and server updates |
| [Deployment guide](docs/deploy.md) (Chinese) | Container deployment (Docker + s6), PostgreSQL / PGlite migration, DSH runtime, public gateway, backup, and rollback |
| [Data retention](docs/data-retention.md) (Chinese) | Retention policies for conversations, events, audit logs, attachments, and account deletion |
| [Release guide](docs/release.md) · [Release checklist](docs/release-checklist.md) (Chinese) | PC dual-platform, Android split signing, server online updates, and device checks |
| [Support and SLA](docs/support/sla.md) · [Status](docs/support/status.md) · [Incident response](docs/support/incident-response.md) (Chinese) | Support channels, response expectations, status, and security incident handling |
| [Legal documents (English)](docs/legal/en/TERMS.md) | Terms of Service, Privacy Policy, DPA, Cookie Policy, Refund Policy, and EULA templates (legal review required) |
| [Third-party notices](docs/THIRD_PARTY_NOTICES.md) · [License summary](docs/licenses/summary.md) · [SBOM](docs/licenses/sbom.json) | Third-party components, source acknowledgements, and machine-readable license inventory |
| [AGENTS.md](AGENTS.md) (Chinese) | Project engineering red lines, command gates, runtime traps, and formal verification requirements |
| [Changelog](CHANGELOG.md) · [Design index](DESIGN.md) (Chinese) | Release notes and historical design sections referenced by source comments |

## Core modules

| Path | Responsibility |
| --- | --- |
| `app/` | React 19 + TanStack Router / Query web workspace (unidirectional data layer, shared by desktop shell and mobile) |
| `server/` | Hono server API, turn runtime, three-layer plugin governance, `local-agents` scheduling, approvals, and model routing |
| `shared/` | Cross-platform types, protocol constants, security boundary helpers, and BFS state-machine model checker |
| `runtime/dsh/` | Modular conversation kernel runtime plugin based on Node.js and `@deepseek-ai/dsh` |
| `agent-computer/` | Playwright Chromium browser and sandbox workspace service governed by gateway policy and audit |
| `pc/` | Windows / macOS Electron desktop client (embedded local PGlite server, SSH tunnel, or direct remote connection) |
| `android/` | Kotlin + Jetpack Compose client (native NSH chat layer + WebScreen fallback) |
| `browser-extension/` | Desktop browser companion extension |
| `examples/zh-CN/` | Default built-in Chinese tenant and role configuration pack |
| `deploy/`, `docker/` | Container compose orchestration, s6 process tree, auth gateway, host online updater, and ops scripts |

## Help, support, and security

- For usage questions, start with the [help center](docs/help/en/README.md) and [FAQ](docs/help/en/faq.md); if that doesn't solve it, follow [SUPPORT.md](SUPPORT.md) to open an issue.
- Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md); don't post exploit details publicly.
- For contributions, read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).

## Legal and privacy

- [Terms of Service](docs/legal/en/TERMS.md) · [Privacy Policy](docs/legal/en/PRIVACY.md) · [Data Processing Agreement](docs/legal/en/DPA.md) · [Cookie Policy](docs/legal/en/COOKIE.md) · [Refund Policy](docs/legal/en/REFUND.md) · [EULA](docs/legal/en/EULA.md)
- [Trust Center](docs/legal/en/TRUST.md) · [Security Whitepaper](docs/legal/en/SECURITY_WHITEPAPER.md) · [Subprocessor List](docs/legal/en/SUBPROCESSORS.md) · [Incident Response and Breach Notification](docs/legal/en/INCIDENT_RESPONSE.md)
- These documents are **templates** with `[placeholder]` entity details; they must be reviewed by legal counsel and updated with the actual operating entity, contact details, and governing jurisdiction before release.
- For self-hosted deployments, the data controller is usually the person or organization running the instance. DSH telemetry is off by default; see [data retention](docs/data-retention.md) (Chinese).

## Open-source license

This project is open source under the [MIT License](LICENSE); see [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md) for third-party components, source acknowledgements, and brand assets, [docs/licenses/sbom.json](docs/licenses/sbom.json) for the machine-readable inventory, and [docs/licenses/summary.md](docs/licenses/summary.md) for the summary.
