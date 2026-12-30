// 必须最先执行：在任何 zod schema 构造前关闭 JIT，避免严格 CSP 下 new Function 被拦截。
import "./lib/zod-config";
// 先于路由装好「返回」监听（见 overlay-back-install.ts）。
import "./lib/overlay-back-install";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AuthLoopNotice } from "./components/auth/auth-loop-notice";
import { VasoOpticsDefs } from "./components/ui/vaso-optics";
import { installLoginRedirect } from "./lib/auth/login-redirect";
import { BootCommitMarker, reportBootStage } from "./lib/boot-status";
import { installShowThinking } from "./lib/chat/thinking-visibility";
import { installPhoneLayout } from "./lib/device";
import { installFocusModality } from "./lib/focus-modality";
import { installHaltProbe } from "./lib/halt";
import { installSingleKeyShortcutsPreference } from "./lib/hotkeys/hotkey-preferences";
import { installHotkeyOverrides } from "./lib/hotkeys/hotkeys";
import { installLocale, t } from "./lib/i18n";
import { installPerfMode } from "./lib/perf-mode";
import { installPrivacyMask } from "./lib/privacy-mask";
import { installPreviewWindowBridge } from "./lib/proto-preview";
import { installPwa } from "./lib/pwa";
import { initResizeState } from "./lib/resize-state";
import { installPrimaryAgentSync } from "./lib/settings/queries";
import { installStaleChunkReload } from "./lib/stale-chunk";
import { queryClient } from "./query-client";
import { router } from "./router";

import "./styles/tokens.css";
import "./styles/canvas.css";
import "./styles/materials.css";
import "./styles.css";
import "./styles/chat-prose.css";
import "./styles/composer.css";
import "./styles/shell-rail.css";
import "./styles/settings-dialog.css";
import "./styles/transcript.css";
import "./styles/misc.css";
// 实色材质 / 性能模式 / 减少透明度：全局关掉 backdrop-filter 并落到实底。放在 styles.css 之后。
import "./perf-noblur.css";
// 增加对比度 / 强制颜色：文字、边框和焦点环。放在 perf-noblur.css 之后。
import "./a11y-modes.css";

reportBootStage("entry-executing");
installLocale();
installPhoneLayout();
installFocusModality();
installPerfMode();
installHotkeyOverrides();
installPrivacyMask();
installShowThinking();
installSingleKeyShortcutsPreference();
installHaltProbe();
installPwa();
installPreviewWindowBridge();
installStaleChunkReload();
// 会话过期（网关的 401）整页去 /login?next=…，见 lib/auth/login-redirect.ts。
installLoginRedirect();
initResizeState();
installPrimaryAgentSync(queryClient);
const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error(t("app.rootMissing"));
}

createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <VasoOpticsDefs />
      <BootCommitMarker />
      <AuthLoopNotice />
      <RouterProvider router={router} context={{ queryClient }} />
    </QueryClientProvider>
  </StrictMode>,
);
