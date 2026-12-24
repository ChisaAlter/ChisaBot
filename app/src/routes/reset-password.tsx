import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { resetPasswordWithToken } from "@/lib/auth/client";
import { appConfig } from "@/lib/generated/application-config";
import { pageHead } from "@/lib/page-title";
import { passwordStrengthProblem } from "../../../shared/password-policy";

export type ResetPasswordSearch = { token?: string };

export function parseResetPasswordSearch(
  search: Record<string, unknown>,
): ResetPasswordSearch {
  const token =
    typeof search.token === "string" && search.token.trim()
      ? search.token.trim()
      : undefined;
  return token ? { token } : {};
}

export const Route = createFileRoute("/reset-password")({
  head: () => pageHead("重置密码"),
  validateSearch: parseResetPasswordSearch,
  component: ResetPasswordScreen,
});

function ResetPasswordScreen({
  resetPassword = resetPasswordWithToken,
}: {
  resetPassword?: typeof resetPasswordWithToken;
} = {}) {
  const search = Route.useSearch();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const problem = password ? passwordStrengthProblem(password) : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !search.token) return;
    if (problem) {
      setError(problem);
      return;
    }
    if (password !== confirm) {
      setError("两次输入的密码不一样。");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await resetPassword(search.token, password);
      setDone(true);
      setPassword("");
      setConfirm("");
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "重置密码失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }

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
            {"重置 "}
            {appConfig.brand.productName}
            {" 密码"}
          </h1>
          {!search.token ? (
            <div className="flex flex-col gap-3 text-center">
              <p
                className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
                data-testid="reset-password-missing-token"
                role="alert"
              >
                {"重置链接无效或已过期，请重新获取。"}
              </p>
              <Button
                onClick={() => window.location.assign("/sign?mode=forgot")}
                type="button"
                variant="outline"
              >
                {"重新获取重置链接"}
              </Button>
            </div>
          ) : done ? (
            <div className="flex flex-col gap-3 text-center">
              <p
                className="rounded-lg bg-muted/60 px-3 py-2 text-sm text-muted-foreground"
                data-testid="reset-password-done"
                role="status"
              >
                {"密码已重置，请使用新密码登录。"}
              </p>
              <Button
                onClick={() => window.location.assign("/sign")}
                type="button"
              >
                {"前往登录"}
              </Button>
            </div>
          ) : (
            <form className="flex flex-col gap-3" onSubmit={submit}>
              <label className="flex flex-col gap-1.5 text-sm">
                <span>{"新密码"}</span>
                <Input
                  autoComplete="new-password"
                  data-testid="reset-password-input"
                  maxLength={128}
                  minLength={8}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="至少 8 位，包含字母、数字或符号中的两类"
                  required
                  type="password"
                  value={password}
                />
              </label>
              {problem ? (
                <p
                  className="text-xs text-destructive"
                  data-testid="reset-password-hint"
                >
                  {problem}
                </p>
              ) : null}
              <label className="flex flex-col gap-1.5 text-sm">
                <span>{"再输一次新密码"}</span>
                <Input
                  autoComplete="new-password"
                  data-testid="reset-password-confirm"
                  maxLength={128}
                  minLength={8}
                  onChange={(event) => setConfirm(event.target.value)}
                  placeholder="请再次输入新密码"
                  required
                  type="password"
                  value={confirm}
                />
              </label>
              <Button
                data-testid="reset-password-submit"
                disabled={busy || Boolean(problem) || !password || !confirm}
                type="submit"
              >
                {busy ? "正在保存…" : "保存新密码"}
              </Button>
            </form>
          )}
          {error ? (
            <p
              className="break-words [overflow-wrap:anywhere] rounded-lg bg-destructive/10 px-3 py-2 text-center text-sm text-destructive"
              data-testid="reset-password-error"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </div>
      </main>
    </>
  );
}
