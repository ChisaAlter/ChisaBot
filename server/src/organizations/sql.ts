import type { Database } from "../db/client";

const tablePresence = new WeakMap<object, Promise<boolean>>();

/**
 * Whether the organization tables exist in this database.
 *
 * Runtime-created conversation tables are also used by focused tests that boot PGlite without
 * running migrations, so raw SQL that references `organization_members` must degrade to no
 * organization filter rather than fail with "relation does not exist".
 */
export function hasOrganizationMembersTable(
  database: Database,
): Promise<boolean> {
  const key = database as object;
  const cached = tablePresence.get(key);
  if (cached) return cached;
  const probe = database.$client
    .unsafe<{ present: boolean }[]>(
      "SELECT to_regclass('public.organization_members') IS NOT NULL AS present",
    )
    .then((rows) => Boolean(rows[0]?.present))
    .catch(() => false);
  tablePresence.set(key, probe);
  return probe;
}

export function organizationScopeSql(options: {
  hasTable: boolean;
  userParam: string;
  column?: string;
}): string {
  if (!options.hasTable) return "";
  const column = options.column ?? "organization_id";
  return `AND (${column} IS NULL OR ${column} = (
    SELECT organization_id FROM organization_members WHERE user_id = ${options.userParam}
    ORDER BY created_at LIMIT 1
  ))`;
}

export function organizationValueSql(options: {
  hasTable: boolean;
  userParam: string;
}): string {
  if (!options.hasTable) return "NULL";
  return `(
    SELECT organization_id FROM organization_members WHERE user_id = ${options.userParam}
    ORDER BY created_at LIMIT 1
  )`;
}
