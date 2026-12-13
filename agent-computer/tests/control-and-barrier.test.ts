import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  createActionBarrier,
  type ExpiredLease,
} from "../src/action-barrier";
import {
  ControlError,
  ControlRequestError,
  canBotAct,
  createControl,
  HELP_REQUEST_TTL_MS,
  HUMAN_HOLD_TTL_MS,
  SECRET_REQUEST_TTL_MS,
  SnapshotRequiredError,
} from "../src/control";
import type { ControlStore, StoredControl } from "../src/control-store";

function createFakeClock(startIso = "2026-06-15T12:00:00.000Z") {
  let currentMs = Date.parse(startIso);
  return {
    nowIso: () => new Date(currentMs).toISOString(),
    nowMs: () => currentMs,
    advance(ms: number) {
      currentMs += ms;
    },
  };
}

function createMemoryControlStore() {
  const saved: StoredControl[] = [];
  const store: ControlStore = {
    load: async () => saved.at(-1),
    save: async (state) => {
      saved.push(structuredClone(state));
    },
    flush: async () => {},
    pending: () => false,
  };
  return { store, saved };
}

describe("agent-computer/control", () => {
  test("canBotAct enforces human control, requested handoff, recoveryRequired, and resumeSnapshotRequired", () => {
    expect(
      canBotAct(
        { holder: "bot", requested: false, resumeSnapshotRequired: false },
        true,
      ),
    ).toEqual({ allowed: true });

    expect(
      canBotAct(
        { holder: "human", requested: false, resumeSnapshotRequired: false },
        false,
      ),
    ).toEqual({ allowed: false, reason: "human" });

    expect(
      canBotAct(
        { holder: "bot", requested: true, resumeSnapshotRequired: false },
        false,
      ),
    ).toEqual({ allowed: false, reason: "human" });

    expect(
      canBotAct(
        {
          holder: "bot",
          requested: false,
          resumeSnapshotRequired: false,
          recoveryRequired: true,
        },
        false,
      ),
    ).toEqual({ allowed: false, reason: "human" });

    expect(
      canBotAct(
        { holder: "bot", requested: false, resumeSnapshotRequired: true },
        true,
      ),
    ).toEqual({ allowed: false, reason: "snapshot" });

    // Non-mutation is allowed even when resumeSnapshotRequired=true
    expect(
      canBotAct(
        { holder: "bot", requested: false, resumeSnapshotRequired: true },
        false,
      ),
    ).toEqual({ allowed: true });
  });

  test("handles requestHelp -> take -> noteHumanActivity -> release -> snapshotTaken, alias dedupe, and TTL expiry", async () => {
    const clock = createFakeClock();
    const { store } = createMemoryControlStore();
    let snapshotsInvalidated = 0;
    const ctrl = createControl(clock.nowIso, {
      store,
      invalidateSnapshot: () => {
        snapshotsInvalidated += 1;
      },
    });

    // Invalid toolCallId rejected
    expect(() => ctrl.requestHelp("need login", "   ")).toThrow(
      ControlRequestError,
    );
    expect(() => ctrl.requestHelp("need login", "a".repeat(201))).toThrow(
      ControlRequestError,
    );

    // requestHelp closes bot admission and supports toolCallId alias deduplication
    const waiting = ctrl.requestHelp("Solve CAPTCHA", "call-1");
    expect(waiting.requested).toBe(true);
    expect(waiting.holder).toBe("bot");
    const reqId = waiting.request?.id;
    expect(reqId).toBeDefined();
    if (!reqId) throw new Error("expected request id");

    const deduped = ctrl.requestHelp("Different reason", "call-1");
    expect(deduped.request?.id).toBe(reqId);
    const secondAlias = ctrl.requestHelp("Alias while active", "call-2");
    expect(secondAlias.request?.id).toBe(reqId);

    // Bot cannot act while waiting
    expect(() => ctrl.assertBotMayAct(false)).toThrow(ControlError);
    expect(ctrl.humanMayDrive()).toBe(false);

    // take grants human control
    const taken = await ctrl.take(reqId);
    expect(taken.holder).toBe("human");
    expect(taken.requested).toBe(false);
    expect(taken.request?.status).toBe("taken");
    expect(ctrl.humanMayDrive()).toBe(true);

    // noteHumanActivity pushes HUMAN_HOLD_TTL_MS forward (rate-limited to once per minute)
    clock.advance(30 * 60_000);
    ctrl.noteHumanActivity();
    const extendedExpiry = ctrl.get().request?.expiresAt;
    expect(extendedExpiry).toBe(
      new Date(clock.nowMs() + HUMAN_HOLD_TTL_MS).toISOString(),
    );

    // Advance 45m (past original 60m, within extended 60m) -> human still holds control
    clock.advance(45 * 60_000);
    expect(ctrl.get().holder).toBe("human");

    // Advance past extended HUMAN_HOLD_TTL_MS -> auto-expires back to bot requiring snapshot
    clock.advance(20 * 60_000);
    const expiredHold = ctrl.get();
    expect(expiredHold.holder).toBe("bot");
    expect(expiredHold.request?.status).toBe("expired");
    expect(expiredHold.resumeSnapshotRequired).toBe(true);
    expect(snapshotsInvalidated).toBe(1);

    // Browser mutation blocked until snapshotTaken()
    expect(() => ctrl.assertBotMayAct(true)).toThrow(SnapshotRequiredError);
    ctrl.snapshotTaken();
    expect(() => ctrl.assertBotMayAct(true)).not.toThrow();

    // Waiting request expires after HELP_REQUEST_TTL_MS
    const wait2 = ctrl.requestHelp("2FA code");
    expect(wait2.requested).toBe(true);
    clock.advance(HELP_REQUEST_TTL_MS + 1);
    const afterWaitExpiry = ctrl.get();
    expect(afterWaitExpiry.requested).toBe(false);
    expect(afterWaitExpiry.request?.status).toBe("expired");
    expect(() => ctrl.assertBotMayAct(false)).not.toThrow();
  });

  test("handles cancel, interrupt, requestSecret expiry, and restart recovery from initialState", async () => {
    const clock = createFakeClock();
    const ctrl = createControl(clock.nowIso);

    // cancel active request restores bot admission
    const w1 = ctrl.requestHelp("help 1");
    const id1 = w1.request?.id;
    if (!id1) throw new Error("expected id");
    const cancelled = ctrl.cancel(id1);
    expect(cancelled.request?.status).toBe("cancelled");
    expect(cancelled.requested).toBe(false);
    expect(() => ctrl.assertBotMayAct(false)).not.toThrow();

    // requestSecret -> pendingSecret -> secretSupplied + TTL expiry
    expect(() => ctrl.requestSecret({ ref: "  " })).toThrow(
      ControlRequestError,
    );
    const secState = ctrl.requestSecret({
      label: "OTP code",
      ref: "e12",
      snapshotId: 7,
    });
    expect(secState.secretWanted).toBe("OTP code");
    expect(ctrl.pendingSecret()).toEqual({ ref: "e12", snapshotId: 7 });
    ctrl.secretSupplied();
    expect(ctrl.pendingSecret()).toBeNull();

    ctrl.requestSecret({ label: "Password", ref: "e15" });
    clock.advance(SECRET_REQUEST_TTL_MS + 1);
    expect(ctrl.pendingSecret()).toBeNull();

    // Restart recovery: active taken/recoveryRequired state is interrupted cleanly on boot
    const savedBeforeRestart: StoredControl = {
      version: 1,
      holder: "human",
      since: clock.nowIso(),
      resumeSnapshotRequired: false,
      recoveryRequired: true,
      currentRequestId: "old-req",
      requests: [
        {
          id: "old-req",
          reason: "sign-in",
          source: "model",
          status: "taken",
          createdAt: clock.nowIso(),
          updatedAt: clock.nowIso(),
        },
      ],
      aliases: {},
    };
    const restarted = createControl(clock.nowIso, {
      initialState: savedBeforeRestart,
    });
    const stateAfterRestart = restarted.get();
    expect(stateAfterRestart.holder).toBe("bot");
    expect(stateAfterRestart.requested).toBe(false);
    expect(stateAfterRestart.request?.status).toBe("interrupted");
    expect(stateAfterRestart.resumeSnapshotRequired).toBe(true);
    // After a fresh snapshot, bot is never stranded
    restarted.snapshotTaken();
    expect(() => restarted.assertBotMayAct(true)).not.toThrow();
  });

  test("fast-check property: arbitrary handoff/timeout/cancel/interrupt sequences never permanently lock out the Bot", async () => {
    type Cmd =
      | { kind: "request"; alias?: string }
      | { kind: "take" }
      | { kind: "release" }
      | { kind: "cancel" }
      | { kind: "interrupt" }
      | { kind: "snapshot" }
      | { kind: "advance"; ms: number };

    const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
      fc.record({
        kind: fc.constant("request" as const),
        alias: fc.option(fc.constantFrom("a1", "a2", "a3"), { nil: undefined }),
      }),
      fc.constant({ kind: "take" as const }),
      fc.constant({ kind: "release" as const }),
      fc.constant({ kind: "cancel" as const }),
      fc.constant({ kind: "interrupt" as const }),
      fc.constant({ kind: "snapshot" as const }),
      fc.record({
        kind: fc.constant("advance" as const),
        ms: fc.constantFrom(30_000, HELP_REQUEST_TTL_MS + 1, HUMAN_HOLD_TTL_MS + 1),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 25 }), async (cmds) => {
        const clock = createFakeClock();
        const ctrl = createControl(clock.nowIso);

        for (const cmd of cmds) {
          const curId = ctrl.get().request?.id;
          try {
            switch (cmd.kind) {
              case "request":
                ctrl.requestHelp("need help", cmd.alias);
                break;
              case "take":
                if (curId) await ctrl.take(curId);
                break;
              case "release":
                if (curId) ctrl.release(curId);
                break;
              case "cancel":
                if (curId) ctrl.cancel(curId);
                break;
              case "interrupt":
                ctrl.interrupt("reset");
                break;
              case "snapshot":
                ctrl.snapshotTaken();
                break;
              case "advance":
                clock.advance(cmd.ms);
                ctrl.get();
                break;
            }
          } catch (err) {
            expect(err).toBeInstanceOf(ControlRequestError);
          }
        }

        // Liveness invariant: after interrupt + snapshotTaken, bot can ALWAYS act again
        ctrl.interrupt("final-reset");
        ctrl.snapshotTaken();
        const finalState = ctrl.get();
        expect(finalState.holder).toBe("bot");
        expect(finalState.requested).toBe(false);
        expect(finalState.resumeSnapshotRequired).toBe(false);
        expect(() => ctrl.assertBotMayAct(true)).not.toThrow();
      }),
      { numRuns: 80 },
    );
  });
});

describe("agent-computer/action-barrier", () => {
  test("enforces close/open, idempotent release, oldest-first holders, shorten monotonicity, onExpired, and drain", async () => {
    // action-barrier calls timer.unref(); keep one ref'd timer active in Bun tests (see AGENTS.md).
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      let nowMs = 1_000;
      const expired: ExpiredLease[] = [];
      const barrier = createActionBarrier({
        leaseMs: 5_000,
        now: () => nowMs,
        onExpired: (lease) => expired.push(lease),
      });

      // Empty barrier drains immediately
      await expect(barrier.drain(50)).resolves.toBeUndefined();

      const r1 = barrier.enter("first", 5_000);
      nowMs += 100;
      const r2 = barrier.enter("second", 5_000);
      expect(barrier.pending()).toBe(2);
      expect(barrier.holders().map((h) => h.label)).toEqual(["first", "second"]);

      // Closed barrier refuses new entries
      barrier.close();
      expect(() => barrier.enter("blocked")).toThrow("Action admission is closed");
      barrier.open();

      // drain rejects on timeout while leases are held
      await expect(barrier.drain(15)).rejects.toThrow("still finishing");

      // Idempotent release
      r1();
      r1();
      expect(barrier.pending()).toBe(1);

      // shorten ignores longer deadlines and fires earlier deadlines
      r2.shorten(60_000);
      expect(barrier.pending()).toBe(1);

      const drainPromise = barrier.drain(500);
      r2.shorten(15);
      await drainPromise;
      expect(barrier.pending()).toBe(0);
      expect(expired).toHaveLength(1);
      expect(expired[0]?.label).toBe("second");
    } finally {
      clearTimeout(keepAlive);
    }
  });
});
