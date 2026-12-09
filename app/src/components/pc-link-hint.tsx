import {
  IconAlertTriangle,
  IconDeviceDesktopDown,
  IconLoader2,
  IconPlugConnected,
  IconX,
} from "@tabler/icons-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useAsyncAction } from "@/components/ui/async-action";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useTimeout } from "@/hooks";
import { type PcLocalState, pcBridge, usePcLocal } from "@/lib/pc-bridge";

/**
 * 「这台电脑没连上」提示（DESIGN.md §45）。只在 ChisaBot 桌面客户端里出现（浏览器没有 window.chisabotPC）。
 *
 * 2026-10-14 用户报告「桌面端还是不能操作本地」：用户一直在聊天里，看不到 设置 → 设备 里写的离线原因；
 * 版本号归正（0.2.x → 0.1.0）之前装的客户端自己永远不会更新到 0.1.x（版本号更小），节点也连不上。
 * 所以在聊天顶栏下面放一枚和「安装应用」同款的玻璃胶囊：
 * - 旧版（0.2.x）→「ChisaBot 需要重新安装」，展开三步：下载新版 → 卸载旧版 → 安装后登录；
 * - 没登记 →「登记这台电脑」；
 * - 节点离线 15 秒以上 →「这台电脑没连上 · 重新连接」，点了直接重连（旧客户端没有重连桥就去设备页）。
 * 本机紧急停止、被撤销、设备页本身都不出现；关掉后本次打开不再出现（旧版提示 1 天）。
 */
const OFFLINE_GRACE_MS = 15_000;
const OUTDATED_KEY = "chisabot-pc-outdated-hint";
const OUTDATED_SNOOZE_MS = 24 * 60 * 60 * 1000;
let dismissedThisSession = false;

/** 版本号归正之前的内部构建（0.2.x 及以上的 0.x）：不会自动更新到 0.1.x。 */
export function isPreResetClient(version: string | undefined | null): boolean {
  const match = /^(\d+)\.(\d+)\./.exec(String(version ?? ""));
  if (!match) return false;
  return Number(match[1]) === 0 && Number(match[2]) >= 2;
}

export type PcLinkProblem = "outdated" | "enroll" | "offline" | null;

export function pcLinkProblem(
  local: PcLocalState | null,
  offlineLongEnough: boolean,
): PcLinkProblem {
  if (!local) return null;
  if (isPreResetClient(local.version)) return "outdated";
  if (local.localPaused || local.agentState === "stopped") return null;
  if (local.needsEnroll) return "enroll";
  if (local.agentState === "revoked") return null;
  if (local.agentState !== "online" && offlineLongEnough) return "offline";
  return null;
}

function outdatedSnoozed(): boolean {
  try {
    const at = Number(window.localStorage.getItem(OUTDATED_KEY));
    return Number.isFinite(at) && Date.now() - at < OUTDATED_SNOOZE_MS;
  } catch {
    return false;
  }
}

export function PcLinkHint() {
  const [local, setLocal] = usePcLocal();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const [offlineLongEnough, setOfflineLongEnough] = useState(false);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [gone, setGone] = useState(dismissedThisSession);

  const offline = Boolean(local && local.agentState !== "online");
  if (!offline && offlineLongEnough) setOfflineLongEnough(false);
  useTimeout(
    () => setOfflineLongEnough(true),
    offline && !offlineLongEnough ? OFFLINE_GRACE_MS : null,
  );
  const problem = pcLinkProblem(local, offlineLongEnough);

  const goDevices = () => void navigate({ to: "/settings/devices" });

  const linkAction = useAsyncAction(
    async () => {
      const bridge = pcBridge();
      if (problem === "enroll" && bridge?.enroll) {
        try {
          const result = await bridge.enroll();
          setLocal(result.state);
        } catch {
          goDevices();
        }
        return;
      }
      if (problem === "offline" && bridge?.reconnect) {
        try {
          const result = await bridge.reconnect();
          setLocal(result.state);
          setOfflineLongEnough(false);
        } catch {
          goDevices();
        }
        return;
      }
      goDevices();
    },
    {
      errorToast: (error) =>
        error.message || "设备连接操作失败，请前往设备页查看。",
    },
  );
  const busy = linkAction.state === "pending";

  const onDevicesPage = pathname.startsWith("/settings/devices");
  if (!problem || gone || onDevicesPage || pathname.startsWith("/onboarding"))
    return null;
  if (problem === "outdated" && outdatedSnoozed()) return null;

  const close = () => {
    dismissedThisSession = true;
    if (problem === "outdated") {
      try {
        window.localStorage.setItem(OUTDATED_KEY, String(Date.now()));
      } catch {}
    }
    setClosing(true);
    window.setTimeout(() => setGone(true), 160);
  };

  const act = () => {
    if (problem === "outdated") {
      setOpen((value) => !value);
      return;
    }
    void linkAction.run();
  };

  // 关键的半句放前面：窄窗口（小窗模式 420px）胶囊会截断后半句。
  const title =
    problem === "outdated"
      ? `需要重装 ChisaBot · 当前 ${local?.version} 不会自动更新`
      : problem === "enroll"
        ? "这台电脑还没登记 · 机器人用不了它"
        : "这台电脑没连上 · 机器人暂时用不了它";
  const action =
    problem === "outdated"
      ? "怎么装"
      : busy
        ? problem === "enroll"
          ? "登记中…"
          : "连接中…"
        : problem === "enroll"
          ? "登记"
          : "重新连接";
  const Icon =
    problem === "outdated" ? IconDeviceDesktopDown : IconPlugConnected;

  return (
    <div
      aria-live="polite"
      className="install-hint pc-link-hint border-[color-mix(in_srgb,var(--sem-warn)_34%,transparent)]"
      data-state={closing ? "closed" : "open"}
      data-surface="elevated"
      data-tone="warn"
      role="status"
    >
      <div className="install-hint-row">
        <button
          aria-busy={busy || undefined}
          aria-expanded={problem === "outdated" ? open : undefined}
          className="install-hint-main"
          data-state={linkAction.state}
          disabled={busy}
          onClick={act}
          title={
            problem === "offline" && local?.statusText
              ? local.statusText
              : undefined
          }
          type="button"
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--sem-warn-soft)] text-[var(--sem-warn)]">
            <IconAlertTriangle aria-hidden="true" className="size-3.5" />
          </span>
          <span className="install-hint-t">{title}</span>
          <span className="install-hint-go text-[var(--sem-warn)]">
            {busy ? (
              <IconLoader2 aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <Icon aria-hidden="true" className="size-4" />
            )}
            {action}
          </span>
        </button>
        <button
          aria-label={"关闭提示"}
          className="install-hint-x"
          onClick={close}
          type="button"
        >
          <IconX className="size-4" />
        </button>
      </div>
      {problem === "outdated" ? (
        <SmoothCollapse open={open} unmountOnExit>
          <ol className="install-hint-ios">
            <li>
              {"在 "}
              <button
                className="pc-link-hint-link"
                onClick={goDevices}
                type="button"
              >
                {"设置 → 设备"}
              </button>
              {" 下载最新的 ChisaBot 安装包。"}
            </li>
            <li>
              {
                "在 Windows「设置 → 应用」里卸载旧的 ChisaBot（旧版本号更大，新版装不上去）。"
              }
            </li>
            <li>
              {
                "运行新安装包，用这个账号登录。托盘图标变蓝就连上了，机器人就能在你批准后操作这台电脑。"
              }
            </li>
          </ol>
        </SmoothCollapse>
      ) : null}
    </div>
  );
}
