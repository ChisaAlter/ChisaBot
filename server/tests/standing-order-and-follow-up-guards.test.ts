import { describe, expect, test } from "bun:test";
import {
  mayManageFollowUps,
  type WakeUpRecord,
  type WakeUpStore,
  wakeUpTools,
} from "../src/agents/wake-up";
import type { AuditInitiator } from "../src/audit";
import { REFUSAL_MARKER } from "../src/plugins/tools";
import { responsibilityTools } from "../src/responsibilities/tools";
import type {
  Responsibility,
  ResponsibilitySource,
  ResponsibilityStore,
} from "../src/responsibilities/types";
import { createSchedules } from "../src/schedules/service";

const OWNER = "u-standing";
const BOT = "bot-standing";
const CHANNEL = "ch-standing";

function fakeWakeUpStore() {
  const calls: string[] = [];
  const store = {
    async schedule(input: {
      ownerUserId: string;
      agentId: string;
      reason: string;
      dueAt: Date;
      instruction?: string;
      channelId?: string;
    }): Promise<WakeUpRecord> {
      calls.push(`schedule:${input.reason}`);
      return {
        ...input,
        id: `wake:["${input.ownerUserId}","${input.agentId}"]:1`,
        dueAt: input.dueAt.toISOString(),
        scheduledAt: new Date().toISOString(),
        state: "scheduled",
      };
    },
    async list() {
      return [] as WakeUpRecord[];
    },
    async cancel(_owner: string, _agent: string, id: string) {
      calls.push(`cancel:${id}`);
      return true;
    },
  } as unknown as WakeUpStore;
  return { store, calls };
}

const toolNamed = (
  tools: readonly { name: string }[],
  name: string,
): { execute: (args: unknown) => Promise<string> } => {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool as unknown as { execute: (args: unknown) => Promise<string> };
};

describe("follow-ups (a Bot's return) cannot be replaced or cancelled from outside", () => {
  test("the person's own turn may schedule and cancel a follow-up", async () => {
    const { store, calls } = fakeWakeUpStore();
    for (const initiator of [
      undefined,
      { kind: "person" } as AuditInitiator,
      { kind: "routine", id: "im:conn-1" } as AuditInitiator,
      { kind: "routine", id: "follow-up:wake:1" } as AuditInitiator,
    ]) {
      expect(mayManageFollowUps(initiator)).toBe(true);
      const tools = wakeUpTools({
        store,
        ownerUserId: OWNER,
        agentId: BOT,
        initiator,
      });
      const scheduled = await toolNamed(tools, "schedule_follow_up").execute({
        reason: "check the build",
        in_minutes: 5,
      });
      expect(scheduled).toContain("scheduled");
      const cancelled = await toolNamed(tools, "cancel_follow_up").execute({
        id: 'wake:["u-standing","bot-standing"]:1',
      });
      expect(JSON.parse(cancelled)).toEqual({ cancelled: true });
    }
    expect(calls.filter((call) => call.startsWith("cancel:"))).toHaveLength(4);
  });

  test("a schedule firing, another Bot's handoff or a workflow turn is refused", async () => {
    const { store, calls } = fakeWakeUpStore();
    for (const initiator of [
      { kind: "routine", id: "schedule:sch-1" } as AuditInitiator,
      { kind: "handoff", id: "other-bot" } as AuditInitiator,
      { kind: "workflow", id: "run/step" } as AuditInitiator,
      { kind: "routine", id: "lp_panel" } as AuditInitiator,
    ]) {
      expect(mayManageFollowUps(initiator)).toBe(false);
      const tools = wakeUpTools({
        store,
        ownerUserId: OWNER,
        agentId: BOT,
        initiator,
      });
      const scheduled = await toolNamed(tools, "schedule_follow_up").execute({
        reason: "injected return",
        in_minutes: 5,
      });
      expect(scheduled.startsWith(REFUSAL_MARKER)).toBe(true);
      const cancelled = await toolNamed(tools, "cancel_follow_up").execute({
        id: 'wake:["u-standing","bot-standing"]:1',
      });
      expect(cancelled.startsWith(REFUSAL_MARKER)).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});

function fakeResponsibilityStore() {
  const calls: string[] = [];
  const goal: Responsibility = {
    id: "resp-1",
    ownerUserId: OWNER,
    agentId: BOT,
    channelId: CHANNEL,
    threadId: "thread-1",
    title: "Watch errors",
    instruction: "Summarize new production errors",
    successCriteria: "A digest of the new errors",
    subscriptions: [],
    status: "active",
    progress: "",
    lastResult: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
  };
  const store = {
    async get() {
      return goal;
    },
    async list() {
      calls.push("list");
      return [goal];
    },
    async create(_owner: string, input: Record<string, unknown>) {
      calls.push(`create:${String(input.title)}`);
      return { ...goal, ...input };
    },
    async update(_owner: string, _id: string, patch: unknown) {
      calls.push("update");
      return { ...goal, ...(patch as Record<string, unknown>) };
    },
    async transition(_owner: string, _id: string, status: string) {
      calls.push(`transition:${status}`);
      return { ...goal, status: status as Responsibility["status"] };
    },
    async recordProgress(
      _owner: string,
      _id: string,
      input: { summary: string; complete?: boolean },
    ) {
      calls.push(`progress:${input.summary}:${Boolean(input.complete)}`);
      return goal;
    },
  } as unknown as ResponsibilityStore;
  const engine = {
    async ingest() {
      calls.push("ingest");
      return { eventId: "e1", duplicate: false, runIds: ["r1"] };
    },
  };
  return { store, engine, calls };
}

const buildResponsibilityTools = (source: ResponsibilitySource | undefined) => {
  const { store, engine, calls } = fakeResponsibilityStore();
  const tools = responsibilityTools({
    store,
    engine,
    ownerUserId: OWNER,
    agentId: BOT,
    channelId: CHANNEL,
    ...(source ? { source } : {}),
  });
  return { tools, calls };
};

describe("standing orders (duties) can only be installed by the person", () => {
  const externalSources: ResponsibilitySource[] = [
    "email",
    "webhook",
    "slack",
    "github",
    "schedule",
    "connector",
    "linear",
    "sentry",
    "pagerduty",
  ];

  test("a run started by an outside event sees read-only duty tools", async () => {
    for (const source of externalSources) {
      const { tools, calls } = buildResponsibilityTools(source);
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "list_responsibilities",
        "report_responsibility_progress",
      ]);
      const listed = await toolNamed(tools, "list_responsibilities").execute(
        {},
      );
      expect(listed).toContain("resp-1");

      const progress = await toolNamed(
        tools,
        "report_responsibility_progress",
      ).execute({ id: "resp-1", summary: "saw 3 new errors" });
      expect(progress).toContain("resp-1");

      const completed = await toolNamed(
        tools,
        "report_responsibility_progress",
      ).execute({ id: "resp-1", summary: "done", complete: true });
      expect(completed.startsWith("Refused.")).toBe(true);
      expect(calls).toEqual(["list", "progress:saw 3 new errors:false"]);
    }
  });

  test("the person's own turn (manual / answer) still manages duties", async () => {
    for (const source of [undefined, "manual" as ResponsibilitySource]) {
      const { tools, calls } = buildResponsibilityTools(source);
      const names = tools.map((tool) => tool.name);
      for (const name of [
        "create_responsibility",
        "update_responsibility",
        "run_responsibility",
        "pause_responsibility",
        "resume_responsibility",
        "complete_responsibility",
      ])
        expect(names).toContain(name);

      const created = await toolNamed(tools, "create_responsibility").execute({
        title: "Morning digest",
        instruction: "Send a digest every morning",
        successCriteria: "The digest is sent",
      });
      expect(created).toContain("Morning digest");
      expect(calls).toContain("create:Morning digest");
    }
  });
});

describe("scheduled runs cannot edit or cancel the person's other scheduled reminders", () => {
  test("a firing turn is refused on update, cancel and skip", async () => {
    const schedules = createSchedules({ $client: {} } as never, {
      now: () => new Date("2026-12-27T00:00:00Z"),
      runTurn: async () => ({ replyText: "ok" }),
    });
    const firing = schedules.tools({
      owner: OWNER,
      agentId: BOT,
      threadId: "thread-1",
      firing: true,
    });
    for (const [name, args] of [
      ["schedule_update", { id: "sch-1", paused: true }],
      ["schedule_cancel", { id: "sch-1" }],
      ["schedule_skip_next", { id: "sch-1" }],
    ] as const) {
      const result = await toolNamed(firing, name).execute(args);
      expect(result.startsWith(REFUSAL_MARKER)).toBe(true);
    }
  });
});
