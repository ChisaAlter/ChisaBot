import { IconAlertCircle, IconLoader2 } from "@tabler/icons-react";
import { useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { useDocumentSync, useModalFocusContainment } from "@/hooks";
import {
  isLoginLoopDetected,
  signOutAndReLogin,
  subscribeLoginLoop,
} from "@/lib/auth/login-redirect";

/**
 * 「登录状态异常」：刚从 /login 回来又被网关 401（会话有效但后端不认：身份头重放、签名校验失败），
 * 不再自动跳 /login（会死循环），而是停在这里让用户「退出重新登录」。
 * 外观沿用整页加载卡片（page-loader-*），不加新的 backdrop-filter。在 main.tsx 挂在路由外面，
 * 因为 _authed 此时停在启动骨架上，路由树里的东西不会渲染。
 */
export function AuthLoopNotice() {
  const open = useSyncExternalStore(
    subscribeLoginLoop,
    isLoginLoopDetected,
    () => false,
  );
  // 卡片盖在启动骨架上：挂 html[data-auth-loop-open]，styles.css 据此藏起「正在加载 ChisaBot…」，两段字不叠在一起。
  useDocumentSync(open, (doc, isOpen) => {
    if (!isOpen) return;
    const root = doc.documentElement;
    root.setAttribute("data-auth-loop-open", "");
    return () => root.removeAttribute("data-auth-loop-open");
  });
  if (!open || typeof document === "undefined") return null;
  return createPortal(<AuthLoopCard />, document.body);
}

export function AuthLoopCard({
  onSignOut = () => signOutAndReLogin(),
}: {
  onSignOut?: () => Promise<void>;
}) {
  const signOut = useAsyncAction(() => onSignOut(), {
    errorToast: (error) => error.message || "退出登录失败，请稍后再试。",
  });
  const pending = signOut.state === "pending";
  const cardRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useModalFocusContainment({
    active: true,
    containerRef: cardRef,
    initialFocusRef: buttonRef,
    restoreFocus: false,
  });
  return (
    <div className="page-loader-overlay" data-auth-loop="">
      <div
        aria-describedby="auth-loop-desc"
        aria-labelledby="auth-loop-title"
        aria-modal="true"
        className="page-loader-card border border-[color-mix(in_srgb,var(--sem-danger)_32%,transparent)]"
        data-btn-state="error"
        data-surface="elevated"
        data-tone="danger"
        ref={cardRef}
        role="alertdialog"
        tabIndex={-1}
      >
        <div
          className="page-loader-title flex items-center justify-center gap-2"
          id="auth-loop-title"
        >
          <IconAlertCircle
            aria-hidden="true"
            className="size-4 shrink-0 text-[var(--sem-danger)]"
          />
          <span>{"登录状态异常"}</span>
        </div>
        <div className="page-loader-desc" id="auth-loop-desc">
          {
            "你已经登录，但服务器暂时没认出这次登录。退出后重新登录一次，通常就能恢复。"
          }
        </div>
        <div className="page-loader-actions">
          <Button
            aria-busy={pending || undefined}
            data-state={signOut.state}
            disabled={pending}
            onClick={() => void signOut.run()}
            ref={buttonRef}
          >
            {pending ? (
              <IconLoader2
                aria-hidden="true"
                className="size-4 shrink-0 animate-spin"
              />
            ) : null}
            {pending ? "正在退出…" : "退出重新登录"}
          </Button>
        </div>
      </div>
    </div>
  );
}
