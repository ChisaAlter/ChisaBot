import {
  IconAlertTriangle,
  IconArrowLeft,
  IconChevronDown,
  IconChevronRight,
  IconCloudUpload,
  IconCode,
  IconDownload,
  IconFile,
  IconFileDescription,
  IconFolder,
  IconFolderOpen,
  IconLoader2,
  IconPhoto,
  IconRefresh,
  IconSearch,
  IconTable,
  IconUpload,
  IconZoomIn,
} from "@tabler/icons-react";
import {
  type ChangeEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DocxPreviewBody } from "@/components/rich-previews/docx-preview";
import { Lightbox } from "@/components/rich-previews/lightbox";
import { PdfPreviewFrame } from "@/components/rich-previews/pdf-preview";
import { workspaceDownloadUrl } from "@/lib/chat/workspace-links";
import {
  highlightKindOfFile,
  tokenizePreviewText,
} from "@/lib/computers/text-highlight";
import {
  buildWorkspaceTree,
  collectFolderPaths,
  fileExtensionOf,
  filterWorkspaceTree,
  hasBinaryContent,
  joinWorkspacePath,
  listWorkspaceFiles,
  previewKindOfFile,
  readFullWorkspaceTextFile,
  readWorkspaceFile,
  uploadWorkspaceFile,
  WORKSPACE_FULL_TEXT_MAX_BYTES,
  WORKSPACE_UPLOAD_MAX_BYTES,
  WorkspaceApiError,
  type WorkspaceEntry,
  type WorkspaceReadResult,
  type WorkspaceTreeNode,
  type WorkspaceUploadResult,
} from "@/lib/computers/workspace-files";
import { onComputerStatus } from "@/lib/conversations/computer-activity";
import { formatBytes } from "../../../../shared/computer-activity-labels";

type PreviewState =
  | { kind: "idle" }
  | { kind: "loading"; path: string; name: string; bytes?: number }
  | {
      kind: "text";
      name: string;
      result: WorkspaceReadResult;
      fullLoading?: boolean;
      fullError?: string | null;
    }
  | {
      kind: "image";
      path: string;
      name: string;
      bytes?: number;
      url: string;
      failed?: boolean;
    }
  | { kind: "pdf"; path: string; name: string; bytes?: number; url: string }
  | { kind: "docx"; path: string; name: string; bytes?: number; url: string }
  | { kind: "binary"; path: string; name: string; bytes?: number }
  | { kind: "error"; path: string; name: string; message: string };

type UploadProgress = {
  filename: string;
  targetPath: string;
  percent: number;
};

type PendingCollision = {
  files: File[];
  directory: string;
  conflictingPaths: string[];
};

export type WorkspaceFilesApi = {
  listFiles?: typeof listWorkspaceFiles;
  readFile?: typeof readWorkspaceFile;
  readFullText?: typeof readFullWorkspaceTextFile;
  uploadFile?: (
    botId: string,
    file: File,
    directory: string,
    onProgress?: (fraction: number) => void,
    signal?: AbortSignal,
  ) => Promise<WorkspaceUploadResult>;
};

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "sh",
  "bash",
  "zsh",
  "go",
  "rs",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "css",
  "scss",
  "html",
  "xml",
  "json",
  "yaml",
  "yml",
  "toml",
  "sql",
]);

const TABLE_EXTENSIONS = new Set(["csv", "tsv"]);
const DOC_EXTENSIONS = new Set(["md", "mdx", "txt", "log", "rst"]);
const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
]);

function FileKindIcon({ path }: { path: string }) {
  const ext = fileExtensionOf(path);
  if (TABLE_EXTENSIONS.has(ext)) {
    return (
      <IconTable
        aria-hidden
        className="computer-files-icon computer-files-icon-table size-4 shrink-0"
      />
    );
  }
  if (DOC_EXTENSIONS.has(ext)) {
    return (
      <IconFileDescription
        aria-hidden
        className="computer-files-icon computer-files-icon-doc size-4 shrink-0"
      />
    );
  }
  if (CODE_EXTENSIONS.has(ext)) {
    return (
      <IconCode
        aria-hidden
        className="computer-files-icon computer-files-icon-code size-4 shrink-0"
      />
    );
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return (
      <IconPhoto
        aria-hidden
        className="computer-files-icon computer-files-icon-image size-4 shrink-0"
      />
    );
  }
  return (
    <IconFile
      aria-hidden
      className="computer-files-icon computer-files-icon-generic size-4 shrink-0"
    />
  );
}

export function WorkspaceFilesPanel({
  agentId,
  active,
  onScopeChange,
  api,
}: {
  agentId: string;
  active: boolean;
  onScopeChange?: (scopePath: string) => void;
  api?: WorkspaceFilesApi;
}) {
  const apiRef = useRef(api);
  apiRef.current = api;
  const listFn = useCallback<typeof listWorkspaceFiles>(
    (botId, path, signal) =>
      (apiRef.current?.listFiles ?? listWorkspaceFiles)(botId, path, signal),
    [],
  );
  const readFn = useCallback<typeof readWorkspaceFile>(
    (botId, path, signal) =>
      (apiRef.current?.readFile ?? readWorkspaceFile)(botId, path, signal),
    [],
  );
  const readFullTextFn = useCallback<typeof readFullWorkspaceTextFile>(
    (botId, path, signal) =>
      (apiRef.current?.readFullText ?? readFullWorkspaceTextFile)(
        botId,
        path,
        signal,
      ),
    [],
  );
  const uploadFn = useCallback<typeof uploadWorkspaceFile>(
    (botId, file, directory, onProgress, signal) =>
      (apiRef.current?.uploadFile ?? uploadWorkspaceFile)(
        botId,
        file,
        directory,
        onProgress,
        signal,
      ),
    [],
  );

  const [scopePath, setScopePath] = useState("");
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [listTruncated, setListTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ kind: "idle" });
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(
    null,
  );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);
  const [collision, setCollision] = useState<PendingCollision | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const readAbortRef = useRef<AbortController | null>(null);
  const prevAgentIdRef = useRef(agentId);
  const hasLoadedRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;

  const updateScope = useCallback(
    (nextScope: string) => {
      setScopePath(nextScope);
      onScopeChange?.(nextScope);
    },
    [onScopeChange],
  );

  // Reset state when switching to a different bot.
  useEffect(() => {
    if (prevAgentIdRef.current === agentId) return;
    prevAgentIdRef.current = agentId;
    hasLoadedRef.current = false;
    setScopePath("");
    onScopeChange?.("");
    setEntries([]);
    setListTruncated(false);
    setListError(null);
    setSearchQuery("");
    setExpanded(new Set());
    setSelectedPath(null);
    setPreview({ kind: "idle" });
    setLightboxOpen(false);
    setUploadError(null);
    setUploadSuccess(null);
    setCollision(null);
  }, [agentId, onScopeChange]);

  const loadFiles = useCallback(
    async (targetScope: string, preserveExpanded = false) => {
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      setLoading(true);
      setListError(null);
      try {
        const result = await listFn(
          agentId,
          targetScope || undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setEntries(result.entries);
        setListTruncated(result.truncated);
        hasLoadedRef.current = true;
        if (!preserveExpanded) {
          const tree = buildWorkspaceTree(result.entries, targetScope);
          setExpanded(new Set(collectFolderPaths(tree, 1)));
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        const message =
          error instanceof WorkspaceApiError
            ? error.message
            : error instanceof Error
              ? error.message
              : "无法加载工作区文件，请重试。";
        setListError(message);
      } finally {
        if (listAbortRef.current === controller) {
          setLoading(false);
        }
      }
    },
    [agentId, listFn],
  );

  // Fetch when tab becomes active or scopePath changes while active.
  useEffect(() => {
    if (!active) return;
    void loadFiles(scopePath, hasLoadedRef.current);
  }, [active, scopePath, loadFiles]);

  // Cleanup in-flight requests on unmount.
  useEffect(
    () => () => {
      listAbortRef.current?.abort();
      readAbortRef.current?.abort();
    },
    [],
  );

  // Auto-refresh when a file write, shell command, browser click, or navigation activity completes for this bot.
  useEffect(() => {
    return onComputerStatus((status) => {
      if (
        !status ||
        status.botId !== agentId ||
        status.pending ||
        !(
          status.label.startsWith("正在写文件") ||
          status.label.startsWith("正在运行命令") ||
          status.label.startsWith("运行命令") ||
          status.label.startsWith("运行了命令") ||
          status.label.startsWith("正在点击") ||
          status.label.startsWith("正在打开") ||
          status.label.startsWith("正在新标签页打开")
        )
      ) {
        return;
      }
      if (activeRef.current || hasLoadedRef.current) {
        void loadFiles(scopePath, true);
      }
    });
  }, [agentId, loadFiles, scopePath]);

  const fullTree = useMemo(
    () => buildWorkspaceTree(entries, scopePath),
    [entries, scopePath],
  );
  const visibleTree = useMemo(
    () => filterWorkspaceTree(fullTree, searchQuery),
    [fullTree, searchQuery],
  );
  const existingFilePaths = useMemo(
    () =>
      new Set(
        entries
          .filter((entry) => entry.kind === "file")
          .map((entry) => entry.path),
      ),
    [entries],
  );
  const searchExpanded = useMemo(() => {
    if (!searchQuery.trim()) return null;
    return new Set(collectFolderPaths(visibleTree));
  }, [searchQuery, visibleTree]);

  const toggleFolder = useCallback((path: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const openFile = useCallback(
    async (node: WorkspaceTreeNode) => {
      if (node.kind !== "file") return;
      setSelectedPath(node.path);
      setLightboxOpen(false);
      readAbortRef.current?.abort();

      const fileKind = previewKindOfFile(node.path);
      if (fileKind === "image" || fileKind === "pdf" || fileKind === "docx") {
        setPreview({
          kind: fileKind,
          path: node.path,
          name: node.name,
          bytes: node.bytes,
          url: workspaceDownloadUrl(agentId, node.path),
        });
        return;
      }

      if (fileKind === "binary") {
        setPreview({
          kind: "binary",
          path: node.path,
          name: node.name,
          bytes: node.bytes,
        });
        return;
      }

      const controller = new AbortController();
      readAbortRef.current = controller;
      setPreview({
        kind: "loading",
        path: node.path,
        name: node.name,
        bytes: node.bytes,
      });

      try {
        const result = await readFn(agentId, node.path, controller.signal);
        if (controller.signal.aborted) return;
        if (hasBinaryContent(result.text)) {
          setPreview({
            kind: "binary",
            path: node.path,
            name: node.name,
            bytes: result.bytes,
          });
          return;
        }
        setPreview({ kind: "text", name: node.name, result });
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        const message =
          error instanceof WorkspaceApiError
            ? error.message
            : error instanceof Error
              ? error.message
              : "无法读取文件内容。";
        setPreview({
          kind: "error",
          path: node.path,
          name: node.name,
          message,
        });
      }
    },
    [agentId, readFn],
  );

  const loadFullText = useCallback(async () => {
    if (preview.kind !== "text" || !preview.result.truncated) return;
    if (preview.result.bytes > WORKSPACE_FULL_TEXT_MAX_BYTES) return;
    const targetPath = preview.result.path;
    const targetName = preview.name;
    readAbortRef.current?.abort();
    const controller = new AbortController();
    readAbortRef.current = controller;
    setPreview((current) =>
      current.kind === "text" && current.result.path === targetPath
        ? { ...current, fullLoading: true, fullError: null }
        : current,
    );
    try {
      const fullResult = await readFullTextFn(
        agentId,
        targetPath,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (hasBinaryContent(fullResult.text)) {
        setPreview({
          kind: "binary",
          path: targetPath,
          name: targetName,
          bytes: fullResult.bytes,
        });
        return;
      }
      setPreview({
        kind: "text",
        name: targetName,
        result: fullResult,
        fullLoading: false,
        fullError: null,
      });
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      const message =
        error instanceof WorkspaceApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : "无法加载完整文件内容，请重试或直接下载查看。";
      setPreview((current) =>
        current.kind === "text" && current.result.path === targetPath
          ? { ...current, fullLoading: false, fullError: message }
          : current,
      );
    }
  }, [agentId, preview, readFullTextFn]);

  const highlightedText = useMemo(() => {
    if (preview.kind !== "text") return null;
    const kind = highlightKindOfFile(preview.result.path);
    return {
      kind,
      tokens: tokenizePreviewText(preview.result.text, kind),
    };
  }, [preview]);

  const performUpload = useCallback(
    async (files: File[], directory: string) => {
      setUploadError(null);
      setUploadSuccess(null);
      setCollision(null);
      let uploadedCount = 0;
      let lastPath = "";

      try {
        for (const file of files) {
          const targetPath = joinWorkspacePath(directory, file.name);
          setUploadProgress({
            filename: file.name,
            targetPath,
            percent: 0,
          });
          const result = await uploadFn(
            agentId,
            file,
            directory,
            (fraction) => {
              setUploadProgress({
                filename: file.name,
                targetPath,
                percent: Math.round(fraction * 100),
              });
            },
          );
          uploadedCount += 1;
          lastPath = result.path;
        }
        if (uploadedCount > 0) {
          setUploadSuccess(
            uploadedCount === 1
              ? `已上传 ${lastPath}`
              : `已上传 ${uploadedCount} 个文件`,
          );
          if (directory) {
            setExpanded((prev) => new Set([...prev, directory]));
          }
          await loadFiles(scopePath, true);
        }
      } catch (error) {
        const message =
          error instanceof WorkspaceApiError
            ? error.message
            : error instanceof Error
              ? error.message
              : "文件上传失败，请重试。";
        setUploadError(message);
      } finally {
        setUploadProgress(null);
      }
    },
    [agentId, loadFiles, scopePath, uploadFn],
  );

  const queueFilesForUpload = useCallback(
    (incoming: FileList | File[], directory: string) => {
      const files = Array.from(incoming);
      if (files.length === 0) return;
      setUploadError(null);
      setUploadSuccess(null);

      const oversized = files.find(
        (file) => file.size > WORKSPACE_UPLOAD_MAX_BYTES,
      );
      if (oversized) {
        setUploadError(
          `「${oversized.name}」大小超过 25 MB 上限（当前 ${formatBytes(oversized.size)}），无法上传。`,
        );
        return;
      }

      const conflictingPaths = files
        .map((file) => joinWorkspacePath(directory, file.name))
        .filter((targetPath) => existingFilePaths.has(targetPath));

      if (conflictingPaths.length > 0) {
        setCollision({ files, directory, conflictingPaths });
        return;
      }

      void performUpload(files, directory);
    },
    [existingFilePaths, performUpload],
  );

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      if (event.target.files) {
        queueFilesForUpload(event.target.files, scopePath);
      }
      event.target.value = "";
    },
    [queueFilesForUpload, scopePath],
  );

  const handleDropzoneDragOver = useCallback(
    (event: DragEvent, targetDir: string) => {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setDropTarget(targetDir);
    },
    [],
  );

  const handleDropzoneDragLeave = useCallback((event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent, targetDir: string) => {
      event.preventDefault();
      event.stopPropagation();
      setDropTarget(null);
      if (event.dataTransfer.files?.length) {
        queueFilesForUpload(event.dataTransfer.files, targetDir);
      }
    },
    [queueFilesForUpload],
  );

  const renderNodes = (nodes: readonly WorkspaceTreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.kind === "folder") {
        const isOpen = searchExpanded
          ? searchExpanded.has(node.path)
          : expanded.has(node.path);
        const isFolderDropTarget = dropTarget === node.path;
        return (
          <div key={node.path} className="computer-files-branch">
            <div
              aria-expanded={isOpen}
              aria-selected={false}
              className={`computer-files-folder-row${isFolderDropTarget ? " is-drop-target" : ""}`}
              data-folder-path={node.path}
              onDragLeave={handleDropzoneDragLeave}
              onDragOver={(e) => handleDropzoneDragOver(e, node.path)}
              onDrop={(e) => handleDrop(e, node.path)}
              role="treeitem"
              style={{ paddingLeft: `${depth * 14 + 8}px` }}
              tabIndex={-1}
            >
              <button
                aria-expanded={isOpen}
                className="computer-files-folder-toggle"
                onClick={() => toggleFolder(node.path)}
                type="button"
              >
                {isOpen ? (
                  <IconChevronDown aria-hidden className="size-3.5 shrink-0" />
                ) : (
                  <IconChevronRight aria-hidden className="size-3.5 shrink-0" />
                )}
                {isOpen ? (
                  <IconFolderOpen
                    aria-hidden
                    className="computer-files-icon-folder-open size-4 shrink-0"
                  />
                ) : (
                  <IconFolder
                    aria-hidden
                    className="computer-files-icon-folder size-4 shrink-0"
                  />
                )}
                <span className="truncate">{`${node.name}/`}</span>
              </button>
              <button
                aria-label={`进入目录 ${node.path}`}
                className="computer-files-scope-btn"
                onClick={() => updateScope(node.path)}
                title={`仅查看 /workspace/${node.path}`}
                type="button"
              >
                {"进入"}
              </button>
            </div>
            {isOpen && node.children.length > 0 ? (
              <div className="computer-files-children">
                {renderNodes(node.children, depth + 1)}
              </div>
            ) : null}
          </div>
        );
      }

      const isSelected = selectedPath === node.path;
      const downloadHref = workspaceDownloadUrl(agentId, node.path);
      return (
        <div
          key={node.path}
          className={`computer-files-file-row${isSelected ? " is-selected" : ""}`}
          data-file-path={node.path}
          style={{ paddingLeft: `${depth * 12 + 16}px` }}
        >
          <button
            className="computer-files-file-main"
            onClick={() => void openFile(node)}
            type="button"
          >
            <FileKindIcon path={node.path} />
            <span className="computer-files-file-name truncate">
              {node.name}
            </span>
          </button>
          <div className="computer-files-file-meta">
            {typeof node.bytes === "number" ? (
              <span className="computer-files-size">
                {formatBytes(node.bytes)}
              </span>
            ) : null}
            <a
              aria-label={`下载 ${node.name}`}
              className="computer-files-download-icon"
              download={node.name}
              href={downloadHref}
              onClick={(event) => event.stopPropagation()}
              title={`下载 ${node.name}`}
            >
              <IconDownload aria-hidden className="size-3.5" />
            </a>
          </div>
        </div>
      );
    });

  const targetScopeLabel = scopePath ? `/workspace/${scopePath}` : "/workspace";

  return (
    <div
      className="computer-files-panel"
      data-testid="computer-files-panel"
    >
      {/* Hidden file picker */}
      <input
        ref={fileInputRef}
        aria-label="选择要上传的文件"
        className="sr-only"
        data-testid="workspace-file-input"
        multiple
        onChange={handleFileInputChange}
        type="file"
      />

      {/* Top toolbar: search, upload, refresh */}
      <div className="computer-files-toolbar">
        <div className="computer-files-search-wrap">
          <IconSearch
            aria-hidden
            className="computer-files-search-icon size-3.5"
          />
          <input
            aria-label="搜索文件"
            className="computer-files-search-input"
            dir="auto"
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="搜索文件"
            type="search"
            value={searchQuery}
          />
        </div>
        <button
          className="computer-files-upload-btn"
          disabled={uploadProgress !== null}
          onClick={() => fileInputRef.current?.click()}
          type="button"
        >
          <IconUpload aria-hidden className="size-3.5" />
          <span>{"上传文件"}</span>
        </button>
        <button
          aria-label="刷新文件列表"
          className="computer-files-refresh-btn"
          disabled={loading}
          onClick={() => void loadFiles(scopePath, true)}
          title="刷新"
          type="button"
        >
          <IconRefresh
            aria-hidden
            className={`size-4${loading ? " animate-spin" : ""}`}
          />
        </button>
      </div>

      {/* Subfolder scope breadcrumb */}
      {scopePath ? (
        <div className="computer-files-scope-bar">
          <button
            className="computer-files-back-btn"
            onClick={() => updateScope("")}
            type="button"
          >
            <IconArrowLeft aria-hidden className="size-3.5" />
            <span>{"返回 /workspace"}</span>
          </button>
          <span className="computer-files-scope-label truncate">
            {targetScopeLabel}
          </span>
        </div>
      ) : null}

      {/* Soft dashed drag-and-drop strip */}
      <button
        className={`computer-files-dropzone${dropTarget === scopePath ? " is-drop-target" : ""}`}
        data-testid="workspace-dropzone"
        disabled={uploadProgress !== null}
        onClick={() => fileInputRef.current?.click()}
        onDragLeave={handleDropzoneDragLeave}
        onDragOver={(e) => handleDropzoneDragOver(e, scopePath)}
        onDrop={(e) => handleDrop(e, scopePath)}
        type="button"
      >
        <IconCloudUpload aria-hidden className="size-4 shrink-0" />
        <span className="truncate">
          {scopePath
            ? `拖拽上传到 ${targetScopeLabel}（最大 25 MB）`
            : "拖拽上传（最大 25 MB）"}
        </span>
      </button>

      {/* Upload progress bar */}
      {uploadProgress ? (
        <div
          aria-live="polite"
          className="computer-files-progress"
          role="status"
        >
          <div className="computer-files-progress-head">
            <span className="truncate">{`正在上传 ${uploadProgress.filename}`}</span>
            <span className="tabular-nums">{`${uploadProgress.percent}%`}</span>
          </div>
          <div className="computer-files-progress-track">
            <div
              className="computer-files-progress-fill"
              style={{
                width: "100%",
                transform: `scaleX(${Math.max(0.06, Math.min(1, uploadProgress.percent / 100))})`,
              }}
            />
          </div>
        </div>
      ) : null}

      {/* Collision confirmation */}
      {collision ? (
        <div
          className="computer-files-banner is-warning"
          data-testid="workspace-upload-collision"
          role="alert"
        >
          <div className="computer-files-banner-body">
            <IconAlertTriangle aria-hidden className="size-4 shrink-0" />
            <span>
              {collision.conflictingPaths.length === 1
                ? `文件「${collision.conflictingPaths[0]}」已存在，是否覆盖？`
                : `${collision.conflictingPaths.length} 个目标文件已存在（如 ${collision.conflictingPaths[0]}），是否覆盖？`}
            </span>
          </div>
          <div className="computer-files-banner-actions">
            <button
              className="computer-files-banner-btn is-primary"
              onClick={() =>
                void performUpload(collision.files, collision.directory)
              }
              type="button"
            >
              {"覆盖上传"}
            </button>
            <button
              className="computer-files-banner-btn"
              onClick={() => setCollision(null)}
              type="button"
            >
              {"取消"}
            </button>
          </div>
        </div>
      ) : null}

      {/* Upload feedback */}
      {uploadError ? (
        <div
          className="computer-files-banner is-error"
          data-testid="workspace-upload-error"
          role="alert"
        >
          <div className="computer-files-banner-body">
            <IconAlertTriangle aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {uploadError}
            </span>
          </div>
          <button
            className="computer-files-banner-btn"
            onClick={() => setUploadError(null)}
            type="button"
          >
            {"知道了"}
          </button>
        </div>
      ) : null}

      {uploadSuccess ? (
        <div
          aria-live="polite"
          className="computer-files-banner is-info"
          role="status"
        >
          <span className="truncate">{uploadSuccess}</span>
        </div>
      ) : null}

      {/* 500-entry list truncation warning */}
      {listTruncated ? (
        <div
          className="computer-files-banner is-warning"
          data-testid="workspace-list-truncated"
          role="status"
        >
          <div className="computer-files-banner-body">
            <IconAlertTriangle aria-hidden className="size-4 shrink-0" />
            <span>
              {"文件数量超过 500 条上限，仅显示部分结果。可点击文件夹右侧「进入」按子目录浏览。"}
            </span>
          </div>
        </div>
      ) : null}

      {/* File tree card */}
      <div
        className="computer-files-tree-card lg-card lg-surface"
        data-surface="panel"
      >
        {listError ? (
          <div
            className="computer-files-empty is-error"
            data-testid="workspace-list-error"
            role="alert"
          >
            <IconAlertTriangle aria-hidden className="size-5 shrink-0" />
            <p className="min-w-0 max-w-full break-words [overflow-wrap:anywhere]">
              {listError}
            </p>
            <button
              className="computer-files-retry-btn"
              onClick={() => void loadFiles(scopePath, false)}
              type="button"
            >
              {"重试"}
            </button>
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="computer-files-empty">
            <IconLoader2 aria-hidden className="size-4 animate-spin" />
            <span>{"正在加载工作区文件…"}</span>
          </div>
        ) : visibleTree.length === 0 ? (
          <div className="computer-files-empty">
            <span>
              {searchQuery.trim()
                ? `没有匹配「${searchQuery.trim()}」的文件`
                : "工作区暂无文件，可拖拽或点击上方按钮上传"}
            </span>
          </div>
        ) : (
          <div
            aria-label="工作区文件树"
            className="computer-files-tree"
            role="tree"
          >
            {renderNodes(visibleTree, 0)}
          </div>
        )}
      </div>

      {/* Inline read-only preview card */}
      {preview.kind !== "idle" ? (
        <div
          className="computer-files-preview-card lg-card lg-surface"
          data-surface="panel"
          data-testid="workspace-file-preview"
        >
          <div className="computer-files-preview-header">
            <div className="computer-files-preview-title-wrap">
              <span className="computer-files-preview-title truncate">
                {preview.name}
              </span>
              {preview.kind === "text" ? (
                <span className="computer-files-size-pill">
                  {formatBytes(preview.result.bytes)}
                </span>
              ) : preview.kind !== "error" &&
                typeof preview.bytes === "number" ? (
                <span className="computer-files-size-pill">
                  {formatBytes(preview.bytes)}
                </span>
              ) : null}
            </div>
            <a
              className="computer-files-preview-download"
              download={preview.name}
              href={workspaceDownloadUrl(
                agentId,
                preview.kind === "text" ? preview.result.path : preview.path,
              )}
            >
              <IconDownload aria-hidden className="size-3.5" />
              <span>{"下载"}</span>
            </a>
          </div>

          {preview.kind === "loading" ? (
            <div className="computer-files-preview-state">
              <IconLoader2 aria-hidden className="size-4 animate-spin" />
              <span>{"正在读取文件内容…"}</span>
            </div>
          ) : preview.kind === "error" ? (
            <div className="computer-files-preview-state is-error" role="alert">
              <IconAlertTriangle aria-hidden className="size-4 shrink-0" />
              <span>{preview.message}</span>
            </div>
          ) : preview.kind === "image" ? (
            <div
              className="computer-files-preview-rich"
              data-testid="workspace-image-preview"
            >
              {preview.failed ? (
                <div className="computer-files-preview-state is-error">
                  <p>{"图片加载失败，请直接下载查看。"}</p>
                  <a
                    className="computer-files-upload-btn"
                    download={preview.name}
                    href={preview.url}
                  >
                    <IconDownload aria-hidden className="size-3.5" />
                    <span>{"立即下载"}</span>
                  </a>
                </div>
              ) : (
                <>
                  <button
                    aria-label={`放大查看 ${preview.name}`}
                    className="computer-files-image-trigger"
                    onClick={() => setLightboxOpen(true)}
                    type="button"
                  >
                    <img
                      alt={preview.name}
                      className="computer-files-preview-img"
                      decoding="async"
                      onError={() =>
                        setPreview((current) =>
                          current.kind === "image" &&
                          current.path === preview.path
                            ? { ...current, failed: true }
                            : current,
                        )
                      }
                      src={preview.url}
                    />
                  </button>
                  <div className="computer-files-image-actions">
                    <button
                      className="computer-files-preview-action"
                      onClick={() => setLightboxOpen(true)}
                      type="button"
                    >
                      <IconZoomIn aria-hidden className="size-3.5" />
                      <span>{"查看大图"}</span>
                    </button>
                  </div>
                </>
              )}
              {lightboxOpen ? (
                <Lightbox
                  images={[
                    {
                      src: preview.url,
                      alt: preview.name,
                      name: preview.name,
                      downloadUrl: preview.url,
                    },
                  ]}
                  onClose={() => setLightboxOpen(false)}
                />
              ) : null}
            </div>
          ) : preview.kind === "pdf" ? (
            <div
              className="computer-files-preview-rich computer-files-preview-pdf"
              data-testid="workspace-pdf-preview"
            >
              <PdfPreviewFrame
                key={preview.url}
                knownBytes={preview.bytes ?? null}
                label={preview.name}
                url={preview.url}
              />
            </div>
          ) : preview.kind === "docx" ? (
            <div
              className="computer-files-preview-rich computer-files-preview-docx"
              data-testid="workspace-docx-preview"
            >
              <DocxPreviewBody
                key={preview.url}
                knownBytes={preview.bytes ?? null}
                url={preview.url}
              />
            </div>
          ) : preview.kind === "binary" ? (
            <div
              className="computer-files-preview-state"
              data-testid="workspace-binary-prompt"
            >
              <p>{"该文件为二进制格式，暂不支持在线预览，请直接下载查看。"}</p>
              <a
                className="computer-files-upload-btn"
                download={preview.name}
                href={workspaceDownloadUrl(agentId, preview.path)}
              >
                <IconDownload aria-hidden className="size-3.5" />
                <span>{"立即下载"}</span>
              </a>
            </div>
          ) : (
            <>
              {preview.result.truncated ? (
                <div
                  className="computer-files-preview-truncated"
                  data-testid="workspace-preview-truncated"
                >
                  <span>
                    {preview.result.bytes > WORKSPACE_FULL_TEXT_MAX_BYTES
                      ? "文件超过 1 MB，仅预览前 64 KB，请下载完整文件查看。"
                      : "文件超过 64 KB，当前仅预览前 64 KB 内容。"}
                  </span>
                  <div className="computer-files-preview-truncated-actions">
                    {preview.result.bytes <= WORKSPACE_FULL_TEXT_MAX_BYTES ? (
                      <button
                        className="computer-files-load-full-btn"
                        disabled={Boolean(preview.fullLoading)}
                        onClick={() => void loadFullText()}
                        type="button"
                      >
                        {preview.fullLoading
                          ? "正在加载完整内容…"
                          : "加载完整内容"}
                      </button>
                    ) : null}
                    <a
                      download={preview.name}
                      href={workspaceDownloadUrl(agentId, preview.result.path)}
                    >
                      {"下载完整文件"}
                    </a>
                  </div>
                  {preview.fullError ? (
                    <span
                      className="computer-files-preview-full-error"
                      role="alert"
                    >
                      {preview.fullError}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <div className="computer-files-preview-body">
                <pre
                  className={`computer-files-preview-pre${highlightedText && highlightedText.kind !== "plain" ? " is-highlighted" : ""}`}
                  data-highlight-kind={highlightedText?.kind ?? "plain"}
                >
                  {highlightedText && highlightedText.kind !== "plain"
                    ? highlightedText.tokens.map((token) =>
                        token.kind === "plain" ? (
                          token.text
                        ) : (
                          <span
                            className={`cf-tok cf-tok-${token.kind}`}
                            key={`${token.offset}:${token.kind}`}
                          >
                            {token.text}
                          </span>
                        ),
                      )
                    : preview.result.text}
                </pre>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
