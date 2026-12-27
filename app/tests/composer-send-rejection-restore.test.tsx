import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { createElement as h, type ReactNode } from "react";
import { Composer } from "../src/components/channels/composer";
import { resetToastsForTest } from "../src/components/ui/toast";
import { resetBusySendModeForTest } from "../src/lib/chat/busy-send-mode";
import { clearComposerInputs } from "../src/lib/chat/quote-event";
import {
  flushUiMemory,
  resetUiMemory,
  setDraftFileAccount,
  threadUi,
} from "../src/lib/chat/ui-memory";
import {
  readSendRejection,
  SendDeliveryUnknownError,
  SendRejectedError,
} from "../src/lib/conversations/connection-drop";

const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
const realXHR = globalThis.XMLHttpRequest;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({
  children,
  client,
}: {
  children?: ReactNode;
  client?: QueryClient;
}) {
  return h(
    QueryClientProvider,
    { client: client ?? createTestClient() },
    children,
  );
}

async function rejection503(): Promise<SendRejectedError> {
  const refusal = await readSendRejection(
    new Response(
      JSON.stringify({
        error: "服务正在更新，请稍后重试。已接收的消息会保留。",
      }),
      {
        status: 503,
        headers: { "content-type": "application/json" },
      },
    ),
  );
  if (!refusal)
    throw new Error("503 JSON body was not classified as rejection");
  return refusal;
}

function typeInto(editor: HTMLElement, text: string) {
  act(() => {
    editor.textContent = text;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.input(editor);
  });
}

function mockUploadXHR(attachmentId: string) {
  class MockUploadXHR {
    status = 201;
    responseText = "";
    withCredentials = false;
    upload: {
      onprogress:
        | ((event: {
            lengthComputable: boolean;
            loaded: number;
            total: number;
          }) => void)
        | null;
      onload: (() => void) | null;
    } = { onprogress: null, onload: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open(_method: string, _url: string) {}
    abort() {}
    send(body?: Document | XMLHttpRequestBodyInit | null) {
      const file = body instanceof FormData ? body.get("file") : null;
      const name = file instanceof File ? file.name : "notes.txt";
      this.responseText = JSON.stringify({
        id: attachmentId,
        name,
        mimeType: "text/plain",
      });
      queueMicrotask(() => {
        this.upload.onload?.();
        this.onload?.();
      });
    }
  }
  const Mock = MockUploadXHR as unknown as typeof XMLHttpRequest;
  globalThis.XMLHttpRequest = Mock;
  if (typeof window !== "undefined") {
    (
      window as unknown as { XMLHttpRequest: typeof XMLHttpRequest }
    ).XMLHttpRequest = Mock;
  }
}

let prevSkipAnimations = false;

beforeAll(() => {
  prevSkipAnimations = Boolean(MotionGlobalConfig.skipAnimations);
  MotionGlobalConfig.skipAnimations = true;
  globalThis.fetch = (async () =>
    Response.json({ ok: true })) as unknown as typeof fetch;
});

beforeEach(() => {
  resetUiMemory();
  resetToastsForTest();
  clearComposerInputs();
  resetBusySendModeForTest();
  setDraftFileAccount("acc-rejection");
});

afterEach(async () => {
  await act(async () => {
    resetToastsForTest();
  });
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  globalThis.XMLHttpRequest = realXHR;
  if (typeof window !== "undefined") {
    (
      window as unknown as { XMLHttpRequest: typeof XMLHttpRequest }
    ).XMLHttpRequest = realXHR;
  }
});

afterAll(() => {
  MotionGlobalConfig.skipAnimations = prevSkipAnimations;
  globalThis.fetch = realFetch;
});

describe("composer draft restore on explicit send rejection", () => {
  test("a 503 SendRejectedError restores the text, persists the draft, and restores the attachment", async () => {
    mockUploadXHR("att-503-1");
    const submitted: Array<{ text: string; attachments: string[] }> = [];
    let rejectSend: ((error: unknown) => void) | undefined;
    let rejectFirst: ((error: unknown) => void) | undefined;
    const view = render(
      h(
        Providers,
        null,
        h(Composer, {
          compact: true,
          conversation: true,
          channelId: "ch-rejected",
          draftKey: "ch-rejected",
          onSubmit: (draft) => {
            submitted.push({
              text: draft.text,
              attachments: draft.attachments.map(
                (attachment) =>
                  (attachment.metadata as { attachmentId?: string } | undefined)
                    ?.attachmentId ?? "",
              ),
            });
            if (submitted.length === 1) {
              return new Promise<void>((_resolve, reject) => {
                rejectSend = reject;
              });
            }
            if (submitted.length === 2) {
              return new Promise<void>((_resolve, reject) => {
                rejectFirst = reject;
              });
            }
            return undefined;
          },
        }),
      ),
    );
    const fileInput = view.getByLabelText("选择文件") as HTMLInputElement;
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });
    await waitFor(() => {
      expect(view.queryByLabelText("移除 notes.txt")).not.toBeNull();
    });
    const editor = view.container.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    ) as HTMLElement;
    typeInto(editor, "部署窗口里发不出去的消息");
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect(submitted[0]).toEqual({
      text: "部署窗口里发不出去的消息",
      attachments: ["att-503-1"],
    });
    // The attachment is riding the in-flight send and is hidden from the strip.
    await waitFor(() => {
      expect(view.queryByLabelText("移除 notes.txt")).toBeNull();
    });
    const rejection = await rejection503();
    expect(rejection).toBeInstanceOf(SendRejectedError);
    await act(async () => {
      rejectSend?.(rejection);
    });
    await waitFor(() => {
      expect(editor.textContent ?? "").toContain("部署窗口里发不出去的消息");
    });
    expect(editor.textContent ?? "").not.toContain("消息没有被接收");
    await waitFor(() => {
      expect(view.queryByLabelText("移除 notes.txt")).not.toBeNull();
    });
    act(() => {
      flushUiMemory();
    });
    const restoredDraft = threadUi("ch-rejected")?.draft;
    expect(restoredDraft).toBeDefined();
    expect(JSON.stringify(restoredDraft)).toContain("部署窗口里发不出去的消息");
    expect(threadUi("ch-rejected")?.restoredSend?.fullText).toBe(
      "部署窗口里发不出去的消息",
    );
    // Sending again carries both the restored text and the restored attachment.
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => {
      expect(submitted).toHaveLength(2);
    });
    expect(submitted[1]).toEqual({
      text: "部署窗口里发不出去的消息",
      attachments: ["att-503-1"],
    });
    await act(async () => {
      rejectFirst?.(new Error("done"));
    });
  });

  test("a send rejected while newer typing arrived keeps the restored text in front of the new input", async () => {
    let rejectSend: ((error: unknown) => void) | undefined;
    const view = render(
      h(
        Providers,
        null,
        h(Composer, {
          compact: true,
          conversation: true,
          draftKey: "ch-rejected-merge",
          onSubmit: () =>
            new Promise<void>((_resolve, reject) => {
              rejectSend = reject;
            }),
        }),
      ),
    );
    const editor = view.container.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    ) as HTMLElement;
    typeInto(editor, "失败的那句话");
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => {
      expect(rejectSend).toBeDefined();
    });
    await waitFor(() => {
      expect((editor.textContent ?? "").trim()).toBe("");
    });
    typeInto(editor, "失败后新打的内容");
    await waitFor(() => {
      expect(editor.textContent ?? "").toContain("失败后新打的内容");
    });
    const rejection = await rejection503();
    await act(async () => {
      rejectSend?.(rejection);
    });
    await waitFor(() => {
      expect(editor.textContent ?? "").toContain("失败的那句话");
    });
    const restored = (editor.textContent ?? "").trim();
    expect(restored).toBe("失败的那句话 失败后新打的内容");
    act(() => {
      flushUiMemory();
    });
    const pending = threadUi("ch-rejected-merge")?.draft;
    expect(pending).toBeDefined();
    expect(JSON.stringify(pending)).toContain("失败的那句话");
    expect(JSON.stringify(pending)).toContain("失败后新打的内容");
  });

  test("SendDeliveryUnknownError restores the original text like an explicit rejection does", async () => {
    for (const [draftKey, errorFactory] of [
      ["ch-restore-rejected", rejection503],
      [
        "ch-restore-uncertain",
        async () => new SendDeliveryUnknownError("消息是否送达尚未确认"),
      ],
    ] as const) {
      let rejectSend: ((error: unknown) => void) | undefined;
      const view = render(
        h(
          Providers,
          null,
          h(Composer, {
            compact: true,
            conversation: true,
            draftKey,
            onSubmit: () =>
              new Promise<void>((_resolve, reject) => {
                rejectSend = reject;
              }),
          }),
        ),
      );
      const editor = view.container.querySelector<HTMLElement>(
        '[contenteditable="true"]',
      ) as HTMLElement;
      typeInto(editor, "原文要原样恢复");
      fireEvent.keyDown(editor, { key: "Enter" });
      await waitFor(() => {
        expect(rejectSend).toBeDefined();
      });
      await act(async () => {
        rejectSend?.(await errorFactory());
      });
      await waitFor(() => {
        expect(editor.textContent ?? "").toContain("原文要原样恢复");
      });
      expect((editor.textContent ?? "").trim()).toBe("原文要原样恢复");
      act(() => {
        flushUiMemory();
      });
      expect(threadUi(draftKey)?.draft).toBeDefined();
      expect(JSON.stringify(threadUi(draftKey)?.draft)).toContain(
        "原文要原样恢复",
      );
      view.unmount();
      cleanup();
    }
  });
});
