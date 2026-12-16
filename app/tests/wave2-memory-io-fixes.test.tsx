import { afterEach, describe, expect, test } from "bun:test";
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
import { type ReactNode, useState } from "react";
import {
  deleteWithUndo,
  flushOnPageHide,
  initialNoteForm,
  MemoryBots,
  NoteDialog,
  pendingMemoryDeletes,
} from "@/components/memory/memory-notes";
import { ChatHistoryImportWorkbench } from "@/components/settings/chat-history-import-workbench";
import {
  CalendarConnectDialog,
  EmailConnectDialog,
  NotifyWebhookDialog,
} from "@/components/settings/personal-sources";
import {
  computeEffectiveExportSafety,
  SharingWorkbench,
} from "@/components/settings/sharing-workbench";
import { ConfirmHost } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { agentKeys } from "@/lib/agents/queries";
import { chisaSkillKeys } from "@/lib/chisa-skills";
import { PersonalSourceConnectCard } from "@/lib/conversations/personal-sources-tool";
import { deleteMemoryNotes, memoryNoteKeys } from "@/lib/memory-notes";
import {
  bindNotifyWebhookMutationOptions,
  connectCalendarMutationOptions,
  rotateInboundTokenMutationOptions,
} from "@/lib/personal-sources/mutations";
import { personalSourcesKeys } from "@/lib/personal-sources/queries";
import { scheduleKeys } from "@/lib/schedules";
import { taskCenterKeys } from "@/lib/task-center-api";
import type { ChatHistoryImportPreview } from "../../shared/chat-history-import";
import type { MemoryNoteView } from "../../shared/memory-notes";
import type {
  EmailConnectionView,
  PersonalDeliveryView,
  PersonalSourcesStatusView,
} from "../../shared/personal-sources";
import type {
  ShareExportDraft,
  ShareImportCommitResult,
  ShareImportPreview,
} from "../../shared/sharing";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeNote(overrides: Partial<MemoryNoteView> = {}): MemoryNoteView {
  return {
    id: overrides.id ?? "note-1",
    kind: overrides.kind ?? "note",
    subject: overrides.subject ?? "公共规范",
    content: overrides.content ?? "原有内容",
    context: overrides.context ?? null,
    visibility: overrides.visibility ?? "public",
    shared: overrides.shared ?? true,
    author: overrides.author ?? "you",
    agentId: overrides.agentId ?? null,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00.000Z",
  };
}

function renderWithRouter(queryClient: QueryClient, node: ReactNode) {
  const rootRoute = createRootRoute();
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{node}</>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
});

describe("Wave 2 Memory fixes (#33, #34, #35, #36, #67)", () => {
  test("#33 MemoryBots disables Switch while pending and releases local override in finally", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(agentKeys.list(false), [
      { id: "bot-a", name: "小智", title: "助手" },
    ]);

    const putDeferred = createDeferred<Response>();
    let putCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/memory-notes/bots/bot-a") && init?.method === "PUT") {
        putCalls += 1;
        return putDeferred.promise;
      }
      return jsonResponse({});
    }) as typeof fetch;

    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryBots disabled={new Set()} />
      </QueryClientProvider>,
    );

    const toggle = view.getByRole("switch");
    const isSwitchDisabled = () =>
      toggle.hasAttribute("disabled") ||
      toggle.getAttribute("data-disabled") !== null ||
      toggle.getAttribute("aria-disabled") === "true";
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(isSwitchDisabled()).toBe(false);

    fireEvent.click(toggle);

    // Optimistically OFF and disabled while PUT is in flight
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(isSwitchDisabled()).toBe(true);
    });

    // Rapid second click while in-flight is ignored
    fireEvent.click(toggle);
    expect(putCalls).toBe(1);

    // Resolve PUT -> finally clears `local["bot-a"]` and re-enables Switch
    putDeferred.resolve(jsonResponse({ ok: true }));
    await waitFor(() => {
      expect(isSwitchDisabled()).toBe(false);
    });

    // Updating server `disabled` prop must be reflected immediately (not shadowed by `local`)
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryBots disabled={new Set(["bot-a"])} />
      </QueryClientProvider>,
    );
    expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("false");

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryBots disabled={new Set()} />
      </QueryClientProvider>,
    );
    expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("true");

    queryClient.clear();
  });

  test("#35 deleteMemoryNotes and flushOnPageHide chunk >500 IDs into <=500 batches", async () => {
    const forgetBatches: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/memory-notes/forget")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          ids?: string[];
        };
        const len = body.ids?.length ?? 0;
        forgetBatches.push(len);
        return jsonResponse({ removed: len });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const ids = Array.from({ length: 1250 }, (_, i) => `note-${i}`);
    const removed = await deleteMemoryNotes(ids);
    expect(removed).toBe(1250);
    expect(forgetBatches).toEqual([500, 500, 250]);

    // Also verify flushOnPageHide chunks >500 pending IDs
    forgetBatches.length = 0;
    const bulkNotes = Array.from({ length: 620 }, (_, i) =>
      makeNote({ id: `hide-${i}`, subject: `S${i}` }),
    );
    deleteWithUndo(bulkNotes, async () => undefined);
    flushOnPageHide();
    await waitFor(() => {
      expect(forgetBatches).toEqual([500, 120]);
    });
  });

  test("#34 flushOnPageHide dismisses single undo toast and does not double-send already-committing deletes", async () => {
    const forgetPayloads: string[][] = [];
    const commitDeferred = createDeferred<Response>();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/memory-notes/forget")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          ids?: string[];
        };
        forgetPayloads.push(body.ids ?? []);
        return commitDeferred.promise;
      }
      return jsonResponse({});
    }) as typeof fetch;

    // 1. Test single undo toast is dismissed on flushOnPageHide
    const openedToastIds: number[] = [];
    const origUndo = toast.undo;
    toast.undo = (...args) => {
      const id = origUndo(...args);
      openedToastIds.push(id);
      return id;
    };
    try {
      deleteWithUndo(
        [makeNote({ id: "single-hide-1", subject: "单条待删" })],
        async () => undefined,
      );
      expect(openedToastIds.length).toBe(1);
      const openedToastId = openedToastIds[0] ?? 0;
      expect(toast.isOpen(openedToastId)).toBe(true);
      flushOnPageHide();
      expect(toast.isOpen(openedToastId)).toBe(false);
    } finally {
      toast.undo = origUndo;
    }

    // Complete first flush
    commitDeferred.resolve(jsonResponse({ removed: 1 }));
    await waitFor(() => {
      expect(pendingMemoryDeletes.snapshot().has("single-hide-1")).toBe(false);
    });

    // 2. Test committing entry is moved out of pendingDeletes before fetch resolves
    forgetPayloads.length = 0;
    const inflightDelete = createDeferred<Response>();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/memory-notes/forget")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          ids?: string[];
        };
        forgetPayloads.push(body.ids ?? []);
        return inflightDelete.promise;
      }
      return jsonResponse({});
    }) as typeof fetch;

    const origSetTimeout = globalThis.setTimeout;
    const capturedCommitCbs: Array<() => void> = [];
    globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...rest: unknown[]) => {
      if (capturedCommitCbs.length === 0 && delay === 8000 && typeof fn === "function") {
        capturedCommitCbs.push(fn as () => void);
        return 99999 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, delay, ...rest);
    }) as typeof setTimeout;

    try {
      deleteWithUndo(
        [makeNote({ id: "commit-race-1", subject: "提交中" })],
        async () => undefined,
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    expect(capturedCommitCbs.length).toBe(1);
    // Trigger commitDelete immediately
    capturedCommitCbs[0]?.();

    await waitFor(() => {
      expect(forgetPayloads).toEqual([["commit-race-1"]]);
    });
    // Still hidden while committing
    expect(pendingMemoryDeletes.snapshot().has("commit-race-1")).toBe(true);
    // Firing pagehide while commitDelete is in flight must NOT send duplicate forget
    flushOnPageHide();
    expect(forgetPayloads).toEqual([["commit-race-1"]]);

    inflightDelete.resolve(jsonResponse({ removed: 1 }));
    await waitFor(() => {
      expect(pendingMemoryDeletes.snapshot().has("commit-race-1")).toBe(false);
    });
  });

  test("#36 & #67 NoteDialog omits unchanged shared on admin PATCH, resets save on close, and guards dirty Cancel", async () => {
    const queryClient = createTestQueryClient();
    const patchBodies: Record<string, unknown>[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/memory-notes/note-pub") && init?.method === "PATCH") {
        patchBodies.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({ note: makeNote({ id: "note-pub", visibility: "public" }) });
      }
      return jsonResponse({ notes: [], bots: [] });
    }) as typeof fetch;

    const publicNote = makeNote({
      id: "note-pub",
      visibility: "public",
      shared: true,
      content: "公开文档 v1",
    });

    function Harness() {
      const [open, setOpen] = useState(true);
      const initial = initialNoteForm(publicNote);
      const [form, setForm] = useState(initial);
      return (
        <>
          <ConfirmHost />
          <button
            data-testid="reopen-note-dialog"
            onClick={() => {
              setForm(initial);
              setOpen(true);
            }}
            type="button"
          >
            重新打开
          </button>
          <NoteDialog
            form={form}
            initial={initial}
            isAdmin
            note={publicNote}
            onFormChange={setForm}
            onOpenChange={setOpen}
            open={open}
          />
        </>
      );
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );

    const textarea = view.getByLabelText(/内容/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "公开文档 v2" } });

    // #67: Clicking Cancel when dirty triggers discard confirmation instead of closing immediately
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(view.getByText("放弃这次的改动？")).toBeTruthy();
    });
    // Clicking "继续编辑" keeps NoteDialog open with edited text
    fireEvent.click(view.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => {
      expect(view.queryByText("放弃这次的改动？")).toBeNull();
    });
    expect(view.getByTestId("memory-note-dialog")).toBeTruthy();

    // #36: Saving without changing shared switch omits `shared` from PATCH body
    fireEvent.click(view.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(patchBodies.length).toBe(1);
    });
    expect(patchBodies[0]).toEqual({
      kind: "note",
      subject: "公共规范",
      content: "公开文档 v2",
      context: null,
    });
    expect("shared" in (patchBodies[0] ?? {})).toBe(false);

    // #67: Immediately reopening after successful save shows idle "保存" (not stuck "已保存")
    fireEvent.click(view.getByTestId("reopen-note-dialog"));
    await waitFor(() => {
      const saveBtn = view.getByRole("button", { name: "保存" });
      expect(saveBtn.getAttribute("data-btn-state")).toBe("idle");
    });

    queryClient.clear();
  });
});

describe("Wave 2 Personal Sources fixes (#37, #38, #39)", () => {
  test("#37 mutations merge deliveries from previous cache instead of wiping them", async () => {
    const queryClient = createTestQueryClient();
    const existingDeliveries: PersonalDeliveryView[] = [
      {
        id: "del-1",
        kind: "notify",
        target: "飞书群",
        title: "每日晨报",
        state: "sent",
        error: null,
        createdAt: "2026-12-15T08:00:00.000Z",
      },
    ];
    const initialStatus: PersonalSourcesStatusView = {
      calendar: null,
      email: null,
      notifyWebhook: null,
      inboundWebhook: {
        token: "tok-old",
        path: "/api/in/old",
        lastTriggeredAt: null,
        lastSummary: null,
      },
      weatherCity: "上海",
      deliveries: existingDeliveries,
    };
    queryClient.setQueryData(personalSourcesKeys.all, initialStatus);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/personal-sources/calendar")) {
        return jsonResponse({
          calendar: {
            label: "工作日历",
            urlHint: "calendar.example.com",
            eventCount: 5,
            timeZone: "Asia/Shanghai",
            checkedAt: "2026-12-16T00:00:00.000Z",
          },
          email: null,
          notifyWebhook: null,
          inboundWebhook: { path: "/api/in/old", lastSummary: null },
          weatherCity: "上海",
          // Note: server write endpoint omits `deliveries`
        });
      }
      if (url.endsWith("/api/personal-sources/notify-webhook")) {
        return jsonResponse({
          calendar: null,
          email: null,
          notifyWebhook: {
            label: "随身通知",
            urlHint: "hooks.example.com",
          },
          inboundWebhook: { path: "/api/in/old", lastSummary: null },
          weatherCity: "上海",
        });
      }
      if (url.endsWith("/api/personal-sources/inbound-webhook/rotate")) {
        return jsonResponse({
          calendar: null,
          email: null,
          notifyWebhook: null,
          inboundWebhook: { path: "/api/in/new", lastSummary: null },
          weatherCity: "上海",
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const calOpts = connectCalendarMutationOptions(queryClient);
    const calFn = calOpts.mutationFn;
    if (!calFn) throw new Error("missing connectCalendar mutationFn");
    const calRes = await calFn(
      { label: "工作日历", icsUrl: "https://example.com/a.ics", timeZone: "Asia/Shanghai" },
      {} as never,
    );
    calOpts.onSuccess?.(calRes, {} as never, undefined, {} as never);
    expect(
      queryClient.getQueryData<PersonalSourcesStatusView>(personalSourcesKeys.all)
        ?.deliveries,
    ).toEqual(existingDeliveries);

    const whOpts = bindNotifyWebhookMutationOptions(queryClient);
    const whFn = whOpts.mutationFn;
    if (!whFn) throw new Error("missing bindNotifyWebhook mutationFn");
    const whRes = await whFn(
      { label: "随身通知", url: "https://hooks.example.com/abc" },
      {} as never,
    );
    whOpts.onSuccess?.(whRes, {} as never, undefined, {} as never);
    expect(
      queryClient.getQueryData<PersonalSourcesStatusView>(personalSourcesKeys.all)
        ?.deliveries,
    ).toEqual(existingDeliveries);

    const rotOpts = rotateInboundTokenMutationOptions(queryClient);
    const rotFn = rotOpts.mutationFn;
    if (!rotFn) throw new Error("missing rotateInboundToken mutationFn");
    const rotRes = await rotFn(undefined as never, {} as never);
    rotOpts.onSuccess?.(rotRes, undefined as never, undefined, {} as never);
    expect(
      queryClient.getQueryData<PersonalSourcesStatusView>(personalSourcesKeys.all)
        ?.deliveries,
    ).toEqual(existingDeliveries);

    queryClient.clear();
  });

  test("#38 CalendarConnectDialog & NotifyWebhookDialog reset secrets on close and editing icsUrl clears icsText", async () => {
    const queryClient = createTestQueryClient();
    const sentCalendarPayloads: Record<string, unknown>[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/personal-sources/calendar")) {
        sentCalendarPayloads.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return jsonResponse({
          calendar: {
            label: "我的日程",
            urlHint: "new.example.com",
            eventCount: 2,
            timeZone: "Asia/Shanghai",
            checkedAt: "2026-12-16T00:00:00.000Z",
          },
          email: null,
          notifyWebhook: null,
          inboundWebhook: null,
          weatherCity: "上海",
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    function DialogHarness() {
      const [calOpen, setCalOpen] = useState(true);
      const [notifyOpen, setNotifyOpen] = useState(true);
      return (
        <>
          <button data-testid="toggle-cal" onClick={() => setCalOpen((v) => !v)} type="button">
            cal
          </button>
          <button
            data-testid="toggle-notify"
            onClick={() => setNotifyOpen((v) => !v)}
            type="button"
          >
            notify
          </button>
          <CalendarConnectDialog onOpenChange={setCalOpen} open={calOpen} />
          <NotifyWebhookDialog onOpenChange={setNotifyOpen} open={notifyOpen} />
        </>
      );
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <DialogHarness />
      </QueryClientProvider>,
    );

    // Paste ICS text, then enter a new ICS URL -> stale icsText must be cleared immediately
    const icsTextarea = view.getByTestId(
      "calendar-ics-textarea",
    ) as HTMLTextAreaElement;
    const icsUrlInput = view.getByTestId("calendar-url-input") as HTMLInputElement;
    fireEvent.change(icsTextarea, {
      target: { value: "BEGIN:VCALENDAR\nEND:VCALENDAR" },
    });
    expect(icsTextarea.value).toContain("BEGIN:VCALENDAR");

    fireEvent.change(icsUrlInput, {
      target: { value: "https://secret.example.com/cal.ics" },
    });
    expect(icsTextarea.value).toBe("");

    fireEvent.click(view.getByTestId("calendar-save-btn"));
    await waitFor(() => {
      expect(sentCalendarPayloads.length).toBe(1);
    });
    expect(sentCalendarPayloads[0]?.icsUrl).toBe("https://secret.example.com/cal.ics");
    expect(sentCalendarPayloads[0]?.icsText).toBeUndefined();

    // Reopen CalendarConnectDialog -> secret URL must be wiped
    fireEvent.click(view.getByTestId("toggle-cal"));
    await waitFor(() => {
      expect(
        (view.getByTestId("calendar-url-input") as HTMLInputElement).value,
      ).toBe("");
    });

    // NotifyWebhookDialog resets secret URL on close/reopen
    const whInput = view.getByTestId("notify-url-input") as HTMLInputElement;
    fireEvent.change(whInput, {
      target: { value: "https://hooks.example.com/secret-token" },
    });
    expect(whInput.value).toBe("https://hooks.example.com/secret-token");

    fireEvent.click(view.getByTestId("toggle-notify"));
    fireEvent.click(view.getByTestId("toggle-notify"));
    await waitFor(() => {
      expect(
        (view.getByTestId("notify-url-input") as HTMLInputElement).value,
      ).toBe("");
    });

    queryClient.clear();
  });

  test("#39 EmailConnectDialog preserves custom SMTP on custom-domain edits, resets on reopen, and card keys EmailConnectDialog", async () => {
    const queryClient = createTestQueryClient();
    const connection: EmailConnectionView = {
      email: "alice@corp.example",
      imapHost: "imap.corp.example",
      imapPort: 993,
      hint: "imap.corp.example",
      unreadCount: 1,
      checkedAt: "2026-12-16T00:00:00.000Z",
      connectedAt: "2026-12-16T00:00:00.000Z",
      smtpHost: "smtp.corp.example",
      smtpPort: 587,
      smtpUser: "alice",
      smtpCheckedAt: "2026-12-16T00:00:00.000Z",
    };

    function EmailHarness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button data-testid="toggle-email" onClick={() => setOpen((v) => !v)} type="button">
            toggle
          </button>
          <EmailConnectDialog
            connection={connection}
            onOpenChange={setOpen}
            open={open}
          />
        </>
      );
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <EmailHarness />
      </QueryClientProvider>,
    );

    const emailInput = view.getByTestId("email-address-input") as HTMLInputElement;
    const smtpHostInput = view.getByTestId(
      "email-smtp-host-input",
    ) as HTMLInputElement;
    expect(smtpHostInput.value).toBe("smtp.corp.example");

    // Editing a custom-domain email must NOT wipe smtpHost
    fireEvent.change(emailInput, { target: { value: "bob@custom-company.io" } });
    expect(smtpHostInput.value).toBe("smtp.corp.example");

    // Closing & reopening re-syncs all fields from `connection`
    fireEvent.click(view.getByTestId("toggle-email"));
    fireEvent.click(view.getByTestId("toggle-email"));
    await waitFor(() => {
      expect(
        (view.getByTestId("email-address-input") as HTMLInputElement).value,
      ).toBe("alice@corp.example");
      expect(
        (view.getByTestId("email-smtp-host-input") as HTMLInputElement).value,
      ).toBe("smtp.corp.example");
    });

    // PersonalSourceConnectCard populates EmailConnectDialog when async status arrives
    cleanup();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/personal-sources")) {
        return jsonResponse({
          calendar: null,
          email: connection,
          notifyWebhook: null,
          inboundWebhook: null,
          weatherCity: "上海",
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const cardQueryClient = createTestQueryClient();
    const cardView = render(
      <QueryClientProvider client={cardQueryClient}>
        <PersonalSourceConnectCard kind="email" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(cardView.getByText(/alice@corp\.example/)).toBeTruthy();
    });
    fireEvent.click(cardView.getByRole("button", { name: "修改配置" }));
    await waitFor(() => {
      expect(
        (cardView.getByTestId("email-address-input") as HTMLInputElement).value,
      ).toBe("alice@corp.example");
    });

    queryClient.clear();
    cardQueryClient.clear();
  });
});

describe("Wave 2 SharingWorkbench fixes (#41, #42, #43, #68)", () => {
  test("#41 computeEffectiveExportSafety unblocks when blocked skills/schedules are unchecked but stays blocked for bot findings", () => {
    const draft: Pick<
      ShareExportDraft,
      "skills" | "schedules" | "safetyFindings" | "blocked"
    > = {
      skills: [
        { slug: "bad-skill", title: "Bad", summary: "", instructions: "" },
        { slug: "good-skill", title: "Good", summary: "", instructions: "" },
      ],
      schedules: [
        { title: "涉密日报", instruction: "x", kind: "cron", enabled: false },
      ],
      safetyFindings: [
        {
          severity: "block",
          rule: "secret-openai-key",
          message: "技能 /bad-skill 正文：检测到密钥",
          location: "技能 /bad-skill 正文",
        },
        {
          severity: "block",
          rule: "secret-openai-key",
          message: "定时任务「涉密日报」指令：检测到密钥",
          location: "定时任务「涉密日报」指令",
        },
      ],
      blocked: true,
    };

    expect(
      computeEffectiveExportSafety(draft, ["bad-skill", "good-skill"], [0]).blocked,
    ).toBe(true);
    // Uncheck bad-skill only -> still blocked by schedule
    expect(
      computeEffectiveExportSafety(draft, ["good-skill"], [0]).blocked,
    ).toBe(true);
    // Uncheck both bad-skill and schedule -> unblocked!
    const clean = computeEffectiveExportSafety(draft, ["good-skill"], []);
    expect(clean.blocked).toBe(false);
    expect(clean.findings).toHaveLength(0);

    // Bot finding always stays blocked even with empty skills/schedules
    const botBlocked = computeEffectiveExportSafety(
      {
        ...draft,
        safetyFindings: [
          {
            severity: "block",
            rule: "secret-openai-key",
            message: "Bot 角色说明：检测到密钥",
            location: "Bot 角色说明",
          },
        ],
      },
      [],
      [],
    );
    expect(botBlocked.blocked).toBe(true);
  });

  test("#41, #42, #43, #68 SharingWorkbench UI unblocks export on uncheck, guards races, invalidates memory/schedule caches, and locks checkboxes post-commit", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(agentKeys.list(false), [
      { id: "bot-1", name: "助手一号", title: "助手一号" },
    ]);

    const invalidatedKeys: string[] = [];
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = (async (filters) => {
      const key = (filters as { queryKey?: readonly unknown[] } | undefined)
        ?.queryKey;
      if (key) invalidatedKeys.push(JSON.stringify(key));
      return origInvalidate(filters);
    }) as typeof queryClient.invalidateQueries;

    const draftDeferred = createDeferred<Response>();
    const commitDeferred = createDeferred<Response>();
    let previewShouldFail = true;

    const exportDraft: ShareExportDraft = {
      botId: "bot-1",
      bot: { name: "助手一号", title: "助手一号", roleDescription: "安全人设" },
      skills: [
        {
          slug: "leaked-skill",
          title: "含密钥技能",
          summary: "",
          instructions: "",
        },
        { slug: "clean-skill", title: "干净技能", summary: "", instructions: "" },
      ],
      schedules: [],
      dependencies: [],
      candidateMemories: [],
      selectedMemoryIndices: [],
      selectedSkillSlugs: ["leaked-skill", "clean-skill"],
      selectedScheduleIndices: [],
      safetyFindings: [
        {
          severity: "block",
          rule: "secret-openai-key",
          message: "技能 /leaked-skill 正文：检测到密钥",
          location: "技能 /leaked-skill 正文",
        },
      ],
      blocked: true,
    };

    const importPreview: ShareImportPreview = {
      schemaVersion: 1,
      kind: "bot",
      packageDigest: "abcdef1234567890",
      suggestedImportId: "imp-1234567890",
      bot: { name: "导入助手", title: "导入助手", roleDescription: "描述" },
      skills: [],
      schedules: [
        { title: "晨报任务", instruction: "汇报", kind: "cron", enabled: false },
      ],
      dependencies: [],
      candidateMemories: [
        { index: 0, kind: "note", subject: "团队约定", content: "早会 9 点" },
      ],
      selectedMemoryIndices: [],
      safetyFindings: [],
      blocked: false,
      conflictingSkillSlugs: [],
      schedulesPaused: true,
    };

    const commitResult: ShareImportCommitResult = {
      importId: "imp-1234567890",
      packageDigest: "abcdef1234567890",
      reused: false,
      bot: { id: "bot-2", name: "导入助手" },
      skillsImported: [],
      schedulesImported: ["sched-1"],
      schedulesPaused: true,
      memoriesImportedCount: 1,
      missingDependencies: [],
      checkpoint: {
        importId: "imp-1234567890",
        ownerUserId: "u1",
        packageDigest: "abcdef1234567890",
        status: "completed",
        botCreated: true,
        createdBotId: "bot-2",
        skillsImported: [],
        schedulesImported: ["sched-1"],
        memoriesImported: [0],
        lastError: null,
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/sharing/export/draft")) {
        return draftDeferred.promise;
      }
      if (url.endsWith("/api/sharing/import/preview")) {
        if (previewShouldFail) {
          return jsonResponse({ error: "坏 ZIP" }, 400);
        }
        return jsonResponse({ preview: importPreview });
      }
      if (url.endsWith("/api/sharing/import/commit")) {
        return commitDeferred.promise;
      }
      return jsonResponse({});
    }) as typeof fetch;

    const view = render(
      <QueryClientProvider client={queryClient}>
        <SharingWorkbench />
      </QueryClientProvider>,
    );

    // #42: Clicking build draft disables bot select while loading
    fireEvent.click(view.getByTestId("sharing-build-draft-btn"));
    const botSelectTrigger = view.getByTestId("sharing-export-bot-select");
    await waitFor(() => {
      expect(
        botSelectTrigger.hasAttribute("disabled") ||
          botSelectTrigger.getAttribute("data-disabled") !== null ||
          botSelectTrigger.getAttribute("aria-disabled") === "true",
      ).toBe(true);
    });

    draftDeferred.resolve(jsonResponse({ draft: exportDraft }));
    await waitFor(() => {
      expect(view.getByTestId("sharing-export-draft")).toBeTruthy();
    });

    // #41: Initially blocked; unchecking leaked-skill re-enables download button
    const downloadBtn = view.getByTestId(
      "sharing-download-zip-btn",
    ) as HTMLButtonElement;
    expect(downloadBtn.disabled).toBe(true);

    const leakedLabel = view.getByText("含密钥技能").closest("label");
    if (!leakedLabel) throw new Error("missing leaked skill label");
    const leakedInput = leakedLabel.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    fireEvent.click(leakedInput);

    await waitFor(() => {
      expect(downloadBtn.disabled).toBe(false);
    });

    // Switch to Import mode
    fireEvent.click(view.getByTestId("sharing-mode-import"));
    await waitFor(() => {
      expect(view.getByTestId("sharing-import-dropzone")).toBeTruthy();
    });

    // #42: Failed preview clears importFile so dropzone doesn't keep showing broken filename
    const fileInput = view.getByTestId(
      "sharing-import-file-input",
    ) as HTMLInputElement;
    const brokenFile = new File(["bad"], "broken.zip", {
      type: "application/zip",
    });
    fireEvent.change(fileInput, { target: { files: [brokenFile] } });
    await waitFor(() => {
      expect(view.getByTestId("sharing-import-dropzone").textContent).toContain(
        "将配方 .zip 文件拖到这里",
      );
    });

    // Successful preview
    previewShouldFail = false;
    const validFile = new File(["ok"], "recipe.zip", {
      type: "application/zip",
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    await waitFor(() => {
      expect(view.getByTestId("sharing-import-preview")).toBeTruthy();
    });

    // Check memory #0 before commit
    const memCheckbox = view.getByTestId("sharing-import-mem-0");
    fireEvent.click(memCheckbox);

    // #42: Dropzone is disabled while committing
    fireEvent.click(view.getByTestId("sharing-import-commit-btn"));
    await waitFor(() => {
      expect(
        (view.getByTestId("sharing-import-dropzone") as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });

    // Complete commit -> #43 invalidates memoryNoteKeys, scheduleKeys, taskCenterKeys; #68 locks checkboxes
    commitDeferred.resolve(jsonResponse({ result: commitResult }));
    await waitFor(() => {
      expect(view.getByTestId("sharing-import-result")).toBeTruthy();
    });

    expect(invalidatedKeys).toContain(JSON.stringify(agentKeys.all));
    expect(invalidatedKeys).toContain(JSON.stringify(chisaSkillKeys.all));
    expect(invalidatedKeys).toContain(JSON.stringify(memoryNoteKeys.all));
    expect(invalidatedKeys).toContain(JSON.stringify(scheduleKeys.all));
    expect(invalidatedKeys).toContain(JSON.stringify(taskCenterKeys.all));

    const postCommitCheckbox = view.getByTestId("sharing-import-mem-0");
    expect(
      postCommitCheckbox.hasAttribute("disabled") ||
        postCommitCheckbox.getAttribute("aria-disabled") === "true" ||
        postCommitCheckbox.getAttribute("data-disabled") !== null,
    ).toBe(true);

    queryClient.clear();
  });
});

describe("Wave 2 ChatHistoryImportWorkbench fixes (#44, #45, #69)", () => {
  function makePreview(overrides: Partial<ChatHistoryImportPreview> = {}): ChatHistoryImportPreview {
    return {
      format: "chatgpt",
      fileName: overrides.fileName ?? "export.json",
      fileSize: overrides.fileSize ?? 2048,
      fileDigest: overrides.fileDigest ?? "digest-aaa",
      totalConversations: 3,
      totalMessages: 9,
      duplicateCount: 1,
      conversations: [
        {
          index: 0,
          sourceDigest: "d0",
          title: "Alpha 设计讨论",
          messageCount: 3,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
          isDuplicate: false,
        },
        {
          index: 1,
          sourceDigest: "d1",
          title: "Beta 排查记录",
          messageCount: 4,
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
          isDuplicate: false,
        },
        {
          index: 2,
          sourceDigest: "d2",
          title: "Alpha 重复对话",
          messageCount: 2,
          createdAt: "2026-12-12T00:00:00.000Z",
          updatedAt: "2026-12-12T00:00:00.000Z",
          isDuplicate: true,
        },
      ],
      ...overrides,
    };
  }

  test("#44 & #69 derives skipDuplicates from selected duplicates and provides filter-aware bulk selection", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(agentKeys.list(false), [
      { id: "bot-1", name: "小智", title: "小智" },
    ]);

    const commitFormSkipFlags: string[] = [];
    const commitFormIndices: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/conversations/import/preview")) {
        return jsonResponse({ preview: makePreview() });
      }
      if (url.endsWith("/api/conversations/import/commit")) {
        const fd = init?.body as FormData;
        commitFormSkipFlags.push(String(fd.get("skipDuplicates")));
        commitFormIndices.push(String(fd.get("selectedIndices")));
        return jsonResponse({
          result: {
            agentId: "bot-1",
            format: "chatgpt",
            importedCount: 1,
            skippedDuplicateCount: 0,
            failedCount: 0,
            imported: [],
            skippedDigests: [],
            failed: [],
            latestThreadId: null,
          },
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const view = renderWithRouter(
      queryClient,
      <ChatHistoryImportWorkbench initialBotId="bot-1" />,
    );

    await waitFor(() => {
      expect(view.getByTestId("chat-history-import-dropzone")).toBeTruthy();
    });

    const input = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [new File(['{"ok":true}'], "export.json", { type: "application/json" })],
      },
    });

    await waitFor(() => {
      expect(view.getByText("Alpha 设计讨论")).toBeTruthy();
    });

    // #69: Search "Alpha" hides auto-selected "Beta 排查记录" and discloses hidden selection count
    const searchInput = view.getByLabelText("搜索对话标题") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Alpha" } });

    await waitFor(() => {
      const summary = view.getByTestId("chat-history-selection-summary").textContent;
      expect(summary).toContain("已选 2 段对话");
      expect(summary).toContain("当前可见 1 段");
      expect(summary).toContain("另有 1 段被筛选隐藏");
    });

    // Clear all selection, then select only current filtered results (Alpha non-dup + Alpha dup)
    fireEvent.click(view.getByTestId("chat-history-clear-selection-btn"));
    expect(view.getByTestId("chat-history-selection-summary").textContent).toContain(
      "已选 0 段对话",
    );

    fireEvent.click(view.getByTestId("chat-history-toggle-visible-btn"));
    expect(view.getByTestId("chat-history-selection-summary").textContent).toContain(
      "已选 2 段对话",
    );

    // #44: Duplicate index 2 is explicitly selected -> commit MUST send skipDuplicates="false"
    fireEvent.click(view.getByRole("button", { name: "导入选中的对话" }));
    await waitFor(() => {
      expect(commitFormSkipFlags.length).toBe(1);
    });
    expect(commitFormSkipFlags[0]).toBe("false");
    expect(commitFormIndices[0]).toBe("[0,2]");

    queryClient.clear();
  });

  test("#45 resets >25MB file input and ignores stale preview after re-select/cancel race", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(agentKeys.list(false), [
      { id: "bot-1", name: "小智", title: "小智" },
    ]);

    const firstPreview = createDeferred<Response>();
    const secondPreview = createDeferred<Response>();
    let previewCall = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/conversations/import/preview")) {
        previewCall += 1;
        return previewCall === 1 ? firstPreview.promise : secondPreview.promise;
      }
      return jsonResponse({});
    }) as typeof fetch;

    const view = renderWithRouter(
      queryClient,
      <ChatHistoryImportWorkbench initialBotId="bot-1" />,
    );

    await waitFor(() => {
      expect(view.getByTestId("chat-history-import-dropzone")).toBeTruthy();
    });

    const input = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;

    // 1. Oversized file (>25MB) shows error and clears file input value
    const hugeFile = new File(["x"], "huge.json", { type: "application/json" });
    Object.defineProperty(hugeFile, "size", { value: 26 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [hugeFile] } });
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain("25 MB");
    });
    expect(input.value).toBe("");

    // 2. Load file A preview, then re-select file B -> file A preview is immediately cleared
    const fileA = new File(["a"], "a.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [fileA] } });
    firstPreview.resolve(
      jsonResponse({ preview: makePreview({ fileName: "a.json", fileDigest: "dig-a" }) }),
    );
    await waitFor(() => {
      expect(view.getByText(/a\.json/)).toBeTruthy();
    });

    // Re-select file B while in preview -> stale preview A disappears immediately while B parses
    const fileB = new File(["b"], "b.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [fileB] } });
    await waitFor(() => {
      expect(view.queryByRole("button", { name: "导入选中的对话" })).toBeNull();
    });

    // Finish file B -> shows B's preview cleanly
    secondPreview.resolve(
      jsonResponse({ preview: makePreview({ fileName: "b.json", fileDigest: "dig-b" }) }),
    );
    await waitFor(() => {
      expect(view.getByText(/b\.json/)).toBeTruthy();
    });

    queryClient.clear();
  });
});
