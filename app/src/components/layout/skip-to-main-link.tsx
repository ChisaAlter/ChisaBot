import type * as React from "react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export const MAIN_CONTENT_ID = "main-content";

/**
 * Keyboard-focus-revealed skip link (WCAG 2.2 SC 2.4.1 / Technique G1).
 * Stays visually hidden until focused, then appears as a high-contrast pill
 * anchored at the top-left of the viewport and moves focus straight to `<main id="main-content">`.
 */
export function SkipToMainLink({
  targetId = MAIN_CONTENT_ID,
  label,
  className,
}: {
  targetId?: string;
  label?: string;
  className?: string;
}) {
  const t = useT();
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const target = document.getElementById(targetId);
    if (!target) return;
    event.preventDefault();
    target.focus();
  };

  return (
    <a
      className={cn(
        "sr-only",
        "focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-toast",
        "focus:inline-flex focus:items-center focus:rounded-full",
        "focus:bg-neutral-900 focus:px-3.5 focus:py-1.5 focus:font-medium focus:text-white focus:text-xs",
        "focus:shadow-md focus:outline-none",
        className,
      )}
      data-testid="skip-to-main-link"
      href={`#${targetId}`}
      onClick={handleClick}
    >
      {label ?? t("a11y.skipToMain")}
    </a>
  );
}
