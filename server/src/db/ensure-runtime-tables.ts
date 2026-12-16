/**
 * Compatibility barrel re-exporting unified runtime table DDL modules from `./runtime-tables`.
 *
 * Add or modify runtime schemas in the matching domain module under `server/src/db/runtime-tables/`
 * (including `chisabot_usage_events` cache/timing columns via `./runtime-tables/usage-events`).
 */

export * from "./runtime-tables";
export {
  ensureUsageEventsTable,
  USAGE_EVENTS_CACHE_TIMING_MIGRATION_SQL,
  USAGE_EVENTS_SCHEMA_SQL,
} from "./runtime-tables/usage-events";
