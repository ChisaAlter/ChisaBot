import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useDocumentSync } from "@/hooks";
import { hasMessage, type Locale, t, useLocale } from "@/lib/i18n";
import {
  APP_TITLE,
  formatPageTitle,
  getDynamicPageTitle,
  PAGE_TITLE_KEY_META,
  useDynamicPageTitle,
} from "@/lib/page-title";

type MetaEntry =
  | { title?: string; name?: string; content?: string }
  | undefined;

function resolveMatchTitle(
  matches: ReadonlyArray<{ meta?: ReadonlyArray<MetaEntry> }>,
  locale: Locale,
): string {
  for (let i = matches.length - 1; i >= 0; i--) {
    const meta = matches[i]?.meta;
    if (!meta) continue;
    for (let j = meta.length - 1; j >= 0; j--) {
      const entry = meta[j];
      if (
        entry?.name === PAGE_TITLE_KEY_META &&
        typeof entry.content === "string" &&
        hasMessage(entry.content)
      ) {
        return formatPageTitle(t(entry.content, undefined, locale));
      }
    }
    for (let j = meta.length - 1; j >= 0; j--) {
      const title = meta[j]?.title;
      if (typeof title === "string" && title.trim().length > 0) {
        return title;
      }
    }
  }
  return APP_TITLE;
}

/**
 * Synchronizes the resolved TanStack Router head title (or active leaf dynamic title)
 * with `document.title` and announces route transitions via a polite live region.
 */
export function RouteAnnouncer() {
  const locale = useLocale();
  const { pathname, routeTitle } = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      routeTitle: resolveMatchTitle(
        state.matches as ReadonlyArray<{ meta?: ReadonlyArray<MetaEntry> }>,
        locale,
      ),
    }),
  });
  const dynamicTitle = useDynamicPageTitle(pathname);
  const title = dynamicTitle ?? routeTitle;

  // Include routeTitle in the sync key so when TanStack Router's <HeadContent /> finishes
  // mounting a route-level <title>, RouteAnnouncer re-asserts any active dynamic override.
  useDocumentSync(`${pathname}\0${routeTitle}\0${title}`, (doc) => {
    const liveDynamic = getDynamicPageTitle();
    const resolved =
      liveDynamic && liveDynamic.pathname === pathname
        ? liveDynamic.title
        : title;
    if (resolved && doc.title !== resolved) {
      doc.title = resolved;
    }
  });

  const previousRef = useRef<{ pathname: string; title: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    const prev = previousRef.current;
    previousRef.current = { pathname, title };
    if (!prev) return;
    if (prev.pathname !== pathname || prev.title !== title) {
      setAnnouncement(title);
    }
  }, [pathname, title]);

  return (
    <div
      aria-atomic="true"
      aria-live="polite"
      className="sr-only"
      data-testid="route-announcer"
      role="status"
    >
      {announcement}
    </div>
  );
}
