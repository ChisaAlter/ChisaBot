import { useIsMobile } from "@/hooks";
import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import { resolveComposerPlaceholder } from "./composer-helpers";
import { busyComposerPlaceholder } from "./submission-policy";

/**
 * 输入框宽度低于此值时忙碌占位切精简文案（container width，不是视口宽）。
 * 900px 视口的三栏布局把输入框夹到 ~470px，长句「…（⌘/Ctrl+↵ 排队 · Esc 停止）」折两行
 * 还会留孤行；1280px 宽屏输入框 ~744px 不受影响。取 560px：与决策卡 `--chat-card-sub-w` 对齐，
 * 宽于它的输入框单行放得下长文案。
 */
export const COMPOSER_PLACEHOLDER_NARROW_PX = 560;

type UseComposerPlaceholderParams = {
  agentName?: string | undefined;
  busySendMode?: BusySendMode;
  canQueue: boolean;
  compact: boolean;
  composing: boolean;
  disabled: boolean;
  isBusy: boolean;
  /** 输入框容器实时宽度（`useElementWidth`），首帧未测到时为 0 —— 按宽文案处理避免闪烁。 */
  containerWidth?: number;
};

export function useComposerPlaceholder(params: UseComposerPlaceholderParams) {
  const {
    agentName,
    busySendMode = "smart",
    canQueue,
    compact,
    composing,
    disabled,
    isBusy,
    containerWidth = 0,
  } = params;

  const portraitViewport = useIsMobile();
  /*
   * 竖屏手机永远用短文案；桌面三栏下由容器宽决定——容器宽未知（首帧/无 ResizeObserver）时保守按
   * 视口判定，和旧行为一致，避免宽屏首帧闪现短文案。
   */
  const narrow =
    portraitViewport ||
    (containerWidth > 0 && containerWidth < COMPOSER_PLACEHOLDER_NARROW_PX);
  const placeholder =
    !composing && isBusy && canQueue && !disabled
      ? busyComposerPlaceholder(busySendMode, agentName, { portrait: narrow })
      : resolveComposerPlaceholder({
          agentName,
          composing,
          isBusy,
          canQueue,
          disabled,
          compact,
          portrait: narrow,
        });

  return {
    placeholder,
  };
}
