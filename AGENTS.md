# AGENTS.md — ChisaBot

## Commands & Runtime Traps

- Fast gate: `bun run check` (`typecheck` + 0-warning Biome lint).
- App build: `bun run --filter app build` (runs `generate:app-config` + Vite build).
- Test suite status: legacy tests and patch guards have been purged and will be rebuilt after the architecture cleanup (do not recreate regex source-scanning patch guards).
- DB migrations: `DATABASE_URL=<url> bun server/scripts/migrate.ts` (PostgreSQL + pgvector).
- Bun timer trap: if `AbortSignal.timeout` is the only active timer in a test, it hangs; attach a fallback `setTimeout`.
- Bun#9882: `node:http` `upgrade` sockets are dead in tests; build WS/Upgrade test servers with `node:net`.

## Domain Judgment Calls

- `server/src/plugins/store.ts`: preserve 3-layer separation (`grant` / `policy` / `audit`); do not merge layers.
- `server/src/local-conversations.ts` & `conversation-runtime.ts`: turn lease / stop / recovery deadlock zone; keep changes minimal with regression tests.
- `server/src/index.ts`: wiring root only; place business logic in dedicated service modules.
- `pc/src/update-*.js`: changes must verify the `previous -> current` self-update chain.
- Security boundary: wrap untrusted external content entering model prompts with `markUntrusted`; never trust bot/user identity from request bodies (rely on signed assertions).
- High-risk state machines (concurrency locks, multi-layer auth, one-shot CAS approvals, reconnect sync ledgers) require a `formal-*.test.ts` BFS proof (`shared/verification/model-checker.ts`) + `fast-check` property test.
