import {
  IconDownload,
  IconFileOff,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconPhotoOff,
} from "@tabler/icons-react";
import { memo, useContext } from "react";
import { z } from "zod";
import {
  FileCard,
  FileNameLabel,
  ImagePile,
} from "@/components/rich-previews/rich-previews";
import { type ToolRenderProps, useRenderTool } from "@/lib/chat/renderers";
import { readImageDims } from "@/lib/image-dims";
import { formatBytes } from "@/lib/rich-previews/extract";
import { canonicalChatFilePath } from "@/lib/rich-previews/files";
import {
  type ChatFileView,
  filesFromToolResult,
} from "../../../../shared/chat-files";
import {
  type CardCheck,
  registerCardCheck,
  SuppressedChatFileUrlsContext,
  ToolTurnEndedContext,
} from "./tool-renderers";

/**
 * 机器人的图片 / 文件 / 语音工具在聊天里的样子（DESIGN.md §56）。RENDER ONLY：工具在服务器上执行。
 *
 * - image_generate / image_edit：进行中 = 同尺寸骨架「正在画图…」；完成 = 单图卡 / 一摞（点开看大图、下载）。
 * - file_share：文件卡（类型图标、名字、类型 · 大小；图片出缩略图，PDF 能预览；音频出原生播放条；下载）。
 * - speech_synthesize：合成音频落盘卡片（原生 `<audio controls preload="none" />` 播放条 + 文件名 + 下载）。
 * - 失败时不画东西：机器人会用话说明原因。画不画由下面导出的判断决定（和「这一轮算不算有回答」用同一个函数）。
 */
const imageParams = z.object({
  prompt: z.string().optional(),
  aspect_ratio: z.string().optional(),
  source: z.string().optional(),
});
const shareParams = z.object({
  path: z.string().optional(),
  title: z.string().optional(),
});
const speechParams = z.object({
  text: z.string().optional(),
  voice: z.string().optional(),
  format: z.string().optional(),
  speed: z.number().optional(),
});
const multiImageParams = z.object({
  prompt: z.string().optional(),
  aspect_ratio: z.string().optional(),
  modelId: z.string().optional(),
  reference_sources: z.array(z.string()).optional(),
});
const videoGenParams = z.object({
  action: z.enum(["submit", "status"]).optional(),
  prompt: z.string().optional(),
  task_id: z.string().optional(),
  request_key: z.string().optional(),
  modelId: z.string().optional(),
});

function aspectOf(value: unknown): string {
  return typeof value === "string" && /^\d+:\d+$/.test(value)
    ? value.replace(":", " / ")
    : "1 / 1";
}

/** 结果里的图片（报错、没给文件时为空）。 */
function toolImages(result?: string): ChatFileView[] {
  return filesFromToolResult(result).filter((f) =>
    f.mimeType.startsWith("image/"),
  );
}

/** image_generate / image_edit / image_generate_multi 完成后画不画卡片：结果里有图片才画，否则 ImageToolCard 返回 null。 */
export const imageToolDrawsCard: CardCheck = registerCardCheck(
  ["image_generate", "image_edit", "image_generate_multi"],
  ({ result }) => toolImages(result).length > 0,
);
/** file_share / speech_synthesize / video_generate 完成后画不画卡片：结果里有文件才画，否则 FileToolCard 返回 null。 */
export const fileToolDrawsCard: CardCheck = registerCardCheck(
  ["file_share", "speech_synthesize", "video_generate"],
  ({ result }) => filesFromToolResult(result).length > 0,
);

const VideoFileCard = memo(function VideoFileCard({
  file,
}: {
  file: ChatFileView;
}) {
  const downloadHref = file.url.startsWith("/api/chat-files/")
    ? `${file.url}?download=1`
    : file.url;
  const meta = [
    file.mimeType.replace(/^video\//, "").toUpperCase(),
    formatBytes(file.size),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      className="rp-file flex flex-col gap-2.5 p-3"
      data-preview="video"
      data-testid="video-tool-card"
    >
      <div className="flex w-full items-center gap-2.5">
        <span aria-hidden className="rp-file-icon shrink-0">
          <IconMovie className="size-5" />
        </span>
        <div className="rp-file-text min-w-0 flex-1">
          <FileNameLabel name={file.name} withTitle />
          <span className="rp-file-meta">{meta}</span>
        </div>
        <a
          aria-label={`下载 ${file.name}`}
          className="rp-file-dl shrink-0"
          download={file.name}
          href={downloadHref}
          title="下载视频"
        >
          <IconDownload className="size-4" />
        </a>
      </div>
      <video
        aria-label={`播放 ${file.name}`}
        className="max-h-[360px] w-full rounded-lg bg-black/80"
        controls
        playsInline
        preload="metadata"
        src={file.url}
      >
        <track kind="captions" />
      </video>
    </div>
  );
});

const AudioFileCard = memo(function AudioFileCard({
  file,
}: {
  file: ChatFileView;
}) {
  const downloadHref = file.url.startsWith("/api/chat-files/")
    ? `${file.url}?download=1`
    : file.url;
  const meta = [
    file.mimeType.replace(/^audio\//, "").toUpperCase(),
    formatBytes(file.size),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      className="rp-file flex flex-col gap-2.5 p-3"
      data-preview="audio"
      data-testid="audio-tool-card"
    >
      <div className="flex w-full items-center gap-2.5">
        <span aria-hidden className="rp-file-icon shrink-0">
          <IconMusic className="size-5" />
        </span>
        <div className="rp-file-text min-w-0 flex-1">
          <FileNameLabel name={file.name} withTitle />
          <span className="rp-file-meta">{meta}</span>
        </div>
        <a
          aria-label={`下载 ${file.name}`}
          className="rp-file-dl shrink-0"
          download={file.name}
          href={downloadHref}
          title="下载音频"
        >
          <IconDownload className="size-4" />
        </a>
      </div>
      <audio
        aria-label={`播放 ${file.name}`}
        className="h-9 w-full min-w-[220px]"
        controls
        preload="none"
        src={file.url}
      >
        <track kind="captions" />
      </audio>
    </div>
  );
});

export const ImageToolCard = memo(function ImageToolCard({
  running,
  result,
  aspect,
  editing,
  turnEnded,
}: {
  running: boolean;
  result?: string;
  aspect: string;
  editing: boolean;
  /** 可选覆盖（单测或无 TranscriptToolCall 包裹时直接声明回合已结束）。 */
  turnEnded?: boolean;
}) {
  const contextTurnEnded = useContext(ToolTurnEndedContext);
  const ended = turnEnded ?? contextTurnEnded;
  if (result !== undefined) {
    const images = toolImages(result);
    if (images.length === 0) return null;
    return (
      <div
        className="rp-stack cf-tool-result"
        data-align="start"
        data-testid="image-tool-result"
      >
        <ImagePile
          images={images.map((f) => ({
            src: f.url,
            name: f.name,
            alt: f.prompt ?? f.name,
            ...readImageDims(f.width, f.height),
          }))}
        />
      </div>
    );
  }
  if (ended) {
    return (
      <div
        className="cf-image-interrupted"
        data-surface="inset"
        data-testid="image-tool-interrupted"
        role="note"
      >
        <IconPhotoOff aria-hidden className="size-4 shrink-0" />
        <span>{editing ? "改图没有完成" : "画图没有完成"}</span>
      </div>
    );
  }
  if (running) {
    return (
      <div
        aria-busy="true"
        className="cf-image-pending"
        data-surface="inset"
        data-testid="image-tool-pending"
        style={{ aspectRatio: aspect }}
      >
        <span className="cf-image-pending-label">
          <IconPhoto aria-hidden className="size-4" />
          {editing ? "正在改图…" : "正在画图…"}
        </span>
      </div>
    );
  }
  return null;
});

export const FileToolCard = memo(function FileToolCard({
  running,
  result,
  name,
  interruptedLabel,
  turnEnded,
}: {
  running: boolean;
  result?: string;
  name: string;
  interruptedLabel?: string;
  /** 可选覆盖（单测或无 TranscriptToolCall 包裹时直接声明回合已结束）。 */
  turnEnded?: boolean;
}) {
  const contextTurnEnded = useContext(ToolTurnEndedContext);
  const suppressedUrls = useContext(SuppressedChatFileUrlsContext);
  const ended = turnEnded ?? contextTurnEnded;
  if (result !== undefined) {
    const rawFiles: ChatFileView[] = filesFromToolResult(result);
    const files =
      suppressedUrls && suppressedUrls.size > 0
        ? rawFiles.filter((f) => {
            if (!f.mimeType.startsWith("image/")) return true;
            const canonical = canonicalChatFilePath(f.url);
            return !canonical || !suppressedUrls.has(canonical);
          })
        : rawFiles;
    if (files.length === 0) return null;
    return (
      <div
        className="rp-stack cf-tool-result"
        data-align="start"
        data-testid="file-tool-result"
      >
        <div className="rp-files">
          {files.map((f) =>
            f.mimeType.startsWith("video/") ? (
              <VideoFileCard file={f} key={f.id} />
            ) : f.mimeType.startsWith("audio/") ? (
              <AudioFileCard file={f} key={f.id} />
            ) : (
              <FileCard
                key={f.id}
                mimeType={f.mimeType}
                name={f.name}
                probeSize={false}
                size={f.size}
                url={f.url}
              />
            ),
          )}
        </div>
      </div>
    );
  }
  if (ended) {
    const fallbackLabel =
      interruptedLabel ||
      (name
        ? `${name.replace(/^正在/, "").replace(/…$/, "")}没有完成`
        : "文件处理没有完成");
    return (
      <div
        className="cf-image-interrupted"
        data-surface="inset"
        data-testid="file-tool-interrupted"
        role="note"
      >
        <IconFileOff aria-hidden className="size-4 shrink-0" />
        <span>{fallbackLabel}</span>
      </div>
    );
  }
  if (running) {
    return (
      <div
        aria-busy="true"
        className="rp-file cf-file-pending"
        data-surface="inset"
        data-testid="file-tool-pending"
      >
        <span aria-hidden className="rp-file-icon sky-skel" />
        <span className="rp-file-text">
          <span className="rp-file-name">{name || "正在准备文件…"}</span>
          <span className="rp-file-meta">{"正在准备…"}</span>
        </span>
      </div>
    );
  }
  return null;
});

function renderImageGenerateTool({
  parameters,
  status,
  result,
}: ToolRenderProps<z.infer<typeof imageParams>>) {
  return (
    <ImageToolCard
      aspect={aspectOf(parameters?.aspect_ratio)}
      editing={false}
      result={typeof result === "string" ? result : undefined}
      running={status !== "complete"}
    />
  );
}

function renderImageEditTool({
  parameters,
  status,
  result,
}: ToolRenderProps<z.infer<typeof imageParams>>) {
  return (
    <ImageToolCard
      aspect={aspectOf(parameters?.aspect_ratio)}
      editing
      result={typeof result === "string" ? result : undefined}
      running={status !== "complete"}
    />
  );
}

function renderFileShareTool({
  parameters,
  status,
  result,
}: ToolRenderProps<z.infer<typeof shareParams>>) {
  return (
    <FileToolCard
      interruptedLabel="分享文件没有完成"
      name={
        typeof parameters?.title === "string" && parameters.title
          ? parameters.title
          : typeof parameters?.path === "string"
            ? (parameters.path.split("/").pop() ?? "")
            : ""
      }
      result={typeof result === "string" ? result : undefined}
      running={status !== "complete"}
    />
  );
}

function renderSpeechSynthesizeTool({
  status,
  result,
}: ToolRenderProps<z.infer<typeof speechParams>>) {
  return (
    <FileToolCard
      interruptedLabel="语音合成没有完成"
      name="正在合成语音…"
      result={typeof result === "string" ? result : undefined}
      running={status !== "complete"}
    />
  );
}

function renderMultiImageGenerateTool({
  parameters,
  status,
  result,
}: ToolRenderProps<z.infer<typeof multiImageParams>>) {
  return (
    <ImageToolCard
      aspect={aspectOf(parameters?.aspect_ratio)}
      editing={Boolean(parameters?.reference_sources?.length)}
      result={typeof result === "string" ? result : undefined}
      running={status !== "complete"}
    />
  );
}

function renderVideoGenerateTool({
  parameters,
  status,
  result,
}: ToolRenderProps<z.infer<typeof videoGenParams>>) {
  return (
    <FileToolCard
      interruptedLabel="生成视频没有完成"
      name={
        parameters?.action === "status"
          ? "正在查询视频进度…"
          : "正在生成视频…"
      }
      result={typeof result === "string" ? result : undefined}
      running={status !== "complete"}
    />
  );
}

export function ChatFileTools() {
  useRenderTool({
    name: "image_generate",
    parameters: imageParams,
    render: renderImageGenerateTool,
  });
  useRenderTool({
    name: "image_edit",
    parameters: imageParams,
    render: renderImageEditTool,
  });
  useRenderTool({
    name: "file_share",
    parameters: shareParams,
    render: renderFileShareTool,
  });
  useRenderTool({
    name: "speech_synthesize",
    parameters: speechParams,
    render: renderSpeechSynthesizeTool,
  });
  useRenderTool({
    name: "image_generate_multi",
    parameters: multiImageParams,
    render: renderMultiImageGenerateTool,
  });
  useRenderTool({
    name: "video_generate",
    parameters: videoGenParams,
    render: renderVideoGenerateTool,
  });
  return null;
}
