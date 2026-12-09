/**
 * Pure client-side helpers for personal prompt templates:
 * - `{{name}}` and `{{name|default}}` placeholder parsing & substitution
 * - slug / title / description / content validation matching server rules
 * - `/` menu description formatting so templates stay distinct from `/side` and skill chips
 */

export const PROMPT_TEMPLATES_MAX = 200;
export const PROMPT_TEMPLATE_CONTENT_MAX = 4000;
export const PROMPT_TEMPLATE_SLUG_MAX = 64;
export const PROMPT_TEMPLATE_TITLE_MAX = 120;
export const PROMPT_TEMPLATE_DESCRIPTION_MAX = 300;
export const PROMPT_TEMPLATE_SLUG_REGEX = /^[a-z0-9_-]{1,64}$/;
export const RESERVED_TEMPLATE_SLUGS = new Set(["side"]);

const TEMPLATE_VAR_PATTERN = /\{\{\s*([^{}|]+?)(?:\|([^{}]*))?\s*\}\}/g;

export type PromptTemplateVariable = {
  name: string;
  defaultValue: string;
};

export type PromptTemplateValidationInput = {
  slug: string;
  title: string;
  description?: string;
  content: string;
};

export type PromptTemplateValidationErrors = {
  slug?: string;
  title?: string;
  description?: string;
  content?: string;
};

/**
 * Strips leading `/` and surrounding whitespace from a raw slug input.
 */
export function normalizeTemplateSlug(raw: string): string {
  return raw.trim().replace(/^\/+/, "");
}

/**
 * Parses unique `{{name}}` and `{{name|default}}` placeholders from template content
 * in order of first appearance. When a variable appears multiple times, the first
 * non-empty default value wins.
 */
export function parseTemplateVariables(
  content: string,
): PromptTemplateVariable[] {
  const byName = new Map<string, PromptTemplateVariable>();
  const regex = new RegExp(TEMPLATE_VAR_PATTERN.source, "g");

  for (const match of content.matchAll(regex)) {
    const name = match[1]?.trim() ?? "";
    if (!name) continue;
    const defaultValue = match[2] !== undefined ? match[2].trim() : "";
    const existing = byName.get(name);
    if (!existing) {
      byName.set(name, { name, defaultValue });
    } else if (!existing.defaultValue && defaultValue) {
      existing.defaultValue = defaultValue;
    }
  }

  return [...byName.values()];
}

/**
 * Substitutes `{{name}}` and `{{name|default}}` placeholders with provided values,
 * falling back to each placeholder's inline default when a value is not provided.
 */
export function renderPromptTemplate(
  content: string,
  values: Readonly<Record<string, string>>,
): string {
  const regex = new RegExp(TEMPLATE_VAR_PATTERN.source, "g");
  return content.replace(regex, (raw, rawName: string, rawDefault?: string) => {
    const name = rawName?.trim() ?? "";
    if (!name) return raw;
    if (Object.hasOwn(values, name)) {
      return values[name] ?? "";
    }
    return rawDefault !== undefined ? rawDefault.trim() : "";
  });
}

/**
 * Validates template form input on the client using the same constraints enforced by the server.
 */
export function validatePromptTemplateInput(
  input: PromptTemplateValidationInput,
  existingSlugs: ReadonlySet<string>,
): PromptTemplateValidationErrors {
  const errors: PromptTemplateValidationErrors = {};
  const slug = normalizeTemplateSlug(input.slug);
  if (!slug) {
    errors.slug = "触发词不能为空。";
  } else if (!PROMPT_TEMPLATE_SLUG_REGEX.test(slug)) {
    errors.slug = `触发词仅支持小写字母、数字、连字符和下划线，最长 ${PROMPT_TEMPLATE_SLUG_MAX} 个字符。`;
  } else if (RESERVED_TEMPLATE_SLUGS.has(slug)) {
    errors.slug = `触发词 /${slug} 为系统保留指令，请换一个名称。`;
  } else if (existingSlugs.has(slug)) {
    errors.slug = `触发词 /${slug} 已经存在。`;
  }

  const title = input.title.replace(/\s+/g, " ").trim();
  if (!title) {
    errors.title = "模板标题不能为空。";
  } else if ([...title].length > PROMPT_TEMPLATE_TITLE_MAX) {
    errors.title = `模板标题最长 ${PROMPT_TEMPLATE_TITLE_MAX} 字。`;
  }

  const description = (input.description ?? "").replace(/\s+/g, " ").trim();
  if ([...description].length > PROMPT_TEMPLATE_DESCRIPTION_MAX) {
    errors.description = `模板简介最长 ${PROMPT_TEMPLATE_DESCRIPTION_MAX} 字。`;
  }

  const content = input.content.replace(/\r\n/g, "\n").trim();
  if (!content) {
    errors.content = "模板内容不能为空。";
  } else if ([...content].length > PROMPT_TEMPLATE_CONTENT_MAX) {
    errors.content = `模板内容最长 ${PROMPT_TEMPLATE_CONTENT_MAX} 字。`;
  }

  return errors;
}

/**
 * Formats the description shown in the `/` slash menu so personal prompt templates
 * remain distinct from `/side` and skill chips and stay searchable by title and description.
 */
export function formatTemplateCommandDescription(template: {
  title: string;
  description?: string;
}): string {
  const desc = template.description?.trim();
  return desc ? `模板 · ${template.title} — ${desc}` : `模板 · ${template.title}`;
}
