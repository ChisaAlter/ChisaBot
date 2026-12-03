import { IconMinus, IconPlus } from "@tabler/icons-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { type CSSProperties, useMemo, useRef, useState } from "react";
import { useExternalConnection, useIntersectionObserver } from "@/hooks";
import {
  downloadFileBytes,
  FileTooLargeError,
} from "@/lib/rich-previews/files";

export const PDF_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
export const PDF_MAX_PAGE_CANVAS_PIXELS = 4_194_304;
export const PDF_MAX_CANVAS_DIM = 4096;
const INITIAL_PAGE_LIMIT = 12;
const PAGE_BATCH_SIZE = 12;
const MAX_CONCURRENT_RENDERS = 2;
const MIN_SCALE = 0.5;
const MAX_SCALE = 2;
const SCALE_STEP = 0.25;

type RenderLimiter = {
  acquire: (signal: AbortSignal) => Promise<(() => void) | null>;
};

export function createRenderLimiter(
  maxConcurrency = MAX_CONCURRENT_RENDERS,
): RenderLimiter {
  let active = 0;
  const waiters: Array<() => void> = [];
  const wakeNext = () => {
    while (active < maxConcurrency && waiters.length > 0) {
      const wake = waiters.shift();
      if (wake) {
        wake();
        return;
      }
    }
  };
  return {
    async acquire(signal: AbortSignal) {
      if (signal.aborted) return null;
      while (active >= maxConcurrency) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const wake = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            const idx = waiters.indexOf(wake);
            if (idx !== -1) waiters.splice(idx, 1);
            wake();
          };
          signal.addEventListener("abort", onAbort, { once: true });
          waiters.push(wake);
        });
        if (signal.aborted) {
          wakeNext();
          return null;
        }
      }
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        wakeNext();
      };
    },
  };
}

export function computePdfCanvasMetrics(
  viewportWidth: number,
  viewportHeight: number,
  scale: number,
  dpr: number,
): { width: number; height: number; transformScale: number } {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);
  const clampedDpr = Math.max(1, Math.min(dpr || 1, 2));
  const baseDpr = Math.min(clampedDpr, 2 / Math.max(1, scale));
  const pixelRatioCap = Math.sqrt(PDF_MAX_PAGE_CANVAS_PIXELS / (safeW * safeH));
  const dimCap = Math.min(
    PDF_MAX_CANVAS_DIM / safeW,
    PDF_MAX_CANVAS_DIM / safeH,
  );
  const transformScale = Math.min(baseDpr, pixelRatioCap, dimCap);
  const width = Math.max(1, Math.floor(safeW * transformScale));
  const height = Math.max(1, Math.floor(safeH * transformScale));
  return { width, height, transformScale };
}

function pdfTooLarge(bytes: number | null | undefined): boolean {
  return typeof bytes === "number" && bytes > PDF_PREVIEW_MAX_BYTES;
}

function looksLikePdfBytes(bytes: Uint8Array, contentType: string): boolean {
  const mime = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime.includes("html") || mime.startsWith("text/")) return false;
  const headLen = Math.min(bytes.byteLength, 1024);
  if (headLen < 5) return false;
  let head = "";
  for (let i = 0; i < headLen; i += 1) {
    head += String.fromCharCode(bytes[i] ?? 0);
  }
  return head.includes("%PDF-");
}

function clampScale(scale: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round(scale * 100) / 100));
}

function PdfPageCanvas({
  pdf,
  pageNumber,
  scale,
  scrollRoot,
  limiter,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  scrollRoot: HTMLDivElement | null;
  limiter: RenderLimiter;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [inView, setInView] = useState(
    () => pageNumber <= 3 || typeof IntersectionObserver === "undefined",
  );
  const [baseSize, setBaseSize] = useState<{ w: number; h: number } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);

  useIntersectionObserver(
    slotRef,
    (entry) => {
      setInView(entry.isIntersecting);
    },
    {
      root: scrollRoot,
      rootMargin: "600px 0px",
      enabled: Boolean(scrollRoot),
      rebindKey: pageNumber,
    },
  );

  useExternalConnection(
    inView ? `${pageNumber}:${scale}` : null,
    async (_activeKey, signal) => {
      setFailed(false);
      let renderTask: { cancel: () => void; promise: Promise<void> } | null =
        null;
      const clearCanvas = () => {
        const canvas = canvasRef.current;
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      };
      const onAbort = () => {
        renderTask?.cancel();
        clearCanvas();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const release = await limiter.acquire(signal);
      if (!release) {
        signal.removeEventListener("abort", onAbort);
        return undefined;
      }
      try {
        const page = await pdf.getPage(pageNumber);
        if (signal.aborted) return undefined;
        const baseVp = page.getViewport({ scale: 1 });
        const nextBase = {
          w: Math.max(1, Math.round(baseVp.width)),
          h: Math.max(1, Math.round(baseVp.height)),
        };
        setBaseSize((prev) =>
          prev && prev.w === nextBase.w && prev.h === nextBase.h
            ? prev
            : nextBase,
        );
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas || signal.aborted) return undefined;
        const dpr =
          typeof window === "undefined"
            ? 1
            : Math.min(window.devicePixelRatio || 1, 2);
        const { width, height, transformScale } = computePdfCanvasMetrics(
          viewport.width,
          viewport.height,
          scale,
          dpr,
        );
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return undefined;
        ctx.setTransform(transformScale, 0, 0, transformScale, 0, 0);
        renderTask = page.render({ canvas, canvasContext: ctx, viewport });
        await renderTask.promise;
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (!signal.aborted && name !== "RenderingCancelledException") {
          setFailed(true);
        }
      } finally {
        release();
        signal.removeEventListener("abort", onAbort);
      }
      return () => {
        renderTask?.cancel();
        clearCanvas();
      };
    },
  );

  if (failed) {
    return (
      <p className="rp-docx-note">{`第 ${pageNumber} 页无法渲染。`}</p>
    );
  }
  const slotW = Math.max(1, Math.round((baseSize?.w ?? 600) * scale));
  const slotStyle = {
    "--pdf-page-w": `${slotW}px`,
    ...(baseSize
      ? { "--pdf-page-ratio": `${baseSize.w} / ${baseSize.h}` }
      : {}),
  } as CSSProperties;
  return (
    <div className="rp-pdf-page-slot" ref={slotRef} style={slotStyle}>
      <canvas
        aria-label={`第 ${pageNumber} 页`}
        className="rp-pdf-page-canvas"
        ref={canvasRef}
      />
    </div>
  );
}

type State =
  | { kind: "loading" }
  | { kind: "ready"; pdf: PDFDocumentProxy; numPages: number }
  | { kind: "too-large" }
  | { kind: "failed" };

/**
 * 使用 pdfjs-dist 在弹窗内逐页渲染 `<canvas>`：摆脱 Electron 下 `<iframe src="blob:...">`
 * 受禁用 Chromium 内置 PDF 插件影响造成的黑灰空白问题，同时按需加载 worker 与 25 MiB 字节流上限保护。
 */
export function PdfPreviewFrame({
  url,
  label,
  knownBytes,
}: {
  url: string;
  label: string;
  knownBytes: number | null;
}) {
  const [scale, setScale] = useState(1);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_PAGE_LIMIT);
  const [pagesEl, setPagesEl] = useState<HTMLDivElement | null>(null);
  const limiter = useMemo(() => createRenderLimiter(), []);
  const [state, setState] = useState<State>(() =>
    pdfTooLarge(knownBytes) ? { kind: "too-large" } : { kind: "loading" },
  );

  // 连接键不拼入 knownBytes，避免 HEAD 大小探测返回后中断并二次下载整份 PDF；仅在超限时切 null 中止。
  useExternalConnection(
    pdfTooLarge(knownBytes) ? null : url,
    async (activeUrl, signal) => {
      setState({ kind: "loading" });
      setScale(1);
      setVisibleLimit(INITIAL_PAGE_LIMIT);
      let loadedPdf: PDFDocumentProxy | null = null;
      let loadingTask: {
        promise: Promise<PDFDocumentProxy>;
        destroy: () => Promise<void>;
      } | null = null;
      const destroyDoc = () => {
        void loadedPdf?.cleanup?.(false).catch(() => {});
        void loadingTask?.destroy().catch(() => {});
      };
      const onAbort = () => {
        destroyDoc();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const { bytes, contentType } = await downloadFileBytes(
          activeUrl,
          PDF_PREVIEW_MAX_BYTES,
          signal,
        );
        if (signal.aborted) return undefined;
        if (!looksLikePdfBytes(bytes, contentType)) {
          setState({ kind: "failed" });
          return undefined;
        }
        const pdfjs = await import("pdfjs-dist");
        if (signal.aborted) return undefined;
        if (typeof Worker !== "undefined") {
          const { default: workerSrc } = await import(
            "pdfjs-dist/build/pdf.worker.min.mjs?url"
          );
          if (signal.aborted) return undefined;
          if (workerSrc) {
            pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
          }
        }
        loadingTask = pdfjs.getDocument({
          data: bytes,
          useWorkerFetch: false,
          verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
        });
        loadedPdf = await loadingTask.promise;
        if (signal.aborted) {
          destroyDoc();
          return undefined;
        }
        setState({
          kind: "ready",
          pdf: loadedPdf,
          numPages: loadedPdf.numPages,
        });
        return destroyDoc;
      } catch (err) {
        if (err instanceof FileTooLargeError) {
          if (!signal.aborted) setState({ kind: "too-large" });
          return undefined;
        }
        destroyDoc();
        if (!signal.aborted) setState({ kind: "failed" });
        return undefined;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  );

  if (pdfTooLarge(knownBytes) || state.kind === "too-large") {
    return (
      <p className="rp-docx-note">
        {"文件超过 25 MB，无法在这里预览，请点右上角下载查看。"}
      </p>
    );
  }
  if (state.kind === "loading") {
    return (
      <p className="rp-docx-note" role="status">
        {"正在加载 PDF 预览…"}
      </p>
    );
  }
  if (state.kind === "failed") {
    return (
      <p className="rp-docx-note">
        {"无法预览该文件，请点击右上角下载查看。"}
      </p>
    );
  }

  const visibleCount = Math.min(state.numPages, visibleLimit);
  const remainingCount = Math.max(0, state.numPages - visibleCount);
  const nextBatch = Math.min(PAGE_BATCH_SIZE, remainingCount);
  const docId = state.pdf.fingerprints?.[0] ?? "pdf";
  const pageNumbers = Array.from({ length: visibleCount }, (_, i) => i + 1);

  return (
    <section
      aria-label={label}
      className="rp-pdf-viewer"
      data-testid="rp-pdf-viewer"
    >
      <div className="rp-pdf-toolbar">
        <span className="rp-pdf-page-count">{`共 ${state.numPages} 页`}</span>
        <div className="rp-pdf-zoom">
          <button
            aria-label="缩小"
            className="rp-pdf-tool-btn"
            disabled={scale <= MIN_SCALE}
            onClick={() => setScale((s) => clampScale(s - SCALE_STEP))}
            title="缩小"
            type="button"
          >
            <IconMinus className="size-3.5" />
          </button>
          <button
            aria-label="重置缩放"
            className="rp-pdf-zoom-reset"
            onClick={() => setScale(1)}
            title="恢复 100%"
            type="button"
          >
            {`${Math.round(scale * 100)}%`}
          </button>
          <button
            aria-label="放大"
            className="rp-pdf-tool-btn"
            disabled={scale >= MAX_SCALE}
            onClick={() => setScale((s) => clampScale(s + SCALE_STEP))}
            title="放大"
            type="button"
          >
            <IconPlus className="size-3.5" />
          </button>
        </div>
      </div>
      <div
        className="rp-pdf-pages"
        data-zoomed={scale > 1 ? "true" : undefined}
        ref={setPagesEl}
      >
        {pageNumbers.map((pageNumber) => (
          <PdfPageCanvas
            key={`${docId}-p${pageNumber}`}
            limiter={limiter}
            pageNumber={pageNumber}
            pdf={state.pdf}
            scale={scale}
            scrollRoot={pagesEl}
          />
        ))}
        {remainingCount > 0 ? (
          <button
            className="rp-pdf-more-pages"
            data-testid="rp-pdf-more-pages"
            onClick={() =>
              setVisibleLimit((n) => Math.min(state.numPages, n + PAGE_BATCH_SIZE))
            }
            type="button"
          >
            {`再加载 ${nextBatch} 页（剩余 ${remainingCount} 页）`}
          </button>
        ) : null}
      </div>
    </section>
  );
}
