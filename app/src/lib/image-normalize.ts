import { MAX_IMAGE_BYTES } from "@/lib/channels/attachments";
import { newId } from "@/lib/new-id";

export const IMAGE_NORMALIZE_MAX_BYTES = MAX_IMAGE_BYTES;
export const IMAGE_NORMALIZE_MAX_EDGE = 2048;
export const IMAGE_NORMALIZE_FALLBACK_EDGE = 1536;
export const IMAGE_NORMALIZE_WORKER_TIMEOUT_MS = 30_000;

export type NormalizableImageMime = "image/png" | "image/jpeg" | "image/webp";

export type ImageSizeTransition = {
  originalBytes: number;
  compressedBytes: number;
};

export type ImageNormalizeWorkerRequest = {
  id: string;
  file: Blob;
  sourceMime: NormalizableImageMime;
  maxBytes: number;
  maxEdge: number;
};

export type ImageNormalizeWorkerResponse =
  | {
      id: string;
      ok: true;
      blob: Blob;
      mimeType: NormalizableImageMime;
      width: number;
      height: number;
    }
  | {
      id: string;
      ok: false;
      reason: "decode_failed" | "too_large_after_normalize" | "unavailable";
    };

export type ImageNormalizeWorkerLike = {
  postMessage(message: ImageNormalizeWorkerRequest): void;
  terminate(): void;
  onmessage:
    | ((event: MessageEvent<ImageNormalizeWorkerResponse>) => void)
    | null;
  onerror: ((event: ErrorEvent | Event) => void) | null;
};

export type ImageNormalizeEncoder = (input: {
  file: File;
  sniffedMime: NormalizableImageMime;
  maxBytes: number;
  maxEdge: number;
}) => Promise<{
  blob: Blob;
  mimeType: NormalizableImageMime;
  width?: number;
  height?: number;
} | null>;

let customNormalizeEncoder: ImageNormalizeEncoder | null = null;
const normalizedFileTransitions = new WeakMap<File, ImageSizeTransition>();

export function getImageSizeTransition(
  file: File,
): ImageSizeTransition | undefined {
  return normalizedFileTransitions.get(file);
}

/**
 * 测试或无 OffscreenCanvas 的受限宿主注入自定义编码器降级钩子；传 `null` 恢复默认共享 Worker 管线。
 */
export function setImageNormalizeEncoderForTests(
  encoder: ImageNormalizeEncoder | null,
): void {
  customNormalizeEncoder = encoder;
}

/**
 * 独立于文件名与浏览器声明 MIME，通过头 12 字节魔数嗅探可自动压缩的栅格图片格式（PNG / JPEG / WebP）。
 */
export function sniffNormalizableImageMime(
  bytes: Uint8Array,
): NormalizableImageMime | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function fitImageLongEdge(
  width: number,
  height: number,
  maxEdge = IMAGE_NORMALIZE_MAX_EDGE,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const longest = Math.max(safeW, safeH);
  if (longest <= maxEdge) return { width: safeW, height: safeH };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

async function tryEncodeOffscreenCandidates(
  canvas: OffscreenCanvas,
  sourceMime: NormalizableImageMime,
  maxBytes: number,
): Promise<{ blob: Blob; mimeType: NormalizableImageMime } | null> {
  const candidates: Array<{
    mimeType: NormalizableImageMime;
    quality?: number;
  }> =
    sourceMime === "image/png"
      ? [
          { mimeType: "image/png" },
          { mimeType: "image/webp", quality: 0.86 },
          { mimeType: "image/jpeg", quality: 0.85 },
          { mimeType: "image/jpeg", quality: 0.74 },
          { mimeType: "image/jpeg", quality: 0.62 },
        ]
      : [
          { mimeType: "image/webp", quality: 0.85 },
          { mimeType: "image/jpeg", quality: 0.85 },
          { mimeType: "image/jpeg", quality: 0.74 },
          { mimeType: "image/jpeg", quality: 0.62 },
        ];

  for (const candidate of candidates) {
    const encoded = await canvas.convertToBlob(
      candidate.quality !== undefined
        ? { type: candidate.mimeType, quality: candidate.quality }
        : { type: candidate.mimeType },
    );
    const actualMime: NormalizableImageMime =
      encoded.type === "image/webp" ||
      encoded.type === "image/jpeg" ||
      encoded.type === "image/png"
        ? encoded.type
        : candidate.mimeType;
    if (candidate.mimeType === "image/webp" && actualMime !== "image/webp") {
      continue;
    }
    if (encoded.size > 0 && encoded.size <= maxBytes) {
      return { blob: encoded, mimeType: actualMime };
    }
  }
  return null;
}

export async function encodeImageBitmapWithinBudget(
  bitmap: ImageBitmap,
  sourceMime: NormalizableImageMime,
  maxBytes = IMAGE_NORMALIZE_MAX_BYTES,
  maxEdge = IMAGE_NORMALIZE_MAX_EDGE,
): Promise<
  | {
      blob: Blob;
      mimeType: NormalizableImageMime;
      width: number;
      height: number;
    }
  | { error: "decode_failed" | "too_large_after_normalize" | "unavailable" }
> {
  if (typeof OffscreenCanvas !== "function") {
    try {
      bitmap.close();
    } catch {
      // ignore
    }
    return { error: "unavailable" };
  }
  const { width, height } = fitImageLongEdge(
    bitmap.width,
    bitmap.height,
    maxEdge,
  );
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    try {
      bitmap.close();
    } catch {
      // ignore
    }
    return { error: "unavailable" };
  }
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);
  try {
    bitmap.close();
  } catch {
    // ignore
  }

  const firstPass = await tryEncodeOffscreenCandidates(
    canvas,
    sourceMime,
    maxBytes,
  );
  if (firstPass) {
    return { ...firstPass, width, height };
  }

  if (Math.max(width, height) > IMAGE_NORMALIZE_FALLBACK_EDGE) {
    const smaller = fitImageLongEdge(
      width,
      height,
      IMAGE_NORMALIZE_FALLBACK_EDGE,
    );
    const fallbackCanvas = new OffscreenCanvas(smaller.width, smaller.height);
    const fallbackCtx = fallbackCanvas.getContext("2d");
    if (fallbackCtx) {
      fallbackCtx.imageSmoothingQuality = "high";
      fallbackCtx.drawImage(canvas, 0, 0, smaller.width, smaller.height);
      const secondPass = await tryEncodeOffscreenCandidates(
        fallbackCanvas,
        "image/jpeg",
        maxBytes,
      );
      if (secondPass) {
        return {
          ...secondPass,
          width: smaller.width,
          height: smaller.height,
        };
      }
    }
  }

  return { error: "too_large_after_normalize" };
}

export function canNormalizeInWorker(
  scope: typeof globalThis = globalThis,
): boolean {
  return (
    typeof scope.Worker === "function" &&
    typeof scope.OffscreenCanvas === "function" &&
    typeof scope.createImageBitmap === "function"
  );
}

type PendingJob = {
  resolve: (response: ImageNormalizeWorkerResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type SharedWorkerRuntime = {
  factory: () => ImageNormalizeWorkerLike;
  worker: ImageNormalizeWorkerLike;
  pending: Map<string, PendingJob>;
};

let sharedRuntime: SharedWorkerRuntime | null = null;

function defaultWorkerFactory(): ImageNormalizeWorkerLike {
  return new Worker(new URL("./image-normalize.worker.ts", import.meta.url), {
    type: "module",
    name: "image-normalize",
  }) as unknown as ImageNormalizeWorkerLike;
}

export function resetSharedImageNormalizeWorker(): void {
  if (!sharedRuntime) return;
  const current = sharedRuntime;
  sharedRuntime = null;
  for (const [, job] of current.pending) {
    clearTimeout(job.timer);
    job.reject(new Error("图片压缩 Worker 已重置"));
  }
  current.pending.clear();
  current.worker.onmessage = null;
  current.worker.onerror = null;
  current.worker.terminate();
}

function getSharedWorkerRuntime(
  factory: () => ImageNormalizeWorkerLike,
): SharedWorkerRuntime {
  if (sharedRuntime && sharedRuntime.factory === factory) {
    return sharedRuntime;
  }
  resetSharedImageNormalizeWorker();
  const worker = factory();
  const pending = new Map<string, PendingJob>();
  const runtime: SharedWorkerRuntime = { factory, worker, pending };

  worker.onmessage = (event) => {
    const data = event.data;
    if (!data || typeof data.id !== "string") return;
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    clearTimeout(job.timer);
    job.resolve(data);
  };

  worker.onerror = () => {
    if (sharedRuntime === runtime) {
      sharedRuntime = null;
    }
    const jobs = [...pending.values()];
    pending.clear();
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
    for (const job of jobs) {
      clearTimeout(job.timer);
      job.reject(new Error("聊天图片压缩 Worker 异常退出"));
    }
  };

  sharedRuntime = runtime;
  return runtime;
}

export function normalizeInSharedWorker(
  input: Omit<ImageNormalizeWorkerRequest, "id">,
  options?: {
    createWorker?: () => ImageNormalizeWorkerLike;
    timeoutMs?: number;
  },
): Promise<ImageNormalizeWorkerResponse> {
  const factory = options?.createWorker ?? defaultWorkerFactory;
  const timeoutMs = options?.timeoutMs ?? IMAGE_NORMALIZE_WORKER_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let runtime: SharedWorkerRuntime;
    try {
      runtime = getSharedWorkerRuntime(factory);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const id = newId();
    const timer = setTimeout(() => {
      runtime.pending.delete(id);
      reject(new Error("聊天大图压缩超时"));
    }, timeoutMs);
    runtime.pending.set(id, { resolve, reject, timer });
    try {
      runtime.worker.postMessage({ id, ...input });
    } catch (error) {
      clearTimeout(timer);
      runtime.pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: NormalizableImageMime,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function normalizeOnMainThreadCanvas(
  file: Blob,
  sourceMime: NormalizableImageMime,
  maxBytes: number,
  maxEdge: number,
): Promise<{ blob: Blob; mimeType: NormalizableImageMime } | null> {
  if (typeof document === "undefined" || typeof Image !== "function") {
    return null;
  }
  const probeCanvas = document.createElement("canvas");
  const probeCtx = probeCanvas.getContext("2d");
  if (!probeCtx || typeof probeCanvas.toBlob !== "function") {
    return null;
  }
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("图片解码失败"));
      element.src = objectUrl;
    });
    const { width, height } = fitImageLongEdge(
      img.naturalWidth || img.width,
      img.naturalHeight || img.height,
      maxEdge,
    );
    probeCanvas.width = width;
    probeCanvas.height = height;
    probeCtx.imageSmoothingQuality = "high";
    probeCtx.drawImage(img, 0, 0, width, height);

    const candidates: Array<{
      mimeType: NormalizableImageMime;
      quality?: number;
    }> =
      sourceMime === "image/png"
        ? [
            { mimeType: "image/png" },
            { mimeType: "image/webp", quality: 0.86 },
            { mimeType: "image/jpeg", quality: 0.84 },
            { mimeType: "image/jpeg", quality: 0.72 },
          ]
        : [
            { mimeType: "image/webp", quality: 0.85 },
            { mimeType: "image/jpeg", quality: 0.84 },
            { mimeType: "image/jpeg", quality: 0.72 },
          ];
    for (const candidate of candidates) {
      const blob = await canvasToBlob(
        probeCanvas,
        candidate.mimeType,
        candidate.quality,
      );
      if (!blob) continue;
      if (candidate.mimeType === "image/webp" && blob.type !== "image/webp") {
        continue;
      }
      const actualMime: NormalizableImageMime =
        blob.type === "image/webp" ||
        blob.type === "image/jpeg" ||
        blob.type === "image/png"
          ? blob.type
          : candidate.mimeType;
      if (blob.size > 0 && blob.size <= maxBytes) {
        return { blob, mimeType: actualMime };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore
    }
  }
}

export type NormalizeImageOptions = {
  maxBytes?: number;
  maxEdge?: number;
  encoder?: ImageNormalizeEncoder;
  createWorker?: () => ImageNormalizeWorkerLike;
  canUseWorker?: boolean;
  workerTimeoutMs?: number;
};

export type NormalizeImageOutcome =
  | {
      file: File;
      normalized: true;
      originalBytes: number;
      compressedBytes: number;
    }
  | {
      file: File;
      normalized: false;
    };

export async function normalizeOversizedImage(
  file: File,
  options: NormalizeImageOptions = {},
): Promise<NormalizeImageOutcome> {
  const maxBytes = options.maxBytes ?? IMAGE_NORMALIZE_MAX_BYTES;
  const maxEdge = options.maxEdge ?? IMAGE_NORMALIZE_MAX_EDGE;
  if (file.size <= maxBytes) {
    return { file, normalized: false };
  }

  let headBytes: Uint8Array;
  try {
    const sliceBuf = await file.slice(0, 12).arrayBuffer();
    headBytes = new Uint8Array(sliceBuf);
  } catch {
    return { file, normalized: false };
  }

  const sniffedMime = sniffNormalizableImageMime(headBytes);
  if (!sniffedMime) {
    return { file, normalized: false };
  }

  const originalBytes = file.size;
  const buildNormalizedOutcome = (
    blob: Blob,
    mimeType: NormalizableImageMime,
  ): NormalizeImageOutcome => {
    if (blob.size <= 0 || blob.size > maxBytes) {
      return { file, normalized: false };
    }
    const normalizedFile = new File([blob], file.name, {
      type: mimeType,
      lastModified: file.lastModified,
    });
    const transition: ImageSizeTransition = {
      originalBytes,
      compressedBytes: normalizedFile.size,
    };
    normalizedFileTransitions.set(normalizedFile, transition);
    return {
      file: normalizedFile,
      normalized: true,
      ...transition,
    };
  };

  const activeHook = options.encoder ?? customNormalizeEncoder;
  if (activeHook) {
    try {
      const encoded = await activeHook({
        file,
        sniffedMime,
        maxBytes,
        maxEdge,
      });
      if (encoded) {
        return buildNormalizedOutcome(encoded.blob, encoded.mimeType);
      }
    } catch {
      return { file, normalized: false };
    }
    return { file, normalized: false };
  }

  const useWorker =
    options.canUseWorker ??
    (Boolean(options.createWorker) || canNormalizeInWorker());
  if (useWorker) {
    try {
      const res = await normalizeInSharedWorker(
        {
          file,
          sourceMime: sniffedMime,
          maxBytes,
          maxEdge,
        },
        {
          createWorker: options.createWorker,
          timeoutMs: options.workerTimeoutMs,
        },
      );
      if (res.ok) {
        return buildNormalizedOutcome(res.blob, res.mimeType);
      }
      if (res.reason === "too_large_after_normalize") {
        return { file, normalized: false };
      }
    } catch {
      // 共享 Worker 不可用或出错时平滑降级到主线程编码
    }
  }

  if (
    typeof OffscreenCanvas === "function" &&
    typeof createImageBitmap === "function"
  ) {
    try {
      const bitmap = await createImageBitmap(file);
      const res = await encodeImageBitmapWithinBudget(
        bitmap,
        sniffedMime,
        maxBytes,
        maxEdge,
      );
      if ("blob" in res) {
        return buildNormalizedOutcome(res.blob, res.mimeType);
      }
    } catch {
      // 继续尝试 HTMLCanvasElement 降级
    }
  }

  const mainCanvasEncoded = await normalizeOnMainThreadCanvas(
    file,
    sniffedMime,
    maxBytes,
    maxEdge,
  );
  if (mainCanvasEncoded) {
    return buildNormalizedOutcome(
      mainCanvasEncoded.blob,
      mainCanvasEncoded.mimeType,
    );
  }

  return { file, normalized: false };
}

export async function normalizePickedImages(
  picked: readonly File[],
  options: NormalizeImageOptions = {},
): Promise<{
  files: File[];
  transitions: Map<File, ImageSizeTransition>;
}> {
  const transitions = new Map<File, ImageSizeTransition>();
  const files: File[] = [];
  const outcomes = await Promise.all(
    picked.map((file) => normalizeOversizedImage(file, options)),
  );
  for (const outcome of outcomes) {
    files.push(outcome.file);
    if (outcome.normalized) {
      transitions.set(outcome.file, {
        originalBytes: outcome.originalBytes,
        compressedBytes: outcome.compressedBytes,
      });
    }
  }
  return { files, transitions };
}
