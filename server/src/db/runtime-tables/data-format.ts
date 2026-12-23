import type { UnsafeSqlRunner } from "./types";

export const DATA_FORMAT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_data_format (
  id integer PRIMARY KEY CHECK (id = 1),
  format integer NOT NULL,
  written_by text NOT NULL,
  written_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function ensureDataFormatTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(DATA_FORMAT_SCHEMA_SQL);
}
