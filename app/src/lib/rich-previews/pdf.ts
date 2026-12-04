export const PDF_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
export const PDF_MAX_PAGE_CANVAS_PIXELS = 4_194_304;
export const PDF_MAX_CANVAS_DIM = 4096;
export const PDF_MIN_SCALE = 0.5;
export const PDF_MAX_SCALE = 2;
export const PDF_SCALE_STEP = 0.25;
export const PDF_DEFAULT_MAX_CONCURRENT_RENDERS = 2;

export type RenderLimiter = {
  acquire: (signal: AbortSignal) => Promise<(() => void) | null>;
};

export function createRenderLimiter(
  maxConcurrency = PDF_DEFAULT_MAX_CONCURRENT_RENDERS,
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
  const pixelRatioCap = Math.sqrt(
    PDF_MAX_PAGE_CANVAS_PIXELS / (safeW * safeH),
  );
  const dimCap = Math.min(
    PDF_MAX_CANVAS_DIM / safeW,
    PDF_MAX_CANVAS_DIM / safeH,
  );
  const transformScale = Math.min(baseDpr, pixelRatioCap, dimCap);
  const width = Math.max(1, Math.floor(safeW * transformScale));
  const height = Math.max(1, Math.floor(safeH * transformScale));
  return { width, height, transformScale };
}

export function pdfTooLarge(bytes: number | null | undefined): boolean {
  return typeof bytes === "number" && bytes > PDF_PREVIEW_MAX_BYTES;
}

export function looksLikePdfBytes(
  bytes: Uint8Array,
  contentType: string,
): boolean {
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

export function clampPdfScale(scale: number): number {
  return Math.max(
    PDF_MIN_SCALE,
    Math.min(PDF_MAX_SCALE, Math.round(scale * 100) / 100),
  );
}
