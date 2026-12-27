import { isDeepStrictEqual } from "node:util";
import type { AbstractAgent, Message } from "@ag-ui/client";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeNotificationDescriptor } from "../../../shared/notifications";
import { workOwner } from "../../../shared/work-owner";
import {
  type RunAssertion,
  readApprovedRunAssertion,
  readRunAssertion,
} from "../agents/callback-token";
import { canUseComputer } from "../agents/computer-access";
import { refreshApprovedHandoffRun } from "../agents/handoff-signing";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import {
  type AuditInitiator,
  type AuditStore,
  PERSON_INITIATOR,
} from "../audit";
import type { AccountSignalKind } from "../channels/events";
import type { GroupConversations } from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import type { ComponentStore } from "../components/store";
import type { ComputerGateway } from "../computer/gateway";
import {
  createHeadlessComputerTools,
  type HeadlessTool,
} from "../computer/headless-tools";
import { isCoreRoutedAgent } from "../conversation-runtime";
import { createConfirmationResumer } from "../conversations/confirmation-resume";
import { dispatchContinuationWork } from "../conversations/continuation-work";
import { conversationAdmissionClosedAsync } from "../conversations/maintenance";
import { runAssertionValue } from "../conversations/protocol";
import type { DshRunJournal } from "../conversations/run-journal";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { chisabotChannelMappings, responsibilityRuns } from "../db/schema";
import type { DeliveryScope } from "../delivery/types";
import type { ImService } from "../im/service";
import { logger } from "../lib/logger";
import type { LocalConversationBackend } from "../local-conversations";
import type { SignInService } from "../passwords/service";
import type { PluginStore } from "../plugins/store";
import { REFUSAL_MARKER, vendorAnswer } from "../plugins/tools";
import { PRIVATE_SHARE_TOOL_REF } from "../proactive/private-share";
import type { ResponsibilityStore } from "../responsibilities/types";
import { sleepMs } from "../runtime/compat";
import type {
  ConfirmationsService,
  ConversationInteractionsService,
  NormalPanelTaskService,
  TurnRunnerFn,
} from "../runtime/service-types";
import { createTurnRunner } from "../turns/run-turn";
import { repeatAfterEach } from "../work/loop";
import { createWorkQueue, DEFAULT_MAX_ATTEMPTS } from "../work/queue";
import type { WorkerService } from "../workers/types";
import { createApprovedActionExecutor } from "./execute";
import {
  type ApprovalLevel,
  approvalLevelFromForwardedProps,
  levelRank,
} from "./level";
import {
  type ApprovalQuestions,
  createApprovalQuestions,
  type PersonQuestion,
  questionConversationBot,
} from "./questions";
import {
  type ApprovalResumeDependencies,
  type ApprovalService,
  createApprovalService,
} from "./service";
import { createApprovalStore } from "./store";
import {
  type ApprovalAction,
  ApprovalRefusedError,
  parseApprovalContinuation,
  setDefaultApprovalGate,
} from "./types";
export type DeliveryNotificationSender = (
  scope: DeliveryScope,
  input: {
    id: string;
    text: string;
    kind: "reply" | "question" | "approval";
    requestId?: string;
  },
) => Promise<void>;

export type SourceForCoordinationRun = (
  run: RunAssertion,
) => Promise<{ channelId: string; botId: string } | null>;

/**
 * Builds the deployment's `ApprovalService` with question authorization, pending-approval
 * notifications, and canonical transcript verification prior to browser-triggered computer execution.
 */
export function createApprovalRuntimeService(deps: {
  database: Database;
  encryptionKey: string;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  sourceForCoordinationRun: SourceForCoordinationRun;
  getDeliveryNotifications: () => DeliveryNotificationSender;
  getConversationClient: () => LocalConversationBackend["client"];
  unpauseThread: (threadId: string) => Promise<void>;
  getApprovalComputerTools: () => (
    ownerUserId: string,
    botId: string,
    initiator: AuditInitiator,
  ) => Promise<readonly HeadlessTool[]>;
  review: (
    prompt: string,
    signal?: AbortSignal,
    context?: import("../routing/model").ModelCompleterContext,
  ) => Promise<string>;
}) {
  const {
    database,
    encryptionKey,
    actorFor,
    agentProfileStore,
    sourceForCoordinationRun,
    getDeliveryNotifications,
    getConversationClient,
    unpauseThread,
    getApprovalComputerTools,
    review,
  } = deps;

  const authoriseQuestion = async (question: PersonQuestion) => {
    const source = await sourceForCoordinationRun({
      ...question,
      botId: questionConversationBot(question),
      depth: 0,
    });
    if (question.channelId && source?.channelId !== question.channelId)
      throw new ApprovalRefusedError("The saved question source has changed.");
    if (!source)
      throw new ApprovalRefusedError(
        "That conversation is no longer available to this Bot and person.",
      );
    if (
      !(await agentProfileStore.get(
        await actorFor(question.actorId),
        question.botId,
      ))
    )
      throw new ApprovalRefusedError("That Bot is no longer available to you.");
  };

  const storedApprovals = createApprovalStore(database);
  const approvalQuestions = createApprovalQuestions(
    database,
    authoriseQuestion,
  );
  const approvalService = createApprovalService(
    {
      ...storedApprovals,
      open: async (action) => {
        const request = await storedApprovals.open(action);
        if (request.status === "pending") {
          const forwarded = action.continuation?.forwardedProps;
          const signed =
            forwarded &&
            typeof forwarded === "object" &&
            runAssertionValue(forwarded) !== undefined
              ? readRunAssertion(runAssertionValue(forwarded), encryptionKey)
              : null;
          const run =
            signed &&
            signed.actorId === action.actorId &&
            signed.botId === action.botId
              ? signed
              : {
                  actorId: action.actorId,
                  botId: action.botId,
                  runId: action.runId,
                  threadId: action.threadId,
                  depth: 0,
                };
          const source = await sourceForCoordinationRun(run);
          const botName = source
            ? ((
                await agentProfileStore
                  .get(await actorFor(action.actorId), action.botId)
                  .catch(() => null)
              )?.name ?? action.botId)
            : action.botId;
          if (source && run.threadId)
            await getDeliveryNotifications()(
              {
                ownerUserId: action.actorId,
                channelId: source.channelId,
                agentId: source.botId,
                threadId: run.threadId,
              },
              {
                id: request.id,
                kind: "approval",
                requestId: request.id,
                text: encodeNotificationDescriptor({
                  type: "approval-request",
                  botName,
                  toolRef: action.toolRef,
                }),
              },
            );
        }
        return request;
      },
    },
    approvalQuestions,
    async (ownerUserId, botId, snapshot, signal) => {
      signal.throwIfAborted();
      const source = await sourceForCoordinationRun({
        actorId: ownerUserId,
        botId,
        threadId: snapshot.threadId,
        runId: snapshot.runId,
        depth: 0,
        initiator: PERSON_INITIATOR,
      });
      if (!source)
        throw new ApprovalRefusedError(
          "That conversation is no longer available to this Bot and person.",
        );
      const conversationClient = getConversationClient();
      let history = await conversationClient.getThreadMessages({
        threadId: snapshot.threadId,
        userId: ownerUserId,
      });
      const findCall = () =>
        history.messages
          .flatMap((message) => message.toolCalls ?? [])
          .find((call) => call.id === snapshot.toolCallId);
      for (let attempt = 0; !findCall() && attempt < 10; attempt++) {
        await sleepMs(500);
        signal.throwIfAborted();
        history = await conversationClient.getThreadMessages({
          threadId: snapshot.threadId,
          userId: ownerUserId,
        });
      }
      const canonicalCall = findCall();
      if (
        !canonicalCall ||
        canonicalCall.name !== snapshot.toolName ||
        !isDeepStrictEqual(JSON.parse(canonicalCall.args), snapshot.args) ||
        history.messages.some(
          (message) =>
            message.role === "tool" &&
            message.toolCallId === snapshot.toolCallId,
        )
      )
        throw new ApprovalRefusedError(
          "That unanswered tool call is not saved in this conversation.",
        );
      const tools = await getApprovalComputerTools()(
        ownerUserId,
        botId,
        PERSON_INITIATOR,
      );
      const tool = tools.find(
        (candidate) => candidate.definition.name === snapshot.toolName,
      );
      if (!tool)
        throw new ApprovalRefusedError("That computer tool is not available.");
      return tool.execute(snapshot.args, {
        toolCallId: snapshot.toolCallId,
        signal,
      });
    },
    { review, unpauseThread },
  );
  setDefaultApprovalGate(approvalService.gate);

  return {
    authoriseQuestion,
    approvalQuestions,
    approvalService,
  };
}

/** Wires confirmation resume, IM pending-confirmation notices, and account change signals. */
export function wireConfirmationRuntimeHooks(deps: {
  database: Database;
  confirmations: ConfirmationsService;
  localBackend: LocalConversationBackend;
  governedTurnRunner: TurnRunnerFn;
  channelStore: ChannelStore;
  actorFor: (userId: string) => Promise<AgentActor>;
  getImService: () => ImService | undefined;
  getWorkerService?: () => WorkerService | undefined;
  publishAccountSignal: (userId: string, kind: AccountSignalKind) => void;
}) {
  const {
    database,
    confirmations,
    localBackend,
    governedTurnRunner,
    channelStore,
    actorFor,
    getImService,
    getWorkerService,
    publishAccountSignal,
  } = deps;

  confirmations.setOnDemotedWorkerResume(
    async ({ workerId, requestId, approved, text }) => {
      await getWorkerService?.()?.wakeFromApproval(workerId, {
        requestId,
        approved,
        content: text,
      });
    },
  );

  confirmations.setResume(
    async ({ ownerUserId, agentId, threadId, requestId, text }) => {
      const message = {
        id: `confirm-resume-${requestId}`,
        role: "user",
        content: text,
      } as Message;
      if (localBackend.control.isActive(threadId)) {
        await localBackend.inbox.enqueue({ threadId, ownerUserId, message });
        if (localBackend.control.isActive(threadId)) return;
        await localBackend.inbox.withdraw(threadId, message.id);
      }
      const rows = await database.$client.unsafe<{ agent_id: string }[]>(
        "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
      const resolvedAgentId = rows[0]?.agent_id ?? agentId;
      const result = await governedTurnRunner({
        ownerUserId,
        routineId: `confirm:${requestId}`,
        agentId: resolvedAgentId,
        threadId,
        instruction: text,
        initiator: { kind: "routine", id: `confirm:${requestId}` },
        userMessage: message,
        forwardedProps: { chisabotConfirmResume: { id: requestId } },
      });
      const replyText = result.replyText?.trim();
      if (replyText) {
        const [source] = await database
          .select({ channelId: chisabotChannelMappings.channelId })
          .from(chisabotChannelMappings)
          .where(
            and(
              eq(chisabotChannelMappings.userId, ownerUserId),
              eq(chisabotChannelMappings.threadId, threadId),
            ),
          )
          .limit(1);
        if (source) {
          await channelStore
            .recordActivity(
              await actorFor(ownerUserId),
              source.channelId,
              { text: replyText, agentId: resolvedAgentId, at: new Date() },
              { id: `confirm-resume-reply:${requestId}` },
            )
            .catch(() => {});
        }
        void getImService()
          ?.pushToThread(threadId, replyText, { privateOnly: true })
          .catch(() => {});
      }
    },
  );

  confirmations.setOnOpened((req) => {
    if (!req.threadId) return;
    const targetStr = req.target ? `（${req.target}）` : "";
    const detailLines = (req.details ?? [])
      .slice(0, 2)
      .map((d) => `${d.label}：${d.value.slice(0, 140)}`)
      .join("\n");
    const msg = [
      `⚠️ 待确认操作：「${req.title}」${targetStr}`,
      ...(detailLines ? [detailLines] : []),
      "请直接回复「允许」或「拒绝」处理（也可在电脑弹窗或网页端确认）。",
    ].join("\n");
    void getImService()
      ?.pushToThread(req.threadId, msg, { privateOnly: true })
      .catch(() => {});
  });

  confirmations.setOnChanged((userId) => {
    publishAccountSignal(userId, "confirmationsChanged");
  });
}

/**
 * Builds the approval/confirmation/interaction resume sweeps and shared continuation runner.
 */
export function createApprovalRuntimeLoops(deps: {
  database: Database;
  encryptionKey: string;
  localBackend: LocalConversationBackend;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  componentStore: ComponentStore;
  auditStore: AuditStore;
  pluginStore: PluginStore;
  approvalService: ApprovalService;
  approvalQuestions: ApprovalQuestions;
  confirmations: ConfirmationsService;
  conversationInteractions: ConversationInteractionsService;
  responsibilityStore: ResponsibilityStore;
  panelTaskService: NormalPanelTaskService;
  computerGateway: ComputerGateway;
  hasConfiguredComputer: () => boolean;
  signInService?: SignInService;
  dshJournal?: DshRunJournal;
  coordinationCall: (input: {
    name: string;
    args: Record<string, unknown>;
    run: RunAssertion;
  }) => Promise<{ text: string; isError: boolean } | null>;
  sourceForCoordinationRun: SourceForCoordinationRun;
  checkTurnQuota: (ownerUserId: string) => Promise<void>;
  buildAgentFor: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    depth?: number;
    isGroupChat?: boolean;
    model?: string | null;
    runId?: string;
    threadId?: string;
  }) => Promise<AbstractAgent>;
  getGroupConversations: () => GroupConversations;
  getDeliveryNotifications: () => DeliveryNotificationSender;
  getImService: () => ImService | undefined;
  getWorkerService?: () => WorkerService | undefined;
}) {
  const {
    database,
    encryptionKey,
    localBackend,
    actorFor,
    agentProfileStore,
    channelStore,
    componentStore,
    auditStore,
    pluginStore,
    approvalService,
    approvalQuestions,
    confirmations,
    conversationInteractions,
    responsibilityStore,
    panelTaskService,
    computerGateway,
    hasConfiguredComputer,
    signInService,
    dshJournal,
    coordinationCall,
    sourceForCoordinationRun,
    checkTurnQuota,
    buildAgentFor,
    getGroupConversations,
    getDeliveryNotifications,
    getImService,
    getWorkerService,
  } = deps;

  const approvalQueue = createWorkQueue(database);
  const approvalOwner = workOwner("approval");
  localBackend.addRunCommittedListener(
    ({ threadId, runId }) => {
      void (async () => {
        const [row] = await database.$client.unsafe<
          { status: string; owner_user_id: string }[]
        >(
          `SELECT r.status, t.owner_user_id
           FROM chisabot_local_runs r
           JOIN chisabot_local_threads t ON t.id = r.thread_id
           WHERE r.thread_id = $1 AND r.run_id = $2`,
          [threadId, runId],
        );
        if (!row) return;
        if (row.status === "finished") {
          await approvalQuestions.dismissAnsweredForRun(
            row.owner_user_id,
            runId,
          );
        } else {
          await approvalQuestions.clearAnsweredForRun(row.owner_user_id, runId);
        }
      })().catch(() => undefined);
    },
    { priority: 5 },
  );

  const approvalComputerTools = async (
    ownerUserId: string,
    agentId: string,
    initiator: AuditInitiator,
  ) => {
    const actor = await actorFor(ownerUserId);
    const profile = await agentProfileStore.get(actor, agentId);
    if (!profile)
      throw new ApprovalRefusedError("That Bot is no longer available to you.");
    return hasConfiguredComputer() && canUseComputer(profile, actor)
      ? createHeadlessComputerTools({
          gateway: computerGateway,
          botId: agentId,
          actor: { id: actor.id, userId: actor.id, initiator },
          auditStore,
          ...(signInService ? { signIn: signInService } : {}),
        })
      : [];
  };

  /**
   * 审批期间管理员可能把 Bot 的审批档位调得更严（例如 auto → ask）：
   * 重放执行时用当前档位覆盖保存时的旧档位，只有更严才覆盖，避免旧档位自动放行。
   */
  const revalidateApprovalLevel = async (
    action: ApprovalAction,
  ): Promise<ApprovalAction> => {
    try {
      const actor = await actorFor(action.actorId);
      const profile = await agentProfileStore.get(actor, action.botId);
      const current: ApprovalLevel = profile?.approvalLevel ?? "ask";
      const snapshot = parseApprovalContinuation(action.continuation);
      const saved: ApprovalLevel =
        snapshot.approvalLevel ??
        approvalLevelFromForwardedProps(snapshot.forwardedProps) ??
        "ask";
      if (levelRank(current) >= levelRank(saved)) return action;
      return {
        ...action,
        continuation: {
          ...snapshot,
          approvalLevel: current,
          approvalLevelSource: "own" as const,
        },
      };
    } catch {
      return action;
    }
  };

  const executeApprovedAction = createApprovedActionExecutor({
    sourceFor: sourceForCoordinationRun,
    gate: approvalService.gate,
    computerTools: approvalComputerTools,
    callTool: (input) => pluginStore.callTool(input),
    credentialActorFor: async (actorId) => actorId,
    coordinationCall,
    readRun: (value) => readApprovedRunAssertion(value, encryptionKey),
    answer: vendorAnswer,
    privateShareToolRef: PRIVATE_SHARE_TOOL_REF,
    refusalMarker: REFUSAL_MARKER,
    personInitiator: PERSON_INITIATOR,
  });

  const approvalTurnRunner = createTurnRunner({
    conversations: localBackend.client,
    runner: localBackend.runner,
    components: { store: componentStore, auditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor,
    toolsForTurn: async ({ ownerUserId, agentId, initiator }) =>
      approvalComputerTools(ownerUserId, agentId, initiator),
  });

  const approvalContinuationRunner: typeof approvalTurnRunner = (input) =>
    panelTaskService.runContinuation(input, approvalTurnRunner);

  const resumeConfirmation = createConfirmationResumer({
    database,
    backend: localBackend,
    confirmations,
    buildAgentFor: async (input) => {
      const agent = await buildAgentFor(input);
      return isCoreRoutedAgent(agent)
        ? agent.createDshAgentForConfirmation()
        : agent;
    },
    runTurn: approvalContinuationRunner,
    refreshRunAssertion: (signed, ownerUserId, agentId) =>
      refreshApprovedHandoffRun(signed, ownerUserId, agentId, encryptionKey),
    onDemotedWorkerWake: async ({ workerId, requestId, approved, result }) => {
      await getWorkerService?.()?.wakeFromApproval(workerId, {
        requestId,
        approved,
        content: result.content,
      });
    },
  });

  const confirmationOwner = workOwner("conversation-confirmation");
  const confirmationSweep = repeatAfterEach(async () => {
    if (await conversationAdmissionClosedAsync()) return;
    const [item] = await approvalQueue.claim({
      kind: "conversation.confirmation-response",
      owner: confirmationOwner,
      leaseMs: 15 * 60_000,
      limit: 1,
    });
    if (!item) return;
    await dispatchContinuationWork(
      database,
      approvalQueue,
      item,
      confirmationOwner,
      async (onAdmitted) => {
        const payload = z
          .object({
            ownerUserId: z.string().min(1),
            requestId: z.string().min(1),
          })
          .parse(item.payload);
        await resumeConfirmation(
          payload.ownerUserId,
          payload.requestId,
          onAdmitted,
        );
      },
    );
  }, 1000);

  const interactionOwner = workOwner("conversation-interaction");
  const interactionSweep = repeatAfterEach(async () => {
    if (await conversationAdmissionClosedAsync()) return;
    const [item] = await approvalQueue.claim({
      kind: "conversation.interaction-response",
      owner: interactionOwner,
      leaseMs: 15 * 60_000,
      limit: 1,
    });
    if (!item) return;
    await dispatchContinuationWork(
      database,
      approvalQueue,
      item,
      interactionOwner,
      (onAdmitted) =>
        conversationInteractions.resume(
          item.key,
          approvalContinuationRunner,
          onAdmitted,
        ),
    );
  }, 1000);

  const approvalSweep = repeatAfterEach(async () => {
    if (await conversationAdmissionClosedAsync()) return;
    try {
      const [item] = await approvalQueue.claim({
        kind: "approval.resume",
        owner: approvalOwner,
        leaseMs: 15 * 60_000,
        limit: 1,
      });
      if (!item) return;
      let abandon: ((reason: string) => Promise<void>) | undefined;
      try {
        const input = z
          .object({
            ownerUserId: z.string().min(1),
            approvalId: z.string().min(1),
          })
          .parse(item.payload);
        const resumeDependencies: ApprovalResumeDependencies = {
          refusal: async (action) =>
            dshJournal
              ? dshJournal.continuationRefusal(action.threadId, action.runId)
              : null,
          validate: async (action) => {
            const refusal = dshJournal
              ? await dshJournal.continuationRefusal(
                  action.threadId,
                  action.runId,
                )
              : null;
            if (refusal) throw new ApprovalRefusedError(refusal);
            const checked = await revalidateApprovalLevel(action);
            return approvalService.validateReentry(checked, () =>
              executeApprovedAction(checked),
            );
          },
          execute: async (action) => {
            const refusal = dshJournal
              ? await dshJournal.continuationRefusal(
                  action.threadId,
                  action.runId,
                )
              : null;
            if (refusal) throw new ApprovalRefusedError(refusal);
            return executeApprovedAction(await revalidateApprovalLevel(action));
          },
          continue: async ({
            continuation: snapshot,
            result,
            messageId,
            approvalId,
          }) => {
            if (dshJournal) {
              await database.$client.unsafe(
                `UPDATE chisabot_tool_operations SET status='completed',result=$2::text::jsonb,updated_at=now()
                WHERE owner_user_id=$1 AND status='waiting_approval' AND (session_id||':'||turn_number||':'||step_number||':'||call_id)=$3`,
                [
                  input.ownerUserId,
                  JSON.stringify(result),
                  snapshot.toolCallId,
                ],
              );
              if (
                await dshJournal.continuationRefusal(
                  snapshot.threadId,
                  snapshot.runId,
                )
              )
                return;
            }
            const [waitingRun] = await database
              .select({ id: responsibilityRuns.id })
              .from(responsibilityRuns)
              .where(
                and(
                  eq(responsibilityRuns.status, "waiting"),
                  sql`${responsibilityRuns.waiting}->>'approvalId' = ${approvalId}`,
                ),
              )
              .limit(1);
            if (waitingRun) {
              await responsibilityStore.resumeWaiting(
                input.ownerUserId,
                waitingRun.id,
                result,
              );
              return;
            }
            const request = await approvalService.store.get(
              input.ownerUserId,
              approvalId,
            );
            const outcome = await getGroupConversations().continueWaiting(
              approvalId,
              () =>
                approvalContinuationRunner({
                  ownerUserId: input.ownerUserId,
                  routineId: "approval",
                  agentId: request.action.botId,
                  threadId: snapshot.threadId,
                  instruction: "",
                  initiator: snapshot.initiator ?? PERSON_INITIATOR,
                  continuation: { snapshot, result, messageId },
                }),
            );
            const [source] = await database
              .select({ channelId: chisabotChannelMappings.channelId })
              .from(chisabotChannelMappings)
              .where(
                and(
                  eq(chisabotChannelMappings.userId, input.ownerUserId),
                  eq(chisabotChannelMappings.threadId, snapshot.threadId),
                ),
              )
              .limit(1);
            if (source && outcome.replyText) {
              await channelStore.recordActivity(
                await actorFor(input.ownerUserId),
                source.channelId,
                {
                  text: outcome.replyText,
                  agentId: request.action.botId,
                  at: new Date(),
                },
                { id: messageId },
              );
              await getDeliveryNotifications()(
                {
                  ownerUserId: input.ownerUserId,
                  channelId: source.channelId,
                  agentId: request.action.botId,
                  threadId: snapshot.threadId,
                },
                { id: messageId, text: outcome.replyText, kind: "reply" },
              );
            }
            if (outcome.replyText?.trim()) {
              void getImService()
                ?.pushToThread(snapshot.threadId, outcome.replyText.trim(), {
                  privateOnly: true,
                  deliveryId: `approval:${approvalId}`,
                })
                .catch(() => {});
            }
          },
        };
        abandon = (reason) =>
          approvalService.abandon(
            input.ownerUserId,
            input.approvalId,
            reason,
            resumeDependencies,
          );
        await approvalService.resume(
          input.ownerUserId,
          input.approvalId,
          resumeDependencies,
        );
        if (
          !(await approvalQueue.finish({
            kind: item.kind,
            key: item.key,
            owner: approvalOwner,
          }))
        )
          throw new Error(
            "The approval work lease was lost before completion.",
          );
      } catch (error) {
        const reason = reasonWithoutStatement(error);
        if (abandon && item.attempts >= DEFAULT_MAX_ATTEMPTS) {
          try {
            await abandon(reason);
            await approvalQueue.finish({
              kind: item.kind,
              key: item.key,
              owner: approvalOwner,
            });
            return;
          } catch (failure) {
            logger.error(
              JSON.stringify({
                type: "approval-abandon-error",
                error:
                  failure instanceof Error ? failure.message : String(failure),
                timestamp: new Date().toISOString(),
              }),
            );
          }
        }
        await approvalQueue.release({
          kind: item.kind,
          key: item.key,
          owner: approvalOwner,
          delayMs: 10_000,
          reason,
        });
        throw error;
      }
    } catch (error) {
      logger.error(
        JSON.stringify({
          type: "approval-resume-error",
          error: reasonWithoutStatement(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }, 2_000);

  return {
    approvalQueue,
    approvalComputerTools,
    approvalContinuationRunner,
    confirmationSweep,
    interactionSweep,
    approvalSweep,
  };
}
