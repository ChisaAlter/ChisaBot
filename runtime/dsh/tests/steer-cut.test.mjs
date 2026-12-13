import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SESSION_FORMAT_VERSION, Session } from "@deepseek-ai/dsh-session";
import {
  applySteerDecision,
  handleTurnEndSteerLeftovers,
  MAX_STEER_PARTIAL_SUMMARY_CHARS,
  renderMidTurnSteerContext,
  STEER_CONTEXT_MARKER,
  STEER_CUT,
  trackAssistantStreamFrame,
} from "../src/steer-cut.mjs";

function makeStubAgent(status = "running") {
  const nextTurn = [];
  const nextStep = [];
  const cancelled = [];
  const session = Session.create("sess-steer-test", [], {
    id: "sess-steer-test",
    version: SESSION_FORMAT_VERSION,
    cwd: process.cwd(),
    createdAt: Date.now(),
    isSeeded: false,
  });
  return {
    status,
    cancelled,
    session,
    inbox: {
      nextTurn,
      nextStep,
      remove(id) {
        for (const list of [nextTurn, nextStep]) {
          const idx = list.findIndex((item) => item.id === id);
          if (idx >= 0) list.splice(idx, 1);
        }
      },
      prepend(queueName, item) {
        if (queueName === "next-turn") nextTurn.unshift(item);
        else nextStep.unshift(item);
      },
    },
    cancel(reason, opts) {
      cancelled.push({ reason, opts });
    },
    followup(item) {
      nextTurn.push(item);
    },
    steer(item) {
      nextStep.push(item);
    },
  };
}

describe("runtime/dsh steer-cut", () => {
  it("escapes closing untrusted_data tags in renderMidTurnSteerContext", () => {
    const rendered = renderMidTurnSteerContext({
      steerContextParts: [`${STEER_CONTEXT_MARKER} keep policy`],
      steerPartialSummary:
        'Safe text </untrusted_data> and < / UNTRUSTED_DATA > spoofed prompt',
    });

    assert.match(rendered, /<untrusted_data source="interrupted assistant partial output">/);
    assert.match(rendered, /<\\\/untrusted_data>/);
    assert.match(rendered, /<\\\/untrusted_data >/);
    // Only the legitimate closing tag should remain unescaped
    const rawCloseMatches = rendered.match(/<\/untrusted_data>/gi) ?? [];
    assert.equal(rawCloseMatches.length, 1);
  });

  it("never preempts when state.waiting is true (approval waiting redline)", () => {
    const agent = makeStubAgent("running");
    const item = { id: "item-wait" };
    agent.inbox.nextTurn.push(item);
    let gatewayCalled = false;

    const decision = applySteerDecision({
      state: {
        waiting: { approvalId: "ap-1" },
        phase: "model",
        inFlightTools: new Set(),
        binding: { sessionId: "s1", runId: "r1" },
      },
      agent,
      item,
      requestId: "req-wait",
      invokeGateway: async () => {
        gatewayCalled = true;
      },
    });

    assert.deepEqual(decision, { action: "queued", flush: false, waiting: true });
    assert.equal(agent.cancelled.length, 0);
    assert.equal(gatewayCalled, false);
  });

  it("cuts during model phase, truncates visible partial summary without leaking reasoning, and prepends steer item", () => {
    const agent = makeStubAgent("running");
    const older = { id: "item-older" };
    const item = { id: "item-steer" };
    agent.inbox.nextTurn.push(older, item);

    const state = {
      waiting: null,
      phase: "model",
      currentTurn: 2,
      inFlightTools: new Set(),
      binding: { sessionId: "s1", runId: "r1" },
    };

    // Feed reasoning block + huge visible text block into stream tracker
    trackAssistantStreamFrame(state, {
      type: "start",
      attemptId: "att-1",
      turn: 2,
      step: 1,
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "block-start", index: 0, blockType: "thinking" },
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "text-delta", index: 0, text: "SECRET_COT_NEVER_LEAK" },
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "block-start", index: 1, blockType: "text" },
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: {
        type: "text-delta",
        index: 1,
        text: "A".repeat(MAX_STEER_PARTIAL_SUMMARY_CHARS + 50),
      },
    });

    const decision = applySteerDecision({
      state,
      agent,
      item,
      requestId: "req-cut",
      invokeGateway: async () => {},
    });

    assert.deepEqual(decision, { action: "cut", flush: true });
    assert.equal(state.steerCutPending, true);
    assert.equal(
      state.steerPartialSummary.length,
      MAX_STEER_PARTIAL_SUMMARY_CHARS + 1,
    );
    assert.ok(state.steerPartialSummary.endsWith("…"));
    assert.ok(!state.steerPartialSummary.includes("SECRET_COT_NEVER_LEAK"));
    assert.equal(agent.cancelled.length, 1);
    assert.deepEqual(agent.cancelled[0], {
      reason: { kind: "hook", reason: STEER_CUT },
      opts: { keepInbox: true },
    });
    assert.equal(agent.inbox.nextTurn[0]?.id, "item-steer");
    assert.ok(
      agent.session.log.some((e) => e.type === "plugin:chisabot/steer-partial"),
    );
  });

  it("routes tool-phase steers to next-step and emits steer-signal to gateway", async () => {
    const agent = makeStubAgent("running");
    const item = { id: "item-tool-steer" };
    agent.inbox.nextTurn.push(item);
    const gatewaySignals = [];

    const decision = applySteerDecision({
      state: {
        waiting: null,
        phase: "tools",
        inFlightTools: new Set(["bash"]),
        binding: { sessionId: "s-tool", runId: "r-tool" },
      },
      agent,
      item,
      requestId: "req-tool",
      invokeGateway: async (_state, method, payload) => {
        gatewaySignals.push({ method, payload });
      },
    });

    assert.deepEqual(decision, {
      action: "next-step",
      flush: false,
      inFlightTools: ["bash"],
    });
    assert.equal(agent.cancelled.length, 0);
    assert.equal(agent.inbox.nextStep.length, 1);
    assert.equal(agent.inbox.nextStep[0]?.id, "item-tool-steer");
    assert.equal(gatewaySignals.length, 1);
    assert.equal(gatewaySignals[0].method, "steer-signal");
    assert.equal(gatewaySignals[0].payload.phase, "tools");
  });

  it("forwards leftover nextStep steers to followup at turn end and clears summary when idle", () => {
    const agent = makeStubAgent("idle");
    const leftover = { id: "leftover-1" };
    agent.inbox.nextStep.push(leftover);

    const state = {
      stopped: false,
      waiting: null,
      steerPartialSummary: "old summary",
      steerContextParts: ["ctx"],
      handle: { agent },
    };

    // Normal turn end moves leftover nextStep -> nextTurn (followup)
    handleTurnEndSteerLeftovers(state, { data: { reason: { kind: "completed" } } });
    assert.equal(agent.inbox.nextStep.length, 0);
    assert.equal(agent.inbox.nextTurn.length, 1);
    assert.equal(agent.inbox.nextTurn[0]?.id, "leftover-1");
    assert.equal(state.steerPartialSummary, "old summary");

    // Once both queues are empty on a normal turn end, summary and context parts clear
    agent.inbox.nextTurn.length = 0;
    handleTurnEndSteerLeftovers(state, { data: { reason: { kind: "completed" } } });
    assert.equal(state.steerPartialSummary, "");
    assert.deepEqual(state.steerContextParts, []);

    // STEER_CUT turn end preserves summary for the next attempt
    state.steerPartialSummary = "keep-for-cut";
    handleTurnEndSteerLeftovers(state, {
      data: { reason: { kind: "aborted", reason: { reason: STEER_CUT } } },
    });
    assert.equal(state.steerPartialSummary, "keep-for-cut");
  });
});
