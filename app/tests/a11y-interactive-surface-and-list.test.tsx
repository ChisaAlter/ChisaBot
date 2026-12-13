import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { BotThreadHistoryDialog } from "@/components/agents/bot-thread-history";
import { ComputerView } from "@/components/computer/computer-view";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { ThemeProvider } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import {
  InteractiveSurface,
  InteractiveSurfaceActions,
} from "@/components/ui/interactive-surface";
import { botAvatarsQueryOptions } from "@/lib/agents/avatars";
import {
  ARTISTIC_WALLPAPER_PRESETS,
  removeCustomWallpaper,
  saveUploadedWallpaper,
  saveUploadedWallpaperSource,
  setCanvas,
  setWallpaperSource,
} from "@/lib/appearance";
import { botThreadHistoryQueryOptions } from "@/lib/conversations/bot-thread";
import {
  setWallpaperBackend,
  type WallpaperBackend,
  type WallpaperSourceRecord,
} from "@/lib/wallpaper-store";

const activeClients: QueryClient[] = [];
const originalFetch = globalThis.fetch;
const originalIntersectionObserver = globalThis.IntersectionObserver;
let restoreBackend: WallpaperBackend | null = null;

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.IntersectionObserver = originalIntersectionObserver;
  removeCustomWallpaper();
  setCanvas({ kind: "pure" });
  if (restoreBackend) {
    setWallpaperBackend(restoreBackend);
    restoreBackend = null;
  }
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

describe("InteractiveSurface sibling-overlay primitive", () => {
  test("renders primary native button and secondary buttons as siblings with zero nesting", () => {
    let primaryCalls = 0;
    let secondaryCalls = 0;

    const view = render(
      <InteractiveSurface
        data-testid="surface-root"
        onTrigger={() => {
          primaryCalls += 1;
        }}
        triggerLabel="打开卡片"
        triggerTestId="surface-trigger"
      >
        <div className="pointer-events-none relative">{"卡片内容"}</div>
        <InteractiveSurfaceActions>
          <Button
            data-testid="surface-secondary"
            onClick={() => {
              secondaryCalls += 1;
            }}
            size="sm"
            type="button"
          >
            {"次要操作"}
          </Button>
        </InteractiveSurfaceActions>
      </InteractiveSurface>,
    );

    const root = view.getByTestId("surface-root");
    const trigger = view.getByTestId("surface-trigger");
    const secondary = view.getByTestId("surface-secondary");

    expect(root.getAttribute("role")).toBeNull();
    expect(trigger.tagName).toBe("BUTTON");
    expect(secondary.tagName).toBe("BUTTON");
    expect(trigger.contains(secondary)).toBe(false);
    expect(secondary.contains(trigger)).toBe(false);

    fireEvent.click(secondary);
    expect(secondaryCalls).toBe(1);
    expect(primaryCalls).toBe(0);

    fireEvent.click(trigger);
    expect(primaryCalls).toBe(1);
  });
});

describe("AppearancePreferences wallpaper dropzone accessibility", () => {
  test("uses InteractiveSurface without nested buttons and secondary buttons never trigger file input", async () => {
    let storedImage: string | null = null;
    let storedSource: WallpaperSourceRecord | null = null;
    restoreBackend = setWallpaperBackend({
      async get() {
        return storedImage;
      },
      async put(dataUrl) {
        storedImage = dataUrl;
      },
      async remove() {
        storedImage = null;
      },
      async getSource() {
        return storedSource;
      },
      async putSource(record) {
        storedSource = record;
      },
      async removeSource() {
        storedSource = null;
      },
    });

    setCanvas({
      kind: "wallpaper",
      source: "custom",
      blur: 0,
      scrim: 0,
    });
    await saveUploadedWallpaper("data:image/png;base64,iVBORw0KGgo=");
    await saveUploadedWallpaperSource({
      sourceDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      rect: { x: 0, y: 0, width: 1, height: 1 },
      preset: "16:9",
    });
    const firstPreset = ARTISTIC_WALLPAPER_PRESETS[0];
    if (firstPreset) setWallpaperSource(firstPreset.id);

    const view = render(
      <ThemeProvider>
        <AppearancePreferences />
      </ThemeProvider>,
    );

    const dropzone = view.getByTestId("wallpaper-upload-dropzone");
    expect(dropzone.getAttribute("role")).toBeNull();
    expect(dropzone.getAttribute("tabindex")).toBeNull();

    const trigger = view.getByTestId("wallpaper-upload-trigger");
    const activateBtn = view.getByTestId("wallpaper-custom-activate");
    const recropBtn = await waitFor(() =>
      view.getByTestId("wallpaper-custom-recrop"),
    );
    const removeBtn = view.getByTestId("wallpaper-custom-remove");

    expect(trigger.tagName).toBe("BUTTON");
    for (const btn of [activateBtn, recropBtn, removeBtn]) {
      expect(btn.tagName).toBe("BUTTON");
      expect(trigger.contains(btn)).toBe(false);
    }

    const fileInput = view.container.querySelector<HTMLInputElement>(
      'input[type="file"]',
    );
    expect(fileInput).not.toBeNull();
    let fileClickCount = 0;
    if (fileInput) {
      fileInput.click = () => {
        fileClickCount += 1;
      };
    }

    // Pressing Enter/Space or clicking secondary controls must not open the file picker.
    fireEvent.keyDown(activateBtn, { key: "Enter" });
    fireEvent.keyDown(activateBtn, { key: " " });
    fireEvent.click(activateBtn);
    expect(fileClickCount).toBe(0);

    fireEvent.keyDown(recropBtn, { key: "Enter" });
    fireEvent.keyDown(recropBtn, { key: " " });
    expect(fileClickCount).toBe(0);

    // Clicking the primary stretched trigger opens the file picker.
    fireEvent.click(trigger);
    expect(fileClickCount).toBe(1);

    // Clicking remove must not open the file picker.
    fireEvent.keyDown(removeBtn, { key: "Enter" });
    fireEvent.keyDown(removeBtn, { key: " " });
    fireEvent.click(removeBtn);
    expect(fileClickCount).toBe(1);
  });
});

describe("ComputerView inline preview sibling buttons", () => {
  test("renders full-size trigger and retry button as sibling native buttons when screenshot fails", async () => {
    globalThis.IntersectionObserver = class {
      private readonly cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb(
          [
            {
              isIntersecting: true,
              target,
            } as IntersectionObserverEntry,
          ],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    activeClients.push(client);
    client.setQueryData(botAvatarsQueryOptions().queryKey, {});

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/control")) {
        return new Response(
          JSON.stringify({
            holder: "bot",
            requested: false,
            reason: null,
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ error: "无法连接浏览器画面" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <QueryClientProvider client={client}>
        <ComputerView active computerId="bot-preview-test" name="助手" />
      </QueryClientProvider>,
    );

    const retryBtn = await waitFor(
      () => view.getByRole("button", { name: "重试" }),
      { timeout: 3000 },
    );
    const fullSizeBtn = view.getByRole("button", {
      name: "打开助手屏幕全尺寸",
    });

    expect(fullSizeBtn.tagName).toBe("BUTTON");
    expect(retryBtn.tagName).toBe("BUTTON");
    expect(fullSizeBtn.contains(retryBtn)).toBe(false);
    expect(retryBtn.contains(fullSizeBtn)).toBe(false);
    expect(
      view.container.querySelector('[role="button"]'),
    ).toBeNull();

    // Clicking retry must not open the full-size modal dialog.
    fireEvent.click(retryBtn);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("BotThreadHistoryDialog semantic list", () => {
  async function renderHistoryDialog(
    threads: Array<{
      threadId: string;
      title: string;
      messages: number;
      updatedAt: string;
    }>,
    currentThreadId?: string,
  ) {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    activeClients.push(client);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ threads }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    client.setQueryData(
      botThreadHistoryQueryOptions("bot-1").queryKey,
      threads,
    );

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => (
        <BotThreadHistoryDialog
          agentId="bot-1"
          currentThreadId={currentThreadId}
          onOpenChange={() => undefined}
          onPick={() => undefined}
          open
        />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    return render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  test("renders populated threads inside semantic ul/li with native buttons and aria-current", async () => {
    const view = await renderHistoryDialog(
      [
        {
          threadId: "t-1",
          title: "需求拆解",
          messages: 12,
          updatedAt: new Date().toISOString(),
        },
        {
          threadId: "t-2",
          title: "上线排查",
          messages: 4,
          updatedAt: new Date().toISOString(),
        },
      ],
      "t-1",
    );

    await waitFor(() => {
      expect(view.getByRole("list", { name: "历史对话列表" })).toBeTruthy();
    });

    const list = view.getByRole("list", { name: "历史对话列表" });
    expect(list.tagName).toBe("UL");
    const items = Array.from(list.querySelectorAll(":scope > li"));
    expect(items).toHaveLength(2);

    const buttons = items.map((li) => li.querySelector("button"));
    expect(buttons.every((btn) => btn !== null && btn.type === "button")).toBe(
      true,
    );
    expect(buttons.every((btn) => btn?.getAttribute("role") === null)).toBe(
      true,
    );
    expect(buttons[0]?.getAttribute("aria-current")).toBe("true");
    expect(buttons[1]?.getAttribute("aria-current")).toBeNull();
  });

  test("renders empty state outside ul list element", async () => {
    const view = await renderHistoryDialog([]);
    await waitFor(() => {
      expect(view.getByText("还没有别的对话。")).toBeTruthy();
    });
    expect(document.querySelector("ul.bot-history-list")).toBeNull();
  });
});
