import {
  type AbstractAgent,
  type BaseEvent,
  Middleware,
  type RunAgentInput,
} from "@ag-ui/client";
import { defer, from, type Observable, switchMap } from "rxjs";
import { answerFirstGuidance } from "../agents/answer-first";
import { markRequest } from "../agents/run-timing";
import type { MemoryNotes } from "../memory-notes/service";

export type LoadPersonalMemoryOptions = {
  isGroupChat?: boolean;
  threadId?: string;
};

/**
 * 长期记忆的两段式上下文：
 * - `stable`：稳定前缀（与问题无关，可缓存），放 system 消息；
 * - `recall`：本轮按问题动态召回的片段，放用户消息前，避免每轮改写 system prompt 破坏前缀缓存。
 */
export type PersonalMemoryParts = {
  stable: string;
  recall?: string;
};

/** `question`：这一轮用户最后说的那句话（纯文字）；`options` 传递群聊等隔离上下文。 */
export type LoadPersonalMemory = (
  botId: string,
  question?: string,
  options?: LoadPersonalMemoryOptions,
) => Promise<string | PersonalMemoryParts>;

export type PersonalMemoryMiddlewareOptions = {
  isGroupChat?:
    | boolean
    | ((input: RunAgentInput) => boolean | Promise<boolean>);
};

/** 从 forwardedProps 识别群聊标记；回合装配早于 RunAgentInput 成型时用这份判定。 */
export function isGroupChatProps(props: unknown): boolean {
  if (!props || typeof props !== "object" || Array.isArray(props)) return false;
  const record = props as Record<string, unknown>;
  if (record.isGroupChat === true || record.groupChat === true) return true;
  if (record.chatType === "group" || record.channelKind === "group") {
    return true;
  }
  return (
    record.chisabotGroup !== undefined &&
    record.chisabotGroup !== null &&
    record.chisabotGroup !== false
  );
}

/** 从 AG-UI 运行入参识别是否处于群聊上下文，防止私人/机器人专属记忆渗入群聊。 */
export function isGroupChatInput(input: RunAgentInput): boolean {
  if (isGroupChatProps(input.forwardedProps)) return true;
  return input.context.some(
    (entry) =>
      entry.description === "ChisaBot group chat" &&
      entry.value !== "" &&
      entry.value !== "false",
  );
}

/** 构造统一接入四级隔离（owner / botId / isGroupChat / question）的记忆加载器。 */
export function createPersonalMemoryLoader(
  memoryNotes: Pick<MemoryNotes, "context"> &
    Partial<Pick<MemoryNotes, "contextParts">>,
  ownerUserId: string,
  defaults: {
    isGroupChat?: boolean;
    deletedBotIds?: ReadonlySet<string>;
  } = {},
): LoadPersonalMemory {
  return async (botId, question, options) => {
    const args = {
      ...(question !== undefined ? { question } : {}),
      isGroupChat: options?.isGroupChat ?? defaults.isGroupChat ?? false,
      ...(defaults.deletedBotIds
        ? { deletedBotIds: defaults.deletedBotIds }
        : {}),
    };
    if (memoryNotes.contextParts) {
      const parts = await memoryNotes.contextParts(ownerUserId, botId, args);
      return {
        stable: parts.stable,
        ...(parts.recall ? { recall: parts.recall } : {}),
      };
    }
    return memoryNotes.context(ownerUserId, botId, args);
  };
}

export const MEMORY_RECALL_MESSAGE_ID = "chisabot:memory-recall";

/** 这一轮用户最后说的话里的文字部分。 */
export function lastUserText(input: RunAgentInput): string {
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (message?.role !== "user") continue;
    if (message.id === MEMORY_RECALL_MESSAGE_ID) continue;
    const content = message.content as unknown;
    if (typeof content === "string") return content;
    if (Array.isArray(content))
      return content
        .map((part) =>
          part && typeof part === "object" && "text" in part
            ? String((part as { text: unknown }).text ?? "")
            : "",
        )
        .join(" ");
    return "";
  }
  return "";
}

function recallMessageContent(recall: string): string {
  const trimmed = recall.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("<memory_recall>")
    ? trimmed
    : `<memory_recall>\n${trimmed}\n</memory_recall>`;
}
export class PersonalMemoryMiddleware extends Middleware {
  constructor(
    private readonly botId: string,
    private readonly load: LoadPersonalMemory,
    private readonly options?: PersonalMemoryMiddlewareOptions,
  ) {
    super();
  }
  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    const baseMessages = input.messages.filter(
      (message) =>
        message.id !== "chisabot:personal-memory" &&
        message.id !== "chisabot:answer-first" &&
        message.id !== MEMORY_RECALL_MESSAGE_ID,
    );
    const answerFirst = answerFirstGuidance(baseMessages);
    return defer(() => {
      markRequest("memory-start");
      const resolveGroup = async () => {
        if (typeof this.options?.isGroupChat === "function") {
          return Boolean(await this.options.isGroupChat(input));
        }
        return this.options?.isGroupChat ?? isGroupChatInput(input);
      };
      return from(
        resolveGroup()
          .then((isGroupChat) =>
            this.load(this.botId, lastUserText(input), {
              isGroupChat,
              threadId: input.threadId,
            }),
          )
          .finally(() => markRequest("memory-end")),
      );
    }).pipe(
      switchMap((loaded) => {
        const parts =
          typeof loaded === "string" ? { stable: loaded } : loaded;
        const stable = parts.stable?.trim() ?? "";
        const recall = recallMessageContent(parts.recall ?? "");
        const recallMessage = recall
          ? {
              id: MEMORY_RECALL_MESSAGE_ID,
              role: "user" as const,
              content: recall,
            }
          : null;
        let messages = baseMessages;
        if (recallMessage) {
          let lastUserIndex = -1;
          for (let index = baseMessages.length - 1; index >= 0; index -= 1) {
            if (baseMessages[index]?.role === "user") {
              lastUserIndex = index;
              break;
            }
          }
          messages =
            lastUserIndex >= 0
              ? [
                  ...baseMessages.slice(0, lastUserIndex),
                  recallMessage,
                  ...baseMessages.slice(lastUserIndex),
                ]
              : [...baseMessages, recallMessage];
        }
        return this.runNext(
          {
            ...input,
            messages: [
              ...(stable
                ? [
                    {
                      id: "chisabot:personal-memory",
                      role: "system" as const,
                      content: stable,
                    },
                  ]
                : []),
              ...(answerFirst
                ? [
                    {
                      id: "chisabot:answer-first",
                      role: "system" as const,
                      content: answerFirst,
                    },
                  ]
                : []),
              ...messages,
            ],
            context: input.context,
          },
          next,
        );
      }),
    );
  }
}
