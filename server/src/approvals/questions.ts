import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  renderFormAnswersText,
  userFormFieldsSchema,
  validateFieldAnswer,
} from "../../../shared/user-form";
import type { Database } from "../db/client";
import { workItems } from "../db/schema/work";
import { ApprovalNotFoundError, ApprovalRefusedError } from "./types";

export const QUESTION_ANSWER_ERROR_CODES = {
  alreadyAnswered: "QUESTION_ALREADY_ANSWERED",
  answerInProgress: "QUESTION_ANSWER_IN_PROGRESS",
  expired: "QUESTION_EXPIRED",
  submissionAborted: "QUESTION_SUBMISSION_ABORTED",
} as const;

/** How long an in-flight answer keeps the question locked before a timeout releases it. */
export const DEFAULT_QUESTION_SUBMISSION_TTL_MS = 60_000;
/** Crash safety for the in-place run marker: a lost run must not lock the card forever. */
export const DEFAULT_IN_PLACE_LOCK_TTL_MS = 30 * 60_000;

const questionSchema = z.object({
  actorId: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  question: z.string().min(1).max(6000),
  why: z.string().max(6000).optional(),
  mode: z.literal("completed_question"),
  /** CB-147：结构化表单字段；存在时回答必须按 schema 校验的键值对而非自由文本。 */
  fields: userFormFieldsSchema.optional(),
  /** CB-147：显式超时终态——过期问题拒答并在 UI 呈「已过期」（ISO 时间串；缺省不过期）。 */
  expiresAt: z.iso.datetime().optional(),
  sourceBotId: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  /** 后台任务触发提问时持久化的来源归属，供 PendingQuestion 渲染 .decision-origin-row。 */
  originTaskId: z.string().min(1).max(128).optional(),
  originTaskTitle: z.string().min(1).max(200).optional(),
  replyToMessageId: z.string().min(1).max(128).optional(),
  replyToExcerpt: z.string().min(1).max(300).optional(),
  /**
   * What started the run that asked. Kept so the answer resumes that run's work as the same kind of
   * turn: a responsibility's question comes back to the responsibility, with its tools.
   */
  initiator: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("person") }),
      z.object({ kind: z.literal("deployment") }),
      z.object({ kind: z.literal("routine"), id: z.string().min(1) }),
      z.object({ kind: z.literal("responsibility"), id: z.string().min(1) }),
      z.object({ kind: z.literal("memory"), id: z.string().min(1) }),
      z.object({ kind: z.literal("handoff"), id: z.string().min(1) }),
    ])
    .optional(),
});
export const personQuestionSchema = questionSchema;
export type PersonQuestion = z.infer<typeof questionSchema>;
export const questionConversationBot = (question: PersonQuestion) =>
  question.sourceBotId ?? question.botId;
export const questionResponseMessage = (
  question: PersonQuestion,
  response: string,
  id: string,
) => ({
  id,
  role: "user" as const,
  content: `In response to your question: ${question.question}\n\n${response}`,
});

const answerSubmissionSchema = z.object({
  token: z.string().min(1),
  submittedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
type AnswerSubmission = z.infer<typeof answerSubmissionSchema>;

export type ApprovalQuestionOptions = {
  /** Injectable clock for timeout tests. */
  now?: () => number;
  /** How long a submission claim stays locked before another attempt may take over. */
  submissionTtlMs?: number;
  /** How long an in-place answer run marker keeps the card locked without a run finish/stop. */
  inPlaceLockTtlMs?: number;
};

export type ApprovalQuestions = ReturnType<typeof createApprovalQuestions>;
export function createApprovalQuestions(
  database: Database,
  authorise: (question: PersonQuestion) => Promise<void>,
  options: ApprovalQuestionOptions = {},
) {
  const nowMs = options.now ?? Date.now;
  const submissionTtlMs =
    options.submissionTtlMs ?? DEFAULT_QUESTION_SUBMISSION_TTL_MS;
  const inPlaceLockTtlMs =
    options.inPlaceLockTtlMs ?? DEFAULT_IN_PLACE_LOCK_TTL_MS;
  const owned = (owner: string, key?: string) =>
    and(
      eq(workItems.kind, "person.question"),
      sql`${workItems.payload}->>'actorId' = ${owner}`,
      ...(key ? [eq(workItems.key, key)] : []),
    );
  const payloadRecord = (payload: unknown): Record<string, unknown> =>
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : {};
  const activeSubmission = (
    payload: unknown,
    at: number,
  ): AnswerSubmission | null => {
    const parsed = answerSubmissionSchema.safeParse(
      payloadRecord(payload).answerSubmission,
    );
    if (!parsed.success) return null;
    return Date.parse(parsed.data.expiresAt) > at ? parsed.data : null;
  };
  const inPlaceAnswerRun = (payload: unknown, at: number): boolean => {
    const record = payloadRecord(payload);
    const runId = record.answeredInPlaceRunId;
    if (typeof runId !== "string" || runId.length === 0) return false;
    const startedAt = record.answeredInPlaceAt;
    if (typeof startedAt !== "string") return false;
    const started = Date.parse(startedAt);
    return Number.isFinite(started) && at - started < inPlaceLockTtlMs;
  };
  const alreadyAnswered = () =>
    new ApprovalRefusedError(
      "You already answered this question.",
      QUESTION_ANSWER_ERROR_CODES.alreadyAnswered,
    );
  const answerInProgress = () =>
    new ApprovalRefusedError(
      "An answer for this question is already being submitted.",
      QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    );
  const submissionAborted = () =>
    new ApprovalRefusedError(
      "The answer was cancelled before it was sent.",
      QUESTION_ANSWER_ERROR_CODES.submissionAborted,
    );

  /**
   * Claim the question's single answer slot before any slow work (authorisation, validation, the
   * in-place chat send). The claim lives in the question row's payload so every tab and device sees
   * the same "submitting" state; it expires on its own so a lost client cannot lock the card forever.
   */
  const claimSubmission = async (owner: string, id: string) => {
    const at = nowMs();
    return database.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(workItems)
        .where(owned(owner, id))
        .for("update")
        .limit(1);
      if (!row) throw new ApprovalNotFoundError();
      if (row.finishedAt) throw alreadyAnswered();
      const parsed = questionSchema.safeParse(row.payload);
      if (!parsed.success)
        throw new ApprovalRefusedError(
          "This question has no completed conversation to continue.",
        );
      if (parsed.data.expiresAt && Date.parse(parsed.data.expiresAt) <= at)
        throw new ApprovalRefusedError(
          "This question has expired.",
          QUESTION_ANSWER_ERROR_CODES.expired,
        );
      if (
        inPlaceAnswerRun(row.payload, at) ||
        activeSubmission(row.payload, at)
      )
        throw answerInProgress();
      const token = crypto.randomUUID();
      const submission: AnswerSubmission = {
        token,
        submittedAt: new Date(at).toISOString(),
        expiresAt: new Date(at + submissionTtlMs).toISOString(),
      };
      await tx
        .update(workItems)
        .set({
          payload: sql`jsonb_set(${workItems.payload}, '{answerSubmission}', ${JSON.stringify(submission)}::jsonb, true)`,
          updatedAt: sql`now()`,
        })
        .where(and(owned(owner, id), isNull(workItems.finishedAt)));
      return { token, expiresAt: submission.expiresAt, parsed: parsed.data };
    });
  };

  const releaseSubmission = async (
    owner: string,
    id: string,
    token: string,
  ) => {
    return database.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(workItems)
        .where(owned(owner, id))
        .for("update")
        .limit(1);
      if (!row) throw new ApprovalNotFoundError();
      if (row.finishedAt) return { id, released: false };
      const parsed = answerSubmissionSchema.safeParse(
        payloadRecord(row.payload).answerSubmission,
      );
      if (!parsed.success || parsed.data.token !== token)
        return { id, released: false };
      await tx
        .update(workItems)
        .set({
          payload: sql`${workItems.payload} - 'answerSubmission'`,
          updatedAt: sql`now()`,
        })
        .where(and(owned(owner, id), isNull(workItems.finishedAt)));
      return { id, released: true };
    });
  };

  return {
    async list(owner: string) {
      const rows = await database
        .select()
        .from(workItems)
        .where(and(owned(owner), isNull(workItems.finishedAt)))
        .orderBy(desc(workItems.createdAt), desc(workItems.key));
      const at = nowMs();
      return rows
        .map((row) => {
          const value = questionSchema.safeParse(row.payload);
          if (!value.success) return null;
          const submission = activeSubmission(row.payload, at);
          return {
            id: row.key,
            botId: value.data.botId,
            threadId: value.data.threadId,
            // Which conversation to draw the answer box in. Saved when the question was offered;
            // absent on rows written before it was, and the Approvals page still lists those.
            channelId: value.data.channelId ?? null,
            question: value.data.question,
            why: value.data.why,
            fields: value.data.fields ?? null,
            expiresAt: value.data.expiresAt ?? null,
            initiatorKind: value.data.initiator?.kind ?? "person",
            // Server-owned lock: another tab/device (or a remount after switching chats) must see
            // the same "submitting" state instead of reopening the card for a second answer.
            answerState:
              submission || inPlaceAnswerRun(row.payload, at)
                ? ("submitting" as const)
                : ("open" as const),
            submissionExpiresAt: submission?.expiresAt ?? null,
            ...(value.data.originTaskId
              ? { originTaskId: value.data.originTaskId }
              : {}),
            ...(value.data.originTaskTitle
              ? { originTaskTitle: value.data.originTaskTitle }
              : {}),
            ...(value.data.replyToMessageId
              ? { replyToMessageId: value.data.replyToMessageId }
              : {}),
            ...(value.data.replyToExcerpt
              ? { replyToExcerpt: value.data.replyToExcerpt }
              : {}),
            createdAt: row.createdAt,
          };
        })
        .filter((row) => row !== null);
    },
    /**
     * When the person sends a new turn in the conversation's main composer on `threadId`, any open
     * ordinary question in that thread may have been answered in place. Mark it for the run that is
     * about to start; it only closes once that run finishes normally (`dismissAnsweredForRun`), so
     * stopping or failing the new run leaves the question open for the person to answer.
     * Questions from suspended responsibilities still wait for their explicit resume path.
     */
    async markAnsweredInPlace(owner: string, threadId: string, runId: string) {
      if (!threadId || !runId) return 0;
      const marked = await database
        .update(workItems)
        .set({
          payload: sql`jsonb_set(jsonb_set(${workItems.payload}, '{answeredInPlaceRunId}', to_jsonb(${runId}::text), true), '{answeredInPlaceAt}', to_jsonb(${new Date(nowMs()).toISOString()}::text), true)`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            owned(owner),
            isNull(workItems.finishedAt),
            sql`${workItems.payload}->>'threadId' = ${threadId}`,
            sql`coalesce(${workItems.payload}->'initiator'->>'kind', 'person') <> 'responsibility'`,
          ),
        )
        .returning({ key: workItems.key });
      return marked.length;
    },
    /** Close questions whose in-place answer turn finished normally. */
    async dismissAnsweredForRun(owner: string, runId: string) {
      if (!runId) return 0;
      const closed = await database
        .update(workItems)
        .set({
          payload: sql`${workItems.payload} - 'answeredInPlaceRunId' - 'answeredInPlaceAt' - 'answerSubmission'`,
          finishedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            owned(owner),
            isNull(workItems.finishedAt),
            sql`${workItems.payload}->>'answeredInPlaceRunId' = ${runId}`,
          ),
        )
        .returning({ key: workItems.key });
      return closed.length;
    },
    /** Forget the in-place marker when that run stopped or failed. */
    async clearAnsweredForRun(owner: string, runId: string) {
      if (!runId) return 0;
      const cleared = await database
        .update(workItems)
        .set({
          payload: sql`${workItems.payload} - 'answeredInPlaceRunId' - 'answeredInPlaceAt' - 'answerSubmission'`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            owned(owner),
            isNull(workItems.finishedAt),
            sql`${workItems.payload}->>'answeredInPlaceRunId' = ${runId}`,
          ),
        )
        .returning({ key: workItems.key });
      return cleared.length;
    },
    /** Claim the answer slot for an in-place chat answer; returns the token that owns the lock. */
    async claim(owner: string, id: string) {
      const claimed = await claimSubmission(owner, id);
      return { id, token: claimed.token, expiresAt: claimed.expiresAt };
    },
    /** Release a claim after a failed send so the person can retry immediately. */
    async release(owner: string, id: string, token: string) {
      return releaseSubmission(owner, id, token);
    },
    async respond(
      owner: string,
      id: string,
      response: string,
      rawAnswers?: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      let answer = z
        .string()
        .trim()
        .max(6000)
        .parse(response ?? "");
      if (signal?.aborted) throw submissionAborted();
      const claimed = await claimSubmission(owner, id);
      const { token, parsed } = claimed;
      try {
        if (signal?.aborted) throw submissionAborted();
        await authorise(parsed);
        if (signal?.aborted) throw submissionAborted();
        // CB-147：表单问题必须提交结构化答案；逐字段校验后渲染为人读文本恢复原 run，
        // 键值对本体一并存进 payload（metadata——表单禁凭据字段，见 shared/user-form.ts）。
        let structuredAnswers: Record<
          string,
          string | string[] | boolean
        > | null = null;
        if (parsed.fields) {
          const normalized: Record<string, string | string[] | boolean> = {};
          for (const field of parsed.fields) {
            const verdict = validateFieldAnswer(field, rawAnswers?.[field.id]);
            if (!verdict.ok) throw new ApprovalRefusedError(verdict.error);
            normalized[field.id] = verdict.value;
          }
          structuredAnswers = normalized;
          answer = renderFormAnswersText(parsed.fields, normalized);
        }
        if (!answer) {
          throw new ApprovalRefusedError("Answer the question before sending.");
        }
        if (signal?.aborted) throw submissionAborted();
        return await database.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(workItems)
            .where(owned(owner, id))
            .for("update")
            .limit(1);
          if (!row) throw new ApprovalNotFoundError();
          if (row.finishedAt) throw alreadyAnswered();
          const current = answerSubmissionSchema.safeParse(
            payloadRecord(row.payload).answerSubmission,
          );
          if (!current.success || current.data.token !== token)
            throw answerInProgress();
          const inserted = await tx
            .insert(workItems)
            .values({
              kind: "person.response",
              key: id,
              payload: {
                ownerUserId: owner,
                question: parsed,
                response: answer,
                ...(structuredAnswers ? { answers: structuredAnswers } : {}),
              },
            })
            .onConflictDoNothing()
            .returning({ key: workItems.key });
          if (inserted.length === 0) throw alreadyAnswered();
          const updated = await tx
            .update(workItems)
            .set({
              payload: sql`${workItems.payload} - 'answerSubmission'`,
              finishedAt: sql`now()`,
              updatedAt: sql`now()`,
            })
            .where(and(owned(owner, id), isNull(workItems.finishedAt)))
            .returning({ key: workItems.key });
          if (updated.length === 0) throw alreadyAnswered();
          await tx.execute(
            sql`select pg_notify('chisabot_work_offered', 'person.response')`,
          );
          return { id, queued: true, threadId: parsed.threadId };
        });
      } catch (error) {
        await releaseSubmission(owner, id, token).catch(() => undefined);
        throw error;
      }
    },
    /**
     * Close a question that will not be answered.
     *
     * A question's conversation can go away — the channel was deleted, the Bot was removed or access
     * was revoked — and then `respond` refuses at the authorisation step, before it clears the row.
     * The count in the rail would sit there for ever with nothing on screen that could move it. This
     * is the person saying so: finish the row without writing an answer, so nothing is resumed. An
     * already answered question is a no-op rather than a second resume.
     */
    async dismiss(owner: string, id: string, token?: string) {
      const at = nowMs();
      return database.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(workItems)
          .where(owned(owner, id))
          .for("update")
          .limit(1);
        if (!row) throw new ApprovalNotFoundError();
        if (row.finishedAt) return { id, dismissed: false };
        const active = activeSubmission(row.payload, at);
        if (active && active.token !== token) throw answerInProgress();
        const [closed] = await tx
          .update(workItems)
          .set({
            payload: sql`${workItems.payload} - 'answerSubmission'`,
            finishedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(and(owned(owner, id), isNull(workItems.finishedAt)))
          .returning({ key: workItems.key });
        if (closed) return { id: closed.key, dismissed: true };
        return { id, dismissed: false };
      });
    },
  };
}
