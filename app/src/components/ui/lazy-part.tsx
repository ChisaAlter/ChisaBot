import { type ComponentType, type ReactNode, useState } from "react";
import { useExternalConnection, useIdleTask } from "@/hooks";
import { isStaleChunkError, reloadForStaleChunk } from "@/lib/stale-chunk";

/**
 * 首屏画完、浏览器空下来以后才挂上 children（最多等 `timeout` 毫秒）：给首屏用不到、只在后台听事件的东西
 * （Alt+Space 速记、定时任务提醒、补资料弹窗），它们的代码不和首屏抢下载和主线程（DESIGN.md §41.5）。
 */
export function AfterIdle({
  children,
  timeout = 2000,
}: {
  children: ReactNode;
  timeout?: number;
}) {
  const [idle, setIdle] = useState(false);
  useIdleTask(() => setIdle(true), !idle, timeout);
  return idle ? children : null;
}

/*
 * 用到才下载的一块界面（DESIGN.md §41.5），和 `lazyDialog`（§41.3）同一个思路：
 * - 代码第一次渲染（或 preload()）时才下载，不进入口包；
 * - 已经下载过就同步渲染——不用 React.lazy + Suspense，免得已经预加载好的块还要挂起一次、被 Suspense 重试节流拖慢 ~300ms；
 * - 没到之前画 `fallback`（用设计系统里现成的骨架，比如 RouteSkeleton；也可以是拿到同样 props 的函数，比如先画纯文字）；
 * - 下载失败抛给路由的错误边界：发版后旧分包没了由 StartupFailure / lib/stale-chunk.ts 自动刷新一次。
 */
export type LazyPart<P extends object> = ComponentType<P> & {
  preload: () => Promise<unknown>;
};

export type LazyPartOptions<P extends object> = {
  /** 加载失败时留在局部处理（通知/重置），不再向路由错误边界抛错；过期分包时 retry 为 null。 */
  onError?: (error: unknown, retry: (() => void) | null, props: P) => void;
  /** 可选自定义失败态视图；过期分包时 retry 为 null，应引导整页刷新而非局部重试。 */
  onLoadError?:
    | ReactNode
    | ((error: unknown, retry: (() => void) | null, props: P) => ReactNode);
};

export function lazyPart<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: ReactNode | ((props: P) => ReactNode) = null,
  options?: LazyPartOptions<P>,
): LazyPart<P> {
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
        const err = error ?? new Error("lazy part failed to load");
        pending = null;
        if (isStaleChunkError(err)) {
          staleError = err;
        }
        throw err;
      });
    return pending;
  };

  function Lazy(props: P) {
    const [component, setComponent] = useState<ComponentType<P> | null>(
      () => loaded,
    );
    const [errorState, setErrorState] = useState<{
      error: unknown;
      stale: boolean;
    } | null>(null);
    const [attempt, setAttempt] = useState(1);
    const retry = () => {
      setErrorState(null);
      setAttempt((n) => n + 1);
    };
    const handleLocally = Boolean(
      options?.onError || options?.onLoadError !== undefined,
    );
    const loadKey =
      !component && !loaded && !errorState ? `load:${attempt}` : false;
    useExternalConnection(loadKey, (_key, signal) => {
      if (staleError) {
        if (handleLocally) {
          const reloading = reloadForStaleChunk();
          setErrorState({ error: staleError, stale: true });
          if (!reloading) {
            options?.onError?.(staleError, null, props);
          }
          return;
        }
        setErrorState({ error: staleError, stale: true });
        return;
      }
      get().then(
        (next) => {
          if (!signal.aborted) setComponent(() => next);
        },
        (failure) => {
          if (signal.aborted) return;
          const err = failure ?? new Error("lazy part failed to load");
          const isStale = isStaleChunkError(err);
          if (handleLocally) {
            const reloading = isStale && reloadForStaleChunk();
            setErrorState({ error: err, stale: isStale });
            if (!reloading) {
              options?.onError?.(err, isStale ? null : retry, props);
            }
            return;
          }
          setErrorState({ error: err, stale: isStale });
        },
      );
    });
    if (errorState) {
      const retryAction = errorState.stale ? null : retry;
      if (options?.onLoadError !== undefined) {
        return typeof options.onLoadError === "function"
          ? options.onLoadError(errorState.error, retryAction, props)
          : options.onLoadError;
      }
      if (options?.onError) {
        return typeof fallback === "function" ? fallback(props) : fallback;
      }
      throw errorState.error;
    }
    const Ready = component ?? loaded;
    if (Ready) return <Ready {...props} />;
    return typeof fallback === "function" ? fallback(props) : fallback;
  }
  return Object.assign(Lazy, {
    preload: () => (staleError ? Promise.resolve() : get().catch(() => {})),
  });
}
