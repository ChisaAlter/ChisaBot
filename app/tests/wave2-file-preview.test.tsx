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
  FILE_PREVIEW_TEXT_MAX_BYTES,
  FilePreviewHost,
  filePreviewStore,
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
            mimeType="text/typescript"
            name="index.ts"
            probeSize={false}
            size={64}
            url="/api/computers/bot-alpha/files/download?path=src%2Findex.ts"
          />
          <FileCard
            mimeType="text/markdown"
            name="README.md"
            probeSize={false}
            size={128}
            url="/api/computers/bot-alpha/files/download?path=docs%2FREADME.md"
          />
          <FileCard
            mimeType="text/typescript"
            name="index.ts"
            probeSize={false}
            size={64}
            url="http://localhost/api/computers/bot-alpha/files/download?path=%2Fworkspace%2Fsrc%2Findex.ts"
          />
          <WorkspaceFileChip
            href={workspaceDownloadUrl("bot-alpha", "src/helper.py")}
          >
            {"src/helper.py"}
          </WorkspaceFileChip>
        </div>
      </DetailPanel>
      <Toaster />
    </FilePreviewHost>
  );
}

describe("Wave 2 multi-tab side file preview drawer & path copy actions", () => {
  test("1. opens multiple files into side DetailPanel multi-tab stack, deduplicates same canonical path/URL, and supports keyboard & button tab switching/closing", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("index.ts")) {
        return new Response("export const count = 1;\n", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (url.includes("README.md")) {
        return new Response("# 项目说明\n\n正文段落\n", {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if (url.includes("helper.py")) {
        return new Response("def compute():\n    return 42\n", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const view = render(<SidePreviewStageFixture />);

    // Initially no drawer is mounted
    expect(view.queryByTestId("file-preview-drawer")).toBeNull();

    // Click first file (index.ts)
    const previewBtns = view.getAllByTestId("file-preview");
    fireEvent.click(previewBtns[0]);

    await waitFor(() => {
      expect(view.getByTestId("file-preview-drawer")).toBeTruthy();
    });
    expect(filePreviewStore.get("channel-preview-1").tabs.length).toBe(1);

    // Click second file (README.md) -> adds second tab and activates it
    fireEvent.click(previewBtns[1]);
    await waitFor(() => {
      const tabs = view.getAllByTestId("file-preview-tab");
      expect(tabs.length).toBe(2);
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    });

    // Click third FileCard pointing to the same canonical workspace file (/workspace/src/index.ts via full origin URL)
    // Must deduplicate without adding a 3rd tab, and switch active focus back to index.ts!
    fireEvent.click(previewBtns[2]);
    await waitFor(() => {
      const tabs = view.getAllByTestId("file-preview-tab");
      expect(tabs.length).toBe(2);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");
    });

    // Click inline WorkspaceFileChip (src/helper.py) -> opens 3rd tab
    fireEvent.click(view.getByTestId("workspace-file-chip"));
    await waitFor(() => {
      const tabs = view.getAllByTestId("file-preview-tab");
      expect(tabs.length).toBe(3);
      expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    });

    // Keyboard ArrowLeft / ArrowRight / Delete navigation on tablist
    const tabsBeforeKey = view.getAllByTestId("file-preview-tab");
    const thirdTab = tabsBeforeKey[2] as HTMLButtonElement;
    act(() => {
      thirdTab.focus();
      fireEvent.keyDown(thirdTab, { key: "ArrowLeft" });
    });
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated[1]?.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(updated[1]);
    });

    const secondTab = view.getAllByTestId(
      "file-preview-tab",
    )[1] as HTMLButtonElement;
    act(() => {
      fireEvent.keyDown(secondTab, { key: "ArrowRight" });
    });
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated[2]?.getAttribute("aria-selected")).toBe("true");
    });

    // Press Delete on 3rd tab -> closes helper.py tab, leaving 2 tabs with README.md active
    const activeThird = view.getAllByTestId(
      "file-preview-tab",
    )[2] as HTMLButtonElement;
    act(() => {
      fireEvent.keyDown(activeThird, { key: "Delete" });
    });
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated.length).toBe(2);
      expect(updated[1]?.getAttribute("aria-selected")).toBe("true");
    });

    // Close single tab via close button
    const closeFirstBtn = view.getByRole("button", { name: "关闭 index.ts" });
    fireEvent.click(closeFirstBtn);
    await waitFor(() => {
      const updated = view.getAllByTestId("file-preview-tab");
      expect(updated.length).toBe(1);
      expect(updated[0]?.textContent).toContain("README.md");
    });

    // Close the last remaining tab -> closes drawer completely
    fireEvent.click(view.getByRole("button", { name: "关闭 README.md" }));
    expect(filePreviewStore.get("channel-preview-1").tabs.length).toBe(0);
  });

  test("2. renders code with clear line numbers & syntax coloring, toggles Markdown between rendered preview and source via GlassTabs, and truncates >384 KiB text safely", async () => {
    const sampleCode = [
      "import { createStore } from './store';",
      "export function sum(a: number, b: number) {",
      "  // 计算总和",
      "  return a + b + 10;",
      "}",
    ].join("\n");

    const sampleMarkdown = [
      "# 架构设计总览",
      "",
      "使用 `DetailPanel` 承载多标签预览。",
    ].join("\n");

    const hugeContent = `const head = "start";\n${"x".repeat(FILE_PREVIEW_TEXT_MAX_BYTES + 4096)}`;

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
        </FilePreviewHost>,
      );

      const previewButtons = view.getAllByTestId("file-preview");

      // A. Open TypeScript code file -> verify line numbers 1..5 and syntax highlight tokens
      fireEvent.click(previewButtons[0]);
      await waitFor(() => {
        expect(view.getByTestId("file-preview-code-view")).toBeTruthy();
      });
      const codeView = view.getByTestId("file-preview-code-view");
      expect(codeView.getAttribute("data-highlight-kind")).toBe("code");
      const lineCells = codeView.querySelectorAll("[data-line-number]");
      expect(lineCells.length).toBe(5);
      expect(lineCells[0]?.getAttribute("data-line-number")).toBe("1");
      expect(lineCells[4]?.getAttribute("data-line-number")).toBe("5");
      expect(codeView.querySelector(".cf-tok-keyword")?.textContent).toBe(
        "import",
      );
      expect(codeView.querySelector(".cf-tok-comment")?.textContent).toContain(
        "// 计算总和",
      );

      // Verify "在对话中追问" dispatches composer quote event
      fireEvent.click(view.getByTestId("drawer-followup-btn"));
      expect(quotes.length).toBe(1);
      expect(quotes[0]?.source).toBe("文件 · math.ts");

      // B. Open Markdown file -> rendered preview by default, GlassTabs switches to line-numbered source and back
      fireEvent.click(previewButtons[1]);
      await waitFor(() => {
        expect(view.getByTestId("file-preview-md-rendered")).toBeTruthy();
      });
      expect(view.getByTestId("file-preview-mode-tabs")).toBeTruthy();
      expect(
        view.getByTestId("file-preview-md-rendered").querySelector("h1")
          ?.textContent,
      ).toContain("架构设计总览");

      // Switch GlassTabs to "源码"
      fireEvent.click(view.getByTestId("file-preview-mode-source"));
      await waitFor(() => {
        expect(view.queryByTestId("file-preview-md-rendered")).toBeNull();
        expect(view.getByTestId("file-preview-code-view")).toBeTruthy();
      });
      const mdSourceView = view.getByTestId("file-preview-code-view");
      expect(mdSourceView.getAttribute("data-highlight-kind")).toBe("markdown");
      expect(
        mdSourceView.querySelectorAll("[data-line-number]").length,
      ).toBe(3);
      expect(mdSourceView.textContent).toContain("# 架构设计总览");

      // Switch GlassTabs back to "渲染预览"
      fireEvent.click(view.getByTestId("file-preview-mode-preview"));
      await waitFor(() => {
        expect(view.getByTestId("file-preview-md-rendered")).toBeTruthy();
      });

      // C. Open >384 KiB file -> displays truncation notice and full-file download link
      fireEvent.click(previewButtons[2]);
      await waitFor(() => {
        expect(view.getByTestId("file-preview-truncated-banner")).toBeTruthy();
      });
      const banner = view.getByTestId("file-preview-truncated-banner");
      expect(banner.textContent).toContain("384 KB");
      const fullDownloadLink = banner.querySelector("a[download]");
      expect(fullDownloadLink?.getAttribute("download")).toBe("oversized.log");
      expect(fullDownloadLink?.getAttribute("href")).toBe(
        "/api/chat-files/huge-oversized-log?download=1",
      );
    } finally {
      window.removeEventListener(CHISABOT_QUOTE_EVENT, onQuote);
    }
  });

  test("3. falls back smoothly to modal Dialog preview when no side preview host is mounted (e.g. bot profile page) or inside an independent modal", async () => {
    globalThis.fetch = (async () =>
      new Response(" fallback modal content ", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      })) as unknown as typeof fetch;

    // Case A: No FilePreviewHost mounted at all
    const standalone = render(
      <FileCard
        name="notes.txt"
        probeSize={false}
        size={24}
        url="/api/chat-files/standalone-notes"
      />,
    );

    expect(filePreviewStore.hasHost()).toBe(false);
    fireEvent.click(standalone.getByTestId("file-preview"));

    await waitFor(() => {
      const dialog = document.querySelector(".chat-doc-dialog");
      expect(dialog !== null).toBe(true);
      expect(dialog?.textContent).toContain("fallback modal content");
    });
    await act(async () => {
      standalone.unmount();
    });
    cleanup();

    // Case B: KeepAlive host exists with active=false (hidden while visiting /bots/$agentId)
    const hiddenHost = render(
      <FilePreviewHost active={false} scopeKey="hidden-channel">
        <FileCard
          name="profile-doc.txt"
          probeSize={false}
          size={24}
          url="/api/chat-files/profile-doc"
        />
      </FilePreviewHost>,
    );

    expect(filePreviewStore.hasHost()).toBe(false);
    fireEvent.click(hiddenHost.getByTestId("file-preview"));

    await waitFor(() => {
      const dialog = document.querySelector(".chat-doc-dialog");
      expect(dialog !== null).toBe(true);
      expect(dialog?.textContent).toContain("profile-doc.txt");
    });
    expect(filePreviewStore.get("hidden-channel").tabs.length).toBe(0);
  });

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

  test("5. coordinates mutually exclusive single DetailPanel between FilePreviewDrawer and Bot Settings in ChannelPage", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("preview.ts")) {
        return new Response("export const ok = true;\n", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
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
          <ChannelPage
            channelId="ch-mutex"
            epoch={1}
            settings={settingsOpen}
            visible
          />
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
      // 1. Initially ?settings=true -> Bot profile is shown in DetailPanel, zero FilePreviewDrawer
      await waitFor(() => {
        expect(document.body.textContent).toContain("千咲助手");
      });
      expect(
        document.querySelector('[data-testid="file-preview-drawer"]'),
      ).toBeNull();

      // 2. Open a file preview on ch-mutex -> switches the single DetailPanel to FilePreviewDrawer
      act(() => {
        filePreviewStore.open("ch-mutex", {
          url: "/api/chat-files/preview.ts",
          name: "preview.ts",
          mimeType: "text/typescript",
        });
      });

      await waitFor(() => {
        expect(
          document.querySelector('[data-testid="file-preview-drawer"]'),
        ).toBeTruthy();
      });

      // 3. User clicks Bot Settings again (settings transitions false -> true) -> closes file preview and shows Bot Settings
      act(() => {
        setSettingsState?.(false);
      });
      act(() => {
        setSettingsState?.(true);
      });

      await waitFor(() => {
        expect(filePreviewStore.get("ch-mutex").tabs.length).toBe(0);
        expect(
          document.querySelector('[data-testid="file-preview-drawer"]'),
        ).toBeNull();
        expect(document.body.textContent).toContain("千咲助手");
      });
    } finally {
      queryClient.clear();
    }
  });

  test("6. preserves PDF, .docx, image, and sandboxed HTML previews inside FilePreviewDrawer and falls back to Dialog when clicked inside an unrelated modal", async () => {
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
      </FilePreviewHost>,
    );

    // 1. HTML file renders sandbox="" iframe in preview mode and switches to line-numbered HTML source via GlassTabs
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

    // 2. Image file opens in side drawer (not full-screen Lightbox until zoom clicked)
    fireEvent.click(view.getByRole("button", { name: "查看 diagram.png" }));
    await waitFor(() => {
      expect(view.getByTestId("file-preview-image-view")).toBeTruthy();
    });

    // 3. PDF & .docx tabs reuse PdfPreviewFrame and DocxPreviewBody inside the drawer
    fireEvent.click(view.getByRole("button", { name: "预览 spec.pdf" }));
    await waitFor(() => {
      expect(view.getByTestId("file-preview-drawer").textContent).toContain(
        "25 MB",
      );
    });

    fireEvent.click(view.getByRole("button", { name: "预览 proposal.docx" }));
    await waitFor(() => {
      expect(
        view.getByTestId("file-preview-drawer").querySelector(".rp-docx"),
      ).toBeTruthy();
    });

    // 4. Clicking a FileCard inside an unrelated [role="dialog"] falls back to modal Dialog instead of opening hidden behind the modal
    fireEvent.click(
      view.getByRole("button", { name: "预览 modal-inner.txt" }),
    );
    await waitFor(() => {
      expect(document.querySelector(".chat-doc-dialog")?.textContent).toContain(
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
