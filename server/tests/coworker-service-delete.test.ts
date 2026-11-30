import { describe, expect, spyOn, test } from "bun:test";
import { createCoworkerService } from "../src/agents/service";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AuditEventInput } from "../src/audit";

const actor = { id: "user-1", role: "user" as const };

function harness(over: { softDeleteError?: Error; purgeError?: Error } = {}) {
  const softDeletes: { actor: unknown; agentId: string }[] = [];
  const purges: string[] = [];
  const audit: AuditEventInput[] = [];
  const store = {
    softDelete: async (deleteActor: unknown, agentId: string) => {
      softDeletes.push({ actor: deleteActor, agentId });
      if (over.softDeleteError) throw over.softDeleteError;
    },
  } as unknown as AgentProfileStore;
  const service = createCoworkerService({
    store,
    allowPrivateHosts: false,
    auditStore: {
      insert: async (event) => {
        audit.push(event);
      },
    },
  });
  const purge = {
    purge: async (_actor: unknown, agentId: string) => {
      purges.push(agentId);
      if (over.purgeError) throw over.purgeError;
      return {
        agentId,
        reset: null,
        removed: true,
        sharedConversationsKept: 0,
        panelsRemoved: 0,
        mainBotCleared: 0,
      };
    },
    purgeDeleted: async () => [],
  };
  return { service, purge, softDeletes, purges, audit };
}

describe("CoworkerService.deleteCoworker", () => {
  test("soft-deletes through the permissioned store, purges, and writes one audit row with both reports", async () => {
    const { service, purge, softDeletes, purges, audit } = harness();
    const result = await service.deleteCoworker(actor, "bot-1", {
      purge,
      audit: { byAgent: "creator", via: "bot/delete_bot" },
    });

    expect(softDeletes).toEqual([{ actor, agentId: "bot-1" }]);
    expect(purges).toEqual(["bot-1"]);
    expect(result.purged?.removed).toBe(true);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      eventType: "bot.deleted",
      targetId: "bot-1",
      payload: {
        byAgent: "creator",
        via: "bot/delete_bot",
        purged: expect.objectContaining({ removed: true }),
      },
    });
  });

  test("a purge failure does not turn the already written tombstone back into a delete failure", async () => {
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { service, purge, audit } = harness({
        purgeError: new Error("fs busy"),
      });
      const result = await service.deleteCoworker(actor, "bot-1", { purge });
      expect(result.purged).toBeNull();
      expect(audit[0]).toMatchObject({
        eventType: "bot.deleted",
        targetId: "bot-1",
      });
      expect(audit[0]?.payload).not.toHaveProperty("purged");
    } finally {
      consoleError.mockRestore();
    }
  });

  test("when softDelete refuses, nothing purges and nothing is audited as deleted", async () => {
    const { service, purge, purges, audit } = harness({
      softDeleteError: new Error("Agent not found."),
    });
    await expect(
      service.deleteCoworker(actor, "bot-1", { purge }),
    ).rejects.toThrow("Agent not found.");
    expect(purges).toHaveLength(0);
    expect(audit).toHaveLength(0);
  });
});
