import type { Database } from "./client";

type DrizzleClientWrapper = (client: Database["$client"]) => Database;

let registeredWrapper: DrizzleClientWrapper | undefined;

/**
 * Registers the runtime-specific Drizzle wrapper for raw `$client` handles (used by `db/client.ts`
 * on Bun SQL so shared modules like `conversations/inbox-message.ts` never import `drizzle-orm/bun-sql`).
 */
export function registerSqlClientDrizzleWrapper(
  wrapper: DrizzleClientWrapper,
): void {
  registeredWrapper = wrapper;
}

/**
 * Wraps a raw `$client` transaction or connection handle as a Drizzle `Database`.
 * Prefers embedded PGlite's `asDrizzle()` hook when present, falling back to the registered Bun SQL wrapper.
 */
export function wrapSqlClientAsDrizzle(client: Database["$client"]): Database {
  const embedded = (client as unknown as { asDrizzle?: () => Database })
    .asDrizzle;
  if (typeof embedded === "function") {
    return embedded();
  }
  if (!registeredWrapper) {
    throw new Error(
      "No SQL client Drizzle wrapper is registered for this runtime.",
    );
  }
  return registeredWrapper(client);
}
