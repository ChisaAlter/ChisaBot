/**
 * The tool one Bot uses to hand work to another.
 *
 * Offered beside a Bot's granted tools rather than through a new transport, so which Bots may reach
 * which other Bots is an ordinary grant an administrator makes. A Bot with no such grant is offered
 * nothing and cannot address anybody, which is the correct default.
 *
 * WHAT IT TAKES IS TYPED, and that is the one place this departs from the obvious build. The natural
 * shape is `message_bot(target, message)` and free text is the commonest way a multi-agent system
 * goes quietly wrong: the receiving Bot infers the intent, re-derives the constraints and guesses
 * what shape of answer was wanted, and when it guesses wrong it does not fail, it returns something
 * else confidently. Naming the parts costs the asking model a little effort and removes most of that.
 */

import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { HANDED_OVER } from "../../../shared/handoff-markers";
import type { PermissionDecisionGate } from "../approvals/decision";
import {
  ApprovalRefusedError,
  currentApprovalContext,
} from "../approvals/types";
import { type AuditStore, PERSON_INITIATOR, recordAuditEvent } from "../audit";
import type { Database } from "../db/client";
import { workItems } from "../db/schema";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import type {
  CheckPrivateShare,
  PrivateShareInput,
  ShareAudience,
} from "../proactive/private-share";
import { BOT_FACTORY_TOOL_NAMES, type BotFactory } from "./bot-factory";
import type { RunAssertion } from "./callback-token";
import {
  ESCALATE_TOOL,
  type EscalationRoute,
  escalationTool,
  PUT_TO,
} from "./escalation";
import { HANDOFF_KIND, type HandoffCaps, type HandoffDesk } from "./handoff";
import {
  type HandoffWork,
  requestWouldCycle,
  withSilentDeliveryMarker,
} from "./handoff-runner";
import { coordinationSourceRun } from "./handoff-signing";

/** What the model is offered. One name, so a transcript can find every hop by searching for it. */
export const HANDOFF_TOOL = "message_bot";

const parameters = z.object({
  bot: z
    .string()
    .describe(
      "The name of the Bot to hand this to, as it appears in the roster",
    ),
  task: z
    .string()
    .describe("What you are asking that Bot to do, in a sentence or two"),
  constraints: z
    .string()
    .optional()
    .describe(
      "Anything that bounds the work: a date range, a system to look in, a rule it must not break",
    ),
  expecting: z
    .string()
    .optional()
    .describe(
      "What a good answer looks like coming back: a list, a number, a recommendation with reasons",
    ),
  delivery: z
    .enum(["wake", "silent"])
    .optional()
    .describe(
      "How the answer comes back to you. Default 'wake': the answer arrives later as a new message in this conversation and you are woken to pass it on, so you may tell the person you will let them know. 'silent': the answer is not sent back to you and you will not be woken — do not promise the person a reply or say you will tell them the outcome.",
    ),
});

/**
 * The tool, for a run that is allowed to have it.
 *
 * Returns nothing when this deployment has switched handoff off, so a Bot in that deployment is not
 * offered a tool whose every call would be refused. A model offered a tool it may never use spends
 * attention on it and tells the person it tried.
 */
export function handoffTool(options: {
  desk: HandoffDesk;
  /** The run doing the asking, as this deployment signed it. */
  from: RunAssertion;
  /** Whether this Bot has been granted anybody at all. */
  hasSomebodyToAsk: boolean;
  maxDepth: number;
  /** How many Bots one run may address. Zero switches it off as surely as a depth of zero. */
  maxPerRun: number;
  /**
   * The unified permission gate (`approvals/decision.ts`: boundary → confirmation → approval).
   * Delegation is not one of the confirmation categories, so the confirmation layer passes and the
   * approval layer decides: custom rules, auto-review and "ask before" apply to handing work to
   * another Bot, as Grok Bot reviews subagent launches.
   */
  approvalGate?: PermissionDecisionGate;
  privateShare?: PrivateShareGate;
  /** Record a refusal the tool itself makes (the request-graph loop check). */
  auditRefusal?: (input: {
    from: RunAssertion;
    target: string;
    reason: string;
  }) => Promise<void>;
}): GrantedTool | null {
  const {
    desk,
    from,
    hasSomebodyToAsk,
    maxDepth,
    maxPerRun,
    approvalGate,
    privateShare,
    auditRefusal,
  } = options;
  /*
   * Both zeros mean the same thing, and both have to be checked here.
   *
   * A run allowed to go no Bots deep and a run allowed to address no Bots are the same deployment
   * decision from two directions, and only one of them was closing the door. With a fan-out cap of
   * zero the tool was still offered, every call was refused by the desk, and the model spent
   * attention on it and told the person it had tried and failed, which reads as the deployment being
   * broken rather than as it being switched off.
   */
  if (maxDepth <= 0 || maxPerRun <= 0 || !hasSomebodyToAsk) return null;
  /*
   * Not offered to a run that is already as deep as this deployment allows.
   *
   * The desk refuses it anyway, so this is about what the model is shown rather than about the
   * boundary. A Bot at the cap that can see the tool will reach for it, be told no, and often tell
   * the person it tried and failed, which reads as the deployment being broken rather than as it
   * working.
   */
  if ((from.depth ?? 0) >= maxDepth) return null;

  return {
    name: HANDOFF_TOOL,
    ref: `bot/${HANDOFF_TOOL}`,
    description:
      "Hand a piece of work to another Bot in this workspace and let it answer for itself. " +
      "Use this when the work needs a role you do not have. By default its answer comes back to " +
      "this conversation as a new message and wakes you to pass it on, so you may tell the person " +
      "you will let them know when it answers. Choose delivery 'silent' only when you will not " +
      "promise a reply: you will not be woken when it answers or fails. If the work is yours to " +
      "do, do it, and if it needs a person's judgement rather than another Bot's, ask the person " +
      "instead.",
    parameters,
    execute: async (args: unknown) => {
      const parsed = parameters.safeParse(args);
      if (!parsed.success) {
        return "That handoff was not sent: name the Bot and say what you are asking it to do.";
      }
      /*
       * A request that would close a loop is refused before it is queued.
       *
       * A asks B, B asks A: the depth cap eventually stops it, but only after the work has gone
       * round several times. The graph records each delivered forward request's edge and parent,
       * so a call from B asking A is refused here with a sentence the model can say. The runner
       * checks the same graph again before delivering, which catches a hop offered on another pod.
       */
      if (
        requestWouldCycle({
          parentKey: from.handoff?.key,
          runId: from.runId,
          target: parsed.data.bot,
        })
      ) {
        await auditRefusal?.({
          from,
          target: parsed.data.bot,
          reason: "cycle_detected",
        }).catch(() => {});
        return `That handoff was not sent: ${parsed.data.bot} is already part of this request chain, so asking it again would loop the work back around. Answer with what you have, or ask the person.`;
      }
      const delivery = parsed.data.delivery ?? "wake";
      if (approvalGate) {
        try {
          const approval = await approvalGate({
            actorId: from.actorId,
            botId: from.botId,
            toolRef: `bot/${HANDOFF_TOOL}`,
            effect: "delegate",
            scope: parsed.data.bot,
            args: parsed.data,
            target: { bot: parsed.data.bot },
            continuation: currentApprovalContext(),
          });
          // A decided hand-off or a replayed result: the work was dealt with, so it is not sent again.
          if (approval && "replay" in approval)
            return typeof approval.replay === "string"
              ? approval.replay
              : JSON.stringify(approval.replay);
        } catch (error) {
          if (error instanceof ApprovalRefusedError)
            return `That handoff was not sent: ${error.message}`;
          // A pending approval suspends the run through the normal AG-UI interrupt.
          throw error;
        }
      }
      /*
       * Work handed to ANOTHER person's Bot carries the owner's private conversation to someone else,
       * so the owner has to have allowed it. Checked before anything is sent; nothing is sent while
       * it waits or after a no.
       */
      const audience = await privateShare?.audienceFor(from, parsed.data.bot);
      if (privateShare && audience) {
        const held = await sharePermission(privateShare, {
          from,
          audience,
          origin: { kind: "private_conversation" },
          content: [
            parsed.data.task,
            parsed.data.constraints,
            parsed.data.expecting,
          ],
          refused: "That handoff was not sent",
        });
        if (held) return held;
      }
      const expecting =
        delivery === "silent"
          ? withSilentDeliveryMarker(parsed.data.expecting)
          : parsed.data.expecting;
      const outcome = await desk.send({
        from,
        target: parsed.data.bot,
        envelope: {
          task: parsed.data.task,
          ...(parsed.data.constraints
            ? { constraints: parsed.data.constraints }
            : {}),
          ...(expecting ? { expecting } : {}),
        },
      });

      /*
       * A refusal comes back as a sentence, not an exception.
       *
       * The asking Bot is mid-run with a person waiting. A throw ends the run with nothing said,
       * which reads to the person as the Bot ignoring them; the refusal is in the audit trail either
       * way, and the model is owed something it can say out loud.
       *
       * The default delivery wakes the asking Bot with the answer, so the prompt may promise to let
       * the person know. Silent delivery does not wake it, so the prompt says so and forbids the
       * promise — the natural sentence and the actual delivery must agree.
       */
      if (!outcome.ok) return outcome.refusal;
      if (delivery === "silent") {
        return `${HANDED_OVER}${outcome.toName}. Silent delivery: you will not be woken when it answers or fails, so do not promise the person a reply or say you will tell them the outcome. End your turn now with one sentence telling the person you asked it and what for, and that they can check back later. Do not answer on its behalf: anything you say is its answer before then would be made up, even if you know the answer yourself.`;
      }
      return `${HANDED_OVER}${outcome.toName}. It has not replied yet: its answer will come back to this conversation as a new message and wake you to pass it on. End your turn now with one sentence telling the person you asked it and what for, and you may say you will let them know when it answers. Do not answer on its behalf: anything you say is its answer before then would be made up, even if you know the answer yourself.`;
    },
  };
}

/**
 * The private-information check for a handoff, supplied by the process. `audienceFor` answers null
 * for a Bot the owner's own, and otherwise names the other person who will read the work.
 */
export type PrivateShareGate = {
  check: CheckPrivateShare;
  audienceFor: (
    from: RunAssertion,
    target: string,
  ) => Promise<ShareAudience | null>;
  /**
   * Who besides the owner would read an `ask_person` question from this run, and where the run's
   * content came from. Null when only the owner reads it, which is the ordinary case.
   */
  questionAudience?: (from: RunAssertion) => Promise<{
    audience: ShareAudience;
    origin: PrivateShareInput["origin"];
  } | null>;
};

/**
 * Asks the private-share check and turns a hold into what the tool answers. Undefined means go
 * ahead. A turn nobody is watching waits durably and resumes on the decision; a person's own turn is
 * answered, so the model tells them what it is waiting for.
 */
async function sharePermission(
  gate: PrivateShareGate,
  input: {
    from: RunAssertion;
    audience: ShareAudience;
    origin: PrivateShareInput["origin"];
    content: (string | undefined)[];
    refused: string;
  },
): Promise<string | undefined> {
  const continuation = currentApprovalContext();
  const verdict = await gate.check({
    ownerUserId: input.from.actorId,
    botId: input.from.botId,
    audience: input.audience,
    content: input.content.filter(Boolean).join("\n\n"),
    origin: input.origin,
    ...(continuation ? { continuation } : {}),
  });
  if (verdict.status === "allowed") return undefined;
  if (verdict.status === "denied")
    return `${input.refused}: ${verdict.message}`;
  const initiator = continuation?.initiator;
  if (initiator && initiator.kind !== "person") throw verdict.suspension;
  return `${input.refused} yet: ${verdict.message} Tell the person you are waiting for their permission in Approvals.`;
}

/** Re-exported so callers of this module do not need to know where it is declared. */
export { HANDED_OVER };

export type CoordinationRunAuthority = {
  /** Resolve the current actor and Bot visibility, rather than trusting their former access. */
  canUseBot: (run: RunAssertion) => Promise<boolean>;
  /** The actor's current membership and the source thread's actual Bot. */
  sourceThread: (run: RunAssertion) => Promise<{ botId: string } | null>;
  /** Read the signed claim by key; active must use the database clock and exclude finished work. */
  delegationFor: (
    claim: NonNullable<RunAssertion["handoff"]>,
    run: RunAssertion,
  ) => Promise<{
    work: HandoffWork;
    owner: string;
    active: boolean;
  } | null>;
};

const delegatedWork = z.object({
  fromBotId: z.string().min(1),
  toBotId: z.string().min(1),
  actorId: z.string().min(1),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  depth: z.number().int().nonnegative(),
  task: z.string(),
  approvalLevel: z.enum(["ask", "edits", "auto", "full"]).optional(),
  approvalLevelSource: z.enum(["own", "chief", "engine_cap"]).optional(),
  execution: z
    .object({ threadId: z.string().min(1), runId: z.string().min(1) })
    .optional(),
  initiator: z
    .discriminatedUnion("kind", [
      z.object({
        kind: z.literal("person"),
        surface: z.enum(["app", "web"]).optional(),
      }),
      z.object({ kind: z.literal("deployment") }),
      z.object({ kind: z.literal("routine"), id: z.string().min(1) }),
      z.object({ kind: z.literal("handoff"), id: z.string().min(1) }),
      z.object({ kind: z.literal("responsibility"), id: z.string().min(1) }),
      z.object({ kind: z.literal("memory"), id: z.string().min(1) }),
      z.object({ kind: z.literal("workflow"), id: z.string().min(1) }),
    ])
    .optional(),
});

/** Active lease, or the same unfinished durable execution resuming after approval. */
export async function readCoordinationHandoffClaim(
  database: Database,
  claim: NonNullable<RunAssertion["handoff"]>,
  run?: RunAssertion,
): ReturnType<CoordinationRunAuthority["delegationFor"]> {
  const [row] = await database
    .select({
      payload: workItems.payload,
      owner: workItems.claimedBy,
      active: sql<boolean>`${workItems.leaseUntil} > now()`,
    })
    .from(workItems)
    .where(
      and(
        eq(workItems.kind, HANDOFF_KIND),
        eq(workItems.key, claim.key),
        isNull(workItems.finishedAt),
      ),
    )
    .limit(1);
  if (!row) return null;
  const parsed = delegatedWork.safeParse(row.payload);
  if (!parsed.success)
    throw new Error("The active handoff claim has invalid work context.");
  let continuation = Boolean(
    run &&
      parsed.data.execution &&
      parsed.data.execution.runId === (claim.executionRunId ?? run.runId),
  );
  if (continuation && parsed.data.execution) {
    const [active] = await database.$client.unsafe(
      `SELECT 1 FROM chisabot_dsh_runs WHERE owner_user_id=$1 AND thread_id=$2 AND run_id=$3 AND NOT stop_requested`,
      [
        parsed.data.actorId,
        parsed.data.execution.threadId,
        parsed.data.execution.runId,
      ],
    );
    continuation = Boolean(active);
  }
  if (!(row.active && row.owner === claim.owner) && !continuation) return null;
  return { work: parsed.data, owner: claim.owner, active: true };
}

/** Direct runs own their source; delegated runs prove a currently leased hop into that source. */
export async function authoriseCoordinationRun(
  run: RunAssertion,
  authority: CoordinationRunAuthority,
): Promise<boolean> {
  run = coordinationSourceRun(run);
  if (!run.threadId || !(await authority.canUseBot(run))) return false;
  const source = await authority.sourceThread(run);
  if (!source) return false;
  if (!run.handoff) return (run.depth ?? 0) === 0 && source.botId === run.botId;
  const claim = await authority.delegationFor(run.handoff, run);
  if (!claim?.active || claim.owner !== run.handoff.owner) return false;
  const work = claim.work;
  const workInitiator = work.initiator ?? PERSON_INITIATOR;
  const runInitiator = run.initiator ?? PERSON_INITIATOR;
  return (
    work.toBotId === run.botId &&
    work.actorId === run.actorId &&
    work.threadId === run.threadId &&
    work.depth === (run.depth ?? 0) &&
    workInitiator.kind === runInitiator.kind &&
    ("id" in workInitiator ? workInitiator.id : undefined) ===
      ("id" in runInitiator ? runInitiator.id : undefined)
  );
}

/** Shared definitions and execution for built-in runs and authenticated remote callbacks. */
export function createCoordinationTools(options: {
  desk: HandoffDesk;
  caps: HandoffCaps;
  botsReachableFrom: (botId: string) => Promise<readonly string[]>;
  route: EscalationRoute;
  auditStore: AuditStore;
  authoriseRun: (run: RunAssertion) => Promise<boolean>;
  approvalGate?: PermissionDecisionGate;
  privateShare?: PrivateShareGate;
  /**
   * The bot factory's tools (`create_bot` and friends). Optional so a deployment or a test
   * without the machinery simply offers and dispatches nothing more than the original two.
   */
  factory?: BotFactory;
}) {
  const asking = (from: RunAssertion): GrantedTool => {
    const tool = escalationTool({
      from,
      route: options.route,
      auditStore: options.auditStore,
    });
    const gate = options.privateShare;
    if (!gate?.questionAudience) return tool;
    const questionAudience = gate.questionAudience;
    return {
      ...tool,
      /*
       * A question that would reach somebody besides the owner, a group conversation or a shared
       * channel, carries the owner's private work to them, so it waits for the owner's permission
       * like a handoff to another person's Bot. Nothing is put to anybody while it waits.
       */
      execute: async (args: unknown) => {
        const reach = await questionAudience(from);
        if (reach) {
          const input = (args ?? {}) as { question?: unknown; why?: unknown };
          const held = await sharePermission(gate, {
            from,
            audience: reach.audience,
            origin: reach.origin,
            content: [
              typeof input.question === "string" ? input.question : undefined,
              typeof input.why === "string" ? input.why : undefined,
            ],
            refused: "That was not put to anybody",
          });
          if (held) return held;
        }
        return tool.execute(args);
      },
    };
  };
  const auditRefusal = async (input: {
    from: RunAssertion;
    target: string;
    reason: string;
  }) => {
    await recordAuditEvent(options.auditStore, {
      eventType: "agent.handoff_refused",
      targetType: "agent",
      targetId: input.from.botId,
      ...(input.from.actorId ? { actorUserId: input.from.actorId } : {}),
      ...(input.from.initiator ? { initiator: input.from.initiator } : {}),
      payload: {
        bot: input.from.botId,
        from: input.from.botId,
        target: input.target.slice(0, 120),
        run: input.from.runId,
        depth: input.from.depth ?? 0,
        reason: input.reason,
      },
    });
  };
  return {
    async toolsForRun(from: RunAssertion): Promise<GrantedTool[]> {
      from = coordinationSourceRun(from);
      // Offered only when `call` would accept it: a group peer turn at depth 1 holds no handoff
      // claim, so every call from it was refused and audited. `call` still checks, for stale schemas.
      if (!(await options.authoriseRun(from))) return [];
      const canHandOn =
        options.caps.maxDepth > 0 &&
        options.caps.maxPerRun > 0 &&
        (from.depth ?? 0) < options.caps.maxDepth;
      const passing = canHandOn
        ? handoffTool({
            desk: options.desk,
            from,
            hasSomebodyToAsk:
              (await options.botsReachableFrom(from.botId)).length > 0,
            ...options.caps,
            ...(options.approvalGate
              ? { approvalGate: options.approvalGate }
              : {}),
            ...(options.privateShare
              ? { privateShare: options.privateShare }
              : {}),
            auditRefusal,
          })
        : null;
      const factory = options.factory
        ? await options.factory.toolsFor(from)
        : [];
      return [...(passing ? [passing] : []), asking(from), ...factory];
    },
    async call(input: {
      name: string;
      args: Record<string, unknown>;
      run: RunAssertion;
    }): Promise<{ text: string; isError: boolean } | null> {
      input = { ...input, run: coordinationSourceRun(input.run) };
      const name = input.name.replace(/^bot\//, "");
      if (
        name !== HANDOFF_TOOL &&
        name !== ESCALATE_TOOL &&
        !BOT_FACTORY_TOOL_NAMES.has(name)
      )
        return null;
      if (!(await options.authoriseRun(input.run))) {
        const text = `${REFUSAL_MARKER} This run no longer has permission to coordinate work in this conversation.`;
        await recordAuditEvent(options.auditStore, {
          eventType: "mcp.callback_refused",
          targetType: "agent",
          targetId: input.run.botId,
          actorUserId: input.run.actorId,
          ...(input.run.initiator ? { initiator: input.run.initiator } : {}),
          payload: {
            bot: input.run.botId,
            run: input.run.runId,
            tool: name,
            reason: "coordination_scope_refused",
          },
        });
        return { text, isError: true };
      }
      /*
       * The factory's own names dispatch to it: it does its own cap, ownership and approval checks
       * on the call, so a stale schema or an approved action resumed long after still lands on the
       * live verdict rather than on what was offered at the time.
       */
      if (BOT_FACTORY_TOOL_NAMES.has(name)) {
        const answered = options.factory
          ? await options.factory.call({
              name,
              args: input.args,
              run: input.run,
            })
          : null;
        if (!answered)
          throw new Error("The coordination tool could not be constructed.");
        return {
          text: answered.isError
            ? `${REFUSAL_MARKER} ${answered.text}`
            : answered.text,
          isError: answered.isError,
        };
      }
      // Availability only controls offered schemas. A stale remote schema still reaches the desk,
      // which performs and audits the live grant and cap checks with the original signed depth.
      const tool =
        name === HANDOFF_TOOL
          ? handoffTool({
              desk: options.desk,
              from: input.run,
              hasSomebodyToAsk: true,
              maxDepth: Number.POSITIVE_INFINITY,
              maxPerRun: Number.POSITIVE_INFINITY,
              ...(options.approvalGate
                ? { approvalGate: options.approvalGate }
                : {}),
              ...(options.privateShare
                ? { privateShare: options.privateShare }
                : {}),
              auditRefusal,
            })
          : asking(input.run);
      if (!tool)
        throw new Error("The coordination tool could not be constructed.");
      const text = await tool.execute(input.args);
      const isError = !text.startsWith(
        name === HANDOFF_TOOL ? HANDED_OVER : PUT_TO,
      );
      return { text: isError ? `${REFUSAL_MARKER} ${text}` : text, isError };
    },
  };
}
