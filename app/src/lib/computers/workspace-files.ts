import { workspaceDownloadUrl } from "@/lib/chat/workspace-links";
import { tryClient } from "@/lib/client";
import {
  downloadFileBytes,
  FileTooLargeError,
} from "@/lib/rich-previews/files";

export const WORKSPACE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** 客户端通过 workspaceDownloadUrl 补全截断文本的最大体积上限（1 MB），防止超大日志卡死主线程。 */
export const WORKSPACE_FULL_TEXT_MAX_BYTES = 1024 * 1024;

export type WorkspaceEntry = {
  path: string;
  kind: "file" | "folder";
  bytes?: number;
};

export type WorkspaceListResult = {
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
};

export type WorkspaceReadResult = {
  path: string;
  text: string;
  truncated: boolean;
  bytes: number;
};

export type WorkspaceUploadResult = {
  path: string;
  bytes: number;
};

export type WorkspaceTreeNode = {
  name: string;
  /** Always relative to /workspace root. */
  path: string;
  kind: "file" | "folder";
  bytes?: number;
  children: WorkspaceTreeNode[];
};

export class WorkspaceApiError extends Error {
  readonly status: number;
  readonly rule?: string | null;

  constructor(message: string, status: number, rule?: string | null) {
    super(message);
    this.name = "WorkspaceApiError";
    this.status = status;
    this.rule = rule;
  }
}

export const PREVIEWABLE_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
]);

export const PREVIEWABLE_PDF_EXTENSIONS = new Set(["pdf"]);

export const PREVIEWABLE_DOCX_EXTENSIONS = new Set(["docx"]);

export const UNSUPPORTED_BINARY_EXTENSIONS = new Set([
  "tif",
  "tiff",
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "m4a",
  "mp4",
  "webm",
  "mov",
  "avi",
  "mkv",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "exe",
  "dll",
  "so",
  "dylib",
  "wasm",
  "bin",
  "dmg",
  "iso",
  "sqlite",
  "sqlite3",
  "db",
  "parquet",
  "xlsx",
  "xls",
  "doc",
  "pptx",
  "ppt",
]);

export type WorkspacePreviewKind =
  | "text"
  | "image"
  | "pdf"
  | "docx"
  | "binary";

export function fileExtensionOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function previewKindOfFile(path: string): WorkspacePreviewKind {
  const ext = fileExtensionOf(path);
  if (PREVIEWABLE_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (PREVIEWABLE_PDF_EXTENSIONS.has(ext)) return "pdf";
  if (PREVIEWABLE_DOCX_EXTENSIONS.has(ext)) return "docx";
  if (UNSUPPORTED_BINARY_EXTENSIONS.has(ext)) return "binary";
  return "text";
}

export function isPreviewableImageFile(path: string): boolean {
  return previewKindOfFile(path) === "image";
}

export function isPreviewablePdfFile(path: string): boolean {
  return previewKindOfFile(path) === "pdf";
}

export function isPreviewableDocxFile(path: string): boolean {
  return previewKindOfFile(path) === "docx";
}

export function isUnsupportedBinaryFile(path: string): boolean {
  return previewKindOfFile(path) === "binary";
}

/** 非文本文件（包含可在线预览的图片/PDF/DOCX 与不支持预览的二进制），均不走 `/files/read` UTF-8 文本接口。 */
export function isLikelyBinaryFile(path: string): boolean {
  return previewKindOfFile(path) !== "text";
}

export function hasBinaryContent(text: string): boolean {
  return text.includes("\0");
}

export function normalizeWorkspacePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\/?workspace\/?/i, "")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
}

export function joinWorkspacePath(directory: string, filename: string): string {
  const dir = normalizeWorkspacePath(directory);
  const name = filename.trim();
  return dir ? `${dir}/${name}` : name;
}

function compareTreeNodes(a: WorkspaceTreeNode, b: WorkspaceTreeNode): number {
  if (a.kind !== b.kind) {
    return a.kind === "folder" ? -1 : 1;
  }
  const cmp = a.name.localeCompare(b.name, undefined, {
    sensitivity: "base",
    numeric: true,
  });
  if (cmp !== 0) return cmp;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function sortTreeRecursive(nodes: WorkspaceTreeNode[]): WorkspaceTreeNode[] {
  nodes.sort(compareTreeNodes);
  for (const node of nodes) {
    if (node.children.length > 0) {
      sortTreeRecursive(node.children);
    }
  }
  return nodes;
}

/**
 * Build a deterministic folder-first tree from flat `WorkspaceEntry[]` results.
 * When `scopePath` is provided, strips the scope prefix for display while keeping
 * every node's `path` relative to `/workspace`.
 */
export function buildWorkspaceTree(
  entries: readonly WorkspaceEntry[],
  scopePath = "",
): WorkspaceTreeNode[] {
  const normalizedScope = normalizeWorkspacePath(scopePath);
  const scopePrefix = normalizedScope ? `${normalizedScope}/` : "";
  const root: WorkspaceTreeNode[] = [];
  const byPath = new Map<string, WorkspaceTreeNode>();

  const ensureFolder = (
    fullPath: string,
    name: string,
    parentChildren: WorkspaceTreeNode[],
  ): WorkspaceTreeNode => {
    const existing = byPath.get(fullPath);
    if (existing) return existing;
    const node: WorkspaceTreeNode = {
      name,
      path: fullPath,
      kind: "folder",
      children: [],
    };
    byPath.set(fullPath, node);
    parentChildren.push(node);
    return node;
  };

  for (const entry of entries) {
    const cleanFull = normalizeWorkspacePath(entry.path);
    if (!cleanFull) continue;
    let displayRel = cleanFull;
    if (scopePrefix) {
      if (cleanFull === normalizedScope) continue;
      if (cleanFull.startsWith(scopePrefix)) {
        displayRel = cleanFull.slice(scopePrefix.length);
      }
    }
    const segments = displayRel.split("/").filter(Boolean);
    if (segments.length === 0) continue;

    let currentChildren = root;
    let runningRel = "";
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg) continue;
      runningRel = runningRel ? `${runningRel}/${seg}` : seg;
      const nodeFullPath = normalizedScope
        ? `${normalizedScope}/${runningRel}`
        : runningRel;
      const isLast = i === segments.length - 1;

      if (!isLast || entry.kind === "folder") {
        const folder = ensureFolder(nodeFullPath, seg, currentChildren);
        currentChildren = folder.children;
      } else {
        const existing = byPath.get(nodeFullPath);
        if (existing) {
          existing.bytes = entry.bytes;
        } else {
          const fileNode: WorkspaceTreeNode = {
            name: seg,
            path: nodeFullPath,
            kind: "file",
            bytes: entry.bytes,
            children: [],
          };
          byPath.set(nodeFullPath, fileNode);
          currentChildren.push(fileNode);
        }
      }
    }
  }

  return sortTreeRecursive(root);
}

/** Filter a workspace tree case-insensitively by filename or relative path. */
export function filterWorkspaceTree(
  nodes: readonly WorkspaceTreeNode[],
  rawQuery: string,
): WorkspaceTreeNode[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...nodes];

  const filtered: WorkspaceTreeNode[] = [];
  for (const node of nodes) {
    const matchesSelf =
      node.name.toLowerCase().includes(query) ||
      node.path.toLowerCase().includes(query);
    if (node.kind === "folder") {
      if (matchesSelf) {
        filtered.push(node);
      } else {
        const children = filterWorkspaceTree(node.children, query);
        if (children.length > 0) {
          filtered.push({ ...node, children });
        }
      }
    } else if (matchesSelf) {
      filtered.push(node);
    }
  }
  return filtered;
}

export function collectFolderPaths(
  nodes: readonly WorkspaceTreeNode[],
  depthLimit = Number.POSITIVE_INFINITY,
): string[] {
  const out: string[] = [];
  const walk = (list: readonly WorkspaceTreeNode[], depth: number) => {
    for (const node of list) {
      if (node.kind !== "folder") continue;
      if (depth < depthLimit) {
        out.push(node.path);
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return out;
}

export function formatWorkspaceError(
  status: number,
  rawMessage?: string,
  rule?: string | null,
): string {
  if (status === 403) {
    const ruleText = rule ? `（规则：${rule}）` : "";
    const detail = rawMessage?.trim() ? `：${rawMessage.trim()}` : "";
    return `管理员策略拒绝了此工作区操作${ruleText}${detail}`;
  }
  if (status === 413) {
    return rawMessage?.trim() || "文件大小超过 25 MB 上限，请压缩或拆分后再上传。";
  }
  if (status === 404) {
    return rawMessage?.trim() || "未找到对应工作区文件或目录，请刷新后重试。";
  }
  if (status === 503) {
    return "当前计算机尚未就绪或暂时不可用，请稍后重试。";
  }
  return rawMessage?.trim() || "工作区请求失败，请稍后重试。";
}

async function parseErrorResponse(
  response: Response,
): Promise<WorkspaceApiError> {
  let errorText: string | undefined;
  let rule: string | null | undefined;
  try {
    const body = (await response.json()) as {
      error?: unknown;
      rule?: unknown;
    };
    if (typeof body.error === "string") errorText = body.error;
    if (typeof body.rule === "string" || body.rule === null) {
      rule = body.rule;
    }
  } catch {
    // Non-JSON error body
  }
  return new WorkspaceApiError(
    formatWorkspaceError(response.status, errorText, rule),
    response.status,
    rule,
  );
}

export async function listWorkspaceFiles(
  botId: string,
  path?: string,
  signal?: AbortSignal,
): Promise<WorkspaceListResult> {
  const clean = path ? normalizeWorkspacePath(path) : "";
  const response = await tryClient(
    `/api/computers/${encodeURIComponent(botId)}/files/list`,
    {
      method: "POST",
      body: clean ? { path: clean } : {},
      signal,
    },
  );
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const data = (await response.json()) as Partial<WorkspaceListResult>;
  return {
    path: typeof data.path === "string" ? data.path : clean || ".",
    entries: Array.isArray(data.entries) ? data.entries : [],
    truncated: data.truncated === true,
  };
}

export async function readWorkspaceFile(
  botId: string,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceReadResult> {
  const response = await tryClient(
    `/api/computers/${encodeURIComponent(botId)}/files/read`,
    {
      method: "POST",
      body: { path },
      signal,
    },
  );
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const data = (await response.json()) as Partial<WorkspaceReadResult>;
  return {
    path: typeof data.path === "string" ? data.path : path,
    text: typeof data.text === "string" ? data.text : "",
    truncated: data.truncated === true,
    bytes: typeof data.bytes === "number" ? data.bytes : 0,
  };
}

export function uploadWorkspaceFile(
  botId: string,
  file: File,
  directory: string,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<WorkspaceUploadResult> {
  if (file.size > WORKSPACE_UPLOAD_MAX_BYTES) {
    return Promise.reject(
      new WorkspaceApiError(
        `「${file.name}」超过 25 MB 上限，无法上传。`,
        413,
      ),
    );
  }

  const form = new FormData();
  const cleanDir = normalizeWorkspacePath(directory);
  if (cleanDir) form.set("directory", cleanDir);
  form.set("file", file);

  const url = `/api/computers/${encodeURIComponent(botId)}/files/upload`;

  if (typeof XMLHttpRequest === "undefined") {
    return tryClient(url, {
      method: "POST",
      body: form,
      signal,
      timeoutMs: 120_000,
    }).then(async (response) => {
      onProgress?.(1);
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as WorkspaceUploadResult;
    });
  }

  return new Promise<WorkspaceUploadResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress?.(Math.min(1, event.loaded / event.total));
      }
    };
    xhr.upload.onload = () => {
      onProgress?.(1);
    };
    xhr.onload = () => {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(xhr.responseText || "{}") as Record<
          string,
          unknown
        >;
      } catch {
        parsed = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({
          path:
            typeof parsed?.path === "string"
              ? parsed.path
              : joinWorkspacePath(cleanDir, file.name),
          bytes: typeof parsed?.bytes === "number" ? parsed.bytes : file.size,
        });
        return;
      }
      const rawError =
        typeof parsed?.error === "string" ? parsed.error : undefined;
      const rule =
        typeof parsed?.rule === "string" || parsed?.rule === null
          ? parsed.rule
          : undefined;
      reject(
        new WorkspaceApiError(
          formatWorkspaceError(xhr.status, rawError, rule),
          xhr.status,
          rule,
        ),
      );
    };
    xhr.onerror = () =>
      reject(new WorkspaceApiError("网络异常，文件上传失败，请重试。", 0));
    xhr.ontimeout = () =>
      reject(new WorkspaceApiError("上传超时，请稍后重试。", 0));
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));

    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(form);
  });
}

/**
 * 通过现有 `workspaceDownloadUrl` 流式拉取截断文本的完整内容（严格限制在 1 MB 内）。
 */
export async function readFullWorkspaceTextFile(
  botId: string,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceReadResult> {
  const clean = normalizeWorkspacePath(path);
  const url = workspaceDownloadUrl(botId, clean);
  try {
    const { bytes } = await downloadFileBytes(
      url,
      WORKSPACE_FULL_TEXT_MAX_BYTES,
      signal,
    );
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return {
      path: clean,
      text,
      truncated: false,
      bytes: bytes.byteLength,
    };
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      throw new WorkspaceApiError(
        "文件超过 1 MB 上限，无法在线加载完整内容，请直接下载查看。",
        413,
      );
    }
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      throw error;
    }
    const status =
      error instanceof Error && /^\d{3}$/.test(error.message)
        ? Number(error.message)
        : 0;
    throw new WorkspaceApiError(
      status > 0
        ? formatWorkspaceError(status, undefined, undefined)
        : "无法加载完整文件内容，请重试或直接下载查看。",
      status,
    );
  }
}
