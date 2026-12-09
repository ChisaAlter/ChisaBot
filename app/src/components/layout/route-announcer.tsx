import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useDocumentSync } from "@/hooks";
import { APP_TITLE } from "@/lib/page-title";

type MetaEntry = { title?: string } | undefined;

function resolveMatchTitle(
  matches: ReadonlyArray<{ meta?: ReadonlyArray<MetaEntry> }>,
): string {
  for (let i = matches.length - 1; i >= 0; i--) {
    const meta = matches[i]?.meta;
    if (!meta) continue;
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
 * Synchronizes the resolved TanStack Router head title with `document.title`
 * (keeping `index.html`'s static `<title>` as the pre-hydration fallback) and
 * announces client-side route transitions to screen readers via a polite live region.
 */
export function RouteAnnouncer() {
  const { pathname, title } = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      title: resolveMatchTitle(
        state.matches as ReadonlyArray<{ meta?: ReadonlyArray<MetaEntry> }>,
      ),
    }),
  });

  useDocumentSync(title, (doc, nextTitle) => {
    if (nextTitle && doc.title !== nextTitle) {
      doc.title = nextTitle;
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
