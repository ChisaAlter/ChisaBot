import type { StarterTemplate } from "../../../../shared/starter-templates";
import { getLocale, hasMessage, type Locale, t } from "./index";

/**
 * Returns a copy of a starter template with its display/creation copy localized when translations
 * exist, falling back to the shared Chinese template for any missing key.
 */
export function localizeStarterTemplate(
  template: StarterTemplate,
  locale: Locale = getLocale(),
): StarterTemplate {
  const prefix = `starterTemplate.${template.id}`;
  const nameKey = `${prefix}.name`;
  if (!hasMessage(nameKey)) return template;
  const titleKey = `${prefix}.title`;
  const roleKey = `${prefix}.roleDescription`;
  const starterPrompts = template.starterPrompts.map((prompt, index) => {
    const tagKey = `${prefix}.prompt.${index}.tag`;
    const textKey = `${prefix}.prompt.${index}.text`;
    const tag = hasMessage(tagKey)
      ? t(tagKey, undefined, locale)
      : prompt.tag;
    const text = hasMessage(textKey)
      ? t(textKey, undefined, locale)
      : prompt.text;
    return {
      ...(tag ? { tag } : {}),
      text,
    };
  });
  return {
    ...template,
    name: t(nameKey, undefined, locale),
    title: hasMessage(titleKey) ? t(titleKey, undefined, locale) : template.title,
    roleDescription: hasMessage(roleKey)
      ? t(roleKey, undefined, locale)
      : template.roleDescription,
    starterPrompts,
  };
}
