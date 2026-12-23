import { useEffect, useMemo, useRef, useState } from "react";
import { useWindowEvent } from "@/hooks";
import { newId } from "@/lib/new-id";

const frameUrlCache = new Map<string, string>();
const MAX_FRAME_URL_CACHE = 50;

/**
 * 把完整 HTML 文档交给服务端短时效端点，拿回一个独立文档 URL。
 * 父页面的强制 CSP 不会作用于它；响应自带 `sandbox allow-scripts` CSP，脚本仍在不透明来源里跑。
 */
export function useSandboxFrameUrl(html: string): string | null {
  const [url, setUrl] = useState<string | null>(
    () => frameUrlCache.get(html) ?? null,
  );
  useEffect(() => {
    if (!html) {
      setUrl(null);
      return;
    }
    const cached = frameUrlCache.get(html);
    if (cached) {
      setUrl(cached);
      return;
    }
    setUrl(null);
    let cancelled = false;
    const controller = new AbortController();
    fetch("/api/sandbox/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ html }),
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) =>
        response.ok
          ? ((await response.json()) as { url?: unknown })
          : null,
      )
      .then((data) => {
        if (cancelled || typeof data?.url !== "string") return;
        if (frameUrlCache.size >= MAX_FRAME_URL_CACHE) {
          const oldest = frameUrlCache.keys().next().value;
          if (oldest !== undefined) frameUrlCache.delete(oldest);
        }
        frameUrlCache.set(html, data.url);
        setUrl(data.url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [html]);
  return url;
}

export type SandboxContent = {
  html?: string[] | string;
  css?: string;
  jsFunctions?: string;
  generating?: boolean;
  htmlComplete?: boolean;
  cssComplete?: boolean;
  jsFunctionsComplete?: boolean;
};

/** Published components run in an opaque origin and can only report their own height. */
export function SandboxSurface({ content }: { content: SandboxContent }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  const channel = useMemo(() => newId(), []);
  const document = useMemo(() => {
    const html = Array.isArray(content.html)
      ? content.html.join("")
      : (content.html ?? "");
    // Source is authored HTML/JS by design. Escape closing tags in the separate style/script
    // slots so neither can accidentally terminate its own container.
    const css = (content.css ?? "").replace(/<\/style/gi, "<\\/style");
    const script = (content.jsFunctions ?? "").replace(
      /<\/script/gi,
      "<\\/script",
    );
    const reporter = `const report=()=>parent.postMessage({type:'chisabot:sandbox-height',channel:${JSON.stringify(channel)},height:Math.ceil(document.documentElement.getBoundingClientRect().height)},'*');new ResizeObserver(report).observe(document.documentElement);report();`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"><style>html,body{margin:0;padding:0;min-height:0;overflow-wrap:anywhere}body{font:15px/1.5 system-ui,sans-serif}*:focus,*:focus-visible{outline:none}${css}</style></head><body>${html}<script>${script}</script><script>${reporter}</script></body></html>`;
  }, [content.html, content.css, content.jsFunctions, channel]);
  useWindowEvent("message", (event: MessageEvent) => {
    if (
      event.source !== frame.current?.contentWindow ||
      event.data?.type !== "chisabot:sandbox-height" ||
      event.data.channel !== channel
    )
      return;
    if (
      typeof event.data.height === "number" &&
      Number.isFinite(event.data.height)
    )
      setHeight(Math.max(32, Math.min(6000, event.data.height)));
  });
  const frameUrl = useSandboxFrameUrl(document);
  return (
    <iframe
      ref={frame}
      title="组件预览"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      src={frameUrl ?? undefined}
      style={{ width: "100%", height, border: 0, display: "block" }}
    />
  );
}
