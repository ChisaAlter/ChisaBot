import { type SyntheticEvent, useCallback, useRef, useState } from "react";
import { detectSettledImageElement } from "@/components/rich-previews/image-state";
import { useExternalConnection } from "./use-external-connection";

export type ImageElementLoadState = "loading" | "loaded" | "failed";

export type UseImageLoadStateOptions = {
  /** 图片加载完成（含浏览器缓存命中）时回调，用于记录天然尺寸等。 */
  onLoaded?: (img: HTMLImageElement) => void;
  /** 图片加载失败（含挂载前预失败竞态）时回调。 */
  onFailed?: () => void;
};

/**
 * 统一图片元素的加载 / 成功 / 失败状态管理（收口于 `app/src/hooks/`，零裸 `useEffect`）。
 *
 * - `src` 变化时当帧自动重置为 `"loading"`，不继承旧 URL 的成功/失败态；
 * - 挂载与 `src` 切换时通过 `useExternalConnection` 运行一次 `detectSettledImageElement`，
 *   处理浏览器内存缓存命中（`complete && naturalWidth > 0`）与挂载前预失败竞态，
 *   避免在 `ref` 回调内直接 `setState` 造成重渲循环。
 */
export function useImageLoadState(
  src: string | null | undefined,
  options?: UseImageLoadStateOptions,
): {
  state: ImageElementLoadState;
  imgRef: (node: HTMLImageElement | null) => void;
  onLoad: (event: SyntheticEvent<HTMLImageElement>) => void;
  onError: () => void;
} {
  const normalizedSrc =
    typeof src === "string" && src.trim() !== "" ? src : null;
  const [record, setRecord] = useState<{
    src: string | null;
    state: ImageElementLoadState;
  }>(() => ({ src: normalizedSrc, state: "loading" }));

  const state: ImageElementLoadState =
    record.src === normalizedSrc ? record.state : "loading";

  const nodeRef = useRef<HTMLImageElement | null>(null);
  const onLoadedRef = useRef(options?.onLoaded);
  onLoadedRef.current = options?.onLoaded;
  const onFailedRef = useRef(options?.onFailed);
  onFailedRef.current = options?.onFailed;

  const imgRef = useCallback((node: HTMLImageElement | null) => {
    nodeRef.current = node;
  }, []);

  useExternalConnection(normalizedSrc ?? false, (activeSrc) => {
    const img = nodeRef.current;
    if (!img) return;
    const settled = detectSettledImageElement(img);
    if (settled === "loaded") {
      onLoadedRef.current?.(img);
      setRecord((current) =>
        current.src === activeSrc && current.state === "loaded"
          ? current
          : { src: activeSrc, state: "loaded" },
      );
      return;
    }
    if (settled === "failed") {
      onFailedRef.current?.();
      setRecord((current) =>
        current.src === activeSrc && current.state === "failed"
          ? current
          : { src: activeSrc, state: "failed" },
      );
      return;
    }
    setRecord((current) =>
      current.src === activeSrc
        ? current
        : { src: activeSrc, state: "loading" },
    );
  });

  const onLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (!normalizedSrc) return;
      onLoadedRef.current?.(event.currentTarget);
      setRecord((current) =>
        current.src === normalizedSrc && current.state === "loaded"
          ? current
          : { src: normalizedSrc, state: "loaded" },
      );
    },
    [normalizedSrc],
  );

  const onError = useCallback(() => {
    if (!normalizedSrc) return;
    onFailedRef.current?.();
    setRecord((current) =>
      current.src === normalizedSrc && current.state === "failed"
        ? current
        : { src: normalizedSrc, state: "failed" },
    );
  }, [normalizedSrc]);

  return { state, imgRef, onLoad, onError };
}
