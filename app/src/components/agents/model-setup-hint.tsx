import { QueryClientContext } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { useCallback, useContext, useSyncExternalStore } from "react";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";

const INTERNAL_ORIGIN = "https://chisabot.internal";
const MAX_RETURN_TO_LENGTH = 1024;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 严格校验站内相对回跳路径，彻底阻断 `//evil.com`、`/\\evil.com`、`https://...`、`javascript:` 等开放重定向，
 * 同时排除 `/admin/models` 自身以防自环回跳。
 */
export function sanitizeModelSetupReturnTo(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_RETURN_TO_LENGTH ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    hasControlChars(trimmed)
  ) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, INTERNAL_ORIGIN);
  } catch {
    return undefined;
  }
  if (
    parsed.origin !== INTERNAL_ORIGIN ||
    !parsed.pathname.startsWith("/") ||
    parsed.pathname.startsWith("//")
  ) {
    return undefined;
  }
  if (
    parsed.pathname === "/admin/models" ||
    parsed.pathname.startsWith("/admin/models/")
  ) {
    return undefined;
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * 响应式读取当前路由以构造安全 `returnTo`（兼容无 `RouterProvider` 的独立单测宿主）。
 */
export function useModelSetupReturnTo(
  fallbackPath?: string,
): string | undefined {
  const router = useRouter({ warn: false });
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!router) return () => {};
      const unsub = router.subscribe("onResolved", notify);
      return typeof unsub === "function" ? unsub : () => {};
    },
    [router],
  );
  const href = useSyncExternalStore(
    subscribe,
    () =>
      router?.state.location.href ??
      (typeof window !== "undefined"
        ? `${window.location.pathname}${window.location.search}${window.location.hash}`
        : undefined),
    () => undefined,
  );
  return (
    sanitizeModelSetupReturnTo(href) ?? sanitizeModelSetupReturnTo(fallbackPath)
  );
}

/**
 * 安全读取当前登录用户的模型管理员身份（无 `QueryClientProvider` 的独立叶子测试中优雅返回 `false`）。
 */
export function useOptionalModelAdmin(): boolean {
  const queryClient = useContext(QueryClientContext);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!queryClient) return () => {};
      return queryClient.getQueryCache().subscribe(notify);
    },
    [queryClient],
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      queryClient?.getQueryData<AuthenticatedUser | null>(
        authKeys.currentUser(),
      )?.role === "admin",
    () => false,
  );
}

export function ModelSetupHint() {
  const admin = useOptionalModelAdmin();
  const returnTo = useModelSetupReturnTo();
  return (
    <p
      className="model-setup-hint pointer-events-auto mb-2 flex flex-wrap items-center justify-center gap-x-2 text-center text-[13px] leading-5 text-muted-foreground"
      role="status"
    >
      {admin ? (
        <>
          {"可以先写草稿，配置模型后再发送。"}
          <Link
            className="font-medium text-[var(--accent-ink)] underline underline-offset-4"
            search={returnTo ? { open: "1", returnTo } : { open: "1" }}
            to="/admin/models"
          >
            {"模型设置"}
          </Link>
        </>
      ) : (
        "请联系管理员配置模型。你可以先写好草稿。"
      )}
    </p>
  );
}
