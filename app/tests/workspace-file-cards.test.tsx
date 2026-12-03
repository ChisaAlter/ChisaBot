import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import {
  MessageRichPreviews,
  useDisplayText,
} from "@/components/rich-previews/rich-previews";
import { workspaceDownloadUrl } from "@/lib/chat/workspace-links";
import {
  ActiveBotProvider,
  useActiveBot,
} from "@/lib/conversations/active-bot";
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

test("workspace PDF preview dialog loads via blob URL and provides header download link", async () => {
  const pdfPath = "/workspace/reports/quarterly.pdf";
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/quarterly.pdf");
  const prevFetch = globalThis.fetch;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  const fetchedUrls: string[] = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];

  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    fetchedUrls.push(url);
    return Promise.resolve(
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  }) as typeof fetch;
  URL.createObjectURL = ((blob: Blob) => {
    expect(blob.type).toBe("application/pdf");
    const url = "blob:http://localhost/pdf-preview-1";
    createdUrls.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revokedUrls.push(url);
  }) as typeof URL.revokeObjectURL;

  try {
    const { getByLabelText } = renderInBotSurface(
      <MessageRichPreviews align="start" text={`报告：\n${pdfPath}`} />,
    );

    const previewBtn = await waitFor(() => getByLabelText("预览 quarterly.pdf"));
    fireEvent.click(previewBtn);

    const iframe = await waitFor(() => {
      const el = document.body.querySelector<HTMLIFrameElement>("iframe.rp-pdf-frame");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(iframe.getAttribute("src")).toBe("blob:http://localhost/pdf-preview-1");
    expect(iframe.getAttribute("src")).not.toContain("/api/computers/");
    expect(fetchedUrls.some((u) => u.endsWith(pdfHref))).toBe(true);
    expect(createdUrls).toEqual(["blob:http://localhost/pdf-preview-1"]);

    const dialog = document.body.querySelector('[role="dialog"]');
    const headerDownload = dialog?.querySelector<HTMLAnchorElement>(
      'a[aria-label="下载 quarterly.pdf"]',
    );
    expect(headerDownload?.getAttribute("href")).toBe(pdfHref);
  } finally {
    cleanup();
    await settleReactWork();
    globalThis.fetch = prevFetch;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
  }
  expect(revokedUrls).toContain("blob:http://localhost/pdf-preview-1");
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

test("workspace PDF preview handles >25MB limit, HTML/error fallback, single download across size settle, and abort on unmount", async () => {
  const pdfHref = workspaceDownloadUrl("agent_1", "reports/large.pdf");
  const prevFetch = globalThis.fetch;
  const prevCreateObjectURL = URL.createObjectURL;

  try {
    // 1. > 25 MB 不发起下载直接提示太大
    let fetchCalls = 0;
    globalThis.fetch = ((_input: RequestInfo | URL) => {
      fetchCalls += 1;
      return Promise.resolve(new Response(null, { status: 200 }));
    }) as typeof fetch;
    const tooLargeView = renderInBotSurface(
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
    fireEvent.click(tooLargeView.getByLabelText("预览 large.pdf"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("文件超过 25 MB");
    });
    expect(fetchCalls).toBe(0);
    tooLargeView.unmount();
    cleanup();
    await settleReactWork();

    // 2. 非 PDF（HTML 登录页）回落错误提示，不生成 blob URL
    let blobCalls = 0;
    URL.createObjectURL = (() => {
      blobCalls += 1;
      return "blob:http://localhost/unexpected";
    }) as typeof URL.createObjectURL;
    globalThis.fetch = ((_input: RequestInfo | URL) =>
      Promise.resolve(
        new Response("<!doctype html><html>login</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )) as typeof fetch;
    const htmlView = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [{ url: pdfHref, name: "gate.pdf", size: 1024, probeSize: false }],
        }}
        text=""
      />,
    );
    fireEvent.click(htmlView.getByLabelText("预览 gate.pdf"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("无法预览该文件");
    });
    expect(document.body.querySelector("iframe.rp-pdf-frame")).toBeNull();
    expect(blobCalls).toBe(0);
    htmlView.unmount();
    cleanup();
    await settleReactWork();

    // 3. 下载尚未完成即卸载弹窗：AbortSignal 中止且绝不创建 blob URL
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as typeof fetch;
    const abortView = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{
          files: [{ url: pdfHref, name: "pending.pdf", size: 512, probeSize: false }],
        }}
        text=""
      />,
    );
    fireEvent.click(abortView.getByLabelText("预览 pending.pdf"));
    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);
    abortView.unmount();
    cleanup();
    await settleReactWork();
    expect(capturedSignal?.aborted).toBe(true);
    expect(blobCalls).toBe(0);

    // 4. HEAD 大小探测回写 <=25MB 时仅触发一次 PDF GET，不因 knownBytes 从 null 变数字而二次下载
    let getCalls = 0;
    let resolveHead!: (res: Response) => void;
    URL.createObjectURL = (() => "blob:http://localhost/pdf-once") as typeof URL.createObjectURL;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
        return new Promise<Response>((res) => {
          resolveHead = res;
        });
      }
      getCalls += 1;
      return Promise.resolve(
        new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        }),
      );
    }) as typeof fetch;
    const settleView = renderInBotSurface(
      <MessageRichPreviews
        align="start"
        media={{ files: [{ url: pdfHref, name: "settled.pdf", probeSize: true }] }}
        text=""
      />,
    );
    fireEvent.click(settleView.getByLabelText("预览 settled.pdf"));
    await waitFor(() => {
      expect(document.body.querySelector("iframe.rp-pdf-frame")).toBeTruthy();
    });
    resolveHead(
      new Response(null, { status: 200, headers: { "content-length": "2048" } }),
    );
    await waitFor(() => {
      expect(settleView.container.textContent).toContain("2 KB");
    });
    expect(getCalls).toBe(1);
    settleView.unmount();
  } finally {
    cleanup();
    await settleReactWork();
    globalThis.fetch = prevFetch;
    URL.createObjectURL = prevCreateObjectURL;
  }
});
