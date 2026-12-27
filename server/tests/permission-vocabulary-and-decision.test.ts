import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  APPROVAL_LEVEL_WORDS,
  approvalLevelWord,
  BOT_DEVICE_ACCESS_WORDS,
  botDeviceAccessWord,
  CONFIRM_CATEGORY_WORDS,
  confirmCategoryWord,
  LEGACY_APPROVAL_LEVEL_ALIASES,
  LEGACY_BOT_DEVICE_ACCESS_ALIASES,
  LEGACY_CONFIRM_CATEGORY_ALIASES,
  type LegacyApprovalLevelWord,
  legacyApprovalLevel,
  legacyBotDeviceAccess,
  legacyConfirmCategory,
  PERMISSION_WORD_INFO,
  PERMISSION_WORD_SCOPES,
} from "../../shared/bot-permission";
import { CONFIRM_CATEGORY_INFO } from "../../shared/confirmations";
import {
  boundaryRuling,
  type ConfirmationRuling,
  candidateConfirmationLayer,
  createPermissionDecision,
  decidePermission,
} from "../src/approvals/decision";
import { type ApprovalLevel, levelWord } from "../src/approvals/level";
import { decideAction } from "../src/approvals/policy";
import { decideMode } from "../src/confirmations/classify";
import { markTurnTainted, withTurnTaint } from "../src/confirmations/context";
import {
  createComputerConfirmGate,
  createConfirmations,
} from "../src/confirmations/service";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema/core";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

describe("permission vocabulary (shared/bot-permission.ts) is one scoped source", () => {
  test("every canonical word belongs to exactly one scope and one meaning", () => {
    const all = [
      ...BOT_DEVICE_ACCESS_WORDS,
      ...CONFIRM_CATEGORY_WORDS,
      ...APPROVAL_LEVEL_WORDS,
    ];
    // No word is shared by two scopes: ask / full / auto can no longer be read two ways.
    expect(new Set(all).size).toBe(all.length);
    for (const word of all) {
      const info = PERMISSION_WORD_INFO[word];
      expect(info).toBeDefined();
      expect(PERMISSION_WORD_SCOPES).toContain(info.scope);
      expect(info.label.length).toBeGreaterThan(0);
      expect(info.meaning.length).toBeGreaterThan(0);
      expect(info.behaviour.length).toBeGreaterThan(0);
      expect(
        word.startsWith(
          info.scope === "bot-device-access"
            ? "device."
            : info.scope === "confirm-category"
              ? "confirm."
              : "level.",
        ),
      ).toBe(true);
    }
  });

  test("the same legacy token maps to a different canonical word per scope (旧词只在边界按作用域解析)", () => {
    expect(botDeviceAccessWord("ask")).toBe("device.ask");
    expect(confirmCategoryWord("ask")).toBe("confirm.ask");
    expect(approvalLevelWord("ask")).toBe("level.ask");
    // `full` used to mean "device actions no longer ask" in bot permission and "everything allowed"
    // in approval level. Now they are two different canonical words.
    expect(botDeviceAccessWord("full")).toBe("device.allow");
    expect(approvalLevelWord("full")).toBe("level.full");
    expect(botDeviceAccessWord("full")).not.toBe(approvalLevelWord("full"));
    // `auto` only exists in the category and level scopes, with different words.
    expect(botDeviceAccessWord("auto")).toBeUndefined();
    expect(confirmCategoryWord("auto")).toBe("confirm.auto");
    expect(approvalLevelWord("auto")).toBe("level.auto");
  });

  test("each scope refuses the other scopes' words", () => {
    expect(botDeviceAccessWord("level.full")).toBeUndefined();
    expect(botDeviceAccessWord("confirm.auto")).toBeUndefined();
    expect(confirmCategoryWord("device.allow")).toBeUndefined();
    expect(confirmCategoryWord("level.auto")).toBeUndefined();
    expect(approvalLevelWord("device.allow")).toBeUndefined();
    expect(approvalLevelWord("confirm.ask")).toBeUndefined();
    expect(botDeviceAccessWord(42)).toBeUndefined();
    expect(confirmCategoryWord(null)).toBeUndefined();
    expect(approvalLevelWord({})).toBeUndefined();
  });

  test("legacy alias tables round-trip through the canonical words", () => {
    for (const legacy of Object.keys(
      LEGACY_BOT_DEVICE_ACCESS_ALIASES,
    ) as (keyof typeof LEGACY_BOT_DEVICE_ACCESS_ALIASES)[]) {
      const word = LEGACY_BOT_DEVICE_ACCESS_ALIASES[legacy];
      expect(botDeviceAccessWord(legacy)).toBe(word);
      expect(botDeviceAccessWord(word)).toBe(word);
      expect(legacyBotDeviceAccess(word)).toBe(legacy);
    }
    for (const legacy of Object.keys(
      LEGACY_CONFIRM_CATEGORY_ALIASES,
    ) as (keyof typeof LEGACY_CONFIRM_CATEGORY_ALIASES)[]) {
      const word = LEGACY_CONFIRM_CATEGORY_ALIASES[legacy];
      expect(confirmCategoryWord(legacy)).toBe(word);
      expect(legacyConfirmCategory(word)).toBe(legacy);
    }
    for (const legacy of Object.keys(
      LEGACY_APPROVAL_LEVEL_ALIASES,
    ) as (keyof typeof LEGACY_APPROVAL_LEVEL_ALIASES)[]) {
      const word = LEGACY_APPROVAL_LEVEL_ALIASES[legacy];
      expect(approvalLevelWord(legacy)).toBe(word);
      expect(legacyApprovalLevel(word)).toBe(legacy as LegacyApprovalLevelWord);
    }
  });

  test("legacy tokens are the only spellings stored and returned to the web app", () => {
    expect(legacyBotDeviceAccess("device.ask")).toBe("ask");
    expect(legacyBotDeviceAccess("device.allow")).toBe("full");
    expect(legacyConfirmCategory("confirm.ask")).toBe("ask");
    expect(legacyConfirmCategory("confirm.auto")).toBe("auto");
    expect(legacyApprovalLevel("level.ask")).toBe("ask");
    expect(legacyApprovalLevel("level.full")).toBe("full");
  });
});

describe("decidePermission — the one decision table (boundary → confirmation → approval)", () => {
  test("boundary denial beats every other layer (action_policy never overridden)", () => {
    const decision = decidePermission({
      boundary: { forward: false, reason: "denied by rule" },
      confirmation: { verdict: "allow" },
      approval: "allow",
    });
    expect(decision).toEqual({
      settled: true,
      layer: "boundary",
      outcome: "deny",
      reason: "denied by rule",
    });
    expect(
      boundaryRuling({ forward: false, reason: "x", matched: "r1" }),
    ).toEqual({
      forward: false,
      reason: "x",
      matched: "r1",
    });
  });

  test("confirmation deny or confirm settles before the approval layer", () => {
    expect(
      decidePermission({
        confirmation: { verdict: "deny", message: "cancelled" },
        approval: "allow",
      }),
    ).toEqual({
      settled: true,
      layer: "confirmation",
      outcome: "deny",
      reason: "cancelled",
    });
    expect(
      decidePermission({
        confirmation: { verdict: "confirm" },
        approval: "allow",
      }),
    ).toEqual({ settled: true, layer: "confirmation", outcome: "confirm" });
  });

  test("confirmation 'pass' hands to the approval layer; confirmation auto does not widen approval", () => {
    // Confirmation layer said "go ahead" (preference auto / rule), approval layer still asks.
    expect(
      decidePermission({
        confirmation: { verdict: "pass" },
        approval: "approve",
      }),
    ).toEqual({ settled: true, layer: "approval", outcome: "approve" });
    expect(
      decidePermission({
        confirmation: { verdict: "pass" },
        approval: "handoff",
      }),
    ).toEqual({ settled: true, layer: "approval", outcome: "handoff" });
    expect(
      decidePermission({ confirmation: { verdict: "pass" }, approval: "deny" }),
    ).toEqual({ settled: true, layer: "approval", outcome: "deny" });
    expect(
      decidePermission({
        confirmation: { verdict: "pass" },
        approval: "allow",
      }),
    ).toEqual({ settled: true, layer: "approval", outcome: "allow" });
  });

  test("a confirmation-layer allow (purchase-confirmed window) short-circuits only when approval does not object", () => {
    expect(
      decidePermission({
        confirmation: { verdict: "allow", reason: "purchase-confirmed" },
      }),
    ).toEqual({
      settled: true,
      layer: "confirmation",
      outcome: "allow",
      reason: "purchase-confirmed",
    });
    expect(
      decidePermission({
        confirmation: { verdict: "allow" },
        approval: "approve",
      }),
    ).toEqual({ settled: true, layer: "approval", outcome: "approve" });
  });

  test("with no ruling at all the action is handed to the approval layer", () => {
    expect(decidePermission({})).toEqual({ settled: false, layer: "approval" });
    expect(decidePermission({ confirmation: { verdict: "pass" } })).toEqual({
      settled: false,
      layer: "approval",
    });
  });
});

describe("createPermissionDecision — the runtime gate callers use", () => {
  const candidate = {
    actorId: "user-1",
    botId: "bot-1",
    toolRef: "connector/send_email",
    effect: "write",
    scope: "connector",
    args: { to: "a@b.com" },
  };

  test("denies from the boundary or the confirmation layer without consulting approval", async () => {
    let approved = 0;
    const gate = createPermissionDecision({
      confirm: (): ConfirmationRuling => ({
        verdict: "deny",
        message: "cancelled by person",
      }),
      approve: async () => {
        approved += 1;
        return undefined;
      },
    });
    await expect(gate(candidate)).rejects.toThrow("cancelled by person");
    // The boundary is checked before the confirmation layer, so its refusal is the one reported.
    await expect(
      gate(candidate, { forward: false, reason: "policy said no" }),
    ).rejects.toThrow("policy said no");
    expect(approved).toBe(0);

    const boundaryOnly = createPermissionDecision({
      confirm: (): ConfirmationRuling => ({ verdict: "pass" }),
      approve: async () => {
        approved += 1;
        return undefined;
      },
    });
    await expect(
      boundaryOnly(candidate, { forward: false, reason: "policy said no" }),
    ).rejects.toThrow("policy said no");
    expect(approved).toBe(0);
  });

  test("confirmation allow short-circuits; confirmation pass runs the approval gate", async () => {
    let approved = 0;
    const allowGate = createPermissionDecision({
      confirm: (): ConfirmationRuling => ({
        verdict: "allow",
        reason: "purchase-confirmed",
      }),
      approve: async () => {
        approved += 1;
        return undefined;
      },
    });
    expect(await allowGate(candidate)).toBeUndefined();
    expect(approved).toBe(0);

    const permit = { complete: async () => undefined };
    const passGate = createPermissionDecision({
      confirm: (): ConfirmationRuling => ({ verdict: "pass" }),
      approve: async () => permit,
    });
    expect(await passGate(candidate)).toBe(permit);
  });

  test("custom refuse is what gets thrown", async () => {
    class Refused extends Error {}
    const gate = createPermissionDecision({
      confirm: (): ConfirmationRuling => ({ verdict: "deny", message: "no" }),
      approve: async () => undefined,
      refuse: (message) => new Refused(message),
    });
    await expect(gate(candidate)).rejects.toBeInstanceOf(Refused);
  });

  test("deprecated createComputerConfirmGate is the same path: confirmation first, then nextGate", async () => {
    const calls: string[] = [];
    const confirmations = {
      pageAction: async () => {
        calls.push("pageAction");
        return null;
      },
      computerAction: async () => {
        calls.push("computerAction");
        return { ok: false as const, message: "refused by confirm card" };
      },
      purchaseConfirmed: async () => false,
    };
    const gate = createComputerConfirmGate({
      confirmations,
      nextGate: async () => {
        calls.push("nextGate");
        return "approved";
      },
      isRecheck: () => false,
      isTainted: () => false,
      refuse: (message) => new Error(message),
    });
    const runCandidate = {
      actorId: "user-1",
      botId: "bot-1",
      toolRef: "computer_run_command",
      effect: "write",
      scope: "workspace",
      args: { command: "ls" },
      target: {},
      continuation: { threadId: "t-1", toolCallId: "call-1" },
    };
    await expect(gate(runCandidate)).rejects.toThrow("refused by confirm card");
    expect(calls).toEqual(["computerAction"]);

    // Recheck skips the confirmation layer entirely and goes to the approval layer.
    calls.length = 0;
    const recheckGate = createComputerConfirmGate({
      confirmations,
      nextGate: async () => {
        calls.push("nextGate");
        return "approved";
      },
      isRecheck: () => true,
      isTainted: () => false,
      refuse: (message) => new Error(message),
    });
    expect(await recheckGate(runCandidate)).toBe("approved");
    expect(calls).toEqual(["nextGate"]);
  });

  test("candidateConfirmationLayer denies when the confirmation check refuses and passes otherwise", async () => {
    const refuseCard = candidateConfirmationLayer(
      {
        pageAction: async () => ({
          ok: false as const,
          message: "click needs a card",
        }),
        computerAction: async () => null,
        purchaseConfirmed: async () => false,
      },
      { isRecheck: () => false, isTainted: () => false },
    );
    const ruling: ConfirmationRuling = await refuseCard({
      ...candidate,
      toolRef: "computer_click",
      target: { pageUrl: "https://example.com", element: { name: "Send" } },
    });
    expect(ruling).toEqual({ verdict: "deny", message: "click needs a card" });

    const passLayer = candidateConfirmationLayer(
      {
        pageAction: async () => null,
        computerAction: async () => null,
        purchaseConfirmed: async () => false,
      },
      { isRecheck: () => false, isTainted: () => false },
    );
    expect(await passLayer(candidate)).toEqual({ verdict: "pass" });
  });
});

describe("permission denial matrix — legacy words keep the exact same verdicts after convergence", () => {
  test("approval level legacy words (ask / edits / auto / full) on each representative action", async () => {
    const matrix: {
      level: ApprovalLevel;
      toolRef: string;
      effect: string;
      args?: Record<string, unknown>;
      expect: "ask" | "allow" | "deny" | "hand_off";
    }[] = [
      {
        level: "ask",
        toolRef: "computer_write_file",
        effect: "write",
        expect: "ask",
      },
      {
        level: "ask",
        toolRef: "computer_read_file",
        effect: "read",
        expect: "allow",
      },
      {
        level: "edits",
        toolRef: "computer_write_file",
        effect: "write",
        expect: "allow",
      },
      {
        level: "edits",
        toolRef: "connector/send_email",
        effect: "write",
        expect: "ask",
      },
      {
        level: "auto",
        toolRef: "connector/send_email",
        effect: "write",
        expect: "allow",
      },
      {
        level: "auto",
        toolRef: "computer_read_file",
        effect: "read",
        expect: "allow",
      },
      {
        level: "full",
        toolRef: "connector/send_email",
        effect: "write",
        expect: "allow",
      },
      {
        level: "full",
        toolRef: "connector/payment",
        effect: "write",
        args: { action: "pay invoice" },
        expect: "hand_off",
      },
    ];
    for (const row of matrix) {
      const outcome = await decideAction({
        candidate: {
          actorId: "user-1",
          botId: "bot-1",
          toolRef: row.toolRef,
          effect: row.effect,
          scope: "workspace",
          args: row.args ?? {},
        },
        team: [],
        personal: [],
        customRulesEnabled: true,
        autoReview: false,
        askBeforeChanges: false,
        approvalLevel: row.level,
      });
      expect(outcome.behaviour).toBe(row.expect);
      // The canonical word is the one the policy compares; the legacy word maps into it.
      expect(levelWord(row.level)).toBe(
        LEGACY_APPROVAL_LEVEL_ALIASES[row.level],
      );
    }
  });

  test("confirm category legacy words (ask / auto) on each representative category", () => {
    const categories = [
      "message",
      "delete",
      "purchase",
      "device",
      "admin",
    ] as const;
    for (const category of categories) {
      const ask = decideMode({
        category,
        text: "do the thing",
        pref: "ask",
        rules: [],
        tainted: false,
      });
      expect(ask).toEqual({
        mode: "confirm.ask",
        source: CONFIRM_CATEGORY_INFO[category].locked
          ? "safety"
          : "preference",
      });
      const auto = decideMode({
        category,
        text: "do the thing",
        pref: "auto",
        rules: [],
        tainted: false,
      });
      if (CONFIRM_CATEGORY_INFO[category].locked) {
        // Locked categories still always confirm, whatever the preference says.
        expect(auto).toEqual({ mode: "confirm.ask", source: "safety" });
      } else {
        expect(auto).toEqual({ mode: "confirm.auto", source: "preference" });
      }
      // Tainted turns escalate the same way they did before the vocabulary split.
      const tainted = decideMode({
        category,
        text: "do the thing",
        pref: "auto",
        rules: [],
        tainted: true,
      });
      expect(tainted).toEqual({ mode: "confirm.ask", source: "safety" });
    }
    // Rule precedence (ask beats auto) unchanged.
    expect(
      decideMode({
        category: "message",
        text: "email alice about invoice",
        pref: "auto",
        rules: [
          {
            id: "r-auto",
            category: "message",
            mode: "auto",
            keywords: ["alice"],
          },
          {
            id: "r-ask",
            category: "message",
            mode: "ask",
            keywords: ["alice", "invoice"],
          },
        ],
        tainted: false,
      }),
    ).toEqual({ mode: "confirm.ask", source: "rule", ruleId: "r-ask" });
  });
});

describe("bot device permission (ask / full) and the unified gate against a real store", () => {
  let handle: PgliteDatabaseHandle;
  let compat: PgliteCompatClient;
  let confirmations: ReturnType<typeof createConfirmations>;
  let userSeq = 0;

  async function createIsolatedUser(prefix: string): Promise<string> {
    userSeq += 1;
    const id = `${prefix}-${userSeq}`;
    await handle.db.insert(users).values({
      id,
      email: `${id}@example.com`,
      name: `Tester ${id}`,
    });
    return id;
  }

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    compat = handle.db.$client as unknown as PgliteCompatClient;
    await ensureAllRuntimeTables(compat);
    confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
    confirmations.setBotAccess(async () => true);
  });

  afterAll(async () => {
    await handle.close();
  });

  test("device decisions: legacy ask / full keep their exact meaning through the canonical words", async () => {
    const askUser = await createIsolatedUser("device-ask");
    const fullUser = await createIsolatedUser("device-full");
    const prefUser = await createIsolatedUser("device-pref");
    const agentId = "bot-vocab-matrix";

    // Legacy word written exactly as the old API stored it.
    await confirmations.setBotPermission({ id: askUser }, agentId, {
      mode: "ask",
    });
    await confirmations.setBotPermission({ id: fullUser }, agentId, {
      mode: "full",
      acknowledged: true,
    });
    await confirmations.setPref(prefUser, "device", "auto", "auto device");

    // ask: always confirm, even if the category preference is auto.
    expect(await confirmations.deviceDecision(askUser, agentId, "run ls")).toBe(
      "device.ask",
    );
    // full: device actions proceed without asking.
    expect(
      await confirmations.deviceDecision(fullUser, agentId, "run ls"),
    ).toBe("device.allow");
    // No stored permission: follows the "操作你的电脑" preference.
    expect(
      await confirmations.deviceDecision(prefUser, agentId, "run ls"),
    ).toBe("confirm.auto");

    // The device hub still receives its legacy vocabulary (auto / ask / full).
    expect(
      await confirmations.deviceHook.before({
        ownerUserId: fullUser,
        botId: agentId,
        operation: "shell",
        operationLabel: "运行命令",
        summary: "ls",
        args: { command: "ls" },
      }),
    ).toBe("full");
    expect(
      await confirmations.deviceHook.before({
        ownerUserId: askUser,
        botId: agentId,
        operation: "shell",
        operationLabel: "运行命令",
        summary: "ls",
        args: { command: "ls" },
      }),
    ).toBe("ask");
    expect(
      await confirmations.deviceHook.before({
        ownerUserId: prefUser,
        botId: agentId,
        operation: "shell",
        operationLabel: "运行命令",
        summary: "ls",
        args: { command: "ls" },
      }),
    ).toBe("auto");

    // A keyword "ask first" rule still overrides full access.
    await confirmations.addRule(fullUser, {
      text: "deploy 先问我",
      category: "device",
      mode: "ask",
      keywords: ["deploy"],
    });
    expect(
      await confirmations.deviceDecision(
        fullUser,
        agentId,
        "deploy production",
      ),
    ).toBe("device.ask");
    // A tainted turn upgrades full access to a confirmation as well.
    await withTurnTaint(async () => {
      markTurnTainted("web_fetch:https://untrusted.example");
      expect(
        await confirmations.deviceDecision(fullUser, agentId, "run ls"),
      ).toBe("device.ask");
    });

    // The web view still reports the legacy words, and reading them back is stable.
    const view = await confirmations.botPermission(fullUser, agentId);
    expect(view.mode).toBe("full");
    expect(view.stored).toBe("full");
  });

  test("the unified gate does not let a confirmation-layer allow widen an approval-layer refusal", async () => {
    const user = await createIsolatedUser("device-gate");
    const agentId = "bot-vocab-gate";
    let approved = 0;

    const gate = createPermissionDecision({
      confirm: candidateConfirmationLayer(confirmations, {
        isRecheck: () => false,
        isTainted: () => false,
      }),
      approve: async () => {
        approved += 1;
        return undefined;
      },
      refuse: (message) => new Error(message),
    });

    // No confirm-card category for a plain connector tool: confirmation passes, approval is asked.
    await gate({
      actorId: user,
      botId: agentId,
      toolRef: "connector/send_email",
      effect: "write",
      scope: "connector",
      args: { to: "alice@example.com" },
    });
    expect(approved).toBe(1);
  });
});
