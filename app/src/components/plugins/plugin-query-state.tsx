import type * as React from "react";
import { PageSkeleton } from "@/components/layout/page-shell";
import { ErrorCard } from "@/components/ui/skyglass";

export type PluginQueryStateProps = {
  isPending: boolean;
  isFetching?: boolean;
  error: unknown;
  hasData: boolean;
  title: React.ReactNode;
  fallbackDescription: string;
  onRetry: () => void;
  retryLabel?: string;
  skeletonRows?: number;
  skeletonTall?: boolean;
  className?: string;
  children?: React.ReactNode;
};

/**
 * Shared query-state wrapper for admin plugin routes:
 * - renders `PageSkeleton` (`aria-busy="true"`) while pending,
 * - renders `ErrorCard` (`role="alert"`, `presentUserError`, inline retry) when failed or data is absent,
 * - otherwise renders `children`.
 */
export function PluginQueryState({
  isPending,
  isFetching = false,
  error,
  hasData,
  title,
  fallbackDescription,
  onRetry,
  retryLabel = "重试",
  skeletonRows,
  skeletonTall,
  className,
  children,
}: PluginQueryStateProps) {
  if (isPending) {
    return <PageSkeleton rows={skeletonRows} tall={skeletonTall} />;
  }

  if (error || !hasData) {
    return (
      <ErrorCard
        className={className}
        error={error ?? null}
        fallbackDescription={fallbackDescription}
        onRetry={() => {
          if (!isFetching) onRetry();
        }}
        retryLabel={isFetching ? "重试中…" : retryLabel}
        title={title}
      />
    );
  }

  return <>{children}</>;
}
