import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { DocxPreviewBody } from "@/components/rich-previews/docx-preview";
import {
  MessageRichPreviews,
  splitFileNameExt,
  useDisplayText,
} from "@/components/rich-previews/rich-previews";
import { ToolRendererProvider } from "@/lib/chat/renderers";
import { workspaceDownloadUrl } from "@/lib/chat/workspace-links";
import {
  ActiveBotProvider,
  useActiveBot,
} from "@/lib/conversations/active-bot";
import { ChatFileTools } from "@/lib/conversations/chat-file-tools";
import {
  canonicalChatFilePath,
  downloadFileBytes,
  FileTooLargeError,
} from "@/lib/rich-previews/files";
import {
  computePdfCanvasMetrics,
  createRenderLimiter,
  PDF_MAX_CANVAS_DIM,
  PDF_MAX_PAGE_CANVAS_PIXELS,
  PDF_PREVIEW_MAX_BYTES,
} from "@/lib/rich-previews/pdf";
import { CHAT_FILES_MARKER } from "../../shared/chat-files";
import { settleReactWork } from "./settle-react-work";

let realFetch: typeof fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  realFetch = globalThis.fetch;
  // ChatTranscript 的确认/状态查询与文件卡渲染无关；这里不让测试机真实出网。
  globalThis.fetch = ((_input: RequestInfo | URL, _init?: RequestInit) =>
    Promise.resolve(new Response(null, { status: 200 }))) as typeof fetch;
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  GlobalRegistrator.unregister();
});

const workspacePath =
  "/workspace/projects/ChisaBot/design-output/left-rail-glass-redesign.md";
const workspaceName = "left-rail-glass-redesign.md";
const downloadHref = `/api/computers/agent_1/files/download?path=${encodeURIComponent(
  "projects/ChisaBot/design-output/left-rail-glass-redesign.md",
)}`;

function BotSurface({ children }: { children: ReactNode }) {
  useActiveBot("agent_1");
  return children;
}

function renderInBotSurface(children: ReactNode) {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <ActiveBotProvider>
        <BotSurface>{children}</BotSurface>
      </ActiveBotProvider>
    </QueryClientProvider>,
  );
}

test("a bot reply mentioning a workspace file renders a clickable file card", async () => {
  const { getByLabelText, queryByLabelText } = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      text={`设计文档已经写好了：\n${workspacePath}`}
    />,
  );

  await waitFor(() => {
    expect(getByLabelText(`下载 ${workspaceName}`)).toBeTruthy();
  });
  expect(getByLabelText(`下载 ${workspaceName}`).getAttribute("href")).toBe(
    downloadHref,
  );
  expect(queryByLabelText(`预览 ${workspaceName}`)).toBeTruthy();
});

test("the chat transcript renders the same reply as a file card", async () => {
  const messages: Message[] = [
    {
      id: "workspace-file-reply",
      role: "assistant",
      content: `设计文档已经写好了：\n${workspacePath}`,
    },
  ];
  const { getByLabelText } = renderInBotSurface(
    <ChatTranscript messages={messages} />,
  );

  await waitFor(() => {
    expect(getByLabelText(`下载 ${workspaceName}`)).toBeTruthy();
  });
  expect(getByLabelText(`下载 ${workspaceName}`).getAttribute("href")).toBe(
    downloadHref,
  );
});

test("standalone workspace file lines leave the markdown body to the card", async () => {
  function DisplayProbe() {
    const display = useDisplayText(
      `设计文档已经写好了：\n${workspacePath}`,
      false,
    );
    return <div data-testid="display">{display}</div>;
  }
  const { getByTestId } = renderInBotSurface(<DisplayProbe />);

  await waitFor(() => {
    expect(getByTestId("display").textContent).not.toContain(workspacePath);
  });
  expect(getByTestId("display").textContent).toContain("设计文档已经写好了");
});

test("an inline-code workspace file line also renders as a file card", async () => {
  const { getByLabelText } = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      text={`设计文档已经写好了：\n\`${workspacePath}\``}
    />,
  );

  await waitFor(() => {
    expect(getByLabelText(`下载 ${workspaceName}`)).toBeTruthy();
  });
  expect(getByLabelText(`下载 ${workspaceName}`).getAttribute("href")).toBe(
    downloadHref,
  );
});

test("commands, fenced code, and ordinary non-workspace paths do not become file cards", async () => {
  const text = [
    `命令示例：\`cat ${workspacePath}\``,
    "```sh",
    `cat ${workspacePath}`,
    "```",
    "普通本机路径 /tmp/report.md 只是文字。",
  ].join("\n");
  const { queryByLabelText } = renderInBotSurface(
    <MessageRichPreviews align="start" text={text} />,
  );

  await waitFor(() => {
    expect(queryByLabelText(`下载 ${workspaceName}`)).toBeNull();
  });
  expect(queryByLabelText("下载 report.md")).toBeNull();
});

test("media.files deduplicates matching workspace file card by URL", async () => {
  const { getAllByLabelText } = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      media={{
        files: [
          {
            url: workspaceDownloadUrl(
              "agent_1",
              "projects/ChisaBot/design-output/left-rail-glass-redesign.md",
            ),
            name: workspaceName,
            size: 1200,
          },
        ],
      }}
      text={`设计文档：\n${workspacePath}`}
    />,
  );

  await waitFor(() => {
    expect(getAllByLabelText(`下载 ${workspaceName}`)).toHaveLength(1);
  });
});

test("user messages (align='end') do not render bot workspace file cards", async () => {
  const { queryByLabelText } = renderInBotSurface(
    <MessageRichPreviews align="end" text={workspacePath} />,
  );

  await settleReactWork();
  expect(queryByLabelText(`下载 ${workspaceName}`)).toBeNull();
});

test("streaming partial workspace file path hides incomplete tail before settling", async () => {
  function DisplayProbe({ text }: { text: string }) {
    const display = useDisplayText(text, true);
    return <div data-testid="streaming-display">{display}</div>;
  }
  const queryClient = new QueryClient();
  const wrap = (text: string) => (
    <QueryClientProvider client={queryClient}>
      <ActiveBotProvider>
        <BotSurface>
          <DisplayProbe text={text} />
        </BotSurface>
      </ActiveBotProvider>
    </QueryClientProvider>
  );
  const { getByTestId, rerender } = render(wrap("说明："));
  rerender(wrap("说明：\n/workspace/out/rep"));

  await waitFor(() => {
    expect(getByTestId("streaming-display").textContent).toBe("说明：");
  });
});

function minimalValidPdfBytes(): ArrayBuffer {
  const pdf =
    "%PDF-1.4\n" +
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
    "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n" +
    "3 0 obj<</Type/Page/MediaBox[0 0 200 200]/Parent 2 0 R/Resources<<>>>>endobj\n" +
    "xref\n" +
    "0 4\n" +
    "0000000000 65535 f \n" +
    "0000000009 00000 n \n" +
    "0000000058 00000 n \n" +
    "0000000115 00000 n \n" +
    "trailer<</Size 4/Root 1 0 R>>\n" +
    "startxref\n" +
    "198\n" +
    "%%EOF";
  const encoded = new TextEncoder().encode(pdf);
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  );
}

test("workspace and chat-files PDF preview dialog renders canvas pages via pdfjs-dist without iframe", async () => {
  const pdfPath = "/workspace/reports/quarterly.pdf";
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/quarterly.pdf");
  const prevFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];

  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    fetchedUrls.push(url);
    return Promise.resolve(
      new Response(minimalValidPdfBytes(), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  }) as typeof fetch;

  try {
    const { getByLabelText } = renderInBotSurface(
      <MessageRichPreviews align="start" text={`报告：\n${pdfPath}`} />,
    );

    const previewBtn = await waitFor(() => getByLabelText("预览 quarterly.pdf"));
    fireEvent.click(previewBtn);

    const viewer = await waitFor(() => {
      const el = document.body.querySelector<HTMLElement>(
        '[data-testid="rp-pdf-viewer"]',
      );
      expect(el).toBeTruthy();
      return el!;
    });
    expect(document.body.querySelector("iframe.rp-pdf-frame")).toBeNull();
    expect(viewer.textContent).toContain("共 1 页");
    expect(
      viewer.querySelectorAll("canvas.rp-pdf-page-canvas"),
    ).toHaveLength(1);
    expect(fetchedUrls.some((u) => u.endsWith(pdfHref))).toBe(true);

    const dialog = document.body.querySelector('[role="dialog"]');
    const headerDownload = dialog?.querySelector<HTMLAnchorElement>(
      'a[aria-label="下载 quarterly.pdf"]',
    );
    expect(headerDownload?.getAttribute("href")).toBe(pdfHref);
    const closeBtn = dialog?.querySelector<HTMLElement>(
      '[data-slot="dialog-close"]',
    );
    expect(closeBtn).toBeTruthy();
    expect(closeBtn?.hasAttribute("hidden")).toBe(false);
    expect(closeBtn ? getComputedStyle(closeBtn).display : "").not.toBe("none");
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("chat-files PDF also uses pdfjs canvas preview instead of raw iframe", async () => {
  const chatPdfUrl = "/api/chat-files/cf_pdf_1";
  const prevFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    fetchedUrls.push(String(input));
    return Promise.resolve(
      new Response(minimalValidPdfBytes(), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    );
  }) as typeof fetch;

  try {
    const { getByLabelText } = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [{ url: chatPdfUrl, name: "report.pdf", size: 512, probeSize: false }],
        }}
        text=""
      />,
    );
    fireEvent.click(getByLabelText("预览 report.pdf"));
    await waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="rp-pdf-viewer"]'),
      ).toBeTruthy();
    });
    expect(document.body.querySelector("iframe.rp-pdf-frame")).toBeNull();
    expect(fetchedUrls.some((u) => u.endsWith(chatPdfUrl))).toBe(true);
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("splitFileNameExt keeps extension separate for truncation-safe display", () => {
  expect(splitFileNameExt("markdown-math-test-report.md")).toEqual({
    stem: "markdown-math-test-report",
    ext: ".md",
  });
  expect(splitFileNameExt("archive.tar.gz")).toEqual({
    stem: "archive.tar",
    ext: ".gz",
  });
  expect(splitFileNameExt("Makefile")).toBeNull();
  expect(splitFileNameExt(".gitignore")).toBeNull();

  const view = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      media={{
        files: [
          {
            url: "/api/chat-files/cf_md_1",
            name: "markdown-math-test-report.md",
            size: 1200,
            probeSize: false,
          },
        ],
      }}
      text=""
    />,
  );
  expect(view.container.querySelector(".rp-file-stem")?.textContent).toBe(
    "markdown-math-test-report",
  );
  expect(view.container.querySelector(".rp-file-ext")?.textContent).toBe(".md");
});

test("same-turn file_share suppresses duplicate image already rendered by ImagePile while keeping non-image files", async () => {
  const toolResult = `已分享文件\n${CHAT_FILES_MARKER}${JSON.stringify([
    {
      id: "cf_img_dup",
      name: "scene.png",
      mimeType: "image/png",
      size: 4096,
      kind: "shared",
      url: "/api/chat-files/cf_img_dup",
      workspacePath: "scene.png",
      createdAt: "2026-12-03T12:00:00Z",
    },
    {
      id: "cf_doc_keep",
      name: "notes.pdf",
      mimeType: "application/pdf",
      size: 8192,
      kind: "shared",
      url: "/api/chat-files/cf_doc_keep",
      workspacePath: "notes.pdf",
      createdAt: "2026-12-03T12:00:00Z",
    },
  ])}`;
  const messages: Message[] = [
    { id: "u1", role: "user", content: "生成图和报告" },
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tc_share",
          type: "function",
          function: {
            name: "file_share",
            arguments: JSON.stringify({ path: "notes.pdf" }),
          },
        },
      ],
    },
    {
      id: "t1",
      role: "tool",
      toolCallId: "tc_share",
      content: toolResult,
    },
    {
      id: "a2",
      role: "assistant",
      content: "完成：\n![场景图](/api/chat-files/cf_img_dup)",
    },
  ];
  const { queryByLabelText } = renderInBotSurface(
    <ToolRendererProvider>
      <ChatFileTools />
      <ChatTranscript messages={messages} />
    </ToolRendererProvider>,
  );

  await waitFor(() => {
    expect(queryByLabelText("下载 notes.pdf")).toBeTruthy();
  });
  expect(queryByLabelText("下载 scene.png")).toBeNull();
  expect(queryByLabelText("查看 scene.png")).toBeNull();
});

test("workspace paths containing '?' keep their basename and extension intact", async () => {
  const { getByLabelText, queryByLabelText } = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      text={"说明：\n/workspace/notes/a?b.md"}
    />,
  );

  await waitFor(() => {
    expect(getByLabelText("下载 a?b.md")).toBeTruthy();
  });
  expect(queryByLabelText("预览 a?b.md")).toBeTruthy();
});

test("PDF preview rejects >25MB files before downloading", async () => {
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/large.pdf");
  const prevFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = ((_input: RequestInfo | URL) => {
    fetchCalls += 1;
    return Promise.resolve(new Response(null, { status: 200 }));
  }) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [
            {
              url: pdfHref,
              name: "large.pdf",
              size: 26 * 1024 * 1024,
              probeSize: false,
            },
          ],
        }}
        text=""
      />,
    );
    fireEvent.click(view.getByLabelText("预览 large.pdf"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("文件超过 25 MB");
    });
    expect(fetchCalls).toBe(0);
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("PDF preview falls back to error note when server returns HTML instead of PDF", async () => {
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/gate.pdf");
  const prevFetch = globalThis.fetch;
  globalThis.fetch = ((_input: RequestInfo | URL) =>
    Promise.resolve(
      new Response("<!doctype html><html>login</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    )) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [{ url: pdfHref, name: "gate.pdf", size: 1024, probeSize: false }],
        }}
        text=""
      />,
    );
    fireEvent.click(view.getByLabelText("预览 gate.pdf"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("无法预览该文件");
    });
    expect(document.body.querySelector('[data-testid="rp-pdf-viewer"]')).toBeNull();
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("PDF preview aborts in-flight download when dialog unmounts", async () => {
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/pending.pdf");
  const prevFetch = globalThis.fetch;
  let capturedSignal: AbortSignal | undefined;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    capturedSignal = init?.signal ?? undefined;
    return new Promise<Response>(() => {});
  }) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [{ url: pdfHref, name: "pending.pdf", size: 512, probeSize: false }],
        }}
        text=""
      />,
    );
    fireEvent.click(view.getByLabelText("预览 pending.pdf"));
    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);
    view.unmount();
    cleanup();
    expect(capturedSignal?.aborted).toBe(true);
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("PDF preview downloads only once when HEAD size probe settles after open", async () => {
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/settled.pdf");
  const prevFetch = globalThis.fetch;
  let getCalls = 0;
  let resolveHead!: (res: Response) => void;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
      return new Promise<Response>((res) => {
        resolveHead = res;
      });
    }
    getCalls += 1;
    return Promise.resolve(
      new Response(minimalValidPdfBytes(), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    );
  }) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{ files: [{ url: pdfHref, name: "settled.pdf", probeSize: true }] }}
        text=""
      />,
    );
    fireEvent.click(view.getByLabelText("预览 settled.pdf"));
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="rp-pdf-viewer"]')).toBeTruthy();
    });
    resolveHead(
      new Response(null, { status: 200, headers: { "content-length": "2048" } }),
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain("2 KB");
    });
    expect(getCalls).toBe(1);
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

function multiPagePdfBytes(pageCount: number): Uint8Array<ArrayBuffer> {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(" ");
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj\n`,
    ...Array.from(
      { length: pageCount },
      (_, i) =>
        `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 260] >>\nendobj\n`,
    ),
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(body.length);
    body += obj;
  }
  const xrefAt = body.length;
  const xref =
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map((off) => `${String(off).padStart(10, "0")} 00000 n \n`).join("");
  const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  const encoded = new TextEncoder().encode(body + xref + trailer);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

test("PDF page failure preserves slot/canvas DOM nodes and renders cleanly on zoom retry", async () => {
  const prevFetch = globalThis.fetch;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  let contextCalls = 0;
  let retryTransformCalls = 0;
  const noop = () => {};
  const fakeReadyCtx = new Proxy(
    {
      canvas: null as HTMLCanvasElement | null,
      setTransform() {
        retryTransformCalls += 1;
      },
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      save: noop,
      restore: noop,
      scale: noop,
      translate: noop,
      transform: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      rect: noop,
      clip: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      clearRect: noop,
      measureText: () => ({ width: 10 }),
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: noop,
      drawImage: noop,
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        return noop;
      },
    },
  );
  HTMLCanvasElement.prototype.getContext = function patchedGetContext(
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId === "2d") {
      contextCalls += 1;
      if (contextCalls === 1) {
        return {
          setTransform() {
            throw new Error("simulated gpu failure");
          },
        } as unknown as CanvasRenderingContext2D;
      }
      fakeReadyCtx.canvas = this;
      return fakeReadyCtx as unknown as CanvasRenderingContext2D;
    }
    return origGetContext.call(this, contextId as "2d") as never;
  } as typeof HTMLCanvasElement.prototype.getContext;

  globalThis.fetch = ((_input: RequestInfo | URL) =>
    Promise.resolve(
      new Response(minimalValidPdfBytes(), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    )) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [
            {
              url: "/api/chat-files/retry.pdf",
              name: "retry.pdf",
              probeSize: false,
            },
          ],
        }}
        text=""
      />,
    );
    fireEvent.click(view.getByLabelText("预览 retry.pdf"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("第 1 页无法渲染。");
    });

    const slotBefore = document.body.querySelector(".rp-pdf-page-slot");
    const canvasBefore =
      document.body.querySelector<HTMLCanvasElement>("canvas.rp-pdf-page-canvas");
    expect(slotBefore).toBeTruthy();
    expect(canvasBefore).toBeTruthy();
    expect(canvasBefore?.hasAttribute("hidden")).toBe(true);

    const zoomInBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="放大"]',
    );
    if (!zoomInBtn) throw new Error("missing zoom in button");
    fireEvent.click(zoomInBtn);

    await waitFor(() => {
      expect(document.body.textContent).not.toContain("第 1 页无法渲染。");
      expect(retryTransformCalls).toBeGreaterThanOrEqual(1);
    });

    const slotAfter = document.body.querySelector(".rp-pdf-page-slot");
    const canvasAfter =
      document.body.querySelector<HTMLCanvasElement>("canvas.rp-pdf-page-canvas");
    expect(slotAfter).toBe(slotBefore);
    expect(canvasAfter).toBe(canvasBefore);
    expect(canvasAfter?.hasAttribute("hidden")).toBe(false);
    expect(canvasAfter?.width).toBeGreaterThan(0);
  } finally {
    HTMLCanvasElement.prototype.getContext = origGetContext;
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("downloadFileBytes cancels response body when content-length exceeds limit", async () => {
  const prevFetch = globalThis.fetch;
  let streamCancelled = false;
  globalThis.fetch = ((_input: RequestInfo | URL) => {
    const body = new ReadableStream({
      cancel() {
        streamCancelled = true;
      },
    });
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-length": String(PDF_PREVIEW_MAX_BYTES + 1024) },
      }),
    );
  }) as typeof fetch;

  try {
    let caught: unknown;
    try {
      await downloadFileBytes(
        "/api/chat-files/oversized.pdf",
        PDF_PREVIEW_MAX_BYTES,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FileTooLargeError);
    expect(streamCancelled).toBe(true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("DocxPreviewBody shares streaming byte-cap enforcement and cancels oversized streams", async () => {
  const prevFetch = globalThis.fetch;
  let streamCancelled = false;
  globalThis.fetch = ((_input: RequestInfo | URL) => {
    const body = new ReadableStream({
      cancel() {
        streamCancelled = true;
      },
    });
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-length": String(11 * 1024 * 1024) },
      }),
    );
  }) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <DocxPreviewBody knownBytes={null} url="/api/chat-files/big.docx" />,
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain("文件超过 10 MB");
    });
    expect(streamCancelled).toBe(true);
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("audio and video file cards split filename extensions for truncation", () => {
  const mediaResult = `${CHAT_FILES_MARKER}${JSON.stringify([
    {
      id: "cf_vid_1",
      name: "very-long-demo-recording-export-2026.mp4",
      mimeType: "video/mp4",
      size: 102400,
      kind: "shared",
      url: "/api/chat-files/cf_vid_1",
      workspacePath: "demo.mp4",
      createdAt: "2026-12-03T12:00:00Z",
    },
    {
      id: "cf_aud_1",
      name: "very-long-podcast-audio-master-mix.mp3",
      mimeType: "audio/mpeg",
      size: 51200,
      kind: "shared",
      url: "/api/chat-files/cf_aud_1",
      workspacePath: "mix.mp3",
      createdAt: "2026-12-03T12:00:00Z",
    },
  ])}`;
  const view = renderInBotSurface(
    <ToolRendererProvider>
      <ChatFileTools />
      <ChatTranscript
        messages={[
          { id: "u-m", role: "user", content: "发音视频" },
          {
            id: "t-m",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "tc-m",
                type: "function",
                function: { name: "file_share", arguments: "{}" },
              },
            ],
          } as unknown as Message,
          { id: "tr-m", role: "tool", toolCallId: "tc-m", content: mediaResult },
        ]}
      />
    </ToolRendererProvider>,
  );
  const exts = Array.from(view.container.querySelectorAll(".rp-file-ext")).map(
    (n) => n.textContent,
  );
  expect(exts).toContain(".mp4");
  expect(exts).toContain(".mp3");
});

test("broken ImagePile image restores suppressed FileToolCard download entry", async () => {
  const brokenResult = `${CHAT_FILES_MARKER}${JSON.stringify([
    {
      id: "cf_broken_img",
      name: "broken-scene.png",
      mimeType: "image/png",
      size: 4096,
      kind: "shared",
      url: "/api/chat-files/cf_broken_img",
      workspacePath: "broken-scene.png",
      createdAt: "2026-12-03T12:00:00Z",
    },
  ])}`;
  const view = renderInBotSurface(
    <ToolRendererProvider>
      <ChatFileTools />
      <ChatTranscript
        messages={[
          { id: "u-b", role: "user", content: "看图" },
          {
            id: "t-b",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "tc-b",
                type: "function",
                function: { name: "file_share", arguments: "{}" },
              },
            ],
          } as unknown as Message,
          { id: "tr-b", role: "tool", toolCallId: "tc-b", content: brokenResult },
          {
            id: "a-b",
            role: "assistant",
            content: "如图：\n![故障图](/api/chat-files/cf_broken_img)",
          },
        ]}
      />
    </ToolRendererProvider>,
  );
  expect(view.queryByLabelText("下载 broken-scene.png")).toBeNull();
  const renderedImg = view.container.querySelector(
    'img[src^="/api/chat-files/cf_broken_img"]',
  );
  if (!renderedImg) throw new Error("expected ImagePile image element");
  fireEvent.error(renderedImg);
  await waitFor(() => {
    expect(view.queryByLabelText("下载 broken-scene.png")).toBeTruthy();
  });
});

test("multi-page PDF renders initial 12 pages and expands by batch on demand", async () => {
  const prevFetch = globalThis.fetch;
  const manyPdf = multiPagePdfBytes(15);
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
      return Promise.resolve(
        new Response(null, { status: 200, headers: { "content-length": "1024" } }),
      );
    }
    return Promise.resolve(
      new Response(manyPdf, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    );
  }) as typeof fetch;

  try {
    const view = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{ files: [{ url: "/api/chat-files/many.pdf", name: "many.pdf", probeSize: false }] }}
        text=""
      />,
    );
    fireEvent.click(view.getByLabelText("预览 many.pdf"));
    await waitFor(() => {
      expect(document.body.querySelectorAll(".rp-pdf-page-slot").length).toBe(12);
    });
    const moreBtn = document.body.querySelector('[data-testid="rp-pdf-more-pages"]');
    if (!moreBtn) throw new Error("missing incremental page load button");
    expect(moreBtn.textContent).toContain("再加载 3 页");
    fireEvent.click(moreBtn);
    await waitFor(() => {
      expect(document.body.querySelectorAll(".rp-pdf-page-slot").length).toBe(15);
    });
  } finally {
    cleanup();
    globalThis.fetch = prevFetch;
  }
});

test("PDF render limiter passes slot to next waiter when awakened waiter aborts", async () => {
  const limiter = createRenderLimiter(2);
  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();
  const c4 = new AbortController();

  const rel1 = await limiter.acquire(c1.signal);
  const rel2 = await limiter.acquire(c2.signal);
  expect(rel1).not.toBeNull();
  expect(rel2).not.toBeNull();

  const p3 = limiter.acquire(c3.signal);
  const p4 = limiter.acquire(c4.signal);

  rel1?.();
  c3.abort();

  expect(await p3).toBeNull();
  const rel4 = await p4;
  expect(rel4).not.toBeNull();
  rel4?.();
  rel2?.();
});

test("computePdfCanvasMetrics keeps crisp scaling and enforces pixel/dimension caps", () => {
  const normal = computePdfCanvasMetrics(595, 842, 1, 2);
  expect(normal.width).toBe(1190);
  expect(normal.height).toBe(1684);

  const zoomed = computePdfCanvasMetrics(1190, 1684, 2, 2);
  expect(zoomed.transformScale).toBe(1);
  expect(zoomed.width).toBe(1190);
  expect(zoomed.height).toBe(1684);

  const giantSquare = computePdfCanvasMetrics(10_000, 10_000, 1, 2);
  expect(giantSquare.width * giantSquare.height).toBeLessThanOrEqual(
    PDF_MAX_PAGE_CANVAS_PIXELS,
  );
  expect(giantSquare.width).toBeLessThanOrEqual(PDF_MAX_CANVAS_DIM);
  expect(giantSquare.height).toBeLessThanOrEqual(PDF_MAX_CANVAS_DIM);

  const ultraWide = computePdfCanvasMetrics(20_000, 100, 1, 2);
  expect(ultraWide.width).toBeLessThanOrEqual(PDF_MAX_CANVAS_DIM);
  expect(ultraWide.width * ultraWide.height).toBeLessThanOrEqual(
    PDF_MAX_PAGE_CANVAS_PIXELS,
  );
});

test("canonicalChatFilePath accepts same-origin /api/chat-files paths and rejects spoofs", () => {
  expect(canonicalChatFilePath("/api/chat-files/cf_1?w=400")).toBe(
    "/api/chat-files/cf_1",
  );
  expect(
    canonicalChatFilePath(`${window.location.origin}/api/chat-files/cf_2?download=1`),
  ).toBe("/api/chat-files/cf_2");
  expect(canonicalChatFilePath("/\\\\evil.com/api/chat-files/x")).toBe("");
  expect(canonicalChatFilePath("/\\evil.com/api/chat-files/x")).toBe("");
  expect(canonicalChatFilePath("//evil.com/api/chat-files/x")).toBe("");
  expect(canonicalChatFilePath("https://evil.com/api/chat-files/x")).toBe("");
  expect(canonicalChatFilePath("api/chat-files/cf_1")).toBe("");
});
