import {
  IconAlertTriangle,
  IconFile,
  IconFileCode,
  IconFileSpreadsheet,
  IconFileText,
  IconFileTypeDocx,
  IconFileTypePdf,
  IconFileZip,
  IconMusic,
  IconRefresh,
  IconVideo,
  IconX,
} from "@tabler/icons-react";
import { motion, useReducedMotion } from "motion/react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Lightbox,
  type LightboxImage,
} from "@/components/rich-previews/lightbox";
import { Skeleton } from "@/components/ui/skeleton";
import { openFilePreview } from "@/lib/file-preview-store";
import { t, useT } from "@/lib/i18n";
import { EASE_OUT, ENTRANCE_SECONDS } from "@/lib/motion";
import { classifyFilePreview } from "@/lib/rich-previews/preview-kind";
import { formatByteSize } from "../../../../../shared/format-bytes";
import { Collapse } from "./collapse";
import {
  type UploadProgressStore,
  uploadKey,
  useUploadPercent,
} from "./upload-progress";

/**
 * WHAT IS ON THE COMPOSER, DRAWN AS ITS OWN ROW ACROSS THE TOP.
 *
 * `PromptArea` will draw this strip itself, given `images` and `files`, and it did until this
 * existed. Three things were wrong with that, and all three come from the same fact: the strip is
 * inside the editor's column, and on the compact composer that column is the MIDDLE of a row whose
 * first child is the attach button.
 *
 * So the strip started 42px in from the composer's left edge, hanging off nothing, instead of
 * lining up with the frame the way every reference composer draws it. Its thumbnails are a
 * hardcoded `h-16 w-16` with no prop to say otherwise. And its padding is a hardcoded `pb-2`,
 * which this file previously reached in and overrode by class name.
 *
 * Each of those could be forced from outside with a selector into somebody else's DOM, and for a
 * while one of them was. Three of them stacked is a component we have forked in CSS without saying
 * so, and it breaks silently on the next `prompt-area` release. Fifty lines of our own markup is
 * the cheaper of the two.
 *
 * Both composer branches use this, so there is one strip in the app rather than a compact one and
 * a full-size one that drift.
 */

/**
 * `url` is empty while the upload is in flight — the SDK has no bytes to point at yet — which is
 * why `loading` is not merely cosmetic here: an `<img src="">` re-requests the whole page in some
 * browsers, and React says so in the console.
 */
export type StagedImage = {
  id: string;
  url: string;
  /** 本地表预览地址（如 `blob:` / `data:`），未拿到服务端 `url` 前也可直接预览。 */
  previewUrl?: string;
  alt?: string;
  size?: number;
  /** 大图后台自动压缩前的原始字节数（与 `compressedSize` 同时存在时渲染 `12.4 MB → 1.8 MB` 标注）。 */
  originalSize?: number;
  /** 大图后台自动压缩后的字节数。 */
  compressedSize?: number;
  loading: boolean;
  /** 禁用该图片的大图预览交互。 */
  disabled?: boolean;
  /** The key its upload's progress is recorded under (the attachment's local id). */
  progressKey?: string;
};

export function formatCompressedBytesLabel(
  originalSize?: number,
  compressedSize?: number,
): string | undefined {
  if (
    typeof originalSize !== "number" ||
    typeof compressedSize !== "number" ||
    !Number.isFinite(originalSize) ||
    !Number.isFinite(compressedSize) ||
    originalSize <= 0 ||
    compressedSize <= 0
  ) {
    return undefined;
  }
  return `${formatByteSize(originalSize)} → ${formatByteSize(compressedSize)}`;
}

function resolveImagePreviewSrc(image: StagedImage): string | undefined {
  const url = image.url.trim();
  if (url.length > 0) return url;
  const previewUrl = image.previewUrl?.trim();
  return previewUrl && previewUrl.length > 0 ? previewUrl : undefined;
}

/**
 * An upload that did not make it. It keeps its tile — the file is still in hand — with the reason
 * and a retry, instead of vanishing from the strip and leaving the person to pick it again.
 */
export type FailedUpload = {
  id: string;
  name: string;
  reason: string;
};

export type StagedFile = {
  id: string;
  name: string;
  size?: number;
  /** 文件 MIME 类型（用于按文件类型区分图标）。 */
  mimeType?: string;
  loading: boolean;
  /**
   * The model reads at most MAX_EXTRACTED_CHARACTERS of a text file, while
   * the pick ceiling is MAX_FILE_BYTES. A file over the first may be read
   * truncated — warned on the tile, never refused.
   */
  mayTruncate?: boolean;
  /** The key its upload's progress is recorded under (the attachment's local id). */
  progressKey?: string;
  /**
   * The text itself, for a long paste folded into this card (see `LONG_PASTE_CHARS`). Present only
   * for those: the card's name becomes a button that opens the whole text.
   */
  preview?: string;
  /** 已上传完成后的同源下载地址（用于非长文本折叠卡的原位预览）。 */
  url?: string;
};

function FileTypeIcon({ file }: { file: StagedFile }) {
  const mime = (file.mimeType ?? "").toLowerCase();
  const ext = file.name.includes(".")
    ? (file.name.split(".").pop()?.toLowerCase() ?? "")
    : "";
  const iconClass = "size-5 shrink-0 text-[var(--ink-3)]";
  if (mime === "application/pdf" || ext === "pdf") {
    return <IconFileTypePdf aria-hidden="true" className={iconClass} />;
  }
  if (
    mime.includes("wordprocessingml") ||
    mime === "application/msword" ||
    ext === "doc" ||
    ext === "docx"
  ) {
    return <IconFileTypeDocx aria-hidden="true" className={iconClass} />;
  }
  if (
    mime.includes("spreadsheet") ||
    mime === "text/csv" ||
    ext === "csv" ||
    ext === "xls" ||
    ext === "xlsx"
  ) {
    return <IconFileSpreadsheet aria-hidden="true" className={iconClass} />;
  }
  if (
    mime.startsWith("audio/") ||
    ["mp3", "wav", "m4a", "ogg", "flac", "aac"].includes(ext)
  ) {
    return <IconMusic aria-hidden="true" className={iconClass} />;
  }
  if (
    mime.startsWith("video/") ||
    ["mp4", "mov", "webm", "mkv", "avi"].includes(ext)
  ) {
    return <IconVideo aria-hidden="true" className={iconClass} />;
  }
  if (
    mime.includes("zip") ||
    mime.includes("tar") ||
    mime.includes("gzip") ||
    ["zip", "tar", "gz", "tgz", "7z", "rar"].includes(ext)
  ) {
    return <IconFileZip aria-hidden="true" className={iconClass} />;
  }
  if (
    mime.includes("json") ||
    mime.includes("javascript") ||
    mime.includes("typescript") ||
    mime.includes("xml") ||
    [
      "ts",
      "tsx",
      "js",
      "jsx",
      "mjs",
      "cjs",
      "json",
      "py",
      "rs",
      "go",
      "java",
      "c",
      "cpp",
      "h",
      "css",
      "scss",
      "html",
      "yaml",
      "yml",
      "toml",
      "sql",
      "sh",
    ].includes(ext)
  ) {
    return <IconFileCode aria-hidden="true" className={iconClass} />;
  }
  if (
    file.preview !== undefined ||
    mime.startsWith("text/") ||
    ["txt", "md", "markdown", "log", "rtf"].includes(ext)
  ) {
    return <IconFileText aria-hidden="true" className={iconClass} />;
  }
  return <IconFile aria-hidden="true" className={iconClass} />;
}

export function AttachmentStrip({
  embedded = false,
  failed = [],
  files,
  images,
  onDismissFailed,
  onRemove,
  onRetry,
  onReturnFocusToEditor,
  progress,
}: {
  /** 内嵌在 20px 圆角输入卡片顶部时收紧底部间距。 */
  embedded?: boolean;
  failed?: readonly FailedUpload[];
  files: readonly StagedFile[];
  images: readonly StagedImage[];
  onDismissFailed?: (id: string) => void;
  onRemove: (id: string) => void;
  onRetry?: (id: string) => void;
  /** 最后一个附件被移除后，将焦点归还给聊天输入框编辑器（避免焦点落回 document.body）。 */
  onReturnFocusToEditor?: () => void;
  progress?: UploadProgressStore;
}) {
  useT();
  const occupied = images.length > 0 || files.length > 0 || failed.length > 0;
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const removeButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<
    { kind: "item"; targetId: string } | { kind: "editor" } | null
  >(null);

  const orderedIds = useMemo(
    () => [
      ...images.map((image) => image.id),
      ...files.map((file) => file.id),
      ...failed.map((upload) => upload.id),
    ],
    [images, files, failed],
  );
  const orderedIdsKey = orderedIds.join("\0");

  const bindRemoveButtonRef = useCallback(
    (id: string, node: HTMLButtonElement | null) => {
      if (node) {
        removeButtonRefs.current.set(id, node);
      } else {
        removeButtonRefs.current.delete(id);
      }
    },
    [],
  );

  const scheduleFocusAfterRemoval = useCallback(
    (removedId: string) => {
      const removedIndex = orderedIds.indexOf(removedId);
      const remaining = orderedIds.filter((id) => id !== removedId);
      if (remaining.length > 0) {
        const nextIndex =
          removedIndex >= 0 ? Math.min(removedIndex, remaining.length - 1) : 0;
        const targetId = remaining[nextIndex];
        pendingFocusRef.current = targetId
          ? { kind: "item", targetId }
          : { kind: "editor" };
      } else {
        pendingFocusRef.current = { kind: "editor" };
      }
    },
    [orderedIds],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: orderedIdsKey 变化代表某张附件卡片刚完成卸载提交，此时同步顺移焦点
  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;

    if (pending.kind === "item") {
      const targetBtn = removeButtonRefs.current.get(pending.targetId);
      if (targetBtn?.isConnected) {
        targetBtn.focus();
        return;
      }
    }

    onReturnFocusToEditor?.();
    if (
      typeof document !== "undefined" &&
      (!document.activeElement || document.activeElement === document.body)
    ) {
      const scope =
        listRef.current?.closest(".composer-frame, form") ??
        listRef.current?.parentElement;
      const fallbackEditor = scope?.querySelector<HTMLElement>(
        '[contenteditable="true"], textarea, input:not([type="file"])',
      );
      fallbackEditor?.focus();
    }
  }, [orderedIdsKey, onReturnFocusToEditor]);

  const previewItems = useMemo(
    () =>
      images.flatMap((image) => {
        const src = resolveImagePreviewSrc(image);
        if (!src || image.disabled) return [];
        const compressionLabel = formatCompressedBytesLabel(
          image.originalSize,
          image.compressedSize,
        );
        const displayName =
          compressionLabel && image.alt
            ? `${image.alt}（${compressionLabel}）`
            : image.alt;
        return [
          {
            id: image.id,
            lightbox: {
              src,
              alt: image.alt ?? t("attachments.label"),
              name: displayName,
            } satisfies LightboxImage,
          },
        ];
      }),
    [images],
  );
  const lightboxImages = useMemo(
    () => previewItems.map((item) => item.lightbox),
    [previewItems],
  );
  const previewStartIndex =
    previewImageId === null
      ? -1
      : previewItems.findIndex((item) => item.id === previewImageId);

  return (
    /*
     * `items-start` rather than a stretch, so a wrapped second line of thumbnails sits under the
     * first rather than growing to match the tallest thing on its own line.
     *
     * The list stays mounted while empty, which is what gives `Collapse` something to measure: a
     * box with nothing in it cannot report the height it is meant to animate to.
     *
     * `aria-hidden` is the price of that, and it is not optional. Height 0 under `overflow-hidden`
     * is a VISUAL state and nothing more — it does not take an element out of the accessibility
     * tree the way `display: none` does. Left as it was, a composer carrying nothing still offered
     * a screen reader a labelled list to walk into and announce as "Attachments, list, 0 items".
     * Empty and unheard is the state we want; empty is only half of it.
     *
     * Hiding a subtree that contains something focusable is its own defect, and this cannot commit
     * it: `occupied` is false exactly when both lists are empty, so there is nothing inside to
     * reach when the attribute is on.
     */
    <>
      <Collapse open={occupied}>
        <ul
          aria-hidden={!occupied}
          aria-label={t("attachments.label")}
          className={
            embedded
              ? "composer-attachments flex flex-wrap items-start gap-1.5 pb-2"
              : "composer-attachments flex flex-wrap items-start gap-2 pb-3"
          }
          ref={listRef}
        >
          {images.map((image) => {
            const previewSrc = resolveImagePreviewSrc(image);
            const imageLabel = image.alt ?? t("attachments.label");
            const compressionLabel = formatCompressedBytesLabel(
              image.originalSize,
              image.compressedSize,
            );
            const previewTitle = compressionLabel
              ? t("attach.previewCompressed", {
                  name: imageLabel,
                  size: compressionLabel,
                })
              : t("attach.preview", { name: imageLabel });
            const progressKey =
              image.progressKey ?? uploadKey(image.alt, image.size);

            return (
              <Staged key={image.id}>
                {previewSrc === undefined ? (
                  /*
                   * The placeholder stands in for the picture, so it carries the picture's role and
                   * the picture's name — otherwise the tile is a shape and nothing else, and the only
                   * thing a screen reader finds in it is a button offering to remove something
                   * unnamed. The file tile has said "Uploading…" in plain text since it was written.
                   *
                   * A name, not an announcement. `role="status"` would make each of these a live
                   * region, and a paste of eight images would interrupt eight times to say so.
                   */
                  <div className="relative size-20">
                    <Skeleton
                      aria-label={
                        compressionLabel
                          ? t("attach.uploadingCompressed", {
                              name: imageLabel,
                              size: compressionLabel,
                            })
                          : t("attach.uploading", { name: imageLabel })
                      }
                      className="size-20 rounded-xl"
                      role="img"
                    />
                    <UploadPercent
                      className="absolute inset-x-1 bottom-1 truncate rounded bg-background/80 px-1 text-center text-[11px] text-muted-foreground tabular-nums"
                      progressKey={progressKey}
                      store={progress}
                    />
                  </div>
                ) : (
                  <div className="relative size-20">
                    <button
                      aria-label={previewTitle}
                      className="block size-20 cursor-zoom-in overflow-hidden rounded-xl border border-[var(--control-border)] bg-[var(--control-bg)] p-0 outline-none disabled:cursor-default"
                      data-surface="control"
                      disabled={image.disabled}
                      onClick={() => {
                        if (image.disabled) return;
                        setPreviewImageId(image.id);
                      }}
                      title={previewTitle}
                      type="button"
                    >
                      <img
                        alt={imageLabel}
                        className="size-full object-cover"
                        decoding="async"
                        draggable={false}
                        src={previewSrc}
                      />
                    </button>
                    {image.loading ? (
                      <UploadPercent
                        className="pointer-events-none absolute inset-x-1 bottom-1 truncate rounded bg-background/80 px-1 text-center text-[11px] text-muted-foreground tabular-nums"
                        progressKey={progressKey}
                        store={progress}
                      />
                    ) : compressionLabel ? (
                      <span
                        className="pointer-events-none absolute inset-x-1 bottom-1 truncate rounded bg-background/85 px-1 text-center text-[10px] text-foreground tabular-nums shadow-xs"
                        data-testid="attachment-compressed-size"
                        title={t("attach.autoCompressed", {
                          size: compressionLabel,
                        })}
                      >
                        {compressionLabel}
                      </span>
                    ) : null}
                  </div>
                )}
                <RemoveButton
                  buttonRef={(node) => bindRemoveButtonRef(image.id, node)}
                  name={image.alt ?? t("attachments.label")}
                  onRemove={() => {
                    scheduleFocusAfterRemoval(image.id);
                    onRemove(image.id);
                  }}
                />
              </Staged>
            );
          })}
          {files.map((file) => (
            /*
             * The same height as a thumbnail, so a message carrying one of each reads as one row of
             * attachments rather than as two things that happened to land next to each other.
             */
            <Staged
              className="flex h-20 w-40 flex-col justify-between rounded-xl border border-[var(--control-border)] bg-[var(--control-bg)] p-2 text-[var(--ink-1)]"
              dataSurface="control"
              key={file.id}
            >
              <FileTypeIcon file={file} />
              <div className="min-w-0">
                {file.preview !== undefined ? (
                  <PastedTextPreview
                    mimeType={file.mimeType}
                    name={file.name}
                    text={file.preview}
                  />
                ) : canOpenStagedFileInReader(file) ? (
                  <button
                    className="block w-full truncate text-left font-medium text-xs underline-offset-2 hover:underline"
                    data-testid="staged-file-preview-trigger"
                    onClick={() => {
                      if (!file.url) return;
                      openFilePreview({
                        url: file.url,
                        name: file.name,
                        size: file.size,
                        mimeType: file.mimeType,
                      });
                    }}
                    title={t("attach.openPreview", { name: file.name })}
                    type="button"
                  >
                    {file.name}
                  </button>
                ) : (
                  <p className="truncate font-medium text-xs" title={file.name}>
                    {file.name}
                  </p>
                )}
                {file.loading ? (
                  <UploadPercent
                    className="text-muted-foreground text-xs tabular-nums"
                    progressKey={
                      file.progressKey ?? uploadKey(file.name, file.size)
                    }
                    store={progress}
                  />
                ) : file.size === undefined ? null : (
                  /*
                   * ON THE SIZE LINE, NOT UNDER IT, AND THAT IS A LAYOUT CONSTRAINT RATHER THAN A
                   * PREFERENCE. The tile's height is fixed so that a file and a thumbnail read as
                   * one row. A third line does not fit: measured in Chromium at this repository's
                   * 15px root, the two in-flow children need 63.75px inside a 58px box. Something
                   * has to give, and the only choices are the icon shrinking to 13px or the text
                   * spilling past the border. Folding the warning onto this line keeps two.
                   *
                   * `truncate` is the guarantee, not the wording: `formatBytes` is unbounded, so a
                   * large enough file would wrap this line and put the third one back. The short
                   * phrasing is what keeps it from ellipsizing at any realistic size; `title`
                   * carries the sentence that actually explains it.
                   */
                  <p
                    className="truncate text-muted-foreground text-xs"
                    title={
                      file.mayTruncate === true
                        ? t("attach.truncateNote")
                        : undefined
                    }
                  >
                    {formatByteSize(file.size, {
                      space: "",
                      kbDecimals: "round",
                    })}
                    {file.mayTruncate === true ? t("attach.mayTruncate") : null}
                  </p>
                )}
              </div>
              <RemoveButton
                buttonRef={(node) => bindRemoveButtonRef(file.id, node)}
                name={file.name}
                onRemove={() => {
                  scheduleFocusAfterRemoval(file.id);
                  onRemove(file.id);
                }}
              />
            </Staged>
          ))}
          {failed.map((upload) => (
            <Staged
              className="flex h-20 w-40 flex-col justify-between rounded-xl border border-[color-mix(in_srgb,var(--sem-danger)_48%,transparent)] border-dashed bg-[color-mix(in_srgb,var(--sem-danger-soft)_85%,var(--surface-solid-elevated))] p-2 text-[var(--ink-1)]"
              dataSurface="control"
              key={upload.id}
            >
              <div className="flex min-w-0 items-center gap-1 pr-5">
                <IconAlertTriangle className="size-4 shrink-0 text-destructive" />
                <p className="truncate font-medium text-xs" title={upload.name}>
                  {upload.name}
                </p>
              </div>
              <div className="flex min-w-0 items-center justify-between gap-1">
                <p
                  className="min-w-0 truncate text-destructive text-xs"
                  role="alert"
                  title={upload.reason}
                >
                  {upload.reason}
                </p>
                <button
                  aria-label={t("attach.retryUpload", {
                    name: upload.name,
                  })}
                  className="touch-target relative flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1 text-xs text-foreground hover:bg-muted"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetry?.(upload.id);
                  }}
                  type="button"
                >
                  <IconRefresh className="size-3 shrink-0" />
                  {t("attach.retry")}
                </button>
              </div>
              <RemoveButton
                buttonRef={(node) => bindRemoveButtonRef(upload.id, node)}
                name={upload.name}
                onRemove={() => {
                  scheduleFocusAfterRemoval(upload.id);
                  onDismissFailed?.(upload.id);
                }}
              />
            </Staged>
          ))}
        </ul>
      </Collapse>
      {previewStartIndex >= 0 ? (
        <Lightbox
          images={lightboxImages}
          onClose={() => setPreviewImageId(null)}
          startIndex={previewStartIndex}
        />
      ) : null}
    </>
  );
}

/**
 * One tile, arriving.
 *
 * Entrance only. It leaves the instant it is removed, because that is what the person asked for and
 * because an element held on screen by an animation is an element a test cannot prove is gone — see
 * the note on the collapse above.
 *
 * `layout` is what keeps the removal from reading as a glitch anyway: the tiles to the right of the
 * one that went slide into its place over the same 200ms rather than jumping on a single frame. It
 * is also why `scale` is motion's own prop here, where the rest of this app writes full transform
 * strings for hardware acceleration — a layout animation composes its own transform, and a literal
 * `transform` in `animate` would be overwritten by it mid-flight.
 */
function Staged({
  children,
  className,
  dataSurface,
}: {
  children: React.ReactNode;
  className?: string;
  dataSurface?: "control" | "inset";
}) {
  const shouldReduceMotion = useReducedMotion();

  return (
    <motion.li
      animate={{ opacity: 1, scale: 1 }}
      className={className ? `relative ${className}` : "relative"}
      data-surface={dataSurface}
      initial={{ opacity: 0, scale: shouldReduceMotion ? 1 : 0.85 }}
      layout={!shouldReduceMotion}
      transition={{
        duration: shouldReduceMotion ? 0 : ENTRANCE_SECONDS,
        ease: EASE_OUT,
      }}
    >
      {children}
    </motion.li>
  );
}

/**
 * The label names the file, because a composer carrying four attachments otherwise offers a screen
 * reader four buttons all called "Remove".
 *
 * Inside the tile rather than hanging off its corner: the strip animates its own height inside an
 * `overflow-hidden` box, and anything outside the tile is clipped while that runs.
 */
function RemoveButton({
  buttonRef,
  name,
  onRemove,
}: {
  buttonRef?: React.Ref<HTMLButtonElement>;
  name: string;
  onRemove: () => void;
}) {
  useT();
  return (
    <button
      aria-label={t("attach.remove", { name })}
      // `touch-target` widens the hit area to 44×44 with a pseudo-element (styles.css) while the
      // drawn circle stays 20px: a finger could not reliably land on the visible dot.
      className="touch-target absolute top-1 right-1 z-10 grid size-5 place-items-center rounded-full border border-border bg-background/90 text-muted-foreground shadow-sm outline-none transition-colors hover:text-foreground"
      onClick={(event) => {
        event.stopPropagation();
        onRemove();
      }}
      ref={buttonRef}
      type="button"
    >
      <IconX className="size-3" />
    </button>
  );
}

function canOpenStagedFileInReader(file: StagedFile): boolean {
  if (!file.url || file.loading) return false;
  return (
    classifyFilePreview({
      name: file.name,
      mimeType: file.mimeType,
    })?.surface === "reader-dialog"
  );
}

/**
 * A long paste, folded into a card. Clicking its name opens the shared text reader
 * dialog with the in-memory text (same entry as message bubbles and file lists).
 */
function PastedTextPreview({
  name,
  text,
  mimeType,
}: {
  name: string;
  text: string;
  mimeType?: string | undefined;
}) {
  return (
    <button
      aria-label={t("attach.preview", { name })}
      className="block w-full truncate text-left font-medium text-xs underline-offset-2 hover:underline"
      data-testid="pasted-text-preview"
      onClick={() => {
        openFilePreview({
          url: "",
          name,
          mimeType: mimeType ?? "text/plain",
          inlineText: text,
        });
      }}
      title={t("attach.openPreview", { name })}
      type="button"
    >
      {name}
    </button>
  );
}

/**
 * 「上传中 63%」 once the first progress event has arrived, 「上传中…」 before it. Subscribes to the
 * progress store on its own, so a tick re-renders this line and nothing else.
 */
function UploadPercent({
  className,
  progressKey,
  store,
}: {
  className: string;
  progressKey: string;
  store: UploadProgressStore | undefined;
}) {
  useT();
  const percent = useUploadPercent(store, progressKey);
  return (
    <p className={className} data-testid="upload-percent">
      {percent === undefined
        ? t("attach.uploadingEllipsis")
        : t("attach.uploadingPercent", { percent })}
    </p>
  );
}
