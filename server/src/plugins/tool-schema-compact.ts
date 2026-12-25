/**
 * Lossless JSON Schema compaction for model-facing tool definitions.
 *
 * Strips non-semantic metadata (`$schema`, `$id`, `$comment`, `$vocabulary`), empty
 * `required: []`, and `title` fields that merely restate their property key. Every
 * type, enum, const, default, example, and constraint is preserved verbatim.
 */

const STRIP_KEYS = new Set(["$schema", "$id", "$comment", "$vocabulary"]);

const SINGLE_SUBSCHEMA_KEYS = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

const ARRAY_SUBSCHEMA_KEYS = new Set([
  "prefixItems",
  "allOf",
  "anyOf",
  "oneOf",
]);

const MAP_SUBSCHEMA_KEYS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTitleKey(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, "");
}

function compactNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactNode);
  if (!isRecord(node)) return node;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (STRIP_KEYS.has(key)) continue;
    if (key === "required" && Array.isArray(value) && value.length === 0) {
      continue;
    }
    if (key === "description" && typeof value === "string") {
      out[key] = value.trim();
      continue;
    }
    if (MAP_SUBSCHEMA_KEYS.has(key) && isRecord(value)) {
      const mapped: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value)) {
        let compacted = compactNode(child);
        if (
          key === "properties" &&
          isRecord(compacted) &&
          typeof compacted.title === "string" &&
          normalizeTitleKey(compacted.title) === normalizeTitleKey(name)
        ) {
          const { title: _title, ...rest } = compacted;
          compacted = rest;
        }
        mapped[name] = compacted;
      }
      out[key] = mapped;
      continue;
    }
    if (SINGLE_SUBSCHEMA_KEYS.has(key)) {
      if (Array.isArray(value)) {
        out[key] = value.map(compactNode);
      } else if (isRecord(value) || typeof value === "boolean") {
        out[key] = compactNode(value);
      } else {
        out[key] = value;
      }
      continue;
    }
    if (ARRAY_SUBSCHEMA_KEYS.has(key) && Array.isArray(value)) {
      out[key] = value.map(compactNode);
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function compactToolSchema(schema: unknown): unknown {
  return compactNode(schema);
}
