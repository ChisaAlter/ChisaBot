/**
 * 聊天大图后台归一化共享 Worker：
 * 对 > 8MB 的 PNG / JPEG / WebP 栅格图片在后台用 createImageBitmap + OffscreenCanvas
 * 缩放至长边 <= 2048px 并重编码至 <= 8MB，直接回传结构化克隆 Blob，零主线程卡顿。
 */
import {
  encodeImageBitmapWithinBudget,
  type ImageNormalizeWorkerRequest,
  type ImageNormalizeWorkerResponse,
} from "./image-normalize";

type WorkerScope = {
  onmessage:
    | ((event: MessageEvent<ImageNormalizeWorkerRequest>) => void)
    | null;
  postMessage(message: ImageNormalizeWorkerResponse): void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = async (event) => {
  const { id, file, sourceMime, maxBytes, maxEdge } = event.data;
  try {
    if (
      typeof createImageBitmap !== "function" ||
      typeof OffscreenCanvas !== "function"
    ) {
      scope.postMessage({ id, ok: false, reason: "unavailable" });
      return;
    }
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      scope.postMessage({ id, ok: false, reason: "decode_failed" });
      return;
    }
    const encoded = await encodeImageBitmapWithinBudget(
      bitmap,
      sourceMime,
      maxBytes,
      maxEdge,
    );
    if ("error" in encoded) {
      scope.postMessage({ id, ok: false, reason: encoded.error });
      return;
    }
    scope.postMessage({
      id,
      ok: true,
      blob: encoded.blob,
      mimeType: encoded.mimeType,
      width: encoded.width,
      height: encoded.height,
    });
  } catch {
    scope.postMessage({ id, ok: false, reason: "decode_failed" });
  }
};
