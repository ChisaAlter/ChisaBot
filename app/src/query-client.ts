import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { toast } from "@/components/ui/toast";
import {
  isAuthRedirecting,
  isLoginLoopDetected,
  registerUnauthorizedRevalidator,
} from "@/lib/auth/login-redirect";
import { createCurrentUserRevalidator } from "@/lib/auth/queries";
import { ClientError } from "@/lib/client";
import { redactDiagnosticText } from "@/lib/diagnostics/ring-buffer";
import { presentUserError } from "@/lib/user-error";

type ErrorToastMeta = {
  suppressGlobalErrorToast?: boolean;
  silentError?: boolean;
};

function shouldSuppressGlobalToast(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  const record = meta as ErrorToastMeta;
  return Boolean(record.suppressGlobalErrorToast || record.silentError);
}

function isIgnoredGlobalError(error: unknown): boolean {
  if (!error) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  ) {
    return true;
  }
  // 401 is suppressed only when a login / sign-in redirect (or loop notice) is active.
  if (error instanceof ClientError && error.status === 401) {
    return isAuthRedirecting() || isLoginLoopDetected();
  }
  return false;
}

export function formatGlobalErrorMessage(
  error: unknown,
  fallback: string,
): string {
  const { summary } = presentUserError(error, { fallback });
  const redacted = redactDiagnosticText(summary)
    .split("\n")[0]
    ?.trim()
    .slice(0, 160);
  if (redacted) return redacted;
  return fallback;
}

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (shouldSuppressGlobalToast(query.meta)) return;
        if (isIgnoredGlobalError(error)) return;
        // Background refetch failures when stale data is already displayed would otherwise fail silently.
        if (query.state.data !== undefined) {
          toast.error(formatGlobalErrorMessage(error, "数据刷新失败，请稍后重试"));
        }
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        if (shouldSuppressGlobalToast(mutation.options.meta)) return;
        if (typeof mutation.options.onError === "function") return;
        if (isIgnoredGlobalError(error)) return;
        toast.error(formatGlobalErrorMessage(error, "操作失败，请稍后重试"));
      },
    }),
    defaultOptions: {
      queries: {
        retry: 1,
        refetchOnWindowFocus: false,
        // 数据保鲜 30 秒：切页面、开关弹窗导致组件重挂载时不再重复请求服务端。
        // 需要实时性的页面可单独覆盖为 0。
        staleTime: 30_000,
      },
    },
  });
}

export const queryClient = createAppQueryClient();
registerUnauthorizedRevalidator(createCurrentUserRevalidator(queryClient));
