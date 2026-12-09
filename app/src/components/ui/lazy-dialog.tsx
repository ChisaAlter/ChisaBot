import { type ComponentType, useState } from "react";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { isStaleChunkError, reloadForStaleChunk } from "@/lib/stale-chunk";

/*
 * 用到才加载、打开过才挂载的弹窗（DESIGN.md §41.3）。
 *
 * 左栏每个机器人行、账号菜单都各自带着「删除机器人」「电脑操作」「绑定手机」「个人资料」这些弹窗。以前它们一直挂在树上
 * （关着也在渲染、也在跑查询），代码也跟着首屏一起下载（「电脑操作」还把整个设备页拖进了左栏的包）。现在：
 * - 代码在第一次打开（或菜单打开时 preload()）才下载；
 * - 第一次打开前不挂载；打开过以后一直挂着，关闭动画、表单状态和以前一样；
 * - 第一次挂载时先以 open=false 渲染一帧再打开，进场动画照常（不会「啪」地直接出现）。
 */
type DialogProps = { open: boolean };

export type LazyDialog<P extends DialogProps> = ComponentType<P> & {
  preload: () => void;
};

export function lazyDialog<P extends DialogProps>(
  load: () => Promise<ComponentType<P>>,
): LazyDialog<P> {
  // 不用 React.lazy + Suspense：哪怕代码早已预加载，lazy 第一次渲染也要挂起一次，Suspense 的重试节流让第一次打开晚 ~300ms。
  // 这里自己记住加载好的组件：已经到了就同步渲染，没到就等它到了再挂载。
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  let staleError: unknown = null;
  const get = () => {
    if (loaded) return Promise.resolve(loaded);
    if (staleError) return Promise.reject(staleError);
    pending ??= load()
      .then((component) => {
        loaded = component;
        return component;
      })
      .catch((error) => {
        pending = null; // 下载失败（断网 / 发版后旧分包）：下次打开再试；过期分包锁定终态不再重调 load()
        if (isStaleChunkError(error)) {
          staleError = error;
        }
        throw error;
      });
    return pending;
  };

  function Opening({
    component: Loaded,
    ...props
  }: P & { component: ComponentType<P> }) {
    // 第一次挂载先以 open=false 渲染一帧再打开，进场动画照常。
    const [ready, setReady] = useState(false);
    useExternalConnection(!ready, () => {
      const frame = requestAnimationFrame(() => setReady(true));
      return () => cancelAnimationFrame(frame);
    });
    return <Loaded {...(props as unknown as P)} open={props.open && ready} />;
  }

  function Lazy(props: P) {
    const [prevOpen, setPrevOpen] = useState(props.open);
    const [mounted, setMounted] = useState(props.open);
    const [attempt, setAttempt] = useState(props.open ? 1 : 0);
    const [component, setComponent] = useState<ComponentType<P> | null>(
      () => loaded,
    );
    if (props.open !== prevOpen) {
      setPrevOpen(props.open);
      if (props.open) {
        setMounted(true);
        if (!component && !loaded) {
          setAttempt((n) => n + 1);
        }
      }
    }
    const loadKey =
      props.open && mounted && !component && !loaded
        ? `load:${attempt}`
        : false;
    useExternalConnection(loadKey, (_key, signal) => {
      const closeDialog = () => {
        setMounted(false);
        const callbacks = props as {
          onOpenChange?: (open: boolean) => void;
          onClose?: () => void;
        };
        callbacks.onOpenChange?.(false);
        callbacks.onClose?.();
      };
      const closeWithPrompt = (message: string) => {
        toast.error(message, {
          label: "刷新页面",
          onClick: () => window.location.reload(),
        });
        closeDialog();
      };

      // 已确认属于发版后的过期分包时（包含 preload 阶段命中），重新打开不再重复请求已失效的旧分包地址，直接提示整页刷新。
      if (staleError) {
        if (!reloadForStaleChunk()) {
          closeWithPrompt("页面已更新，请刷新页面后打开");
        } else {
          closeDialog();
        }
        return;
      }

      get().then(
        (next) => {
          if (!signal.aborted) setComponent(() => next);
        },
        (error) => {
          console.warn("[ChisaBot] 弹窗代码加载失败", error);
          if (signal.aborted) return;
          if (isStaleChunkError(error)) {
            if (!reloadForStaleChunk()) {
              closeWithPrompt("页面已更新，请刷新页面后打开");
            } else {
              closeDialog();
            }
            return;
          }
          closeWithPrompt("弹窗加载失败，请重试或刷新页面");
        },
      );
    });
    const ready = component ?? (mounted ? loaded : null);
    if (!mounted || !ready) return null;
    return <Opening {...props} component={ready} />;
  }
  return Object.assign(Lazy, {
    preload: () => {
      if (!staleError) void get().catch(() => {});
    },
  });
}
