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
import { createElement as h } from "react";
import type { SchedulePreview, ScheduleView } from "../../shared/schedules";
import {
  createPayloadOf,
  defaultCreateForm,
  editFormOf,
  editPatchOf,
  scheduleFormDirty,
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
    const created = createPayloadOf({
      ...presetForm,
      title: "周日复盘",
      instruction: "总结本周进展",
    });
    expect("payload" in created).toBe(true);
    if ("payload" in created) {
      expect(created.payload).toMatchObject({
        agentId: "bot-1",
        title: "周日复盘",
        instruction: "总结本周进展",
        when: { repeat: "weekly", days: [7], at: "21:00" },
        timezone: "Asia/Shanghai",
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
});
