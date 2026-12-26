import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { Observable } from "rxjs";
import { createHandoffDesk, HANDOFF_KIND } from "../src/agents/handoff";
import {
  createHandoffDelivery,
  type ThreadLock,
  type ThreadRunner,
} from "../src/agents/handoff-delivery";
import type { HandoffWork } from "../src/agents/handoff-runner";
import { signHandoffDeliveryRun } from "../src/agents/handoff-signing";
import { configureBotLifecycle } from "../src/agents/lifecycle";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AgentProfile } from "../src/agents/profile-types";
import {
  assignmentLevel,
  engineCap,
  engineForProfile,
  maxApprovalLevel,
  parseApprovalLevel,
} from "../src/approvals/level";
import { decideAction } from "../src/approvals/policy";
import type { AuditEventInput, AuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createWorkQueue } from "../src/work/queue";

const ENCRYPTION_KEY = "delegated-approval-level-test-secret-key-32b";
const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

function makeProfile(
  id: string,
  name: string,
  overrides?: Partial<AgentProfile>,
): AgentProfile {
  return {
    id,
    name,
    title: name,
    roleDescription: "",
    avatarSeed: id,
    visibility: "private",
    ownerUserId: "user-1",
    systemOwned: false,
    hidden: false,
    pinned: false,
    deletedAt: null,
    endpoint: null,
    hasAuth: false,
    hasCallbackToken: false,
    createdByAgentId: null,
    createdDepth: 0,
    ...overrides,
  } as AgentProfile;
}

function makeProfilesStub(list: AgentProfile[]): AgentProfileStore {
  return {
    list: async () => list,
    get: async (_actor: unknown, id: string) =>
      list.find((item) => item.id === id) ?? null,
  } as unknown as AgentProfileStore;
}

describe("approval levels and delegation", () => {
  test("levels only rise on delegation and are capped by the target engine", () => {
    expect(maxApprovalLevel("ask", "full")).toBe("full");
    expect(maxApprovalLevel("auto", "edits")).toBe("auto");
    expect(engineCap("full", "remote-ag-ui")).toBe("edits");
    expect(engineCap("auto", "native")).toBe("auto");
    expect(parseApprovalLevel("bogus")).toBe("ask");
    expect(engineForProfile({ endpoint: "https://bot.example/agui" })).toBe(
      "remote-ag-ui",
    );
    expect(engineForProfile({ endpoint: null })).toBe("native");

    expect(
      assignmentLevel({
        own: "ask",
        inherited: "full",
        engine: "native",
        eligible: true,
      }),
    ).toEqual({ level: "full", source: "chief" });
    expect(
      assignmentLevel({
        own: "ask",
        inherited: "full",
        engine: "remote-ag-ui",
        eligible: true,
      }),
    ).toEqual({ level: "edits", source: "engine_cap" });
    expect(
      assignmentLevel({
        own: "ask",
        inherited: "full",
        engine: "native",
        eligible: false,
      }),
    ).toEqual({ level: "ask", source: "own" });
    // Never lowers a target that is already stricter than the chief.
    expect(
      assignmentLevel({
        own: "full",
        inherited: "ask",
        engine: "native",
        eligible: true,
      }),
    ).toEqual({ level: "full", source: "own" });
  });

  test("approval level is a default layer: rules override it and safety stays highest", async () => {
    const writeCandidate = {
      actorId: "user-1",
      botId: "bot-1",
      toolRef: "computer_write_file",
      effect: "write",
      scope: "workspace",
      args: { path: "a.txt" },
    };
    const base = {
      candidate: writeCandidate,
      team: [],
      personal: [],
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: false,
    } as const;
    expect(
      (await decideAction({ ...base, approvalLevel: "ask" })).behaviour,
    ).toBe("ask");
    expect(
      (await decideAction({ ...base, approvalLevel: "edits" })).behaviour,
    ).toBe("allow");
    expect(
      (
        await decideAction({
          ...base,
          candidate: { ...writeCandidate, toolRef: "connector/send_email" },
          approvalLevel: "edits",
        })
      ).behaviour,
    ).toBe("ask");
    expect(
      (await decideAction({ ...base, approvalLevel: "full" })).behaviour,
    ).toBe("allow");
    // A personal rule still overrides the level.
    expect(
      (
        await decideAction({
          ...base,
          approvalLevel: "full",
          personal: [
            {
              id: "rule-1",
              ownerUserId: "user-1",
              botId: "*",
              toolRef: "*",
              effect: "*",
              scope: "*",
              behaviour: "ask",
              revokedAt: null,
              createdAt: new Date("2026-01-01T00:00:00Z"),
            },
          ],
        })
      ).behaviour,
    ).toBe("ask");
    // Safety floor wins over full access.
    expect(
      (
        await decideAction({
          ...base,
          candidate: {
            ...writeCandidate,
            toolRef: "connector/payment",
            args: { action: "pay invoice" },
          },
          approvalLevel: "full",
        })
      ).behaviour,
    ).toBe("hand_off");
  });

  test("edits only allows workspace file write tools, not arbitrary refs containing write words", async () => {
    const base = {
      team: [],
      personal: [],
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: false,
      approvalLevel: "edits" as const,
    };
    for (const toolRef of [
      "github/create_issue",
      "schedules/create",
      "mcp/update_record",
      "connector/write_file",
      "connector/send_email",
    ]) {
      const outcome = await decideAction({
        ...base,
        candidate: {
          actorId: "user-1",
          botId: "bot-1",
          toolRef,
          effect: "write",
          scope: "workspace",
          args: {},
        },
      });
      expect(outcome.behaviour).toBe("ask");
    }
    for (const toolRef of [
      "computer_write_file",
      "devices/write_file",
      "devices/edit_file",
      "devices/apply_patch",
    ]) {
      const outcome = await decideAction({
        ...base,
        candidate: {
          actorId: "user-1",
          botId: "bot-1",
          toolRef,
          effect: "write",
          scope: "workspace",
          args: {},
        },
      });
      expect(outcome.behaviour).toBe("allow");
    }
  });

  test("askBeforeChanges wins over inherited approval levels; only the target owner's own level relaxes it", async () => {
    const candidate = {
      actorId: "user-1",
      botId: "bot-1",
      toolRef: "computer_write_file",
      effect: "write",
      scope: "workspace",
      args: { path: "a.txt" },
    };
    const base = {
      candidate,
      team: [],
      personal: [],
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: true,
    } as const;
    expect(
      (
        await decideAction({
          ...base,
          approvalLevel: "auto",
          approvalLevelSource: "chief",
        })
      ).behaviour,
    ).toBe("ask");
    expect(
      (
        await decideAction({
          ...base,
          approvalLevel: "auto",
          approvalLevelSource: "engine_cap",
        })
      ).behaviour,
    ).toBe("ask");
    expect(
      (
        await decideAction({
          ...base,
          approvalLevel: "auto",
          approvalLevelSource: "own",
        })
      ).behaviour,
    ).toBe("allow");
  });
});

describe("delegated approval level in handoff (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-approval-level-"));
    handle = await createPgliteDatabase(
      `pglite://${join(tempRoot, "pg").replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('user-1', 'u1@example.com', 'User 1') ON CONFLICT (id) DO NOTHING`,
    );
  }, 120_000);

  beforeEach(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM bot_lifecycle");
  }, 60_000);

  afterAll(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }, 60_000);

  test("handoff payload records the raised and engine-capped level", async () => {
    const from = makeProfile("bot-from", "Planner", {
      approvalLevel: "full",
    });
    const nativeTarget = makeProfile("bot-native", "Native", {
      approvalLevel: "ask",
    });
    const remoteTarget = makeProfile("bot-remote", "Remote", {
      approvalLevel: "ask",
      endpoint: "https://remote.example/agui",
    });
    const queue = createWorkQueue(db);
    const audit = {
      insert: async (_event: AuditEventInput) => {},
    } as unknown as AuditStore;
    const desk = createHandoffDesk({
      queue,
      profiles: makeProfilesStub([from, nativeTarget, remoteTarget]),
      mayAddress: async () => true,
      actorFor: async () => ({ id: "user-1", role: "user" }),
      auditStore: audit,
      caps: { maxDepth: 2, maxPerRun: 3 },
    });
    const fromRun = {
      botId: "bot-from",
      actorId: "user-1",
      runId: "run-1",
      threadId: "thread-1",
      depth: 0,
      initiator: { kind: "person" as const },
    };
    expect(
      await desk.send({
        from: fromRun,
        target: "Native",
        envelope: { task: "do work" },
      }),
    ).toEqual({ ok: true, to: "bot-native", toName: "Native" });
    expect(
      await desk.send({
        from: { ...fromRun, runId: "run-2" },
        target: "Remote",
        envelope: { task: "do remote work" },
      }),
    ).toEqual({ ok: true, to: "bot-remote", toName: "Remote" });
    // External origin does not inherit the chief's level.
    expect(
      await desk.send({
        from: {
          ...fromRun,
          runId: "run-3",
          initiator: { kind: "deployment" as const },
        },
        target: "Native",
        envelope: { task: "external work" },
      }),
    ).toEqual({ ok: true, to: "bot-native", toName: "Native" });
    // A multi-hop handoff still inherits the level flowing down the chain.
    expect(
      await desk.send({
        from: {
          ...fromRun,
          runId: "run-4",
          initiator: { kind: "handoff" as const, id: "bot-earlier" },
        },
        target: "Native",
        envelope: { task: "multi-hop work" },
      }),
    ).toEqual({ ok: true, to: "bot-native", toName: "Native" });

    const rows = await db.$client.unsafe<
      { key: string; payload: HandoffWork }[]
    >(
      `SELECT key, payload FROM work_items WHERE kind=$1 ORDER BY created_at`,
      [HANDOFF_KIND],
    );
    const byTask = new Map(rows.map((row) => [row.payload.task, row.payload]));
    expect(byTask.get("do work")?.approvalLevel).toBe("full");
    expect(byTask.get("do work")?.approvalLevelSource).toBe("chief");
    expect(byTask.get("do remote work")?.approvalLevel).toBe("edits");
    expect(byTask.get("do remote work")?.approvalLevelSource).toBe(
      "engine_cap",
    );
    expect(byTask.get("external work")?.approvalLevel).toBe("ask");
    expect(byTask.get("external work")?.approvalLevelSource).toBe("own");
    expect(byTask.get("multi-hop work")?.approvalLevel).toBe("full");
    expect(byTask.get("multi-hop work")?.approvalLevelSource).toBe("chief");
  });

  test("handoff delivery forwards the effective level to the target run", async () => {
    let seenForwarded: Record<string, unknown> | undefined;
    const agent = {
      threadId: "",
      setMessages() {},
      getMessages() {
        return [];
      },
      runAgent(input: { forwardedProps?: Record<string, unknown> }) {
        seenForwarded = input.forwardedProps;
      },
    } as unknown as AbstractAgent;
    const lock: ThreadLock = {
      acquire: async ({ runId }) => ({ runId }),
      renew: async () => {},
      release: async () => {},
    };
    const runner: ThreadRunner = {
      run: (request) => {
        seenForwarded = (
          request.input as { forwardedProps?: Record<string, unknown> }
        )?.forwardedProps;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.complete();
        });
      },
    };
    const delivery = createHandoffDelivery({
      agentFor: async () => agent,
      history: async () => [],
      runner,
      lock,
      mintThreadId: () => "scratch-1",
      newRunId: () => "run-1",
    });
    const work: HandoffWork = {
      fromBotId: "bot-from",
      toBotId: "bot-to",
      actorId: "user-1",
      threadId: "thread-ask",
      runId: "run-ask",
      depth: 1,
      task: "do work",
      approvalLevel: "edits",
      approvalLevelSource: "engine_cap",
    };
    await delivery.deliver({
      work,
      message: "prompt",
      assertion: signHandoffDeliveryRun(work, ENCRYPTION_KEY),
    });
    expect(seenForwarded?.chisabotApprovalLevel).toBe("edits");
    expect(seenForwarded?.chisabotApprovalLevelSource).toBe("engine_cap");
    expect(seenForwarded?.chisabotAuthority).toBe("information only");
  });

  test("handoff delivery does not forward the default ask level", async () => {
    let seenForwarded: Record<string, unknown> | undefined;
    const agent = {
      threadId: "",
      setMessages() {},
      getMessages() {
        return [];
      },
      runAgent() {},
    } as unknown as AbstractAgent;
    const lock: ThreadLock = {
      acquire: async ({ runId }) => ({ runId }),
      renew: async () => {},
      release: async () => {},
    };
    const runner: ThreadRunner = {
      run: (request) => {
        seenForwarded = (
          request.input as { forwardedProps?: Record<string, unknown> }
        )?.forwardedProps;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.complete();
        });
      },
    };
    const delivery = createHandoffDelivery({
      agentFor: async () => agent,
      history: async () => [],
      runner,
      lock,
      mintThreadId: () => "scratch-1",
      newRunId: () => "run-1",
    });
    const work: HandoffWork = {
      fromBotId: "bot-from",
      toBotId: "bot-to",
      actorId: "user-1",
      threadId: "thread-ask",
      runId: "run-ask",
      depth: 1,
      task: "do work",
      approvalLevel: "ask",
      approvalLevelSource: "own",
      initiator: { kind: "person" },
    };
    await delivery.deliver({
      work,
      message: "prompt",
      assertion: signHandoffDeliveryRun(work, ENCRYPTION_KEY),
    });
    expect(seenForwarded?.chisabotApprovalLevel).toBeUndefined();
    expect(seenForwarded?.chisabotApprovalLevelSource).toBeUndefined();
    expect(seenForwarded?.chisabotAuthority).toBe(
      "on their behalf at your level",
    );
  });
});
