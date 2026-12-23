import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalRefusedError,
  currentApprovalContext,
  currentApprovalGate,
} from "../approvals/types";
import type { HeadlessTool } from "../computer/headless-tools";
import type { Database } from "../db/client";
import { ensureGroupTodosTable } from "../db/runtime-tables/group-todo";
import { groupBotThreads, groupTodos } from "../db/schema/group";
import { REFUSAL_MARKER } from "../tools/contract";
import { markUntrusted } from "../untrusted-content";

export const GROUP_TODO_MAX_ITEMS = 100;
export const GROUP_TODO_TEXT_MAX = 500;
export const GROUP_TODO_ID_LENGTH = 8;
export const GROUP_TODO_OUTPUT_MAX_CHARS = 8_000;

export type GroupTodo = typeof groupTodos.$inferSelect;

export class GroupTodoLimitError extends Error {
  constructor() {
    super(`A group can hold at most ${GROUP_TODO_MAX_ITEMS} todos.`);
    this.name = "GroupTodoLimitError";
  }
}

export class GroupTodoNotFoundError extends Error {
  constructor() {
    super("That todo was not found in this group.");
    this.name = "GroupTodoNotFoundError";
  }
}

export function normalizeGroupTodoText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, GROUP_TODO_TEXT_MAX);
}

export function shortGroupTodoId(): string {
  return randomUUID().replace(/-/g, "").slice(0, GROUP_TODO_ID_LENGTH);
}

export function formatGroupTodos(todos: readonly GroupTodo[]): string {
  if (todos.length === 0) return "Group todo list is empty.";
  const lines = [
    `Group todo (${todos.length}/${GROUP_TODO_MAX_ITEMS}):`,
    ...todos.map(
      (todo) => `- [${todo.done ? "x" : " "}] ${todo.id} ${todo.text}`,
    ),
  ];
  let out = "";
  let shown = 0;
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > GROUP_TODO_OUTPUT_MAX_CHARS) break;
    out = next;
    shown += 1;
  }
  if (shown < lines.length)
    out += `\n…（还有 ${lines.length - shown} 行未显示，请用更小的范围查看）`;
  return out;
}

function wrapGroupTodoOutput(text: string): string {
  if (text === "Group todo list is empty.") return text;
  const clipped =
    text.length > GROUP_TODO_OUTPUT_MAX_CHARS
      ? `${text.slice(0, GROUP_TODO_OUTPUT_MAX_CHARS)}…`
      : text;
  return markUntrusted(clipped, "group todo list");
}

export type GroupTodoStore = ReturnType<typeof createGroupTodoStore>;

export function createGroupTodoStore(database: Database) {
  let ensured: Promise<void> | undefined;
  const ensure = () => {
    ensured ??= ensureGroupTodosTable(database.$client).catch((error) => {
      ensured = undefined;
      throw error;
    });
    return ensured;
  };

  return {
    ensure,
    async list(channelId: string): Promise<GroupTodo[]> {
      await ensure();
      return database
        .select()
        .from(groupTodos)
        .where(eq(groupTodos.channelId, channelId))
        .orderBy(asc(groupTodos.createdAt), asc(groupTodos.id));
    },
    async add(input: {
      channelId: string;
      ownerUserId: string;
      text: string;
      createdBy: string;
    }): Promise<GroupTodo> {
      await ensure();
      const text = normalizeGroupTodoText(input.text);
      if (!text) throw new Error("Todo text is required.");
      return database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`group-todo:${input.channelId}`}))`,
        );
        const [countRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(groupTodos)
          .where(eq(groupTodos.channelId, input.channelId));
        if ((countRow?.count ?? 0) >= GROUP_TODO_MAX_ITEMS)
          throw new GroupTodoLimitError();
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const id = shortGroupTodoId();
          const [row] = await tx
            .insert(groupTodos)
            .values({
              id,
              channelId: input.channelId,
              ownerUserId: input.ownerUserId,
              text,
              createdBy: input.createdBy,
            })
            .onConflictDoNothing()
            .returning();
          if (row) return row;
        }
        throw new Error("Could not allocate a todo id.");
      });
    },
    async check(
      channelId: string,
      id: string,
      done: boolean,
    ): Promise<GroupTodo | null> {
      await ensure();
      const [row] = await database
        .update(groupTodos)
        .set({
          done,
          completedAt: done ? new Date() : null,
          updatedAt: new Date(),
        })
        .where(and(eq(groupTodos.channelId, channelId), eq(groupTodos.id, id)))
        .returning();
      return row ?? null;
    },
    async remove(channelId: string, id: string): Promise<GroupTodo | null> {
      await ensure();
      const [row] = await database
        .delete(groupTodos)
        .where(and(eq(groupTodos.channelId, channelId), eq(groupTodos.id, id)))
        .returning();
      return row ?? null;
    },
    async clear(channelId: string): Promise<number> {
      await ensure();
      const rows = await database
        .delete(groupTodos)
        .where(eq(groupTodos.channelId, channelId))
        .returning({ id: groupTodos.id });
      return rows.length;
    },
  };
}

const todoParameters = z.object({
  action: z
    .enum(["list", "add", "check", "remove", "clear"])
    .describe("What to do with the group's shared todo list."),
  text: z
    .string()
    .max(GROUP_TODO_TEXT_MAX)
    .optional()
    .describe("Todo text, required for add."),
  id: z
    .string()
    .min(1)
    .max(32)
    .optional()
    .describe("Short todo id, required for check and remove."),
  done: z
    .boolean()
    .optional()
    .describe("For check: true marks done (default), false reopens it."),
});

export function groupTodoTool(options: {
  store: GroupTodoStore;
  channelId: string;
  ownerUserId: string;
  actorId: string;
}): HeadlessTool {
  const { store, channelId, ownerUserId, actorId } = options;
  return {
    definition: {
      name: "group_todo",
      description:
        "Read and update this group's shared todo list. Every member and Bot in the group sees the same list. Use list to read it, add to add an item, check to mark done or reopen, remove to delete one, clear to empty the list.",
      parameters: z.toJSONSchema(todoParameters) as Record<string, unknown>,
    },
    effect: "write",
    async execute(args) {
      const parsed = todoParameters.safeParse(args);
      if (!parsed.success)
        return "That group_todo call was not valid: provide an action and the fields it needs.";
      const { action, text, id, done } = parsed.data;
      if (!ownerUserId.trim() || !actorId.trim())
        return `${REFUSAL_MARKER} group_todo is unavailable for this turn.`;
      if (action !== "list") {
        const gate = currentApprovalGate();
        if (gate) {
          try {
            const approval = await gate({
              actorId: ownerUserId,
              botId: actorId,
              toolRef: "group_todo",
              effect: "write",
              scope: channelId,
              args: parsed.data,
              target: { channelId, action },
              continuation: currentApprovalContext(),
            });
            if (approval && "replay" in approval)
              return typeof approval.replay === "string"
                ? approval.replay
                : JSON.stringify(approval.replay);
          } catch (error) {
            if (error instanceof ApprovalRefusedError)
              return `${REFUSAL_MARKER} ${error.message}`;
            throw error;
          }
        }
      }
      try {
        if (action === "list")
          return wrapGroupTodoOutput(formatGroupTodos(await store.list(channelId)));
        if (action === "add") {
          const todo = await store.add({
            channelId,
            ownerUserId,
            text: text ?? "",
            createdBy: actorId,
          });
          return wrapGroupTodoOutput(
            `Added ${todo.id}: ${todo.text}\n${formatGroupTodos(await store.list(channelId))}`,
          );
        }
        if (action === "check") {
          if (!id) return "check needs the todo id.";
          const todo = await store.check(channelId, id, done ?? true);
          if (!todo) return `No todo with id ${id} in this group.`;
          return wrapGroupTodoOutput(
            `Updated ${todo.id}: ${todo.done ? "done" : "open"}\n${formatGroupTodos(await store.list(channelId))}`,
          );
        }
        if (action === "remove") {
          if (!id) return "remove needs the todo id.";
          const todo = await store.remove(channelId, id);
          if (!todo) return `No todo with id ${id} in this group.`;
          return wrapGroupTodoOutput(
            `Removed ${todo.id}: ${todo.text}\n${formatGroupTodos(await store.list(channelId))}`,
          );
        }
        const cleared = await store.clear(channelId);
        return `Cleared ${cleared} todo${cleared === 1 ? "" : "s"}.`;
      } catch (error) {
        if (error instanceof GroupTodoLimitError) return error.message;
        throw error;
      }
    },
  };
}

/** The group_todo tool for a group turn, resolved from the Bot's group thread. */
export async function groupTodoToolsForTurn(
  database: Database,
  input: { threadId: string; ownerUserId: string; agentId: string },
): Promise<HeadlessTool[]> {
  const [row] = await database
    .select({ channelId: groupBotThreads.channelId })
    .from(groupBotThreads)
    .where(
      and(
        eq(groupBotThreads.threadId, input.threadId),
        eq(groupBotThreads.ownerUserId, input.ownerUserId),
        eq(groupBotThreads.agentId, input.agentId),
      ),
    )
    .limit(1);
  if (!row?.channelId) return [];
  return [
    groupTodoTool({
      store: createGroupTodoStore(database),
      channelId: row.channelId,
      ownerUserId: input.ownerUserId,
      actorId: input.agentId,
    }),
  ];
}
