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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement as h } from "react";
import type { SchedulePreview, ScheduleView } from "../../shared/schedules";
import { SCHEDULE_DEFAULT_TZ } from "../../shared/schedules";
import { resetToastsForTest, Toaster } from "../src/components/ui/toast";
import {
  createPayloadOf,
  defaultCreateForm,
  detectLocalTimeZone,
  editFormOf,
  editPatchOf,
  scheduleFormDirty,
  scheduleTimeChanged,
  switchRepeat,
} from "../src/lib/schedule-edit";

type DialogModule = typeof import("../src/components/schedules/edit-dialog");

let dialogMod: DialogModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  dialogMod = await import("../src/components/schedules/edit-dialog");
}, 20_000);

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function renderWithQuery(node: ReturnType<typeof h>) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(h(QueryClientProvider, { client: queryClient }, node));
}

function sampleSchedule(overrides: Partial<ScheduleView> = {}): ScheduleView {
  return {
    id: "sch_test_1",
    agentId: "bot-1",
    threadId: "th-1",
    title: "测试任务",
    instruction: "整理进度",
    kind: "cron",
    cron: "0 9 * * 1,5",
    runAt: null,
    timezone: "Asia/Shanghai",
    status: "active",
    schedule: "每周一、周五 09:00",
    nextRunAt: "2026-12-11T01:00:00.000Z",
    lastRunAt: null,
    lastStatus: null,
    lastResult: null,
    running: false,
    runCount: 0,
    source: "web",
    createdAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

describe("schedule-edit 8-mode mapping", () => {
  test("editFormOf recognizes weekly, monthly, hourly, every_minutes without falling back to cron", () => {
    const weekly = editFormOf(sampleSchedule({ cron: "0 9 * * 0,1,5" }));
    expect(weekly.repeat).toBe("weekly");
    expect(weekly.at).toBe("09:00");
    expect(weekly.days).toEqual([1, 5, 7]);

    const monthly = editFormOf(sampleSchedule({ cron: "30 14 15 * *" }));
    expect(monthly.repeat).toBe("monthly");
    expect(monthly.day).toBe(15);
    expect(monthly.at).toBe("14:30");

    const hourly = editFormOf(sampleSchedule({ cron: "20 * * * *" }));
    expect(hourly.repeat).toBe("hourly");
    expect(hourly.at).toBe("20");

    const every15 = editFormOf(sampleSchedule({ cron: "*/15 * * * *" }));
    expect(every15.repeat).toBe("every_minutes");
    expect(every15.every).toBe(15);

    const every3h = editFormOf(sampleSchedule({ cron: "0 */3 * * *" }));
    expect(every3h.repeat).toBe("every_minutes");
    expect(every3h.every).toBe(180);

    const custom = editFormOf(sampleSchedule({ cron: "15 9 1 1 *" }));
    expect(custom.repeat).toBe("cron");
    expect(custom.cron).toBe("15 9 1 1 *");
  });

  test("editPatchOf, switchRepeat, createPayloadOf, and scheduleFormDirty handle all modes", () => {
    const base = editFormOf(sampleSchedule({ cron: "0 9 * * 1,5" }));
    expect(scheduleFormDirty(base, { ...base, days: [5, 1] })).toBe(false);
    expect(scheduleFormDirty(base, { ...base, days: [1, 3, 5] })).toBe(true);

    const switched = switchRepeat(
      base,
      "monthly",
      new Date("2026-12-10T01:00:00.000Z"),
      "Asia/Shanghai",
    );
    expect(switched.repeat).toBe("monthly");
    expect(switched.at).toBe("09:00");
    expect(switched.day).toBe(1);

    const patchRes = editPatchOf(base, { ...switched, day: 20 });
    expect("patch" in patchRes).toBe(true);
    if ("patch" in patchRes) {
      expect(patchRes.patch.when).toEqual({
        repeat: "monthly",
        at: "09:00",
        day: 20,
      });
    }

    const presetForm = defaultCreateForm({
      agentId: "bot-1",
      preset: { repeat: "weekly", days: [7], time: "21:00" },
    });
    expect(presetForm.timezone).toBe(detectLocalTimeZone());
    const fallbackForm = defaultCreateForm({
      agentId: "bot-1",
      timeZone: "Not/A_Valid_Zone",
    });
    expect(fallbackForm.timezone).toBe(SCHEDULE_DEFAULT_TZ);

    const created = createPayloadOf({
      ...presetForm,
      title: "周日复盘",
      instruction: "总结本周进展",
      conditionPrompt: "存在未完成任务时才发送",
      conditionMode: "each_time_met",
      cooldownMs: 3_600_000,
    });
    expect("payload" in created).toBe(true);
    if ("payload" in created) {
      expect(created.payload).toMatchObject({
        agentId: "bot-1",
        title: "周日复盘",
        instruction: "总结本周进展",
        when: { repeat: "weekly", days: [7], at: "21:00" },
        timezone: presetForm.timezone,
        conditionPrompt: "存在未完成任务时才发送",
        conditionMode: "each_time_met",
        cooldownMs: 3_600_000,
      });
    }

    const tzChanged = { ...base, timezone: "America/New_York" };
    expect(scheduleFormDirty(base, tzChanged)).toBe(true);
    expect(scheduleTimeChanged(base, tzChanged)).toBe(true);
    const tzPatch = editPatchOf(base, {
      ...tzChanged,
      conditionPrompt: "出现告警时发送",
      conditionMode: "each_time_met",
      cooldownMs: 3_600_000,
    });
    expect("patch" in tzPatch).toBe(true);
    if ("patch" in tzPatch) {
      expect(tzPatch.patch).toMatchObject({
        timezone: "America/New_York",
        conditionPrompt: "出现告警时发送",
        conditionMode: "each_time_met",
        cooldownMs: 3_600_000,
        when: { repeat: "weekly", days: [1, 5], at: "09:00" },
      });
    }
  });
});

describe("ScheduleEditDialog unified create & edit modal", () => {
  test("create mode with weekly preset shows server preview and submits POST payload", async () => {
    const createdPayloads: unknown[] = [];
    const previewCalls: unknown[] = [];
    let closed = false;

    const { getByTestId, findAllByTestId } = renderWithQuery(
      h(dialogMod.ScheduleEditDialog, {
        mode: "create",
        open: true,
        bots: [
          { id: "bot-1", name: "默认助手" },
          { id: "bot-2", name: "研发助手" },
        ],
        initialPreset: { repeat: "weekly", days: [1, 5], time: "09:00" },
        previewDebounceMs: 10,
        onOpenChange: (next) => {
          if (!next) closed = true;
        },
        preview: async (body) => {
          previewCalls.push(body);
          const result: SchedulePreview = {
            summary: "每周一、周五 09:00",
            timezone: "Asia/Shanghai",
            kind: "cron",
            cron: "0 9 * * 1,5",
            nextRuns: [
              "2026-12-11T01:00:00.000Z",
              "2026-12-14T01:00:00.000Z",
              "2026-12-18T01:00:00.000Z",
            ],
          };
          return result;
        },
        create: async (payload) => {
          createdPayloads.push(payload);
          return sampleSchedule({ title: payload.title });
        },
      }),
    );

    const runs = await findAllByTestId("sch-preview-run");
    expect(runs.length).toBe(3);
    expect(getByTestId("sch-preview-summary").textContent).toContain(
      "每周一、周五 09:00",
    );
    expect(getByTestId("sch-weekday-1").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(getByTestId("sch-weekday-5").getAttribute("aria-pressed")).toBe(
      "true",
    );

    fireEvent.change(getByTestId("sch-edit-title"), {
      target: { value: "每周项目进度汇总" },
    });
    fireEvent.change(getByTestId("sch-edit-instruction"), {
      target: { value: "整理本周未完成任务并发送简报" },
    });
    fireEvent.click(getByTestId("sch-edit-save"));

    await waitFor(() => {
      expect(createdPayloads.length).toBe(1);
      expect(closed).toBe(true);
    });
    expect(createdPayloads[0]).toMatchObject({
      agentId: "bot-1",
      title: "每周项目进度汇总",
      instruction: "整理本周未完成任务并发送简报",
      when: { repeat: "weekly", days: [1, 5], at: "09:00" },
    });
    expect(previewCalls.length).toBeGreaterThanOrEqual(1);
  });

  test("edit mode blocks save when preview validation fails on invalid cron", async () => {
    let saved = false;
    const abortedSignals: boolean[] = [];

    const { getByTestId, findByTestId } = renderWithQuery(
      h(dialogMod.ScheduleEditDialog, {
        mode: "edit",
        schedule: sampleSchedule({
          kind: "cron",
          cron: "15 9 1 1 *",
        }),
        previewDebounceMs: 15,
        onOpenChange: () => {},
        preview: async (body, signal) => {
          signal?.addEventListener("abort", () => {
            abortedSignals.push(true);
          });
          if (
            body.when.repeat === "cron" &&
            body.when.cron.includes("*/5")
          ) {
            throw new Error("定时任务最密每 15 分钟一次。");
          }
          return {
            summary: "cron「15 9 1 1 *」",
            timezone: "Asia/Shanghai",
            kind: "cron",
            cron: "15 9 1 1 *",
            nextRuns: ["2027-01-01T01:15:00.000Z"],
          };
        },
        save: async () => {
          saved = true;
          return sampleSchedule();
        },
      }),
    );

    await findByTestId("sch-preview-summary");

    fireEvent.change(getByTestId("sch-edit-cron"), {
      target: { value: "*/5 * * * *" },
    });

    const previewErr = await findByTestId("sch-preview-error");
    expect(previewErr.textContent).toContain("15 分钟");

    fireEvent.click(getByTestId("sch-edit-save"));
    const formErr = await findByTestId("sch-edit-error");
    expect(formErr.textContent).toContain("15 分钟");
    expect(saved).toBe(false);
  });

  test("switching timezone updates preview immediately and collapsible condition controls submit payload", async () => {
    const user = userEvent.setup();
    const previewCalls: Array<{ timezone?: string }> = [];
    const createdPayloads: unknown[] = [];
    let closed = false;

    const { getByTestId, findByText, queryByTestId } = renderWithQuery(
      h(dialogMod.ScheduleEditDialog, {
        mode: "create",
        open: true,
        bots: [{ id: "bot-1", name: "默认助手" }],
        initialPreset: { repeat: "weekly", days: [1, 5], time: "09:00" },
        previewDebounceMs: 10,
        onOpenChange: (next) => {
          if (!next) closed = true;
        },
        preview: async (body) => {
          previewCalls.push({ timezone: body.timezone });
          return {
            summary: "每周一、周五 09:00",
            timezone: body.timezone ?? SCHEDULE_DEFAULT_TZ,
            kind: "cron",
            cron: "0 9 * * 1,5",
            nextRuns: ["2026-12-11T14:00:00.000Z"],
          };
        },
        create: async (payload) => {
          createdPayloads.push(payload);
          return sampleSchedule({
            title: payload.title,
            timezone: payload.timezone,
          });
        },
      }),
    );

    // Condition section starts collapsed in create mode
    expect(queryByTestId("sch-condition-body")).toBeNull();

    // Switch timezone to America/New_York
    await user.click(getByTestId("sch-edit-timezone"));
    const nyOption = await findByText("纽约时间 (America/New_York)");
    await user.click(nyOption);

    await waitFor(() => {
      expect(
        previewCalls.some((call) => call.timezone === "America/New_York"),
      ).toBe(true);
      expect(getByTestId("sch-preview-summary").textContent).toContain(
        "纽约时间",
      );
    });

    // Expand condition trigger section and configure condition prompt, mode, cooldown
    await user.click(getByTestId("sch-condition-toggle"));
    expect(getByTestId("sch-condition-body")).toBeTruthy();

    fireEvent.change(getByTestId("sch-edit-condition-prompt"), {
      target: { value: "存在超期未完成任务时才发送" },
    });

    await user.click(getByTestId("sch-edit-condition-mode"));
    await user.click(await findByText("每次满足都触发"));

    await user.click(getByTestId("sch-edit-cooldown"));
    await user.click(await findByText("1 小时"));

    fireEvent.change(getByTestId("sch-edit-title"), {
      target: { value: "纽约周报" },
    });
    fireEvent.change(getByTestId("sch-edit-instruction"), {
      target: { value: "整理本周未完成任务并发送简报" },
    });
    await user.click(getByTestId("sch-edit-save"));

    await waitFor(() => {
      expect(createdPayloads.length).toBe(1);
      expect(closed).toBe(true);
    });
    expect(createdPayloads[0]).toMatchObject({
      agentId: "bot-1",
      title: "纽约周报",
      timezone: "America/New_York",
      conditionPrompt: "存在超期未完成任务时才发送",
      conditionMode: "each_time_met",
      cooldownMs: 3_600_000,
    });
  });

  test("edit mode expands condition section when schedule has conditionPrompt and patches changes", async () => {
    const user = userEvent.setup();
    const patches: unknown[] = [];

    const { getByTestId, findByText } = renderWithQuery(
      h(dialogMod.ScheduleEditDialog, {
        mode: "edit",
        schedule: sampleSchedule({
          timezone: "Asia/Shanghai",
          conditionPrompt: "存在超期任务",
          conditionMode: "becomes_met",
          cooldownMs: 3_600_000,
        }),
        previewDebounceMs: 10,
        onOpenChange: () => {},
        preview: async (body) => ({
          summary: "每周一、周五 09:00",
          timezone: body.timezone ?? "Asia/Shanghai",
          kind: "cron",
          cron: "0 9 * * 1,5",
          nextRuns: ["2026-12-11T01:00:00.000Z"],
        }),
        save: async (_id, patch) => {
          patches.push(patch);
          return sampleSchedule();
        },
      }),
    );

    // Already expanded because conditionPrompt is present
    expect(getByTestId("sch-condition-body")).toBeTruthy();

    await user.click(getByTestId("sch-edit-timezone"));
    await user.click(await findByText("东京时间 (Asia/Tokyo)"));

    fireEvent.change(getByTestId("sch-edit-condition-prompt"), {
      target: { value: "存在高优阻塞项时发送" },
    });

    await user.click(getByTestId("sch-edit-save"));

    await waitFor(() => {
      expect(patches.length).toBe(1);
    });
    expect(patches[0]).toMatchObject({
      timezone: "Asia/Tokyo",
      conditionPrompt: "存在高优阻塞项时发送",
    });
  });

  test("ScheduleNotifier displays explicit auto-pause warning toast when event.autoPaused is true", async () => {
    resetToastsForTest();
    const origFetch = globalThis.fetch;
    const origSetTimeout = window.setTimeout;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/schedules/events")) {
          return new Response(
            JSON.stringify({
              events: [
                {
                  runId: "run_autopause_1",
                  scheduleId: "sch_1",
                  title: "每日简报",
                  agentId: "bot-1",
                  threadId: "th-1",
                  status: "failed",
                  result: "运行失败：Permission denied",
                  manual: false,
                  finishedAt: new Date().toISOString(),
                  autoPaused: true,
                },
              ],
              now: new Date().toISOString(),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      // Speed up initial 4000ms poll delay in test
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
        origSetTimeout(
          fn,
          ms === 4000 ? 10 : ms === 20_000 ? 60_000 : ms,
          ...args,
        )) as typeof window.setTimeout;

      const { ScheduleNotifier } = await import(
        "../src/components/schedules/notifier"
      );
      const { findByText } = renderWithQuery(
        h("div", null, h(ScheduleNotifier), h(Toaster)),
      );

      const alertToast = await findByText(/定时任务「每日简报」连续失败已自动暂停/);
      expect(alertToast).toBeTruthy();
    } finally {
      window.setTimeout = origSetTimeout;
      globalThis.fetch = origFetch;
      resetToastsForTest();
    }
  });
});
