import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { mergeWindowedMessages } from "@/components/channels/channel-chat";
import { TranscriptFindBar } from "@/components/channels/virtual-transcript";
import { buildChannelSearchQueryString } from "@/lib/channels/search";
import type { TranscriptDataLayer } from "@/lib/chat/transcript-data-layer";

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function msg(id: string, content: string): Message {
  return { id, role: "assistant", content } as Message;
}

describe("channel search client helpers & TranscriptFindBar", () => {
  test("buildChannelSearchQueryString serializes active filters and omits empty ones", () => {
    expect(buildChannelSearchQueryString("  PostgreSQL  ")).toBe(
      "q=PostgreSQL",
    );
    expect(
      buildChannelSearchQueryString("PostgreSQL", {
        channelId: "ch-1",
        agentId: "agent-code",
        role: "assistant",
        from: "2026-06-01T00:00:00.000Z",
        to: "2026-06-10T23:59:59.999Z",
        limit: 20,
      }),
    ).toBe(
      "q=PostgreSQL&channelId=ch-1&agentId=agent-code&role=assistant&from=2026-06-01T00%3A00%3A00.000Z&to=2026-06-10T23%3A59%3A59.999Z&limit=20",
    );
  });

  test("mergeWindowedMessages preserves strict chronological order across multiple anchor jumps", () => {
    const orderMap = new Map<string, number>([
      ["m-380", 380],
      ["m-381", 381],
    ]);
    const tail = [msg("m-380", "tail 1"), msg("m-381", "tail 2")];

    // Jump 1: around m-200
    const afterJump1 = mergeWindowedMessages(
      tail,
      [msg("m-199", "mid 1"), msg("m-200", "mid 2")],
      199,
      orderMap,
    );
    expect(afterJump1.map((m) => m.id)).toEqual([
      "m-199",
      "m-200",
      "m-380",
      "m-381",
    ]);

    // Jump 2: around m-50 (earlier than jump 1)
    const afterJump2 = mergeWindowedMessages(
      afterJump1,
      [msg("m-49", "early 1"), msg("m-50", "early 2")],
      49,
      orderMap,
    );
    expect(afterJump2.map((m) => m.id)).toEqual([
      "m-49",
      "m-50",
      "m-199",
      "m-200",
      "m-380",
      "m-381",
    ]);

    // Jump 3: around m-250 (between jump 1 and tail)
    const afterJump3 = mergeWindowedMessages(
      afterJump2,
      [msg("m-250", "later mid")],
      250,
      orderMap,
    );
    expect(afterJump3.map((m) => m.id)).toEqual([
      "m-49",
      "m-50",
      "m-199",
      "m-200",
      "m-250",
      "m-380",
      "m-381",
    ]);
  });

  test("TranscriptFindBar queries server history, opens match popover, and loads unloaded window on jump", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/channels/ch-long/search")) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                messageId: "m-tail",
                snippet: "Recent PostgreSQL index note",
                highlight: { start: 7, end: 17 },
                role: "assistant",
                agentId: "agent-code",
                createdAt: "2026-06-10T10:15:00Z",
              },
              {
                messageId: "m-old",
                snippet: "Earliest PostgreSQL decision from last week",
                highlight: { start: 9, end: 19 },
                role: "user",
                agentId: "agent-code",
                createdAt: "2026-06-01T10:12:00Z",
              },
            ],
            total: 2,
            hasMore: false,
            backfillComplete: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const loadedRequests: string[] = [];
    const scrolledIds: string[] = [];
    const viewportRef = createRef<HTMLDivElement>();
    const items = [{ id: "m-tail", text: "Recent PostgreSQL index note" }];
    const dataLayer: TranscriptDataLayer<{ id: string; text: string }> = {
      items,
      prependHistory: () => {},
      scrollToBottom: () => true,
      scrollToMessage: (id) => {
        scrolledIds.push(id);
        return true;
      },
    };
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={qc}>
        <div ref={viewportRef}>
          <div data-message-id="m-tail">Recent PostgreSQL index note</div>
        </div>
        <TranscriptFindBar
          channelId="ch-long"
          dataLayer={dataLayer}
          onClose={() => {}}
          onLoadMessageWindow={async (id) => {
            loadedRequests.push(id);
            return true;
          }}
          textOf={(row) => row.text}
          viewportRef={viewportRef}
        />
      </QueryClientProvider>,
    );

    const input = view.getByLabelText("查找");
    fireEvent.change(input, { target: { value: "PostgreSQL" } });

    await waitFor(() => {
      expect(view.getByTestId("transcript-find-count").textContent).toBe("2/2");
    });

    fireEvent.click(view.getByTestId("transcript-find-list-toggle"));
    const popoverItems = await view.findAllByTestId(
      "transcript-find-popover-item",
    );
    expect(popoverItems.length).toBe(2);

    // Click the older unloaded match (index 0 in chronological order)
    const firstItem = popoverItems[0];
    expect(firstItem).toBeDefined();
    if (firstItem) {
      fireEvent.click(firstItem);
    }
    await waitFor(() => {
      expect(loadedRequests).toContain("m-old");
    });
  });

  test("TranscriptFindBar falls back gracefully and shows inline notice on server error", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "search down" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const viewportRef = createRef<HTMLDivElement>();
    const items = [{ id: "m-local", text: "Local PostgreSQL match" }];
    const dataLayer: TranscriptDataLayer<{ id: string; text: string }> = {
      items,
      prependHistory: () => {},
      scrollToBottom: () => true,
      scrollToMessage: () => true,
    };
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={qc}>
        <div ref={viewportRef}>
          <div data-message-id="m-local">Local PostgreSQL match</div>
        </div>
        <TranscriptFindBar
          channelId="ch-err"
          dataLayer={dataLayer}
          onClose={() => {}}
          textOf={(row) => row.text}
          viewportRef={viewportRef}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(view.getByLabelText("查找"), {
      target: { value: "PostgreSQL" },
    });

    await waitFor(() => {
      expect(view.getByTestId("transcript-find-notice").textContent).toContain(
        "服务端搜索暂不可用",
      );
    });
    expect(view.getByTestId("transcript-find-count").textContent).toBe("1/1");
  });
});
