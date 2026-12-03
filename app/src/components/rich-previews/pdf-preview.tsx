import { useState } from "react";
import { useExternalConnection } from "@/hooks";
import { downloadFileBlob } from "@/lib/rich-previews/files";

const PDF_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

function pdfTooLarge(bytes: number | null | undefined): boolean {
  return typeof bytes === "number" && bytes > PDF_PREVIEW_MAX_BYTES;
}

async function looksLikePdfBlob(raw: Blob): Promise<boolean> {
  const mime = raw.type.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime.includes("html") || mime.startsWith("text/")) return false;
  if (mime === "application/pdf") return true;
  try {
    const head = await raw.slice(0, 1024).text();
    return head.includes("%PDF");
  } catch {
    return false;
  }
}

type State =
  | { kind: "loading" }
  | { kind: "ready"; blobUrl: string }
  | { kind: "too-large" }
  | { kind: "failed" };

/**
 * 工作区文件下载接口强制下发 `Content-Disposition: attachment` 与 `application/octet-stream`，
 * 直接塞给 `<iframe src>` 会触发空白弹窗并强行下载；这里走 `fetch` 取字节后转成 `blob:` URL 渲染并在清理时回收。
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
  const [state, setState] = useState<State>(() =>
    pdfTooLarge(knownBytes) ? { kind: "too-large" } : { kind: "loading" },
  );

  // 连接键不拼入 knownBytes，避免 HEAD 大小探测返回后中断并二次下载整份 PDF；仅在超限时切 null 中止。
  useExternalConnection(
    pdfTooLarge(knownBytes) ? null : url,
    async (activeUrl, signal) => {
      setState({ kind: "loading" });
      try {
        const raw = await downloadFileBlob(activeUrl, signal);
        if (signal.aborted) return undefined;
        if (pdfTooLarge(raw.size)) {
          setState({ kind: "too-large" });
          return undefined;
        }
        if (!(await looksLikePdfBlob(raw))) {
          if (!signal.aborted) setState({ kind: "failed" });
          return undefined;
        }
        if (signal.aborted) return undefined;
        const pdfBlob =
          raw.type === "application/pdf"
            ? raw
            : new Blob([raw], { type: "application/pdf" });
        const blobUrl = URL.createObjectURL(pdfBlob);
        if (signal.aborted) {
          URL.revokeObjectURL(blobUrl);
          return undefined;
        }
        setState({ kind: "ready", blobUrl });
        return () => {
          URL.revokeObjectURL(blobUrl);
        };
      } catch {
        if (!signal.aborted) setState({ kind: "failed" });
        return undefined;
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
  return <iframe className="rp-pdf-frame" src={state.blobUrl} title={label} />;
}
