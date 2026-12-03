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

export function workspaceDownloadUrl(
  botId: string,
  path: string,
  origin = "",
): string {
  return `${origin}/api/computers/${encodeURIComponent(botId)}/files/download?path=${encodeURIComponent(path)}`;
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
