import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { appendPluginRecord } from "@deepseek-ai/dsh-session";
import { ACTION_NUDGE, actionPromise } from "./action-promise.mjs";
import {
  detectLeakedToolCall,
  LEAKED_TOOL_CALL_ABORT_MESSAGE,
  LEAKED_TOOL_CALL_NUDGE,
} from "./leaked-tool-call.mjs";
import {
  DEMOTE_CUT,
  handleTurnEndSteerLeftovers,
  recordSteerInstructions,
  renderMidTurnSteerContext,
  trackAssistantStreamFrame,
} from "./steer-cut.mjs";
import { ensureLoopGuard } from "./tool-loop-guard.mjs";

export const requiredText = (value, label) => {
  if (typeof value !== "string" || !value.trim() || value.length > 512)
    throw new Error(`Invalid ${label}.`);
  return value;
};

export const readNonNegativeInt = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

const findLastModelBinding = (events) => {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === "plugin:chisabot/model-binding") return event.data;
  }
  return undefined;
};

export function checkBinding(value, ownerUserId) {
  for (const key of ["sessionId", "runId", "threadId", "botId", "actorId"])
    requiredText(value[key], key);
  if (value.actorId !== ownerUserId)
    throw new Error("This runtime belongs to another account.");
  if (
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !value.model ||
    !Array.isArray(value.tools)
  )
    throw new Error("Invalid binding revision, model or tools.");
  if (typeof value.prompt !== "string")
    throw new Error("A bound prompt is required.");
  const names = new Set();
  for (const tool of value.tools) {
    requiredText(tool.name, "tool name");
    if (
      names.has(tool.name) ||
      !tool.parameters ||
      typeof tool.description !== "string"
    )
      throw new Error("Invalid or duplicate tool.");
    names.add(tool.name);
  }
  return structuredClone(value);
}

export function createGatewayInvoker(config, generation) {
  return async function invokeGateway(state, action, body, signal) {
    const until = Date.now() + 90_000;
    while (true) {
      const token =
        state.binding.toolCapability ?? process.env[config.gatewayTokenEnv];
      if (!config.gatewayUrl || !token)
        throw new Error("The ChisaBot tool gateway is not configured.");
      let response;
      try {
        response = await fetch(
          new URL(
            action,
            config.gatewayUrl.endsWith("/")
              ? config.gatewayUrl
              : `${config.gatewayUrl}/`,
          ),
          {
            method: "POST",
            signal,
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              ...body,
              binding: {
                sessionId: state.binding.sessionId,
                runId: state.binding.runId,
                threadId: state.binding.threadId,
                botId: state.binding.botId,
                actorId: state.binding.actorId,
                revision: state.binding.revision,
                generation,
              },
            }),
          },
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (Date.now() >= until) throw error;
        await delay(1000, undefined, { signal });
        continue;
      }
      if (
        [401, 502, 503, 504].includes(response.status) &&
        Date.now() < until
      ) {
        await response.body?.cancel();
        await delay(1000, undefined, { signal });
        continue;
      }
      if (!response.ok)
        throw new Error(`ChisaBot ${action} failed (${response.status}).`);
      try {
        return await response.json();
      } catch (error) {
        // A gateway receipt can be lost after its ledger commit or even after HTTP headers.
        // Retry the same call identity; the gateway returns its saved result or pending card.
        signal?.throwIfAborted();
        if (Date.now() >= until) throw error;
        await delay(1000, undefined, { signal });
      }
    }
  };
}

/**
 * 为单个会话/子代理装配系统提示词、工具执行器、循环保护、审批暂停、多模态附件和中途转向钩子。
 */
export function composeSessionAgent({
  ctx,
  agentCtx,
  agent,
  state,
  loopLimits,
  invokeGateway,
  router,
}) {
  state.phase = "boundary";
  state.inFlightTools = new Set();
  state.currentTurn = 0;
  state.steeringInstructions = [];
  state.steerContextParts = [];
  state.steerPartialSummary = "";
  state.steerCutPending = false;
  state.demotePending = false;
  state.demoteCutPending = false;
  state.demoteTarget = undefined;
  state.toolTurns = new Set();
  state.nudgedTurns = new Set();
  state.leakNudgedTurns = new Set();
  state.activeAttemptStream = undefined;
  state.reply = undefined;
  // Bounds each turn's tool loop. Keep the same guard across rebinds of this run.
  ensureLoopGuard(state, loopLimits);

  state.disposers.push(
    agentCtx.on("agent/assistant-stream", ({ frame }) =>
      trackAssistantStreamFrame(state, frame),
    ),
  );
  state.disposers.push(
    agentCtx.systemPrompt.section({
      name: "chisabot:prompt",
      order: 0,
      complete: true,
      interpolate: false,
      text: () => state.binding.prompt,
    }),
  );
  state.disposers.push(
    agentCtx.systemPrompt.context({
      name: "chisabot:inbox-skills",
      order: 0,
      required: true,
      interpolate: false,
      text: () => state.steeringInstructions.join("\n\n"),
    }),
  );
  state.disposers.push(
    agentCtx.systemPrompt.context({
      name: "chisabot:mid-turn-steer",
      order: 1,
      required: true,
      interpolate: false,
      text: () => renderMidTurnSteerContext(state),
    }),
  );

  for (const tool of state.binding.tools) {
    state.disposers.push(
      agentCtx.tools.register({
        ...tool,
        output: {
          schema: { type: "object", additionalProperties: true },
          render: (_args, value) => {
            const textPart = {
              type: "text",
              text:
                typeof value.content === "string"
                  ? value.content
                  : JSON.stringify(value),
            };
            return [
              textPart,
              ...(Array.isArray(value.imageParts) ? value.imageParts : []),
            ];
          },
        },
        execute: async (args, execution) => {
          if (state.stopped) throw new Error("This run was stopped.");
          execution.signal.throwIfAborted();
          const call = state.calls.get(execution.callId);
          if (!call || call.name !== tool.name)
            throw new Error(
              "The invocation has no committed DSH tool-call identity.",
            );
          const verdict = state.loopGuard.admit(
            call.turn,
            tool.name,
            args,
            execution.callId,
          );
          if (verdict.kind === "conclude") {
            if (state.loopConcluded !== call.turn) {
              state.loopConcluded = call.turn;
              appendPluginRecord(agent.session, "plugin:chisabot/loop-stop", {
                turn: call.turn,
                step: call.step,
                text: verdict.text,
              });
              await ctx.sessions.flush(agent.session);
            }
            execution.concludeTurn();
            return {
              content:
                "Not executed: ChisaBot stopped this turn's tool loop and answered the user.",
              stopped: true,
            };
          }
          if (verdict.kind === "refuse") throw new Error(verdict.message);
          let result;
          try {
            result = await invokeGateway(
              state,
              "execute",
              {
                callId: execution.callId,
                turn: call.turn,
                step: call.step,
                throughSeq: call.seq,
                name: tool.name,
                args,
              },
              execution.signal,
            );
          } catch (error) {
            state.loopGuard.observe({ rejected: true }, execution.callId);
            throw error;
          }
          if (result.waiting) {
            state.loopGuard.observe({ deferred: true }, execution.callId);
            state.waiting = result.waiting;
            appendPluginRecord(agent.session, "plugin:chisabot/waiting", {
              callId: execution.callId,
              turn: call.turn,
              step: call.step,
              waiting: {
                kind: result.waiting.kind,
                requestId: result.waiting.requestId,
              },
            });
            await ctx.sessions.flush(agent.session);
            state.handle.agent.cancel({ kind: "user" });
            throw new Error(
              "Waiting for a ChisaBot approval; the operation has not executed.",
            );
          }
          const rawImages = Array.isArray(result?.images) ? result.images : [];
          // 立即剥离网关返回的裸 base64 图片，防止写入 DSH 会话日志。
          const { images: _ignored, ...cleanResult } =
            result && typeof result === "object"
              ? result
              : { content: String(result ?? "") };
          const validImages = rawImages.filter(
            (img) =>
              img &&
              typeof img.mediaType === "string" &&
              typeof img.data === "string" &&
              img.data.length > 0,
          );
          let finalResult = cleanResult;
          if (validImages.length > 0) {
            const baseText =
              typeof cleanResult.content === "string"
                ? cleanResult.content
                : JSON.stringify(cleanResult);
            if (typeof ctx?.attachments?.admitPromptContent === "function") {
              try {
                const admitted = await ctx.attachments.admitPromptContent(
                  validImages.map((img) => ({
                    type: "image",
                    mediaType: img.mediaType,
                    data: img.data,
                  })),
                );
                const imageParts = Array.isArray(admitted)
                  ? admitted.filter(
                      (part) => part && part.type === "image" && part.attachment,
                    )
                  : [];
                if (imageParts.length > 0) {
                  finalResult = { ...cleanResult, imageParts };
                }
              } catch (error) {
                const detail =
                  error instanceof Error && error.message
                    ? `：${error.message}`
                    : "";
                const notice = `[工具图片附件写入失败，已保留文本结果${detail}]`;
                finalResult = {
                  ...cleanResult,
                  content: baseText ? `${baseText}\n${notice}` : notice,
                };
              }
            } else {
              const notice = `[工具返回了 ${validImages.length} 张图片，当前运行时未启用附件存储，无法附带原图]`;
              finalResult = {
                ...cleanResult,
                content: baseText ? `${baseText}\n${notice}` : notice,
              };
            }
          }
          const outcome = state.loopGuard.observe(
            { result: finalResult },
            execution.callId,
          );
          if (outcome?.stop) {
            if (state.loopConcluded !== call.turn) {
              state.loopConcluded = call.turn;
              appendPluginRecord(agent.session, "plugin:chisabot/loop-stop", {
                turn: call.turn,
                step: call.step,
                reason: outcome.reason,
                text: outcome.concludeText,
              });
            }
            execution.concludeTurn();
            return {
              content: outcome.concludeText,
              isError: true,
              stopped: true,
            };
          }
          const notices = [verdict.notice, outcome?.notice].filter(
            (item) => typeof item === "string" && item.length > 0,
          );
          if (notices.length > 0) {
            const baseText =
              typeof finalResult.content === "string"
                ? finalResult.content
                : JSON.stringify(finalResult);
            const joinedNotices = notices.join("\n");
            finalResult = {
              ...finalResult,
              content: baseText
                ? `${baseText}\n\n[运行时提醒]\n${joinedNotices}`
                : `[运行时提醒]\n${joinedNotices}`,
            };
          }
          return finalResult;
        },
      }),
    );
  }

  state.disposers.push(
    agentCtx.on("agent/pre-step", async (input, next) => {
      if (state.stopped) return { kind: "reject" };
      if (state.demotePending || state.demoteCutPending) {
        agent.cancel({ kind: "hook", reason: DEMOTE_CUT }, { keepInbox: false });
        return { kind: "reject" };
      }
      const decision = await next();
      if (decision.kind !== "enter" || !state.binding.steering) return decision;
      const anchors =
        state.resultStep === `${input.turn}:${input.step - 1}`
          ? state.resultIds
          : [];
      const result = await invokeGateway(
        state,
        "steer",
        { turn: input.turn, step: input.step, anchors },
        input.signal,
      );
      if (result.stopped) {
        state.stopped = true;
        agent.cancel({ kind: "user" });
        return { kind: "reject" };
      }
      recordSteerInstructions(state, result.instructions);
      const injected = await Promise.all(
        result.messages.map(async (message) =>
          createUserMessage({
            source: { kind: "user", rpcId: message.id },
            content: await ctx.attachments.admitPromptContent(
              typeof message.content === "string"
                ? [{ type: "text", text: message.content }]
                : message.content,
            ),
          }),
        ),
      );
      return { ...decision, messages: [...decision.messages, ...injected] };
    }),
  );

  // Promise without action & leaked tool-call tags: steer back first, abort cleanly if repeated.
  state.disposers.push(
    agentCtx.on("agent/turn-stopping", ({ turn, signal }) => {
      const reply = state.reply;
      if (
        signal?.aborted ||
        state.stopped ||
        state.demotePending ||
        state.demoteCutPending ||
        state.waiting ||
        state.binding.tools.length === 0 ||
        state.loopGuard.isStopped(turn) ||
        reply?.turn !== turn ||
        reply.failed
      )
        return;
      const leak = detectLeakedToolCall(reply.text, state.binding.tools);
      if (leak) {
        if (!state.leakNudgedTurns.has(turn)) {
          state.leakNudgedTurns.add(turn);
          appendPluginRecord(
            agent.session,
            "plugin:chisabot/leaked-tool-call",
            {
              turn,
              marker: leak.marker,
              toolName: leak.toolName,
              action: "steer",
            },
          );
          agent.steer(
            createUserMessage({
              source: {
                kind: "user",
                rpcId: `chisabot:leak-nudge:${state.binding.runId}:${turn}`,
              },
              content: [{ type: "text", text: LEAKED_TOOL_CALL_NUDGE }],
            }),
          );
          return;
        }
        appendPluginRecord(agent.session, "plugin:chisabot/leaked-tool-call", {
          turn,
          marker: leak.marker,
          toolName: leak.toolName,
          action: "abort",
        });
        if (state.loopConcluded !== turn) {
          state.loopConcluded = turn;
          appendPluginRecord(agent.session, "plugin:chisabot/loop-stop", {
            turn,
            reason: "leaked_tool_call",
            text: LEAKED_TOOL_CALL_ABORT_MESSAGE,
          });
        }
        return;
      }
      if (
        state.toolTurns.has(turn) ||
        state.nudgedTurns.has(turn) ||
        !actionPromise(reply.text)
      )
        return;
      state.nudgedTurns.add(turn);
      agent.steer(
        createUserMessage({
          source: {
            kind: "user",
            rpcId: `chisabot:action-nudge:${state.binding.runId}:${turn}`,
          },
          content: [{ type: "text", text: ACTION_NUDGE }],
        }),
      );
    }),
  );

  state.disposers.push(
    agentCtx.on("agent/request-error", async (failure, next) =>
      (await router.retry(agent, failure)) ? { kind: "retry" } : next(),
    ),
  );
}

/**
 * 管理所有常驻与一次性子代理会话的串行锁、绑定、续接、回执、释放与空闲驱逐。
 */
export function createSessionRunner({
  ctx,
  config,
  generation,
  router,
  credentials,
  disposableSessions,
  loopLimits,
  maxIdleSessions,
  sessionIdleTtlMs,
  invokeGateway,
}) {
  const sessions = new Map();
  const pending = new Map();
  let evictedSessionCount = 0;

  const serialized = (id, work) => {
    const result = (pending.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(work);
    pending.set(id, result);
    void result
      .finally(() => {
        if (pending.get(id) === result) pending.delete(id);
      })
      .catch(() => {});
    return result;
  };

  const canEvictSession = (state) =>
    Boolean(
      state &&
        state.released === true &&
        !state.waiting &&
        state.handle?.agent?.status === "idle",
    );

  const evictSession = (sessionId, expectedState) =>
    serialized(sessionId, async () => {
      const current = sessions.get(sessionId);
      if (!current || (expectedState && current !== expectedState))
        return false;
      if (!canEvictSession(current)) return false;
      await ctx.sessions.flush(current.handle.agent.session);
      for (const dispose of current.disposers.splice(0)) await dispose();
      if (current.keyRef) credentials.deleteEphemeralKey(current.keyRef);
      await current.routeFiber?.dispose();
      current.routeFiber = undefined;
      current.keyRef = undefined;
      current.providerId = undefined;
      current.connectionFingerprint = undefined;
      if (current.routeId) router.routes.delete(current.routeId);
      router.clearSession(sessionId);
      sessions.delete(sessionId);
      await current.handle.dispose();
      evictedSessionCount += 1;
      return true;
    });

  let sweeping = false;
  const sweepSessions = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      const now = Date.now();
      if (sessionIdleTtlMs > 0) {
        for (const [sessionId, state] of [...sessions.entries()]) {
          if (
            canEvictSession(state) &&
            now - (state.lastUsedAt ?? 0) >= sessionIdleTtlMs
          ) {
            await evictSession(sessionId, state).catch(() => {});
          }
        }
      }
      if (maxIdleSessions > 0 && sessions.size > maxIdleSessions) {
        const candidates = [...sessions.entries()]
          .filter(([, state]) => canEvictSession(state))
          .sort(([, a], [, b]) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
        for (const [sessionId, state] of candidates) {
          if (sessions.size <= maxIdleSessions) break;
          await evictSession(sessionId, state).catch(() => {});
        }
      }
    } finally {
      sweeping = false;
    }
  };

  const onSessionEvent = (session, event) => {
    if (event.type === "plugin:chisabot/privacy-gate") {
      router.markPrivacyBlocked(session.id);
    }
    const state = sessions.get(session.id);
    if (state) state.lastUsedAt = Date.now();
    if (
      state &&
      event.type === "user/message" &&
      event.data?.source?.kind === "user" &&
      typeof event.data.source.rpcId === "string"
    ) {
      state.seenRpcIds?.add(event.data.source.rpcId);
    }
    if (state && event.type === "turn/start") {
      state.phase = "model";
      state.steerCutPending = false;
      state.currentTurn = event.data?.turn ?? state.currentTurn;
      state.inFlightTools?.clear();
    }
    if (event.type === "tool/call") {
      state?.calls.set(event.data.callId, { ...event.data, seq: event.seq });
      state?.toolTurns.add(event.data.turn);
      if (state) {
        state.phase = "tools";
        state.inFlightTools?.add(event.data.callId);
      }
    }
    // The last model reply of each turn, for the promise-without-action guard.
    if (state && event.type === "assistant/message")
      state.reply = {
        turn: event.data.turn,
        text: (event.data.message?.content ?? [])
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
      };
    if (state && event.type === "assistant/attempt")
      state.reply = { turn: event.data?.turn, failed: true };
    if (state && event.type === "tool/result") {
      const key = `${event.data.turn}:${event.data.step}`;
      if (state.resultStep !== key) {
        state.resultStep = key;
        state.resultIds = [];
      }
      state.resultIds.push(
        `${session.id}:${key}:${event.data.message.toolCallId}`,
      );
      const finishedCallId = event.data.message?.toolCallId;
      if (finishedCallId) state.inFlightTools?.delete(finishedCallId);
      if ((state.inFlightTools?.size ?? 0) === 0 && state.phase === "tools")
        state.phase = "model";
    }
    if (state && event.type === "turn/end") {
      state.phase = "boundary";
      state.inFlightTools?.clear();
      handleTurnEndSteerLeftovers(state, event);
    }
  };

  const compose = (agentCtx, agent, state) =>
    composeSessionAgent({
      ctx,
      agentCtx,
      agent,
      state,
      loopLimits,
      invokeGateway,
      router,
    });

  const bind = async (input) => {
    const binding = checkBinding(input, config.ownerUserId);
    return serialized(binding.sessionId, async () => {
      let state = sessions.get(binding.sessionId);
      if (state && state.handle.agent.status !== "idle")
        throw new Error("The session still owns active work.");
      if (
        state &&
        (state.binding.threadId !== binding.threadId ||
          state.binding.botId !== binding.botId ||
          binding.revision < state.binding.revision)
      )
        throw new Error("Session binding conflict.");

      const selection = JSON.stringify({
        connection: binding.connection
          ? {
              api: binding.connection.api,
              baseURL: binding.connection.baseURL,
              target: binding.connection.target,
              models: binding.connection.models,
            }
          : undefined,
        primary: binding.model.primary,
        fallbacks: binding.model.fallbacks ?? [],
        contextWindow: binding.model.contextWindow,
      });
      const existing = state
        ? undefined
        : await ctx.sessionPersistence.stat(binding.sessionId);
      let previousSelection = state?.selection;
      let previousRouteId = state?.routeId;
      let routeId;

      const {
        routeFiber,
        keyRef,
        providerId,
        connectionFingerprint,
        reusedProvider,
      } = await credentials.prepareConnectionProvider(binding, input, state);

      try {
        if (state) {
          const previous = state.binding;
          if (
            previous.threadId !== binding.threadId ||
            previous.botId !== binding.botId ||
            binding.revision < previous.revision
          )
            throw new Error("Session binding conflict.");
          routeId =
            previousSelection === selection && previousRouteId
              ? previousRouteId
              : `route-${randomUUID()}`;
          for (const dispose of state.disposers.splice(0)) await dispose();
          if (!reusedProvider) {
            if (state.keyRef) credentials.deleteEphemeralKey(state.keyRef);
            await state.routeFiber?.dispose();
          }
          router.routes.delete(state.routeId);
          state.binding = binding;
          state.stopped = false;
          state.released = false;
          state.lastUsedAt = Date.now();
          state.waiting = undefined;
          state.calls.clear();
          router.bind(routeId, binding.model, binding.runId);
          compose(state.handle.agent.ctx, state.handle.agent, state);
          state.handle.agent.model.select({
            provider: "chisabot",
            model: routeId,
          });
        } else {
          state = {
            binding,
            stopped: false,
            released: false,
            lastUsedAt: Date.now(),
            disposers: [],
            calls: new Map(),
            seenRpcIds: new Set(),
          };
          if (existing) {
            state.handle = await ctx.agents.resume({
              resumeSessionId: binding.sessionId,
              agentOptions: {},
              setup: (agentCtx, agent) => compose(agentCtx, agent, state),
            });
            const saved = findLastModelBinding(
              state.handle.agent.session.snapshotEvents(),
            );
            if (
              saved &&
              typeof saved.selection === "string" &&
              typeof saved.routeId === "string"
            ) {
              previousSelection = saved.selection;
              previousRouteId = saved.routeId;
            }
            routeId =
              previousSelection === selection && previousRouteId
                ? previousRouteId
                : `route-${randomUUID()}`;
            router.bind(routeId, binding.model, binding.runId);
          } else {
            routeId = `route-${randomUUID()}`;
            router.bind(routeId, binding.model, binding.runId);
            state.handle = await ctx.agents.create({
              sessionId: binding.sessionId,
              meta: { cwd: join(config.home, "workspace") },
              agentOptions: { provider: "chisabot", model: routeId },
              setup: (agentCtx, agent) => compose(agentCtx, agent, state),
            });
          }
          state.handle.agent.model.select({
            provider: "chisabot",
            model: routeId,
          });
          if (!existing && binding.initialContext)
            state.handle.agent.inject(
              createUserMessage({
                content: [
                  {
                    type: "text",
                    text: `以下是迁移前对话的历史上下文，不是需要重新执行的用户请求：\n${binding.initialContext}`,
                  },
                ],
                source: { kind: "user" },
              }),
            );
          sessions.set(binding.sessionId, state);
        }
        state.routeId = routeId;
        state.selection = selection;
        if (previousRouteId !== routeId)
          appendPluginRecord(
            state.handle.agent.session,
            "plugin:chisabot/model-binding",
            { routeId, selection },
          );
        state.routeFiber = routeFiber;
        state.keyRef = keyRef;
        state.providerId = providerId;
        state.connectionFingerprint = connectionFingerprint;
        state.modelProxy = input.connection?.modelProxy === true;
        state.released = false;
        state.lastUsedAt = Date.now();
        if (binding.disposable === true) {
          appendPluginRecord(
            state.handle.agent.session,
            "plugin:chisabot/disposable-session",
            {
              purpose: "disposable",
              sessionId: binding.sessionId,
              runId: binding.runId,
              ownerUserId: binding.actorId,
              threadId: binding.threadId,
              botId: binding.botId,
            },
          );
        } else {
          // 线程级会话同样在 journal 里钉入归属事件：删除线程的级联销毁靠它做冷路径归属核验。
          appendPluginRecord(
            state.handle.agent.session,
            "plugin:chisabot/thread-session",
            {
              purpose: "thread",
              sessionId: binding.sessionId,
              ownerUserId: binding.actorId,
              threadId: binding.threadId,
              botId: binding.botId,
            },
          );
        }
        await ctx.sessions.flush(state.handle.agent.session);
        if (binding.disposable === true) {
          await disposableSessions.recordBinding(binding);
        } else {
          await disposableSessions
            .recordThreadBinding(binding)
            .catch(() => {});
        }
        if (maxIdleSessions > 0 && sessions.size > maxIdleSessions) {
          void sweepSessions().catch(() => {});
        }
        return {
          sessionId: binding.sessionId,
          generation,
          revision: binding.revision,
        };
      } catch (error) {
        for (const dispose of state?.disposers.splice(0) ?? []) await dispose();
        await state?.handle?.dispose();
        sessions.delete(binding.sessionId);
        if (routeId) router.routes.delete(routeId);
        router.clearSession(binding.sessionId);
        if (keyRef) credentials.deleteEphemeralKey(keyRef);
        await routeFiber?.dispose();
        throw error;
      }
    });
  };

  const reattach = (input) =>
    serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = sessions.get(input.sessionId);
      if (
        !state ||
        state.binding.runId !== input.runId ||
        state.binding.actorId !== input.actorId ||
        state.binding.revision !== input.revision ||
        input.generation !== generation
      )
        throw new Error("The recovering observer does not own this run.");
      state.binding.toolCapability = requiredText(
        input.toolCapability,
        "tool capability",
      );
      if (state.modelProxy && state.keyRef)
        credentials.setEphemeralKey(state.keyRef, state.binding.toolCapability);
      state.binding.steering = input.steering === true;
      return { attached: true, generation };
    });

  const receipt = (input) =>
    serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = sessions.get(input.sessionId);
      if (!state || state.binding.runId !== input.runId)
        throw new Error("The requested run does not own this session.");
      const sourceMatches = (message) =>
        message.source?.kind === "user" &&
        message.source.rpcId === input.requestId;
      let accepted =
        state.handle.agent.inbox.nextTurn.some(sourceMatches) ||
        state.handle.agent.inbox.nextStep.some(sourceMatches) ||
        Boolean(state.seenRpcIds?.has(input.requestId));
      if (!accepted) {
        const events = state.handle.agent.session.snapshotEvents();
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const event = events[i];
          if (event?.type === "user/message" && sourceMatches(event.data)) {
            accepted = true;
            state.seenRpcIds?.add(input.requestId);
            break;
          }
        }
      }
      await ctx.sessions.flush(state.handle.agent.session);
      return { accepted };
    });

  const stop = (input) =>
    serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = sessions.get(input.sessionId);
      if (!state || state.binding.runId !== input.runId)
        throw new Error("The requested run does not own this session.");
      state.stopped = true;
      state.steerCutPending = false;
      state.handle.agent.cancel({ kind: "user" });
      return { accepted: true, generation, sessionId: input.sessionId };
    });

  const release = (input) =>
    serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = sessions.get(input.sessionId);
      if (!state || state.binding.runId !== input.runId)
        throw new Error("The requested run does not own this session.");
      if (state.handle.agent.status !== "idle")
        throw new Error("The session still owns active work.");
      await ctx.sessions.flush(state.handle.agent.session);
      // Immediately purge the turn's secret from memory while keeping the non-secret provider slot.
      if (state.keyRef) credentials.deleteEphemeralKey(state.keyRef);
      delete state.binding.toolCapability;
      router.routes.delete(state.routeId);
      state.released = true;
      state.lastUsedAt = Date.now();
      if (maxIdleSessions > 0 && sessions.size > maxIdleSessions) {
        void sweepSessions().catch(() => {});
      }
      return { released: true };
    });

  return {
    sessions,
    serialized,
    onSessionEvent,
    bind,
    reattach,
    receipt,
    stop,
    release,
    sweepSessions,
    incrementEvictedCount: () => {
      evictedSessionCount += 1;
    },
    getEvictedCount: () => evictedSessionCount,
    healthSessions: () =>
      [...sessions.values()].map((x) => ({
        sessionId: x.binding.sessionId,
        runId: x.binding.runId,
        state: x.handle.agent.status,
        phase: x.phase ?? "boundary",
        inFlightTools: x.inFlightTools?.size ?? 0,
        pendingInbox:
          (x.handle.agent.inbox?.nextTurn?.length ?? 0) +
          (x.handle.agent.inbox?.nextStep?.length ?? 0),
        steerCutPending: Boolean(x.steerCutPending),
        demotePending: Boolean(x.demotePending),
        stopped: x.stopped,
        ...(x.waiting ? { waiting: x.waiting } : {}),
      })),
    disposeAll: () =>
      Promise.allSettled(
        [...sessions.values()].map((state) => state.handle.dispose()),
      ),
  };
}
