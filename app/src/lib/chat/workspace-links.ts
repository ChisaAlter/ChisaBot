/**
 * 机器人回复里指向它工作区文件的链接（DESIGN.md §101）。
 *
 * 模型常写「代码已保存为 [primes.py](primes.py)」或 `file:///workspace/x`、`sandbox:/workspace/x`、
 * `https://workspace.local/x`。Markdown 的链接安全规则只放行 http(s)，这些全被画成「primes.py [blocked]」
 * （2026-10-18 生产截图），用户既打不开也看着像出错。这里在交给 Markdown 之前，把它们换成这个机器人
 * 计算机的下载地址 `/api/computers/<bot>/files/download?path=…`（同源、要登录，服务器照常审计）。
 * 其它链接（http、mailto、页内 #）不动；代码块里不动。
 */
const LINK = /\]\(\s*<?([^)\s>]+)>?(\s+"[^"]*")?\s*\)/g;
const RELATIVE_URL_ORIGIN = "https://chisabot.invalid";
const WORKSPACE_DOWNLOAD_PATH_RE =
  /^\/api\/computers\/([^/]+)\/files\/download$/;

export type ParsedWorkspaceDownloadUrl = {
  botId: string;
  relativePath: string;
  workspacePath: string;
  fileName: string;
  canonicalUrl: string;
};

export type FileCopyTargets = {
  /** 首选「复制文件路径」对应的值：工作区文件为 `/workspace/...`，普通附件为规范路径或地址。 */
  primaryPath: string;
  workspacePath: string | null;
  relativePath: string | null;
  fileName: string;
  downloadUrl: string;
};

export function workspaceDownloadUrl(
  botId: string,
  path: string,
  origin = "",
): string {
  return `${origin}/api/computers/${encodeURIComponent(botId)}/files/download?path=${encodeURIComponent(path)}`;
}

function normalizeSafeRelativeWorkspacePath(raw: string): string | null {
  let clean = raw.trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // 保持原样（searchParams.get 已做过一次解码；若路径本身包含百分号字面量则保留）
  }
  clean = clean
    .replace(/^\/?workspace\//i, "")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (
    !clean ||
    clean.endsWith("/") ||
    clean.includes("..") ||
    /[\r\n\t<>]/.test(clean)
  ) {
    return null;
  }
  return clean;
}

/**
 * 解析同源 `/api/computers/<botId>/files/download?path=...` 下载地址，还原规范工作区路径与文件名。
 * 拒绝跨站地址、协议相对地址或包含 `..` 的非法路径。
 */
export function parseWorkspaceDownloadUrl(
  rawUrl: string,
): ParsedWorkspaceDownloadUrl | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return null;
  }
  let parsed: URL;
  if (trimmed.startsWith("/")) {
    try {
      parsed = new URL(trimmed, RELATIVE_URL_ORIGIN);
      if (parsed.origin !== RELATIVE_URL_ORIGIN) return null;
    } catch {
      return null;
    }
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      parsed = new URL(trimmed);
      const currentOrigin =
        typeof window !== "undefined" ? window.location?.origin : undefined;
      if (
        currentOrigin &&
        currentOrigin !== "null" &&
        parsed.origin !== currentOrigin
      ) {
        return null;
      }
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const match = WORKSPACE_DOWNLOAD_PATH_RE.exec(parsed.pathname);
  if (!match?.[1]) return null;

  let botId = match[1];
  try {
    botId = decodeURIComponent(botId);
  } catch {
    return null;
  }
  if (!botId) return null;

  const rawQueryPath = parsed.searchParams.get("path");
  if (!rawQueryPath) return null;
  const relativePath = normalizeSafeRelativeWorkspacePath(rawQueryPath);
  if (!relativePath) return null;

  const workspacePath = `/workspace/${relativePath}`;
  const fileName = relativePath.split("/").pop() || relativePath;
  const canonicalUrl = workspaceDownloadUrl(botId, relativePath);
  return {
    botId,
    relativePath,
    workspacePath,
    fileName,
    canonicalUrl,
  };
}

function fallbackFileNameFromUrl(rawUrl: string): string {
  const raw = rawUrl.split("#")[0]?.split("?")[0]?.split("/").pop() ?? "";
  if (!raw) return "未命名文件";
  try {
    return decodeURIComponent(raw) || "未命名文件";
  } catch {
    return raw;
  }
}

function toFullDownloadUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const origin =
      typeof window !== "undefined" ? (window.location?.origin ?? "") : "";
    if (origin && origin !== "null") {
      return `${origin}${trimmed}`;
    }
  }
  return trimmed;
}

/**
 * 统一解析文件卡片与工作区路径芯片的可复制目标（工作区路径、相对路径、文件名、下载链接）。
 */
export function resolveFileCopyTargets(input: {
  url: string;
  name?: string | undefined;
  workspacePath?: string | undefined;
}): FileCopyTargets {
  const parsedWs = parseWorkspaceDownloadUrl(input.url);
  if (parsedWs) {
    const fileName = input.name?.trim() || parsedWs.fileName;
    return {
      primaryPath: parsedWs.workspacePath,
      workspacePath: parsedWs.workspacePath,
      relativePath: parsedWs.relativePath,
      fileName,
      downloadUrl: toFullDownloadUrl(parsedWs.canonicalUrl),
    };
  }

  const explicitRel = input.workspacePath
    ? normalizeSafeRelativeWorkspacePath(input.workspacePath)
    : null;
  if (explicitRel) {
    const workspacePath = `/workspace/${explicitRel}`;
    const fileName =
      input.name?.trim() || explicitRel.split("/").pop() || explicitRel;
    return {
      primaryPath: workspacePath,
      workspacePath,
      relativePath: explicitRel,
      fileName,
      downloadUrl: toFullDownloadUrl(input.url),
    };
  }

  const trimmedUrl = input.url.trim();
  let cleanPathname = trimmedUrl.split("#")[0]?.split("?")[0] || trimmedUrl;
  if (/^https?:\/\//i.test(trimmedUrl)) {
    try {
      const parsed = new URL(trimmedUrl);
      const currentOrigin =
        typeof window !== "undefined" ? window.location?.origin : undefined;
      if (currentOrigin && parsed.origin === currentOrigin) {
        cleanPathname = parsed.pathname;
      }
    } catch {
      // 保留原字符串
    }
  }
  const fileName = input.name?.trim() || fallbackFileNameFromUrl(trimmedUrl);
  return {
    primaryPath: cleanPathname || fileName,
    workspacePath: null,
    relativePath: null,
    fileName,
    downloadUrl: toFullDownloadUrl(trimmedUrl),
  };
}

export function workspacePathOf(target: string): string | null {
  let t = target.trim();
  if (!t || t.startsWith("#") || t.startsWith("//")) return null;
  const lower = t.toLowerCase();
  // 站内地址（「/api/chat-files/…」下载卡片的链接、「/p/…」网页）不是工作区文件：以「/」开头的只认 /workspace/…
  // （以前被改写成 files/download?path=api/chat-files/… → 404，§101.11）。
  if (t.startsWith("/") && !/^\/workspace\//i.test(t)) return null;
  if (
    lower.startsWith("https://workspace.local/") ||
    lower.startsWith("http://workspace.local/")
  ) {
    t = t.replace(/^https?:\/\/workspace\.local\//i, "");
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(t)) {
    // 带协议的：只认 file:/// 和 sandbox: 指向工作区的；别的（https、mailto、data…）不是工作区文件
    const m = /^(?:file:\/\/|sandbox:)(\/[^?#]*)/i.exec(t);
    if (!m?.[1]) return null;
    t = m[1];
  }
  try {
    t = decodeURIComponent(t);
  } catch {
    // 保持原样
  }
  t = t
    .replace(/^\/?workspace\//i, "")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!t || t.endsWith("/") || t.includes("..") || /[\r\n\t<>]/.test(t))
    return null;
  // 像文件：带扩展名或目录分隔（「看这里」这类纯文字锚点不算）
  if (!/\.[A-Za-z0-9]{1,8}$/.test(t) && !t.includes("/")) return null;
  return t;
}

/** 明确指向工作区的目标；相对路径只在已经写成 Markdown/HTML 链接时认，裸文本必须有 /workspace 前缀且带扩展名、不含空白或命令分隔符。 */
const EXPLICIT_WORKSPACE_TARGET =
  /^(?:\/workspace\/|file:\/\/\/workspace\/|sandbox:\/workspace\/|https?:\/\/workspace\.local\/)/i;

export function explicitWorkspacePathOf(target: string): string | null {
  const t = target.trim().replace(/^<|>$/g, "");
  if (!EXPLICIT_WORKSPACE_TARGET.test(t)) return null;
  if (/\s/.test(t) || /[;&|$`"'<>]/.test(t)) return null;
  const path = workspacePathOf(t);
  if (!path || !/\.[A-Za-z0-9]{1,8}$/.test(path)) return null;
  return path;
}

// 没写成 Markdown 链接、直接贴出来的工作区文件（自动变成链接，点了打不开，§101.13；
// 裸 /workspace/... 以前是普通文本）。前面不能是「(」「<」「[」「"」「'」或字母数字（已在链接/属性/JSON里）；末尾标点不算地址。
const BARE =
  /(^|[^(<[\w/"'])<?((?:https?:\/\/workspace\.local\/|file:\/\/\/workspace\/|sandbox:\/workspace\/|\/workspace\/)[^\s<>()[\]"'`，。；、！？）】」]+)>?/gi;
const TRAIL = /[.,;:!?]+$/;
// 模型偶尔写 HTML：<a href="primes.py" download>primes.py</a>（被画成「primes.py [blocked]」，§101.14）。
const ANCHOR = /<a\s[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

export function workspaceLinks(
  markdown: string,
  botId: string | undefined,
  origin: string,
): string {
  if (
    !botId ||
    (!markdown.includes("](") &&
      !/workspace\.local\/|\/workspace\/|<a\s/i.test(markdown))
  )
    return markdown;
  const download = (path: string) => workspaceDownloadUrl(botId, path, origin);
  const parts = markdown.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      // 行内代码里的命令不动；但整个 span 只是一个明确的工作区文件路径时，它就是文件引用而不是命令。
      return part
        .split(/(`[^`\n]*`)/)
        .map((seg, j) => {
          if (j % 2 === 1) {
            const inner = /^`([^`\n]*)`$/.exec(seg)?.[1]?.trim();
            // 只升级用户直接看到的 `/workspace/...` 路径；URL 形式的行内代码仍按代码/地址文本保留。
            const path =
              inner && /^\/workspace\//i.test(inner)
                ? explicitWorkspacePathOf(inner)
                : null;
            return path ? `[${path}](${download(path)})` : seg;
          }
          const anchored = seg.replace(
            ANCHOR,
            (whole, target: string, text: string) => {
              const path = workspacePathOf(target);
              if (!path) return whole;
              const label =
                text
                  .replace(/<[^>]*>/g, "")
                  .replace(/[[\]]/g, "")
                  .trim() || path;
              return `[${label}](${download(path)})`;
            },
          );
          const linked = anchored.replace(
            LINK,
            (whole, target: string, title: string | undefined) => {
              const path = workspacePathOf(target);
              if (!path) return whole;
              return `](${download(path)}${title ?? ""})`;
            },
          );
          return linked.replace(BARE, (whole, lead: string, raw: string) => {
            const tail = TRAIL.exec(raw)?.[0] ?? "";
            const url = tail ? raw.slice(0, -tail.length) : raw;
            const path = explicitWorkspacePathOf(url);
            if (!path) return whole;
            return `${lead}[${path}](${download(path)})${tail}`;
          });
        })
        .join("");
    })
    .join("");
}
