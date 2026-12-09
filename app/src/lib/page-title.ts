export const APP_TITLE = "ChisaBot";

/**
 * Formats a page title as `<Page Name> · ChisaBot` (WCAG 2.2 SC 2.4.2 / Technique G88).
 * Falls back to `ChisaBot` when no page name is provided.
 */
export function formatPageTitle(pageName?: string): string {
  const trimmed = pageName?.trim();
  return trimmed ? `${trimmed} · ${APP_TITLE}` : APP_TITLE;
}

/**
 * Helper for TanStack Router `head()` route metadata definitions.
 */
export function pageHead(pageName?: string) {
  return {
    meta: [{ title: formatPageTitle(pageName) }],
  };
}
