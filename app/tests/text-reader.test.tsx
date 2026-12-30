import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { AttachmentStrip } from "@/components/channels/composer/attachment-strip";
import { FilePreviewDrawer } from "@/components/rich-previews/file-preview-drawer";
import { FileReaderDialogHost } from "@/components/rich-previews/file-reader-host";
import { previewClient } from "@/components/rich-previews/link-preview-query";
import { FileCard } from "@/components/rich-previews/rich-previews";
import {
  CHISABOT_QUOTE_EVENT,
  clearComposerInputs,
} from "@/lib/chat/quote-event";
import {
  FilePreviewHost,
  filePreviewStore,
  openFilePreview,
  resetFilePreviewStoreForTest,
} from "@/lib/file-preview-store";
import {
  classifyFilePreview,
  controlByteRatio,
  detectFilePreviewKind,
  isBinaryPreviewText,
} from "@/lib/rich-previews/preview-kind";
import { fetchBoundedPreviewText } from "@/lib/rich-previews/preview-text";
import { installHappyDomInspectGuards } from "./preload-dom";

const realFetch = globalThis.fetch;

beforeAll(() => {
  installHappyDomInspectGuards();
});

afterEach(async () => {
  await act(async () => {
    resetFilePreviewStoreForTest();
    clearComposerInputs();
    previewClient.clear();
  });
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = realFetch;
});

const LONG_EN_LINE = "Translate and refine the following product specification into a concise technical brief with strict formatting rules and zero preamble: ".repeat(2).slice(0, 230);
const LONG_URL = `https://example.com/api/v1/search?query=${"segment".repeat(28)}&token=abcdefghijklmnop`;
const PASTE_SAMPLE = [
  "中文说明段落：这是一段粘贴的文本附件，用于检查正文排版、自动换行以及中英文混排阅读体验。",
  "",
  LONG_EN_LINE,
  "",
  `参考链接：${LONG_URL}`,
].join("\n");

describe("preview-kind unified classification", () => {
  test("routes Chinese pasted txt, plain txt/text/log and extensionless text/plain MIME to the plain text reader", () => {
    for (const input of [
      { url: "/api/chat-files/p1", name: "粘贴的文本 1.txt", mimeType: "text/plain" },
      { url: "/api/chat-files/p2", name: "粘贴的文本 12.txt", mimeType: "text/plain; charset=utf-8" },
      { url: "/api/chat-files/p3", name: "notes.txt" },
      { url: "/api/chat-files/p4", name: "notes.text", mimeType: "text/plain" },
      { url: "/api/chat-files/p5", name: "server.log", mimeType: "text/x-log" },
      { url: "/api/chat-files/p6", name: "export.csv", mimeType: "text/csv" },
      { url: "/api/chat-files/p7", name: "app.conf" },
      { url: "/api/chat-files/p8", name: "attachment-no-ext", mimeType: "text/plain" },
      { url: "/api/chat-files/p9", name: "下载文本", mimeType: "text/plain" },
    ]) {
      const c = classifyFilePreview(input);
      expect(c?.surface).toBe("reader-dialog");
      expect(c?.kind).toBe("text");
      expect(c?.bodyMode).toBe("plain");
    }
  });

  test("routes Markdown and real code suffixes to reader modes, and rich media/pdf/html to side drawer", () => {
    for (const input of [
      { url: "/api/chat-files/m1", name: "README.md" },
      { url: "/api/chat-files/m2", name: "guide.markdown", mimeType: "text/markdown" },
      { url: "/api/chat-files/m3", name: "comp.mdx" },
    ]) {
      const c = classifyFilePreview(input);
      expect(c?.surface).toBe("reader-dialog");
      expect(c?.kind).toBe("markdown");
      expect(c?.bodyMode).toBe("markdown");
    }

    for (const ext of ["ts", "tsx", "js", "jsx", "py", "json", "sh", "css", "go", "rs", "java", "sql", "yaml", "yml"]) {
      const c = classifyFilePreview({
        url: `/api/chat-files/c-${ext}`,
        name: `sample.${ext}`,
        mimeType: "text/plain",
      });
      expect(c?.surface).toBe("reader-dialog");
      expect(c?.kind).toBe("code");
      expect(c?.bodyMode).toBe("code");
    }

    expect(classifyFilePreview({ url: "/api/chat-files/j1", name: "untitled", mimeType: "application/json" })?.kind).toBe("code");

    for (const input of [
      { url: "/api/chat-files/r1", name: "spec.pdf", mimeType: "application/pdf" },
      { url: "/api/chat-files/r2", name: "doc.docx" },
      { url: "/api/chat-files/r3", name: "pic.png" },
      { url: "/api/chat-files/r4", name: "page.html" },
    ]) {
      const c = classifyFilePreview(input);
      expect(c?.surface).toBe("side-drawer");
      expect(c?.bodyMode).toBeNull();
    }
  });

  test("returns null for binary/unsupported formats and cross-origin URLs", () => {
    expect(classifyFilePreview({ url: "/api/chat-files/b1", name: "pack.zip", mimeType: "application/zip" })).toBeNull();
    expect(classifyFilePreview({ url: "/api/chat-files/b2", name: "blob.bin", mimeType: "application/octet-stream" })).toBeNull();
    expect(detectFilePreviewKind({ url: "https://external.invalid/a.txt", name: "a.txt" })).toBeNull();
    expect(detectFilePreviewKind({ url: "//cdn.invalid/a.txt", name: "a.txt" })).toBeNull();
  });

  test("binary sniffing flags NUL/control-byte payloads while accepting UTF-8 Chinese and long URLs", () => {
    expect(isBinaryPreviewText("中文文本\nhttps://example.com/path\n")).toBe(false);
    expect(isBinaryPreviewText("plain text\0binary tail")).toBe(true);
    expect(isBinaryPreviewText("\x01\x02\x03\x04\x05\x06")).toBe(true);
    expect(controlByteRatio(new Uint8Array([0x00, 0x41, 0x42]))).toBe(1);
    expect(controlByteRatio(new TextEncoder().encode(PASTE_SAMPLE))).toBe(0);
  });
});

describe("openFilePreview single-entry store routing", () => {
  test("reader kinds open in global reader without touching side drawer tabs or firing side host onOpen", () => {
    let hostOpenCount = 0;
    const unregister = filePreviewStore.registerHost("scope-store-test", {
      onOpen: () => {
        hostOpenCount += 1;
      },
    });
    try {
      expect(openFilePreview({ url: "/api/chat-files/t1", name: "粘贴的文本 1.txt" })).toBe("reader");
      expect(openFilePreview({ url: "/api/chat-files/m1", name: "doc.md" })).toBe("reader");
      expect(openFilePreview({ url: "/api/chat-files/c1", name: "app.ts" })).toBe("reader");

      expect(filePreviewStore.get("scope-store-test").tabs.length).toBe(0);
      expect(hostOpenCount).toBe(0);
      expect(filePreviewStore.getReader()?.name).toBe("app.ts");

      expect(openFilePreview({ url: "/api/chat-files/pdf1", name: "a.pdf" })).toBe("drawer");
      expect(filePreviewStore.get("scope-store-test").tabs.length).toBe(1);
      expect(hostOpenCount).toBe(1);

      const direct = filePreviewStore.open("scope-store-test", {
        url: "/api/chat-files/direct.txt",
        name: "direct.txt",
      });
      expect(direct).toBeNull();
      expect(filePreviewStore.get("scope-store-test").tabs.length).toBe(1);
      expect(filePreviewStore.getReader()?.name).toBe("direct.txt");
    } finally {
      unregister();
    }
  });

  test("inline pasted text opens reader without URL or side host; reader also opens from inside an unrelated dialog element", () => {
    expect(openFilePreview({
      url: "",
      name: "粘贴的文本 2.txt",
      mimeType: "text/plain",
      inlineText: PASTE_SAMPLE,
    })).toBe("reader");
    expect(filePreviewStore.getReader()?.inlineText).toBe(PASTE_SAMPLE);
    expect(filePreviewStore.getReader()?.bodyMode).toBe("plain");

    const modalDiv = document.createElement("div");
    modalDiv.setAttribute("role", "dialog");
    const innerBtn = document.createElement("button");
    modalDiv.appendChild(innerBtn);
    document.body.appendChild(modalDiv);
    try {
      expect(
        openFilePreview(
          { url: "/api/chat-files/modal.txt", name: "in-modal.txt" },
          { sourceElement: innerBtn },
        ),
      ).toBe("reader");
      expect(openFilePreview(
        { url: "/api/chat-files/modal.pdf", name: "in-modal.pdf" },
        { sourceElement: innerBtn },
      )).toBeNull();
    } finally {
      modalDiv.remove();
    }
  });
});

describe("TextReaderDialog rendering & boundary states", () => {
  test("FileCard opens standalone reader dialog with full unbroken text, prose body class, no line numbers, clean top actions, and single instance on re-open", async () => {
    globalThis.fetch = (async () =>
      new Response(PASTE_SAMPLE, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      })) as unknown as typeof fetch;

    render(
      <FilePreviewHost scopeKey="reader-card-scope">
        <FileCard
          mimeType="text/plain"
          name="粘贴的文本 1.txt"
          probeSize={false}
          size={new TextEncoder().encode(PASTE_SAMPLE).length}
          url="/api/chat-files/reader-paste-1"
        />
        <FilePreviewDrawer scopeKey="reader-card-scope" />
        <FileReaderDialogHost />
      </FilePreviewHost>,
    );

    fireEvent.click(screenPreviewButton());
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-plain"]')?.textContent).toBe(PASTE_SAMPLE);
    });

    const dialog = document.querySelector('[data-testid="text-reader-dialog"]') as HTMLElement;
    expect(dialog.getAttribute("data-reader-body-mode")).toBe("plain");
    expect(dialog.querySelectorAll("[data-line-number]").length).toBe(0);
    expect(dialog.querySelectorAll("pre").length).toBe(0);
    expect(document.querySelector('[data-testid="file-preview-drawer"]')).toBeNull();

    const plainEl = document.querySelector('[data-testid="text-reader-plain"]') as HTMLElement;
    expect(plainEl.tagName).toBe("DIV");
    expect(plainEl.classList.contains("text-reader-plain")).toBe(true);
    expect(plainEl.getAttribute("dir")).toBe("auto");
    expect(plainEl.textContent).toContain(LONG_URL);
    expect(plainEl.textContent).toContain(LONG_EN_LINE);

    const actions = document.querySelector('[data-testid="text-reader-actions"]') as HTMLElement;
    for (const id of ["text-reader-copy", "text-reader-download", "text-reader-close"]) {
      const el = actions.querySelector(`[data-testid="${id}"]`);
      expect(el !== null).toBe(true);
    }
    const downloadBtn = actions.querySelector('[data-testid="text-reader-download"]') as HTMLElement;
    const downloadAnchor = downloadBtn.matches("a")
      ? downloadBtn
      : (downloadBtn.querySelector("a") ?? downloadBtn);
    expect(downloadAnchor.getAttribute("download")).toBe("粘贴的文本 1.txt");
    expect(downloadAnchor.getAttribute("href")).toContain("?download=1");

    act(() => {
      openFilePreview({ url: "/api/chat-files/second.txt", name: "second.txt" });
    });
    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid="text-reader-dialog"]').length).toBe(1);
      expect(dialog.querySelector('[data-slot="dialog-title"]')?.textContent).toBe("second.txt");
    });
  });

  test("binary content in a .txt file renders Empty binary state (no copy button) and HTTP failure renders ErrorCard alert with download action", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("binary-disguised")) {
        const bytes = new Uint8Array(128);
        bytes.set([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03], 0);
        return new Response(bytes, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.includes("broken-text")) {
        return new Response("server error", { status: 500 });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;

    render(
      <div>
        <FileCard name="fake.txt" probeSize={false} url="/api/chat-files/binary-disguised.txt" />
        <FileCard name="broken.txt" probeSize={false} url="/api/chat-files/broken-text.txt" />
        <FileReaderDialogHost />
      </div>,
    );
    const buttons = screenPreviewButtons();

    fireEvent.click(buttons[0]);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-binary"]')).toBeTruthy();
    });
    expect(document.querySelector('[data-testid="text-reader-copy"]')).toBeNull();
    expect(document.querySelector('[data-testid="text-reader-download"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="text-reader-binary"]')?.textContent).toContain("二进制数据");

    fireEvent.click(buttons[1]);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-error"]')).toBeTruthy();
    });
    expect(document.querySelector('[data-testid="text-reader-error"]')?.getAttribute("role")).toBe("alert");
    expect(document.querySelector('[data-testid="text-reader-copy"]')).toBeNull();
  });

  test("UTF-16 LE BOM text decodes without being misclassified as binary", async () => {
    const chinese = "你好，UTF-16 文本预览与换行测试。";
    const leBody = new Uint8Array(2 + chinese.length * 2);
    leBody[0] = 0xff;
    leBody[1] = 0xfe;
    for (let i = 0; i < chinese.length; i += 1) {
      const code = chinese.charCodeAt(i);
      leBody[2 + i * 2] = code & 0xff;
      leBody[3 + i * 2] = code >> 8;
    }
    globalThis.fetch = (async () =>
      new Response(leBody, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch;

    render(
      <div>
        <FileCard name="utf16.txt" probeSize={false} url="/api/chat-files/utf16.txt" />
        <FileReaderDialogHost />
      </div>,
    );
    fireEvent.click(screenPreviewButton());
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-plain"]')?.textContent).toBe(chinese);
    });
  });

  test("followup button keeps the quote entry working and closes the reader so composer receives the quote", async () => {
    globalThis.fetch = (async () =>
      new Response(PASTE_SAMPLE, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch;
    const quotes: Array<{ text: string; source?: string }> = [];
    const onQuote = (event: Event) => {
      const detail = (event as CustomEvent<{ text: string; source?: string }>).detail;
      if (detail) quotes.push(detail);
    };
    window.addEventListener(CHISABOT_QUOTE_EVENT, onQuote);
    try {
      render(
        <div>
          <FileCard name="ask-notes.log" probeSize={false} url="/api/chat-files/ask-notes.log" />
          <FileReaderDialogHost />
        </div>,
      );
      fireEvent.click(screenPreviewButton());
      await waitFor(() => {
        expect(document.querySelector('[data-testid="text-reader-followup-btn"]')).toBeTruthy();
      });
      fireEvent.click(document.querySelector('[data-testid="text-reader-followup-btn"]') as HTMLElement);
      expect(quotes.length).toBe(1);
      expect(quotes[0]?.source).toBe("文件 · ask-notes.log");
      expect(quotes[0]?.text).toContain("ask-notes.log");
      await waitFor(() => {
        expect(document.querySelector('[data-testid="text-reader-dialog"]')).toBeNull();
      });
    } finally {
      window.removeEventListener(CHISABOT_QUOTE_EVENT, onQuote);
    }
  });
});

describe("Composer attachment chips share the single reader entry", () => {
  test("PastedTextPreview chip opens reader immediately from inline text without fetching, and regular uploaded .txt chip opens reader from url", async () => {
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes("chip-uploaded.txt")) {
        return new Response("UPLOADED CHIP BODY CONTENT", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    render(
      <div>
        <AttachmentStrip
          files={[
            {
              id: "paste-chip",
              name: "粘贴的文本 1.txt",
              size: PASTE_SAMPLE.length,
              mimeType: "text/plain",
              loading: false,
              preview: PASTE_SAMPLE,
            },
            {
              id: "uploaded-chip",
              name: "chip-uploaded.txt",
              size: 26,
              mimeType: "text/plain",
              loading: false,
              url: "/api/chat-files/chip-uploaded.txt",
            },
            {
              id: "zip-chip",
              name: "archive.zip",
              size: 99,
              mimeType: "application/zip",
              loading: false,
              url: "/api/chat-files/archive.zip",
            },
          ]}
          images={[]}
          onRemove={() => {}}
        />
        <FileReaderDialogHost />
      </div>,
    );

    fireEvent.click(document.querySelector('[data-testid="pasted-text-preview"]') as HTMLElement);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-plain"]')?.textContent).toBe(PASTE_SAMPLE);
    });
    expect(fetchedUrls.some((u) => u.includes("paste-chip"))).toBe(false);

    fireEvent.click(document.querySelector('[data-testid="text-reader-close"]') as HTMLElement);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-dialog"]')).toBeNull();
    });

    const stagedTriggers = document.querySelectorAll('[data-testid="staged-file-preview-trigger"]');
    expect(stagedTriggers.length).toBe(1);
    expect(stagedTriggers[0]?.textContent).toBe("chip-uploaded.txt");

    fireEvent.click(stagedTriggers[0] as HTMLElement);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="text-reader-plain"]')?.textContent).toBe("UPLOADED CHIP BODY CONTENT");
    });
    expect(fetchedUrls.some((u) => u.includes("chip-uploaded.txt"))).toBe(true);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
  });
});

describe("fetchBoundedPreviewText helper", () => {
  test("trims incomplete UTF-8 tail at byte cap and reports binary flag without throwing", async () => {
    const prefix = "abc";
    const cjk = "字";
    const maxBytes = prefix.length + 2;
    const full = new TextEncoder().encode(prefix + cjk);
    globalThis.fetch = (async () =>
      new Response(full, {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": String(full.length) },
      })) as unknown as typeof fetch;

    const result = await fetchBoundedPreviewText("/api/chat-files/cjk-cut.txt", maxBytes);
    expect(result.truncated).toBe(true);
    expect(result.binary).toBe(false);
    expect(result.text).toBe("abc");
  });
});

function screenPreviewButtons(): HTMLElement[] {
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid="file-preview"]'),
  );
  if (buttons.length === 0) throw new Error("expected file-preview buttons in test DOM");
  return buttons;
}

function screenPreviewButton(): HTMLElement {
  const first = screenPreviewButtons()[0];
  if (!first) throw new Error("expected a file-preview button in test DOM");
  return first;
}
