import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { ChannelPage } from "@/components/channels/channel-page";
import { DetailPanel } from "@/components/layout/detail-panel";
import { FilePreviewDrawer } from "@/components/rich-previews/file-preview-drawer";
import { FileReaderDialogHost } from "@/components/rich-previews/file-reader-host";
import { previewClient } from "@/components/rich-previews/link-preview-query";
import {
  FileCard,
  WorkspaceFileChip,
} from "@/components/rich-previews/rich-previews";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { agentKeys } from "@/lib/agents/queries";
import { channelKeys } from "@/lib/channels/queries";
import {
  CHISABOT_QUOTE_EVENT,
  clearComposerInputs,
} from "@/lib/chat/quote-event";
import { setThreadUi } from "@/lib/chat/ui-memory";
import {
  parseWorkspaceDownloadUrl,
  resolveFileCopyTargets,
  workspaceDownloadUrl,
} from "@/lib/chat/workspace-links";
import {
  FilePreviewHost,
  filePreviewStore,
  openFilePreview,
  resetFilePreviewStoreForTest,
  useFilePreviewState,
} from "@/lib/file-preview-store";
import { installHappyDomInspectGuards } from "./preload-dom";

const realFetch = globalThis.fetch;
let realClipboard: Clipboard | undefined;
let clipboardWrites: string[] = [];

beforeAll(() => {
  installHappyDomInspectGuards();
  realClipboard = navigator.clipboard;
});

beforeEach(() => {
  clipboardWrites = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      },
    },
  });
});

afterEach(async () => {
  await act(async () => {
    resetFilePreviewStoreForTest();
    resetToastsForTest();
    clearComposerInputs();
    previewClient.clear();
  });
  cleanup();
  globalThis.fetch = realFetch;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: realClipboard,
  });
  delete document.documentElement.dataset.focusModality;
  delete document.documentElement.dataset.pointerType;
  await act(async () => {});
});

function SidePreviewStageFixture({
  scopeKey = "channel-preview-1",
}: {
  scopeKey?: string;
}) {
  const { state, closeAll } = useFilePreviewState(scopeKey);
  return (
    <FilePreviewHost scopeKey={scopeKey}>
      <DetailPanel
        detail={<FilePreviewDrawer scopeKey={scopeKey} />}
        detailWidth={480}
        onClose={closeAll}
        open={state.tabs.length > 0}
        title="文件预览"
      >
        <div data-testid="chat-main-column">
          <FileCard
            mimeType="text/html"
            name="alpha.html"
            probeSize={false}
            size={64}
            url="/api/chat-files/alpha-html"
          />
          <FileCard
            mimeType="text/html"
            name="beta.html"
            probeSize={false}
            size={128}
            url="/api/chat-files/beta-html"
          />
          <FileCard
            mimeType="text/html"
            name="alpha.html"
            probeSize={false}
            size={64}
            url="/api/chat-files/alpha-html?download=1"
          />
          <WorkspaceFileChip
            href={workspaceDownloadUrl("bot-alpha", "docs/gamma.html")}
          >
            {"docs/gamma.html"}
          </WorkspaceFileChip>
        </div>
      </DetailPanel>
      <FileReaderDialogHost />
      <Toaster />
    </FilePreviewHost>
  );
}

describe("Wave 2 unified file preview entry & side rich-format drawer", () => {
  test("1. rich formats open into side DetailPanel multi-tab stack with canonical dedup and keyboard/button tab switching; text/code/md never enter drawer", async () => {
    globalThis.fetch = (async () =>
      new Response("<h1>html</h1>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch;

    const view = render(<SidePreviewStageFixture />);
    expect(view.queryByTestId("file-preview-drawer")).toBeNull();

    const previewBtns = view.getAllByTestId("file-preview");
    fireEvent.click(previewBtns[0]);
    await waitFor(() => {
      expect(view.getByTestId("file-preview-drawer")).toBeTruthy();
    });
    expect(filePreviewStore.get("channel-preview-1").tabs.length).toBe(1);

    fireEvent.click(previewBtns[1]);
    await waitFor(() => {
      const tabs = view.getAllByTestId("file-preview-tab");
      expect(tabs.length).toBe(2);
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    });

    fireEvent.click(previewBtns[2]);
    await waitFor(() => {
      const tabs = view.getAllByTestId("file-preview-tab");
      expect(tabs.length).toBe(2);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");
    });

    fireEvent.click(view.getByTestId("workspace-file-chip"));
    await waitFor(() => {
      const tabs = view.getAllByTestId("file-preview-tab");
      expect(tabs.length).toBe(3);
      expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    });

    const thirdTab = view.getAllByTestId("file-preview-tab")[2] as HTMLButtonElement;
    act(() => {
      thirdTab.focus();
      fireEvent.keyDown(thirdTab, { key: "ArrowLeft" });
    });
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated[1]?.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(updated[1]);
    });

    const secondTab = view.getAllByTestId("file-preview-tab")[1] as HTMLButtonElement;
    act(() => {
      fireEvent.keyDown(secondTab, { key: "ArrowRight" });
    });
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated[2]?.getAttribute("aria-selected")).toBe("true");
    });

    const activeThird = view.getAllByTestId("file-preview-tab")[2] as HTMLButtonElement;
    act(() => {
      fireEvent.keyDown(activeThird, { key: "Delete" });
    });
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated.length).toBe(2);
      expect(updated[1]?.getAttribute("aria-selected")).toBe("true");
    });

    fireEvent.click(view.getByRole("button", { name: "关闭 alpha.html" }));
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated.length).toBe(1);
      expect(updated[0]?.textContent).toContain("beta.html");
    });

    fireEvent.click(view.getByRole("button", { name: "关闭 beta.html" }));
    expect(filePreviewStore.get("channel-preview-1").tabs.length).toBe(0);
  });

  test("2. code, markdown, and plain text cards route to the unified reader dialog (line-numbered code with wrap toggle, md preview/source, 384 KiB truncation, followup quote)", async () => {
    const sampleCode = [
      "import { createStore } from './store';",
      "export function sum(a: number, b: number) {",
      "  // 计算总和",
      "  return a + b + 10;",
      "}",
    ].join("\n");
    const sampleMarkdown = "# 架构设计总览\n\n使用统一阅读器正文排版。\n";
    const hugeContent = `plain head\n${"x".repeat(384 * 1024 + 4096)}`;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("code-math-ts")) {
        return new Response(sampleCode, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (url.includes("doc-design-md")) {
        return new Response(sampleMarkdown, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if (url.includes("huge-oversized-log")) {
        return new Response(hugeContent, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(hugeContent.length),
          },
        });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;

    const quotes: Array<{ text: string; source?: string }> = [];
    const onQuote = (event: Event) => {
      const detail = (event as CustomEvent<{ text: string; source?: string }>)
        .detail;
      if (detail) quotes.push(detail);
    };
    window.addEventListener(CHISABOT_QUOTE_EVENT, onQuote);

    try {
      const view = render(
        <FilePreviewHost scopeKey="scope-code-md">
          <div>
            <FileCard
              name="math.ts"
              probeSize={false}
              size={sampleCode.length}
              url="/api/chat-files/code-math-ts"
            />
            <FileCard
              mimeType="text/markdown"
              name="design.md"
              probeSize={false}
              size={sampleMarkdown.length}
              url="/api/chat-files/doc-design-md"
            />
            <FileCard
              name="oversized.log"
              probeSize={false}
              size={hugeContent.length}
              url="/api/chat-files/huge-oversized-log"
            />
            <FilePreviewDrawer scopeKey="scope-code-md" />
          </div>
          <FileReaderDialogHost />
        </FilePreviewHost>,
      );

      const previewButtons = view.getAllByTestId("file-preview");

      fireEvent.click(previewButtons[0]);
      await waitFor(() => {
        expect(view.getByTestId("file-preview-code-view")).toBeTruthy();
      });
      expect(view.getByTestId("text-reader-dialog").getAttribute("data-reader-body-mode")).toBe("code");
      expect(view.queryByTestId("file-preview-drawer")).toBeNull();
      const codeView = view.getByTestId("file-preview-code-view");
      expect(codeView.getAttribute("data-highlight-kind")).toBe("code");
      const lineCells = codeView.querySelectorAll("[data-line-number]");
      expect(lineCells.length).toBe(5);
      expect(codeView.querySelector(".cf-tok-keyword")?.textContent).toBe("import");

      const wrapToggle = view.getByTestId("code-wrap-toggle");
      expect(wrapToggle.getAttribute("aria-pressed")).toBe("false");
      expect(codeView.getAttribute("data-wrap")).toBeNull();
      fireEvent.click(wrapToggle);
      expect(wrapToggle.getAttribute("aria-pressed")).toBe("true");
      expect(codeView.getAttribute("data-wrap")).toBe("");

      fireEvent.click(view.getByTestId("text-reader-followup-btn"));
      expect(quotes.length).toBe(1);
      expect(quotes[0]?.source).toBe("文件 · math.ts");
      await waitFor(() => {
        expect(view.queryByTestId("text-reader-dialog")).toBeNull();
      });

      fireEvent.click(previewButtons[1]);
      await waitFor(() => {
        expect(view.getByTestId("file-preview-md-rendered")).toBeTruthy();
      });
      expect(
        view.getByTestId("file-preview-md-rendered").querySelector("h1")?.textContent,
      ).toContain("架构设计总览");
      expect(view.getByTestId("text-reader-dialog").querySelectorAll("[data-line-number]").length).toBe(0);

      fireEvent.click(view.getByTestId("file-preview-mode-source"));
      await waitFor(() => {
        expect(view.queryByTestId("file-preview-md-rendered")).toBeNull();
      });
      expect(view.getByTestId("text-reader-md-source").textContent).toContain("# 架构设计总览");
      expect(view.getByTestId("text-reader-dialog").querySelectorAll("[data-line-number]").length).toBe(0);

      fireEvent.click(view.getByTestId("file-preview-mode-preview"));
      await waitFor(() => {
        expect(view.getByTestId("file-preview-md-rendered")).toBeTruthy();
      });
      fireEvent.click(view.getByTestId("text-reader-close"));
      await waitFor(() => {
        expect(view.queryByTestId("text-reader-dialog")).toBeNull();
      });

      fireEvent.click(previewButtons[2]);
      await waitFor(() => {
        expect(view.getByTestId("file-preview-truncated-banner")).toBeTruthy();
      });
      expect(view.getByTestId("text-reader-body").textContent?.length).toBeLessThanOrEqual(384 * 1024);
      const banner = view.getByTestId("file-preview-truncated-banner");
      expect(banner.textContent).toContain("384 KB");
      const fullDownloadLink = banner.querySelector("a[download]");
      expect(fullDownloadLink?.getAttribute("download")).toBe("oversized.log");
      expect(fullDownloadLink?.getAttribute("href")).toBe(
        "/api/chat-files/huge-oversized-log?download=1",
      );
      expect(filePreviewStore.get("scope-code-md").tabs.length).toBe(0);
    } finally {
      window.removeEventListener(CHISABOT_QUOTE_EVENT, onQuote);
    }
  });

  test("3. opens unified text reader without a side host or under a hidden host, and keeps PDF modal fallback when no side host is mounted", async () => {
    globalThis.fetch = (async () =>
      new Response(" fallback reader content ", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      })) as unknown as typeof fetch;

    const standalone = render(
      <div>
        <FileCard
          name="notes.txt"
          probeSize={false}
          size={24}
          url="/api/chat-files/standalone-notes"
        />
        <FileReaderDialogHost />
      </div>,
    );

    expect(filePreviewStore.hasHost()).toBe(false);
    fireEvent.click(standalone.getByTestId("file-preview"));
    await waitFor(() => {
      expect(viewText(document.body, "text-reader-dialog")).toContain(
        "fallback reader content",
      );
    });
    await act(async () => {
      standalone.unmount();
    });
    cleanup();

    const hiddenHost = render(
      <FilePreviewHost active={false} scopeKey="hidden-channel">
        <FileCard
          name="profile-doc.txt"
          probeSize={false}
          size={24}
          url="/api/chat-files/profile-doc"
        />
        <FileReaderDialogHost />
      </FilePreviewHost>,
    );
    expect(filePreviewStore.hasHost()).toBe(false);
    fireEvent.click(hiddenHost.getByTestId("file-preview"));
    await waitFor(() => {
      expect(viewText(document.body, "text-reader-dialog")).toContain("profile-doc.txt");
    });
    expect(filePreviewStore.get("hidden-channel").tabs.length).toBe(0);

    await act(async () => {
      filePreviewStore.closeReader();
    });
    await act(async () => {
      hiddenHost.unmount();
    });
    cleanup();

    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      })) as unknown as typeof fetch;
    const pdfOnly = render(
      <FileCard
        mimeType="application/pdf"
        name="manual.pdf"
        probeSize={false}
        size={64}
        url="/api/chat-files/manual-pdf"
      />,
    );
    fireEvent.click(pdfOnly.getByTestId("file-preview"));
    await waitFor(() => {
      expect(document.querySelector(".rp-pdf-dialog")).toBeTruthy();
    });
  });


function viewText(root: HTMLElement, testId: string): string {
  return root.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "";
}

  test("4. copies file path, relative path, file name, and link via right-click contextmenu and Shift+F10 keyboard shortcut with toast.success feedback", async () => {
    expect(
      parseWorkspaceDownloadUrl(
        "/api/computers/bot-9/files/download?path=packages%2Fcore%2Fengine.ts",
      ),
    ).toEqual({
      botId: "bot-9",
      relativePath: "packages/core/engine.ts",
      workspacePath: "/workspace/packages/core/engine.ts",
      fileName: "engine.ts",
      canonicalUrl:
        "/api/computers/bot-9/files/download?path=packages%2Fcore%2Fengine.ts",
    });

    expect(
      resolveFileCopyTargets({
        url: "/api/computers/bot-9/files/download?path=packages%2Fcore%2Fengine.ts",
      }).primaryPath,
    ).toBe("/workspace/packages/core/engine.ts");

    const view = render(
      <div>
        <FileCard
          name="engine.ts"
          probeSize={false}
          size={512}
          url="/api/computers/bot-9/files/download?path=packages%2Fcore%2Fengine.ts"
        />
        <WorkspaceFileChip
          href={workspaceDownloadUrl("bot-9", "scripts/deploy.sh")}
        >
          {"scripts/deploy.sh"}
        </WorkspaceFileChip>
        <Toaster />
      </div>,
    );

    // 1. Right-click (onContextMenu) on FileCard -> select "复制文件路径"
    const fileCardEl = view.container.querySelector(".rp-file") as HTMLElement;
    expect(fileCardEl !== null).toBe(true);
    fireEvent.contextMenu(fileCardEl, { clientX: 120, clientY: 80 });

    const copyPathItem = await waitFor(() =>
      view.getByTestId("copy-file-path-item"),
    );
    fireEvent.click(copyPathItem);

    await waitFor(() => {
      expect(clipboardWrites).toContain("/workspace/packages/core/engine.ts");
      expect(document.querySelector(".glass-toast")?.textContent).toContain(
        "已复制文件路径",
      );
    });

    // 2. Shift+F10 keyboard shortcut on WorkspaceFileChip -> opens menu, marks keyboard focus modality, copies path & filename
    const chipEl = view.getByTestId("workspace-file-chip");
    act(() => {
      chipEl.focus();
      fireEvent.keyDown(chipEl, { key: "F10", shiftKey: true });
    });

    expect(document.documentElement.dataset.focusModality).toBe("keyboard");
    const chipCopyPathItem = await waitFor(() =>
      view.getByTestId("copy-file-path-item"),
    );
    fireEvent.click(chipCopyPathItem);

    await waitFor(() => {
      expect(clipboardWrites).toContain("/workspace/scripts/deploy.sh");
    });

    // Also verify relative path & filename menu items via ContextMenu key
    act(() => {
      chipEl.focus();
      fireEvent.keyDown(chipEl, { key: "ContextMenu" });
    });
    const copyRelItem = await waitFor(() =>
      view.getByTestId("copy-relative-path-item"),
    );
    fireEvent.click(copyRelItem);
    await waitFor(() => {
      expect(clipboardWrites).toContain("scripts/deploy.sh");
    });

    act(() => {
      chipEl.focus();
      fireEvent.keyDown(chipEl, { key: "F10", shiftKey: true });
    });
    const copyNameItem = await waitFor(() =>
      view.getByTestId("copy-file-name-item"),
    );
    fireEvent.click(copyNameItem);
    await waitFor(() => {
      expect(clipboardWrites).toContain("deploy.sh");
      expect(document.querySelector(".glass-toaster")?.textContent).toContain(
        "已复制文件名",
      );
    });
  });

  test("5. coordinates mutually exclusive side DetailPanel between drawer formats and Bot Settings, while text never steals DetailPanel", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("widget.html")) {
        return new Response("<p>ok</p>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    setThreadUi("ch-mutex", { agent: "bot-mutex" });
    queryClient.setQueryData(channelKeys.list(), {
      pages: [{ channels: [], nextCursor: null }],
      pageParams: [""],
    });
    queryClient.setQueryData(channelKeys.detail("ch-mutex"), {
      id: "ch-mutex",
      name: "互斥测试频道",
      threadId: "th-mutex",
      agentIds: [],
      active: true,
      lastMessageAt: null,
    });
    queryClient.setQueryData(agentKeys.detail("bot-mutex"), {
      id: "bot-mutex",
      name: "千咲助手",
      title: "工程协作机器人",
      roleDescription: "负责代码与文档协作",
      avatarSeed: "seed-1",
      visibility: "public",
      endpoint: null,
      builtIn: true,
      hasAuth: true,
      hasCallbackToken: false,
      hidden: false,
      pinned: false,
      systemOwned: false,
      canManage: false,
      mine: true,
    });

    let setSettingsState: ((next: boolean) => void) | null = null;

    const rootRoute = createRootRoute();
    const channelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: function ChannelMutexHarness() {
        const [settingsOpen, setSettingsOpen] = useState(true);
        setSettingsState = setSettingsOpen;
        return (
          <>
            <ChannelPage
              channelId="ch-mutex"
              epoch={1}
              settings={settingsOpen}
              visible
            />
            <FileReaderDialogHost />
          </>
        );
      },
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([channelRoute]),
      history: createMemoryHistory({
        initialEntries: ["/channel/ch-mutex?settings=true"],
      }),
    });
    await router.load();

    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(document.body.textContent).toContain("千咲助手");
      });
      expect(document.querySelector('[data-testid="file-preview-drawer"]')).toBeNull();

      act(() => {
        openFilePreview(
          { url: "/api/chat-files/reader-notes.txt", name: "reader-notes.txt" },
          { preferredScopeKey: "ch-mutex" },
        );
      });
      await waitFor(() => {
        expect(document.querySelector('[data-testid="text-reader-dialog"]')).toBeTruthy();
      });
      expect(document.querySelector('[data-testid="file-preview-drawer"]')).toBeNull();
      expect(filePreviewStore.get("ch-mutex").tabs.length).toBe(0);

      act(() => {
        filePreviewStore.closeReader();
      });
      await waitFor(() => {
        expect(document.querySelector('[data-testid="text-reader-dialog"]')).toBeNull();
      });

      act(() => {
        filePreviewStore.open("ch-mutex", {
          url: "/api/chat-files/preview-widget.html",
          name: "preview-widget.html",
          mimeType: "text/html",
        });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-testid="file-preview-drawer"]')).toBeTruthy();
      });

      act(() => {
        setSettingsState?.(false);
      });
      act(() => {
        setSettingsState?.(true);
      });
      await waitFor(() => {
        expect(filePreviewStore.get("ch-mutex").tabs.length).toBe(0);
        expect(document.querySelector('[data-testid="file-preview-drawer"]')).toBeNull();
        expect(document.body.textContent).toContain("千咲助手");
      });
    } finally {
      queryClient.clear();
    }
  });

  test("6. preserves PDF, .docx, image, and sandboxed HTML previews in drawer, and opens reader dialog above an unrelated modal for .txt", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("widget.html")) {
        return new Response("<h1>互动报表</h1>\n<p>内容预览</p>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("modal-inner.txt")) {
        return new Response("模态框内部文件预览", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("not-a-valid-binary", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <FilePreviewHost scopeKey="scope-rich-formats">
        <div>
          <FileCard
            mimeType="text/html"
            name="widget.html"
            probeSize={false}
            size={64}
            url="/api/chat-files/widget.html"
          />
          <FileCard
            mimeType="image/png"
            name="diagram.png"
            probeSize={false}
            size={1024}
            url="/api/chat-files/diagram.png"
          />
          <FileCard
            mimeType="application/pdf"
            name="spec.pdf"
            probeSize={false}
            size={30 * 1024 * 1024}
            url="/api/chat-files/spec.pdf"
          />
          <FileCard
            name="proposal.docx"
            probeSize={false}
            size={15 * 1024 * 1024}
            url="/api/chat-files/proposal.docx"
          />
          <div aria-label="机器人资料弹窗" role="dialog">
            <FileCard
              name="modal-inner.txt"
              probeSize={false}
              size={32}
              url="/api/chat-files/modal-inner.txt"
            />
          </div>
          <FilePreviewDrawer scopeKey="scope-rich-formats" />
        </div>
        <FileReaderDialogHost />
      </FilePreviewHost>,
    );

    fireEvent.click(view.getByRole("button", { name: "预览 widget.html" }));
    const iframe = (await waitFor(() =>
      view.getByTestId("file-preview-html-frame"),
    )) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(iframe.getAttribute("srcdoc")).toContain("互动报表");

    fireEvent.click(view.getByTestId("file-preview-mode-source"));
    await waitFor(() => {
      expect(view.getByTestId("file-preview-code-view").textContent).toContain(
        "<h1>互动报表</h1>",
      );
    });

    fireEvent.click(view.getByRole("button", { name: "查看 diagram.png" }));
    await waitFor(() => {
      expect(view.getByTestId("file-preview-image-view")).toBeTruthy();
    });

    fireEvent.click(view.getByRole("button", { name: "预览 spec.pdf" }));
    await waitFor(() => {
      expect(view.getByTestId("file-preview-drawer").textContent).toContain("25 MB");
    });

    fireEvent.click(view.getByRole("button", { name: "预览 proposal.docx" }));
    await waitFor(() => {
      expect(
        view.getByTestId("file-preview-drawer").querySelector(".rp-docx"),
      ).toBeTruthy();
    });

    fireEvent.click(view.getByRole("button", { name: "预览 modal-inner.txt" }));
    await waitFor(() => {
      expect(view.getByTestId("text-reader-dialog").textContent).toContain(
        "模态框内部文件预览",
      );
    });
    expect(
      filePreviewStore
        .get("scope-rich-formats")
        .tabs.some((t) => t.name === "modal-inner.txt"),
    ).toBe(false);
  });
});
