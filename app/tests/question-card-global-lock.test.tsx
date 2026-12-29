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
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";
import { agentKeys } from "@/lib/agents/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import { confirmationPageQueryOptions } from "@/lib/confirmations";
import { taskCenterKeys } from "@/lib/task-center-api";

type Mods = {
  PendingQuestion: typeof import("../src/components/approvals/pending-question").PendingQuestion;
  PendingInbox: typeof import("../src/components/approvals/inbox").PendingInbox;
  Toaster: typeof import("../src/components/ui/toast").Toaster;
  resetToastsForTest: typeof import("../src/components/ui/toast").resetToastsForTest;
};

let mod: Mods;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
let fetchLogs: Array<{
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}> = [];
let fetchResponder: (
  url: string,
  method: string,
  body: Record<string, unknown> | null,
) => Response | Promise<Response> = () => Response.json({ ok: true });

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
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

function makeQuestion(overrides: Record<string, unknown> = {}) {
  return {
    id: "q-1",
    botId: "bot-1",
    threadId: "th-1",
    channelId: "ch-1",
    question: "要选哪个方案？",
    createdAt: "2026-12-23T00:00:00.000Z",
    answerState: "open" as const,
    submissionExpiresAt: null,
    ...overrides,
  };
}

function inboxData(questions: ReturnType<typeof makeQuestion>[]) {
  return {
    enabled: true,
    requests: [],
    rules: [],
    teamRules: [],
    questions,
  };
}

beforeAll(async () => {
  const [pending, inbox, toast] = await Promise.all([
    import("../src/components/approvals/pending-question"),
    import("../src/components/approvals/inbox"),
    import("../src/components/ui/toast"),
  ]);
  mod = {
    PendingQuestion: pending.PendingQuestion,
    PendingInbox: inbox.PendingInbox,
    Toaster: toast.Toaster,
    resetToastsForTest: toast.resetToastsForTest,
  };
});

beforeEach(() => {
  fetchLogs = [];
  fetchResponder = () => Response.json({ ok: true });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    fetchLogs.push({ url, method, body });
    return fetchResponder(url, method, body);
  }) as unknown as typeof fetch;
  mod.resetToastsForTest();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  mod.resetToastsForTest();
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("question card global lock", () => {
  test("server 'submitting' state stays locked after switching chats and remounting", async () => {
    const client = createTestClient();
    const locked = makeQuestion({ answerState: "submitting" });
    client.setQueryData(["approvals"], inboxData([locked]));
    fetchResponder = (url) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData([locked]));
      }
      return Response.json({ ok: true });
    };
    const first = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await first.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(
      (first.getByRole("button", { name: "发送中…" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (first.getByRole("button", { name: "不用回答了" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(first.getByTestId("question-submitting").textContent).toContain(
      "答案已提交，正在传输…",
    );

    first.unmount();
    const second = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const remounted = (await second.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    expect(remounted.disabled).toBe(true);
    expect(second.getByTestId("question-submitting").textContent).toContain(
      "答案已提交，正在传输…",
    );
  });

  test("an in-flight submit locks the card across remount and closes when accepted", async () => {
    const client = createTestClient();
    let questions = [makeQuestion()];
    let resolveRespond: (response: Response) => void = () => {};
    const respondGate = new Promise<Response>((resolve) => {
      resolveRespond = resolve;
    });
    client.setQueryData(["approvals"], inboxData(questions));
    fetchResponder = (url) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/api/approvals/questions/q-1/respond")) {
        return respondGate;
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData(questions));
      }
      return Response.json({ ok: true });
    };
    const first = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await first.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "方案甲" } });
    fireEvent.click(first.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(
        fetchLogs.some((log) => log.url.includes("/questions/q-1/respond")),
      ).toBe(true);
    });
    first.unmount();

    // The server now reports the shared lock while the first request is still in flight.
    const locked = makeQuestion({ answerState: "submitting" });
    questions = [locked];
    client.setQueryData(["approvals"], inboxData([locked]));
    const second = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const remounted = (await second.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    expect(remounted.disabled).toBe(true);
    expect(second.getByTestId("question-submitting").textContent).toContain(
      "答案已提交，正在传输…",
    );

    questions = [];
    resolveRespond(Response.json({ id: "q-1", queued: true }));
    await waitFor(() => {
      expect(second.queryByTestId("pending-question-card")).toBeNull();
    });
  });

  test("a failed send unlocks the card and the person can retry", async () => {
    const client = createTestClient();
    let questions = [makeQuestion()];
    let attempts = 0;
    client.setQueryData(["approvals"], inboxData(questions));
    fetchResponder = (url) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/api/approvals/questions/q-1/respond")) {
        attempts += 1;
        if (attempts === 1) {
          return Response.json({ error: "server down" }, { status: 500 });
        }
        questions = [];
        return Response.json({ id: "q-1", queued: true });
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData(questions));
      }
      return Response.json({ ok: true });
    };
    const view = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "方案乙" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(attempts).toBe(1);
    });
    await waitFor(() => {
      expect(textarea.disabled).toBe(false);
    });
    expect(view.queryByTestId("pending-question-card")).not.toBeNull();
    expect(textarea.value).toBe("方案乙");

    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(attempts).toBe(2);
    });
    await waitFor(() => {
      expect(view.queryByTestId("pending-question-card")).toBeNull();
    });
    expect(
      fetchLogs.filter((log) => log.url.includes("/questions/q-1/respond"))[1]
        ?.body,
    ).toEqual({ response: "方案乙" });
  });

  test("a duplicate answer refusal shows the explicit code message and closes the card", async () => {
    const client = createTestClient();
    let questions = [makeQuestion()];
    client.setQueryData(["approvals"], inboxData(questions));
    fetchResponder = (url) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/api/approvals/questions/q-1/respond")) {
        questions = [];
        return Response.json(
          {
            error: "You already answered this question.",
            code: "QUESTION_ALREADY_ANSWERED",
          },
          { status: 409 },
        );
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData(questions));
      }
      return Response.json({ ok: true });
    };
    const view = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "迟到答案" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("这个问题已经回答过了。");
    });
    await waitFor(() => {
      expect(view.queryByTestId("pending-question-card")).toBeNull();
    });
  });

  test("double-clicking send only sends one request while the first is in flight", async () => {
    const client = createTestClient();
    const questions = [makeQuestion()];
    let resolveRespond: (response: Response) => void = () => {};
    const respondGate = new Promise<Response>((resolve) => {
      resolveRespond = resolve;
    });
    client.setQueryData(["approvals"], inboxData(questions));
    fetchResponder = (url) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/api/approvals/questions/q-1/respond")) {
        return respondGate;
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData(questions));
      }
      return Response.json({ ok: true });
    };
    const view = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, { channelId: "ch-1" }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "方案丙" } });
    const send = view.getByRole("button", { name: "发送" });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => {
      expect(
        fetchLogs.filter((log) => log.url.includes("/questions/q-1/respond"))
          .length,
      ).toBe(1);
    });
    resolveRespond(Response.json({ id: "q-1", queued: true }));
    await act(async () => {});
  });

  test("in-place answer claims the server lock first and releases it when sending fails", async () => {
    const client = createTestClient();
    let questions = [makeQuestion()];
    let rejectAnswer: (error: Error) => void = () => {};
    const answerGate = new Promise<void>((_, reject) => {
      rejectAnswer = reject;
    });
    const events: string[] = [];
    client.setQueryData(["approvals"], inboxData(questions));
    fetchResponder = (url, _method, body) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/questions/q-1/submission/release")) {
        events.push(`release:${String(body?.token)}`);
        questions = [makeQuestion()];
        return Response.json({ id: "q-1", released: true });
      }
      if (url.includes("/questions/q-1/submission")) {
        events.push("claim");
        questions = [makeQuestion({ answerState: "submitting" })];
        return Response.json({
          id: "q-1",
          token: "tok-1",
          expiresAt: "2026-12-23T00:01:00.000Z",
        });
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData(questions));
      }
      return Response.json({ ok: true });
    };
    const first = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          onAnswer: async () => {
            events.push("onAnswer");
            await answerGate;
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await first.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "方案丁" } });
    fireEvent.click(first.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(events).toEqual(["claim", "onAnswer"]);
    });
    first.unmount();

    // Switching away and back while the in-place send is in flight keeps the card locked.
    client.setQueryData(
      ["approvals"],
      inboxData([makeQuestion({ answerState: "submitting" })]),
    );
    const second = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          onAnswer: async () => {},
        }),
        h(mod.Toaster, null),
      ),
    );
    const remounted = (await second.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    expect(remounted.disabled).toBe(true);

    rejectAnswer(new Error("send failed"));
    await waitFor(() => {
      expect(events).toContain("release:tok-1");
    });
    await waitFor(() => {
      expect(document.body.textContent).toContain("回答没发出去");
    });
    await waitFor(() => {
      expect(remounted.disabled).toBe(false);
    });
  });

  test("in-place answer dismisses with the claim token after success", async () => {
    const client = createTestClient();
    let questions = [makeQuestion()];
    const events: string[] = [];
    client.setQueryData(["approvals"], inboxData(questions));
    fetchResponder = (url, _method, body) => {
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      if (url.includes("/questions/q-1/submission")) {
        events.push("claim");
        return Response.json({
          id: "q-1",
          token: "tok-2",
          expiresAt: "2026-12-23T00:01:00.000Z",
        });
      }
      if (url.includes("/questions/q-1/dismiss")) {
        events.push(`dismiss:${String(body?.token)}`);
        questions = [];
        return Response.json({ id: "q-1", dismissed: true });
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData(questions));
      }
      return Response.json({ ok: true });
    };
    const view = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          onAnswer: async () => {
            events.push("onAnswer");
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "方案戊" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(events).toEqual(["claim", "onAnswer", "dismiss:tok-2"]);
    });
    await waitFor(() => {
      expect(view.queryByTestId("pending-question-card")).toBeNull();
    });
  });
});

describe("approvals page question card global lock", () => {
  async function renderInbox(client: QueryClient) {
    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <Outlet />
        </QueryClientProvider>
      ),
    });
    const approvalsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/approvals",
      component: () => <mod.PendingInbox />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([approvalsRoute]),
      history: createMemoryHistory({ initialEntries: ["/approvals"] }),
    });
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<RouterProvider router={router} />);
      await router.load();
    });
    if (!view) throw new Error("render failed");
    return view;
  }

  test("a locked question stays disabled after leaving and returning to the approvals page", async () => {
    const client = createTestClient();
    const locked = makeQuestion({ answerState: "submitting" });
    client.setQueryData(approvalInboxOptions().queryKey, inboxData([locked]));
    client.setQueryData(
      confirmationPageQueryOptions({
        view: "actionable",
        cursor: undefined,
        limit: 50,
      }).queryKey,
      { requests: [], nextCursor: null },
    );
    client.setQueryData(taskCenterKeys.decisions("pending"), {
      pages: [{ outbox: [], total: 0 }],
      pageParams: [0],
    });
    client.setQueryData(taskCenterKeys.decisions("resolved"), {
      pages: [{ outbox: [], total: 0 }],
      pageParams: [0],
    });
    client.setQueryData(agentKeys.list(), [
      {
        id: "bot-1",
        name: "星灵",
        title: "主助手",
        avatarSeed: "bot-1",
        hidden: false,
        pinned: false,
        canManage: true,
      },
    ]);
    fetchResponder = (url) => {
      if (url.includes("/api/agents")) {
        return Response.json({
          agents: [
            {
              id: "bot-1",
              name: "星灵",
              title: "主助手",
              avatarSeed: "bot-1",
              hidden: false,
              pinned: false,
              canManage: true,
            },
          ],
        });
      }
      if (url.includes("/api/approvals")) {
        return Response.json(inboxData([locked]));
      }
      return Response.json({ ok: true });
    };

    const first = await renderInbox(client);
    const card = await first.findByTestId("inbox-question-card");
    expect(card.textContent).toContain("答案已提交，正在传输…");
    const textarea = (await first.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(
      (first.getByRole("button", { name: "发送中…" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (first.getByRole("button", { name: "不用回答了" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    first.unmount();
    const second = await renderInbox(client);
    const remounted = (await second.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    expect(remounted.disabled).toBe(true);
    expect(second.getByTestId("inbox-question-card").textContent).toContain(
      "答案已提交，正在传输…",
    );
  });
});
