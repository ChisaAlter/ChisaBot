import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import { Button } from "@/components/ui/button";
import { verifyEmailWithToken } from "@/lib/auth/client";
import { appConfig } from "@/lib/generated/application-config";
import { pageHead } from "@/lib/page-title";

export type VerifyEmailSearch = { token?: string };

export function parseVerifyEmailSearch(
  search: Record<string, unknown>,
): VerifyEmailSearch {
  const token =
    typeof search.token === "string" && search.token.trim()
      ? search.token.trim()
      : undefined;
  return token ? { token } : {};
}

export const Route = createFileRoute("/verify-email")({
  head: () => pageHead("验证邮箱"),
  validateSearch: parseVerifyEmailSearch,
  component: VerifyEmailScreen,
});

function VerifyEmailScreen({
  verifyEmail = verifyEmailWithToken,
}: {
  verifyEmail?: typeof verifyEmailWithToken;
} = {}) {
  const search = Route.useSearch();
  const [status, setStatus] = useState<"verifying" | "success" | "error">(
    search.token ? "verifying" : "error",
  );
  const [message, setMessage] = useState(
    search.token ? "" : "验证链接无效或已过期。",
  );

  useEffect(() => {
    if (!search.token) return;
    let cancelled = false;
    verifyEmail(search.token)
      .then(() => {
        if (cancelled) return;
        setStatus("success");
        setMessage("邮箱已验证，现在可以登录了。");
      })
      .catch((caughtError: unknown) => {
        if (cancelled) return;
        setStatus("error");
        setMessage(
          caughtError instanceof Error
            ? caughtError.message
            : "邮箱验证失败，请重试。",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [search.token, verifyEmail]);

  return (
    <>
      <SkipToMainLink />
      <main
        className="entry-screen flex min-h-dvh w-full flex-col items-center justify-center p-4 outline-none"
        id={MAIN_CONTENT_ID}
        tabIndex={-1}
      >
        <div
          className="auth-card flex w-full max-w-[420px] flex-col gap-4 px-5 py-8 sm:px-8 sm:py-10"
          data-surface="elevated"
        >
          <h1 className="text-center font-semibold text-2xl tracking-tight">
            {"验证 "}
            {appConfig.brand.productName}
            {" 邮箱"}
          </h1>
          <p
            className={
              status === "error"
                ? "break-words [overflow-wrap:anywhere] rounded-lg bg-destructive/10 px-3 py-2 text-center text-sm text-destructive"
                : "rounded-lg bg-muted/60 px-3 py-2 text-center text-sm text-muted-foreground"
            }
            data-testid="verify-email-status"
            role={status === "error" ? "alert" : "status"}
          >
            {status === "verifying" ? "正在验证邮箱…" : message}
          </p>
          <Button
            onClick={() => window.location.assign("/sign")}
            type="button"
            variant="outline"
          >
            {"前往登录"}
          </Button>
        </div>
      </main>
    </>
  );
}
