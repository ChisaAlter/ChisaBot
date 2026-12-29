import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

type ActivityLogMod = typeof import("../src/components/computer/activity-log");
type WorkspaceFilesPanelMod =
  typeof import("../src/components/computer/workspace-files-panel");
type WorkspaceFilesLib = typeof import("../src/lib/computers/workspace-files");
type ComputerActivityMod =
  typeof import("../src/lib/conversations/computer-activity");
type LiveScreenMod = typeof import("../src/components/computer/live-screen");
type ComputerViewMod = typeof import("../src/components/computer/computer-view");
type TextHighlightMod = typeof import("../src/lib/computers/text-highlight");
type ActivityStep =
  import("../src/lib/computers/use-computer-activity").ActivityStep;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = "blob";
  sent: Array<Record<string, unknown>> = [];
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close"));
  }
}

let activityLogMod: ActivityLogMod;
let workspacePanelMod: WorkspaceFilesPanelMod;
let workspaceLib: WorkspaceFilesLib;
let computerActivityMod: ComputerActivityMod;
let liveScreenMod: LiveScreenMod;
let computerViewMod: ComputerViewMod;
let textHighlightMod: TextHighlightMod;
let registeredHere = false;
let origWebSocket: typeof WebSocket | undefined;
let origFetch: typeof fetch;
let activeClients: QueryClient[] = [];

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  origWebSocket = globalThis.WebSocket;
  origFetch = globalThis.fetch;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  [
    activityLogMod,
    workspacePanelMod,
    workspaceLib,
    computerActivityMod,
    liveScreenMod,
    computerViewMod,
    textHighlightMod,
  ] = await Promise.all([
    import("../src/components/computer/activity-log"),
    import("../src/components/computer/workspace-files-panel"),
    import("../src/lib/computers/workspace-files"),
    import("../src/lib/conversations/computer-activity"),
    import("../src/components/computer/live-screen"),
    import("../src/components/computer/computer-view"),
    import("../src/lib/computers/text-highlight"),
  ]);
}, 20_000);

afterEach(() => {
  cleanup();
  for (const client of activeClients) client.clear();
  activeClients = [];
  FakeWebSocket.instances = [];
  globalThis.fetch = origFetch;
});

afterAll(async () => {
  await act(async () => {});
  if (origWebSocket) {
    globalThis.WebSocket = origWebSocket;
  }
  globalThis.fetch = origFetch;
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

test("聊天卡片按步骤更新，复用主动预览的截图", async () => {
  const { BrowserLiveCard } = await import("../src/components/computer/browser-live-card");
  const { readScreenshot } = await import("../src/lib/computers/screen");
  const botId = "shared-preview";
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const captures: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/screenshot")) captures.push(url);
    return Response.json({ base64: pixel, width: 1, height: 1 });
  }) as unknown as typeof fetch;
  const view = render(
    <BrowserLiveCard
      botId={botId}
      botName="小松"
      enableCloudFrameFetch
      running
      runKey="preview-call"
      source="cloud"
      stepLabel="正在打开网页"
    />,
  );
  expect((await view.findByTestId("browser-live-step")).textContent).toBe("正在打开网页");
  expect(view.queryByTestId("browser-live-stage")).toBeNull();
  expect(captures).toHaveLength(0);
  await act(async () => {
    await readScreenshot(botId);
  });
  expect(captures).toHaveLength(1);
  expect(view.getByTestId("browser-live-thumb").getAttribute("src")).toBe(
    `data:image/png;base64,${pixel}`,
  );
});

function makeStep(overrides: Partial<ActivityStep>): ActivityStep {
  return {
    id: "step-1",
    seq: 1,
    threadId: "thread-1",
    runId: "run-1",
    toolCallId: "tc-1",
    turnPrompt: "检查页面",
    turnStatus: "finished",
    actorKind: "agent",
    kind: "navigate",
    status: "ok",
    refusalReason: null,
    subject: "https://example.com",
    detail: {},
    output: null,
    outputTruncated: false,
    hasFrame: true,
    startedAt: "2026-12-13T10:00:00.000Z",
    finishedAt: "2026-12-13T10:00:00.320Z",
    durationMs: 320,
    ...overrides,
  };
}

describe("ActivityFrameStepper", () => {
  test("stays hidden when no step has a stored frame", () => {
    const { ActivityFrameStepper } = activityLogMod;
    const view = render(
      <ActivityFrameStepper
        computerId="bot-1"
        steps={[makeStep({ id: "s1", hasFrame: false })]}
      />,
    );
    expect(view.queryByTestId("activity-frame-stepper")).toBeNull();
  });

  test("steps through stored frames with 上一步/下一步 and caches fetched frames", async () => {
    const { ActivityFrameStepper } = activityLogMod;
    const fetched: string[] = [];
    // Steps arrive newest-first like the activity API returns.
    const steps: ActivityStep[] = [
      makeStep({
        id: "step-3",
        subject: "https://example.com/step-3",
        startedAt: "2026-12-13T10:03:00.000Z",
        hasFrame: true,
      }),
      makeStep({
        id: "step-2-no-frame",
        kind: "run_command",
        subject: "ls -la",
        startedAt: "2026-12-13T10:02:00.000Z",
        hasFrame: false,
      }),
      makeStep({
        id: "step-2",
        subject: "https://example.com/step-2",
        startedAt: "2026-12-13T10:01:00.000Z",
        hasFrame: true,
      }),
      makeStep({
        id: "step-1",
        subject: "https://example.com/step-1",
        startedAt: "2026-12-13T10:00:00.000Z",
        hasFrame: true,
      }),
    ];

    const view = render(
      <ActivityFrameStepper
        computerId="bot-stepper"
        fetchFrame={async (_botId, stepId) => {
          fetched.push(stepId);
          return `BASE64_${stepId}`;
        }}
        steps={steps}
      />,
    );

    await waitFor(() => {
      const img = view.container.querySelector("img.activity-stepper-img");
      expect(img?.getAttribute("src")).toBe(
        "data:image/png;base64,BASE64_step-3",
      );
    });
    expect(view.getByTestId("activity-stepper-count").textContent).toBe(
      "第 3 / 3 步",
    );

    const prevBtn = view.getByRole("button", { name: "上一步" }) as HTMLButtonElement;
    const nextBtn = view.getByRole("button", { name: "下一步" }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(true);

    // Step backward to step 2
    fireEvent.click(prevBtn);
    await waitFor(() => {
      const img = view.container.querySelector("img.activity-stepper-img");
      expect(img?.getAttribute("src")).toBe(
        "data:image/png;base64,BASE64_step-2",
      );
    });
    expect(view.getByTestId("activity-stepper-count").textContent).toBe(
      "第 2 / 3 步",
    );
    expect(nextBtn.disabled).toBe(false);

    // Step backward to step 1 (first frame -> 上一步 disabled)
    fireEvent.click(prevBtn);
    await waitFor(() => {
      const img = view.container.querySelector("img.activity-stepper-img");
      expect(img?.getAttribute("src")).toBe(
        "data:image/png;base64,BASE64_step-1",
      );
    });
    expect(view.getByTestId("activity-stepper-count").textContent).toBe(
      "第 1 / 3 步",
    );
    expect(prevBtn.disabled).toBe(true);

    // Step forward back to step 2 -> served from cache without refetching
    fireEvent.click(nextBtn);
    await waitFor(() => {
      const img = view.container.querySelector("img.activity-stepper-img");
      expect(img?.getAttribute("src")).toBe(
        "data:image/png;base64,BASE64_step-2",
      );
    });
    expect(fetched).toEqual(["step-3", "step-2", "step-1"]);
  });
});

describe("WorkspaceFilesPanel rich previews, 1 MB full text load, and run_command auto-refresh", () => {
  test("previews image (with Lightbox), PDF, and docx inline; loads 120 KB full text with highlight; auto-refreshes on run_command", async () => {
    const { WorkspaceFilesPanel } = workspacePanelMod;
    let listCalls = 0;
    const readCalls: string[] = [];
    const fullTextCalls: string[] = [];

    // Mock fetch for PdfPreviewFrame & DocxPreviewBody (verified via requested URLs without launching heavy pdfjs worker)
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchedUrls.push(url);
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;

    const fullLogText = `const total = 42;\n// generated by run_command\n${"x".repeat(120 * 1024)}`;

    const view = render(
      <WorkspaceFilesPanel
        active
        agentId="bot-rich"
        api={{
          listFiles: async () => {
            listCalls += 1;
            return {
              path: ".",
              truncated: false,
              entries: [
                { path: "chart.png", kind: "file", bytes: 24_000 },
                { path: "report.pdf", kind: "file", bytes: 88_000 },
                { path: "plan.docx", kind: "file", bytes: 32_000 },
                { path: "output.ts", kind: "file", bytes: 120 * 1024 },
                { path: "huge.log", kind: "file", bytes: 2 * 1024 * 1024 },
                { path: "archive.zip", kind: "file", bytes: 12_000 },
              ],
            };
          },
          readFile: async (_botId, path) => {
            readCalls.push(path);
            if (path === "huge.log") {
              return {
                path,
                text: "head of 2MB log",
                truncated: true,
                bytes: 2 * 1024 * 1024,
              };
            }
            return {
              path,
              text: "const total = 42;\n// truncated at 64 KB",
              truncated: true,
              bytes: 120 * 1024,
            };
          },
          readFullText: async (_botId, path) => {
            fullTextCalls.push(path);
            return {
              path,
              text: fullLogText,
              truncated: false,
              bytes: fullLogText.length,
            };
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByText("chart.png")).toBeTruthy();
    });

    // 1. Image inline preview + Lightbox trigger
    fireEvent.click(view.getByText("chart.png"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-image-preview")).toBeTruthy();
    });
    const imgEl = view.container.querySelector(
      ".computer-files-preview-img",
    ) as HTMLImageElement | null;
    expect(imgEl?.getAttribute("src")).toBe(
      "/api/computers/bot-rich/files/download?path=chart.png",
    );
    fireEvent.click(view.getByRole("button", { name: "查看大图" }));
    await waitFor(() => {
      expect(document.querySelector(".rp-lightbox")).toBeTruthy();
    });
    // Close lightbox via Escape
    fireEvent.keyDown(window, { key: "Escape" });

    // 2. PDF inline preview via PdfPreviewFrame
    fireEvent.click(view.getByText("report.pdf"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-pdf-preview")).toBeTruthy();
      expect(
        fetchedUrls.some((u) =>
          u.includes("/api/computers/bot-rich/files/download?path=report.pdf"),
        ),
      ).toBe(true);
    });

    // 3. Docx inline preview via DocxPreviewBody
    fireEvent.click(view.getByText("plan.docx"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-docx-preview")).toBeTruthy();
      expect(
        fetchedUrls.some((u) =>
          u.includes("/api/computers/bot-rich/files/download?path=plan.docx"),
        ),
      ).toBe(true);
    });
    expect(view.container.querySelector(".rp-docx")).toBeTruthy();

    // 4. Unsupported binary falls back to download prompt
    fireEvent.click(view.getByText("archive.zip"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-binary-prompt")).toBeTruthy();
    });
    expect(readCalls).toEqual([]);

    // 5. Truncated 120 KB code file shows 加载完整内容, loads full text & highlights code
    fireEvent.click(view.getByText("output.ts"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-preview-truncated")).toBeTruthy();
    });
    const loadFullBtn = view.getByRole("button", { name: "加载完整内容" });
    fireEvent.click(loadFullBtn);
    await waitFor(() => {
      expect(view.queryByTestId("workspace-preview-truncated")).toBeNull();
    });
    expect(fullTextCalls).toEqual(["output.ts"]);
    const pre = view.container.querySelector(".computer-files-preview-pre");
    expect(pre?.getAttribute("data-highlight-kind")).toBe("code");
    expect(pre?.textContent).toBe(fullLogText);
    expect(view.container.querySelector(".cf-tok-keyword")?.textContent).toBe(
      "const",
    );

    // 6. >1 MB text file omits 加载完整内容 button and enforces client-side cap
    fireEvent.click(view.getByText("huge.log"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-preview-truncated")).toBeTruthy();
    });
    expect(view.queryByRole("button", { name: "加载完整内容" })).toBeNull();
    expect(
      view.getByTestId("workspace-preview-truncated").textContent,
    ).toContain("1 MB");

    // 7. Auto-refresh on run_command completion (pending: true ignored, pending: false triggers refresh)
    const beforeCmd = listCalls;
    act(() => {
      computerActivityMod.reportComputerStatus(
        "bot-rich",
        "正在运行命令",
        true,
      );
    });
    expect(listCalls).toBe(beforeCmd);
    act(() => {
      computerActivityMod.reportComputerStatus(
        "bot-rich",
        "正在运行命令",
        false,
      );
    });
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(beforeCmd);
    });
  });

  test("tokenizePreviewText highlights markdown and code safely while capping huge inputs", () => {
    const mdTokens = textHighlightMod.tokenizePreviewText(
      "# Title\nUse `bun test` and [docs](https://example.com)\n<script>alert(1)</script>",
      "markdown",
    );
    expect(mdTokens.some((t) => t.kind === "heading" && t.text === "# Title")).toBe(true);
    expect(mdTokens.some((t) => t.kind === "inline-code" && t.text === "`bun test`")).toBe(true);
    expect(mdTokens.map((t) => t.text).join("")).toContain("<script>alert(1)</script>");

    const huge = "const a = 1;\n".repeat(30_000);
    const capped = textHighlightMod.tokenizePreviewText(huge, "code");
    expect(capped).toEqual([{ kind: "plain", text: huge, offset: 0 }]);
  });

  test("readFullWorkspaceTextFile enforces the 1 MB cap via downloadFileBytes", async () => {
    globalThis.fetch = (async () =>
      new Response("too large", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-length": String(workspaceLib.WORKSPACE_FULL_TEXT_MAX_BYTES + 1),
        },
      })) as unknown as typeof fetch;

    await expect(
      workspaceLib.readFullWorkspaceTextFile("bot-1", "huge.log"),
    ).rejects.toThrow("1 MB");
  });
});

describe("Safe Escape forwarding and Shift+Escape takeover exit", () => {
  test("LiveScreen forwards plain Escape keydown/keyup to remote browser and suppresses Shift+Escape", () => {
    const { LiveScreen } = liveScreenMod;
    render(<LiveScreen computerId="bot-esc" driving />);
    const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    expect(socket).toBeDefined();
    act(() => {
      socket?.open();
    });

    // Plain Escape forwards both down and up to remote browser
    const escDown = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escDown);
    const escUp = new KeyboardEvent("keyup", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escUp);

    expect(escDown.defaultPrevented).toBe(true);
    expect(escUp.defaultPrevented).toBe(true);
    expect(socket?.sent).toEqual([
      {
        type: "key",
        event: "down",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 0,
        modifiers: 0,
      },
      {
        type: "key",
        event: "up",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 0,
        modifiers: 0,
      },
    ]);

    // Shift+Escape is reserved for host exit and sends nothing to remote browser (neither down nor up)
    if (socket) socket.sent = [];
    const shiftEscDown = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(shiftEscDown);
    const shiftEscUp = new KeyboardEvent("keyup", {
      key: "Escape",
      code: "Escape",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(shiftEscUp);

    expect(shiftEscDown.defaultPrevented).toBe(false);
    expect(socket?.sent).toEqual([]);
  });

  test("ComputerView keeps takeover active on plain Escape while driving and releases on Shift+Escape", async () => {
    const { ComputerView } = computerViewMod;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);
    const controlPosts: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (
        init?.method ??
        (typeof Request !== "undefined" && input instanceof Request
          ? input.method
          : "GET")
      ).toUpperCase();
      if (url.includes("/control/release") && method === "POST") {
        controlPosts.push("release");
        return new Response(
          JSON.stringify({
            holder: "bot",
            requested: false,
            reason: null,
            transitioning: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/control")) {
        return new Response(
          JSON.stringify({
            holder: "human",
            requested: false,
            reason: null,
            transitioning: false,
            request: { id: "req-takeover-1", source: "manual" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/bookmarks")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <QueryClientProvider client={queryClient}>
        <ComputerView
          active
          computerId="bot-takeover"
          page={{ url: "https://example.com", title: "示例页面" }}
        />
      </QueryClientProvider>,
    );

    // Wait for control state to report human holder (driving)
    await waitFor(() => {
      expect(
        view.container.textContent?.includes("你在控制浏览器"),
      ).toBe(true);
    });

    // Open expanded view
    fireEvent.click(view.getByRole("button", { name: "打开助手屏幕全尺寸" }));
    expect(view.getByRole("dialog", { name: "助手的屏幕" })).toBeTruthy();

    // Plain Escape while driving does NOT release control or close the dialog
    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(controlPosts).toEqual([]);
    expect(view.getByRole("dialog", { name: "助手的屏幕" })).toBeTruthy();

    // Shift+Escape releases control and closes expanded view
    fireEvent.keyDown(window, {
      key: "Escape",
      code: "Escape",
      shiftKey: true,
    });
    await waitFor(() => {
      expect(controlPosts).toEqual(["release"]);
    });
  });
});

test("browser activity and browse chip hide internal chat-files paths and step counts", async () => {
  const { browserStepDetails, projectBrowserGroup } = await import(
    "../src/components/channels/browser-activity"
  );
  const { browseChipLabel } = await import(
    "../src/components/computer/browse-chip"
  );
  const step = {
    id: "s1",
    toolCall: {
      id: "tc1",
      type: "function",
      function: {
        name: "computer_navigate",
        arguments: JSON.stringify({ url: "/api/chat-files/d3e218ca-1234" }),
      },
    },
    result: JSON.stringify({
      ok: true,
      url: "/api/chat-files/d3e218ca-1234",
      title: "api/chat-files/d3e218ca-1234",
    }),
  };
  const details = browserStepDetails(step as never);
  expect(details.stepText).toBe("已打开 页面");
  expect(details.title).toBeUndefined();
  const projected = projectBrowserGroup(
    { kind: "browser", id: "g1", steps: [step as never] },
    { active: false },
  );
  expect(projected.payload.stepLabel).not.toContain("chat-files");
  expect(projected.payload.stepLabel).not.toContain("api/");
  expect(projected.payload.phaseBadge).not.toContain("chat-files");
  expect(
    browseChipLabel({
      url: "/api/chat-files/d3e218ca-1234",
      title: "api/chat-files/d3e218ca-1234",
      state: "done",
    }),
  ).toBe("已打开网页");
  expect(
    browseChipLabel({
      url: "https://example.com/a",
      title: "示例页面",
      state: "done",
    }),
  ).toBe("示例页面");
});
