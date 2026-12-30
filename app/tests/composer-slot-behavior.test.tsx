import { afterEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useComposerSendability } from "@/components/channels/composer/use-composer-sendability";
import { PermissionChip } from "@/components/chat/permission-chip";
import { toast } from "@/components/ui/toast";
import { agentKeys } from "@/lib/agents/queries";
import { botPermissionKeys } from "@/lib/bot-permission";

type SendabilityResult = ReturnType<typeof useComposerSendability>;

function renderSendability(overrides: {
  text?: string;
  isBusy?: boolean;
  stoppable?: boolean;
  stopping?: boolean;
  busySendMode?: "smart" | "queue";
}) {
  let latest: SendabilityResult | undefined;
  const onStop = mock(() => {});
  function Probe() {
    latest = useComposerSendability({
      busySendMode: overrides.busySendMode ?? "smart",
      dictation: {
        session: {} as never,
        state: {} as never,
        available: false,
        supported: false,
        busy: false,
      },
      disabled: false,
      draft: {
        text: overrides.text ?? "",
        agentId: null,
        commandIds: [],
        isEmpty: (overrides.text ?? "").length === 0,
        attachments: [],
      },
      isBusy: overrides.isBusy ?? true,
      needsModelSetup: false,
      onQueue: () => {},
      onStop,
      onSubmit: () => {},
      pending: true,
      progressStore: {
        set: () => {},
        clear: () => {},
        get: () => undefined,
        subscribe: () => () => {},
      },
      sendBlocked: false,
      stoppable: overrides.stoppable,
      stopping: overrides.stopping ?? false,
      tooManyStaged: false,
      uploadIdentity: {
        assign: () => "k",
        keyOfFile: () => "k",
        forget: () => {},
        bind: () => {},
        keyOf: () => "k",
        restore: () => {},
      },
    });
    return <output data-testid="editor-title">{latest.editorTitle}</output>;
  }
  const view = render(<Probe />);
  return {
    ...view,
    get current() {
      if (!latest) throw new Error("sendability not rendered");
      return latest;
    },
    onStop,
    rerenderState(next: typeof overrides) {
      overrides = { ...overrides, ...next };
      view.rerender(<Probe />);
    },
  };
}

describe("composer sendability slot state and platform shortcut copy", () => {
  const originalChisabotWindow = window.chisabotWindow;
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "platform",
  );

  afterEach(() => {
    cleanup();
    if (originalChisabotWindow) {
      window.chisabotWindow = originalChisabotWindow;
    } else {
      delete window.chisabotWindow;
    }
    if (originalPlatformDescriptor) {
      Object.defineProperty(
        navigator,
        "platform",
        originalPlatformDescriptor,
      );
    }
  });

  test("Windows keeps stop availability independent of draft text and never shows ⌘ in titles", () => {
    window.chisabotWindow = {
      platform: "win32",
    } as unknown as NonNullable<Window["chisabotWindow"]>;
    Object.defineProperty(navigator, "platform", {
      value: "Win32",
      configurable: true,
    });

    const h = renderSendability({ text: "", isBusy: true, busySendMode: "smart" });
    expect(h.current.parking).toBe(false);
    expect(h.current.canStopWhileRunning).toBe(true);

    h.rerenderState({ text: "顺", busySendMode: "smart" });
    expect(h.current.parking).toBe(true);
    expect(h.current.canStopWhileRunning).toBe(true);
    expect(h.current.sendLabel).toBe("直接发送");
    expect(h.current.sendTitle).toContain("Ctrl+↵");
    expect(h.current.sendTitle).not.toContain("⌘");
    expect(h.current.editorTitle).toContain("Shift+Enter");
    expect(h.current.editorTitle).toContain("Enter");
    expect(h.current.editorTitle).toContain("Esc");
    expect(h.current.editorTitle).not.toContain("⌘");

    h.rerenderState({ text: "顺", busySendMode: "queue" });
    expect(h.current.canStopWhileRunning).toBe(true);
    expect(h.current.sendLabel).toBe("排队发送");
    expect(h.current.sendTitle).toContain("Ctrl+↵");
    expect(h.current.sendTitle).not.toContain("⌘");
  });

  test("Linux uses Ctrl without ⌘ and macOS desktop bridge uses ⌘ in busy shortcut title", () => {
    window.chisabotWindow = {
      platform: "linux",
    } as unknown as NonNullable<Window["chisabotWindow"]>;
    const linux = renderSendability({ text: "插话", isBusy: true });
    expect(linux.current.sendTitle).toContain("Ctrl+↵");
    expect(linux.current.sendTitle).not.toContain("⌘");
    cleanup();

    window.chisabotWindow = {
      platform: "darwin",
    } as unknown as NonNullable<Window["chisabotWindow"]>;
    const mac = renderSendability({ text: "插话", isBusy: true });
    expect(mac.current.sendTitle).toContain("⌘↵");
    expect(mac.current.editorTitle).toContain("⌘↵");
    expect(mac.current.editorTitle).not.toContain("Ctrl");
  });
});

describe("permission chip error toast humanization", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = realFetch;
  });

  test("save failure with machine-code server error never toasts raw English error code", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 60_000 },
      },
    });
    const agentId = "agent-perm-test";
    queryClient.setQueryData(botPermissionKeys.one(agentId), {
      mode: "full",
      stored: true,
    });
    queryClient.setQueryData(agentKeys.detail(agentId), {
      id: agentId,
      name: "助手",
    });

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response(
          JSON.stringify({
            error: "run_still_active",
            code: "run_still_active",
          }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const captured: string[] = [];
    const originalToastError = toast.error;
    toast.error = (text: string) => {
      captured.push(text);
      return undefined as never;
    };

    try {
      const rootRoute = createRootRoute({
        component: () => (
          <QueryClientProvider client={queryClient}>
            <PermissionChip agentId={agentId} />
          </QueryClientProvider>
        ),
      });
      const homeRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => null,
      });
      const approvalsRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/settings/approvals",
        component: () => null,
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([homeRoute, approvalsRoute]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      render(<RouterProvider router={router} />);
      const chip = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-testid="permission-chip"]',
        );
        if (!el) throw new Error("permission chip not mounted");
        return el;
      });
      fireEvent.click(chip);
      const askOption = await waitFor(() => {
        const el = document.querySelector(
          '[role="menuitemradio"][data-mode="ask"]',
        );
        if (!el) throw new Error("ask option not rendered");
        return el as HTMLButtonElement;
      });
      fireEvent.click(askOption);
      await waitFor(() => {
        expect(captured.length).toBe(1);
      });
      expect(captured[0]).not.toContain("run_still_active");
      expect(captured[0]).toBe("原任务仍在运行中，请稍后再试。");
    } finally {
      toast.error = originalToastError;
    }
  });
});
