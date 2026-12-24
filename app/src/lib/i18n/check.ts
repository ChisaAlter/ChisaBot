/**
 * Pure checks behind `scripts/check-i18n.ts` and the i18n unit tests.
 * No filesystem or DOM access so both the script and tests can import it.
 */
export type I18nIssueKind =
  | "missing-translation"
  | "extra-translation"
  | "empty-value"
  | "unknown-source-key";

export type I18nIssue = {
  kind: I18nIssueKind;
  key: string;
  detail: string;
};

export function findDictionaryIssues(
  source: Record<string, string>,
  target: Record<string, string>,
  sourceName = "zh-CN",
  targetName = "en",
): I18nIssue[] {
  const issues: I18nIssue[] = [];
  for (const [key, value] of Object.entries(source)) {
    const sourceEmpty = !value.trim();
    if (sourceEmpty) {
      issues.push({
        kind: "empty-value",
        key,
        detail: `${sourceName} value is empty`,
      });
    }
    if (!Object.hasOwn(target, key)) {
      issues.push({
        kind: "missing-translation",
        key,
        detail: `missing in ${targetName}`,
      });
    } else if (!sourceEmpty && !target[key]?.trim()) {
      issues.push({
        kind: "empty-value",
        key,
        detail: `${targetName} value is empty`,
      });
    }
  }
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) {
      issues.push({
        kind: "extra-translation",
        key,
        detail: `not present in ${sourceName}`,
      });
    }
  }
  return issues;
}

const STATIC_CALL_PATTERN =
  /\b(?:t|pageHeadKey)\(\s*(?:"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)'|`([A-Za-z0-9_.-]+)`)/g;

/** Extract statically written message keys from `t("...")` and `pageHeadKey("...")` calls. */
export function extractStaticMessageKeys(source: string): string[] {
  const keys = new Set<string>();
  for (const match of source.matchAll(STATIC_CALL_PATTERN)) {
    const key = match[1] ?? match[2] ?? match[3];
    if (key) keys.add(key);
  }
  return [...keys];
}

export function findUnknownSourceKeys(
  sources: ReadonlyArray<{ file: string; text: string }>,
  dictionary: Record<string, string>,
): I18nIssue[] {
  const issues: I18nIssue[] = [];
  for (const { file, text } of sources) {
    for (const key of extractStaticMessageKeys(text)) {
      if (!Object.hasOwn(dictionary, key)) {
        issues.push({
          kind: "unknown-source-key",
          key,
          detail: `referenced in ${file} but missing from zh-CN`,
        });
      }
    }
  }
  return issues;
}
