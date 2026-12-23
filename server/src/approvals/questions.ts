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
export type ApprovalQuestions = ReturnType<typeof createApprovalQuestions>;
export function createApprovalQuestions(
  database: Database,
  authorise: (question: PersonQuestion) => Promise<void>,
) {
  const owned = (owner: string, key?: string) =>
    and(
      eq(workItems.kind, "person.question"),
      sql`${workItems.payload}->>'actorId' = ${owner}`,
      ...(key ? [eq(workItems.key, key)] : []),
    );
  return {
    async list(owner: string) {
      const rows = await database
        .select()
        .from(workItems)
        .where(and(owned(owner), isNull(workItems.finishedAt)))
        .orderBy(desc(workItems.createdAt), desc(workItems.key));
      return rows
        .map((row) => {
          const value = questionSchema.safeParse(row.payload);
          return value.success
            ? {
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
              }
            : null;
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
          payload: sql`jsonb_set(${workItems.payload}, '{answeredInPlaceRunId}', to_jsonb(${runId}::text), true)`,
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
        .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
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
          payload: sql`${workItems.payload} - 'answeredInPlaceRunId'`,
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
    async respond(
      owner: string,
      id: string,
      response: string,
      rawAnswers?: Record<string, unknown>,
    ) {
      let answer = z
        .string()
        .trim()
        .max(6000)
        .parse(response ?? "");
      const [current] = await database
        .select()
        .from(workItems)
        .where(owned(owner, id))
        .limit(1);
      if (!current) throw new ApprovalNotFoundError();
      const parsed = questionSchema.safeParse(current.payload);
      if (!parsed.success)
        throw new ApprovalRefusedError(
          "This question has no completed conversation to continue.",
        );
      await authorise(parsed.data);
      // CB-147：超时显式终态——过期问题拒绝回答（作废/恢复都不会发生）。
      if (
        parsed.data.expiresAt &&
        Date.parse(parsed.data.expiresAt) <= Date.now()
      ) {
        throw new ApprovalRefusedError("This question has expired.");
      }
      // CB-147：表单问题必须提交结构化答案；逐字段校验后渲染为人读文本恢复原 run，
      // 键值对本体一并存进 payload（metadata——表单禁凭据字段，见 shared/user-form.ts）。
      let structuredAnswers: Record<
        string,
        string | string[] | boolean
      > | null = null;
      if (parsed.data.fields) {
        const normalized: Record<string, string | string[] | boolean> = {};
        for (const field of parsed.data.fields) {
          const verdict = validateFieldAnswer(field, rawAnswers?.[field.id]);
          if (!verdict.ok) throw new ApprovalRefusedError(verdict.error);
          normalized[field.id] = verdict.value;
        }
        structuredAnswers = normalized;
        answer = renderFormAnswersText(parsed.data.fields, normalized);
      }
      if (!answer) {
        throw new ApprovalRefusedError("Answer the question before sending.");
      }
      return database.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(workItems)
          .where(owned(owner, id))
          .for("update")
          .limit(1);
        if (!row) throw new ApprovalNotFoundError();
        if (row.finishedAt)
          throw new ApprovalRefusedError("You already answered this question.");
        await tx
          .insert(workItems)
          .values({
            kind: "person.response",
            key: id,
            payload: {
              ownerUserId: owner,
              question: parsed.data,
              response: answer,
              ...(structuredAnswers ? { answers: structuredAnswers } : {}),
            },
          })
          .onConflictDoNothing();
        await tx
          .update(workItems)
          .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
          .where(owned(owner, id));
        await tx.execute(
          sql`select pg_notify('chisabot_work_offered', 'person.response')`,
        );
        return { id, queued: true, threadId: parsed.data.threadId };
      });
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
    async dismiss(owner: string, id: string) {
      const [closed] = await database
        .update(workItems)
        .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(owned(owner, id), isNull(workItems.finishedAt)))
        .returning({ key: workItems.key });
      if (closed) return { id: closed.key, dismissed: true };
      const [known] = await database
        .select({ key: workItems.key })
        .from(workItems)
        .where(owned(owner, id))
        .limit(1);
      if (!known) throw new ApprovalNotFoundError();
      return { id, dismissed: false };
    },
  };
}
