# AGENTS.md — ChisaBot

## Commands & Runtime Traps

- Fast gate: `bun run check` (typecheck + 0-warning Biome lint + architecture/data-access/layout/formal guards).
- Tests: `bun run test:server`, `bun run test:app` (isolated runner — do not substitute bare `bun test app/tests`), `bun run test:formal`. Avoid `bun run test` / `test:ci` locally (20+ min).
- DB integration tests require `TEST_DATABASE_URL` (pgvector) migrated via `DATABASE_URL=<url> bun server/scripts/migrate.ts`.
- Bun timer trap: if `AbortSignal.timeout` is the only active timer in a test, it hangs; attach a fallback `setTimeout`.
- Bun#9882: `node:http` `upgrade` sockets are dead in tests; build WS/Upgrade test servers with `node:net`.

## Domain Judgment Calls

- `server/src/plugins/store.ts`: preserve 3-layer separation (`grant` / `policy` / `audit`); do not merge layers.
- `server/src/local-conversations.ts` & `conversation-runtime.ts`: turn lease / stop / recovery deadlock zone; keep changes minimal with regression tests.
- `server/src/index.ts`: wiring root only; place business logic in dedicated service modules.
- `pc/src/update-*.js`: changes must verify the `previous -> current` self-update chain.
- Security boundary: wrap untrusted external content entering model prompts with `markUntrusted`; never trust bot/user identity from request bodies (rely on signed assertions).
- High-risk state machines (concurrency locks, multi-layer auth, one-shot CAS approvals, reconnect sync ledgers) require a `formal-*.test.ts` BFS proof (`shared/verification/model-checker.ts`) + `fast-check` property test.
