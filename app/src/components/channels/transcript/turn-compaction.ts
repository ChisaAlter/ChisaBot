import type { ReplyTarget } from "@/components/chat/bot-bubbles";
import { supersededPageCalls } from "@/lib/chat/page-cards";
import type { LiveReasoningSegment } from "@/lib/chat/session-client";
import {
  isBlankNote,
  isWorkCall,
  type WorkCall,
  type WorkNote,
  workCallFailed,
  workCallInterrupted,
} from "@/lib/chat/work-steps";
import {
  type CardChecks,
  getCardCheck,
  isLineOnlyRender,
  pickToolRenderer,
  registeredCardChecks,
} from "@/lib/conversations/tool-renderers";
import { t } from "@/lib/i18n";
import { extractRichContent } from "@/lib/rich-previews/extract";
import { canonicalChatFilePath } from "@/lib/rich-previews/files";
import { CHAT_FILE_URL_PREFIX } from "../../../../../shared/chat-files";
import { splitChatOrigin } from "../../../../../shared/chat-origin";
import { isStoppedEmptyReplyId } from "../../../../../shared/stopped-reply";
import {
  type BrowserGroup,
  browserStepDetails,
  type TranscriptItem,
} from "../browser-activity";
import type { MemoryPillItem } from "./memory-pills";
import { isHostAccessRefusal } from "./transcript-activity";
import { serverRowKind } from "./transcript-rows";
import { isPersonSentMessage, turnOf } from "./transcript-turns";

/**
 * 一轮收成「开场一句 → 结果」（频道聊天版，规则与 lib/conversations/turn-compaction.ts 相同，2026-10-13 第四轮）。
 *
 *  - 每轮第一段助手文字 = 开场一句（气泡，没有复制）；
 *  - 结果 = 最后一段文字，且它后面没有再调工具 / 开网页；这一轮还在跑或被用户停掉时没有结果；
 *  - 中间的过程话：没结果时一行淡色小字；有了结果就收起；
 *  - 开网页的小条每轮只留最后一组；
 *  - 被停掉的一轮：最后一个看得见的行后面挂「已停止」。
 *  - 有干活卡的一轮（§90）：过程话收进卡片（点开在步骤之间按顺序列出），不再在卡片下面散成一段淡色字——
 *    后面又调了工具的那段马上收；这一轮结束了（有结果 / 出错 / 停止 / 中断）剩下的过程话也收。
 *    还在跑、后面还没调工具的最后一段照旧露在外面（它可能就是正在写的结果）。
 */
export type TurnProcessEntry = WorkEntry & {
  /** 当前回合是否正等待用户人工审批/确认（静态琥珀点，不旋转不计时）。 */
  awaitingApproval?: boolean;
};

/** 右栏使用同一次分轮和结果配对，也包含只在对话里显示为独立卡片的调用。 */
export type ActivityTurn = {
  key: string;
  title: string;
  calls: (WorkCall & { id: string; createdAt?: string })[];
  live: boolean;
  stopped: boolean;
  answered: boolean;
};

/** 一轮的干活卡（§75.1 / §90 / §93）。 */
export type WorkEntry = {
  calls: WorkCall[];
  key: string;
  live: boolean;
  notes: WorkNote[];
  /** 同 Turn 聚合后的真实推理思考正文（所有 step 合并渲染）。 */
  reasoning?: string;
  /** 同 Turn 推理消息片段（用于 WorkRow 叶子订阅实时推理流）。 */
  reasoningSegments?: readonly LiveReasoningSegment[];
  /** §123 / §168：有可见正文回答且已结束的回合顶部不再常驻「已思考」，转入 `turnWork` 页脚按钮按需展开；无回答/报错回合仍留在原位提示。 */
  quiet: boolean;
  /** 这一轮有看得见的回答（结果正文或卡片）。没有时挂「这一轮没有回答」。 */
  answered: boolean;
  /** 这一轮被用户停掉了。 */
  stopped: boolean;
};

/** 记忆写入（Memory Pill）：挂在回复气泡下面，不算干活，不把一段回答切成「过程话 + 结果」。 */
export const MEMORY_WRITES = new Set([
  "memory_save",
  "memory_update",
  "memory_log",
]);
export type CardItem = Extract<TranscriptItem, { kind: "tool" | "activity" }>;

/** `live`：这个调用所在的那一轮还在跑（compactTurns 按轮给）。 */
export type DrawsCard = (item: CardItem, live: boolean) => boolean;
export const drawsRenderUi: DrawsCard = (item) =>
  item.kind === "tool" && item.toolCall.function.name === "render_ui";

/**
 * 一个工具调用画没画用户看得见的卡片（回复显示①复审）：和 `TranscriptToolCall` 画什么同一套判断——
 * 有渲染器就画渲染器（只画一行过程 / 什么都不画的、注册时标了 `lineOnlyRender` 的不算卡片；工具有了结果以后，
 * 渲染器登记过判断的（`registerCardCheck`：图片 / 文件工具没拿到文件、定时任务被拒、render_ui 画不出东西时返回 null）
 * 问它自己，和它决定画不画用同一个函数），
 * 没有就是 `ServerToolLine`（只有宿主被拒是看得见的提示）；另外有确认卡 / 审批卡挂着（`asked`）的也算。
 */
export function toolDrawsCard(
  tool: CardItem,
  {
    renderers,
    activities = [],
    agentId,
    asked,
    checks = registeredCardChecks,
    live = true,
  }: {
    renderers: Parameters<typeof pickToolRenderer>[0];
    /** 活动消息的渲染器（`renderActivityMessage` 只有找到渲染器才画）。 */
    activities?: readonly { activityType: string }[];
    agentId?: string;
    asked: ReadonlySet<string>;
    /** 渲染器登记的「画没画出卡片」判断（按工具名）；默认用渲染器模块登记的那一份。 */
    checks?: CardChecks;
    /** 这个调用所在的那一轮还在跑（默认 true）。结束了、结果一直没来时，骨架换成「没有完成」，不算卡片。 */
    live?: boolean;
  },
): boolean {
  if (tool.kind === "activity")
    return activities.some(
      (renderer) =>
        renderer.activityType === tool.message.activityType ||
        renderer.activityType === "*",
    );
  if (asked.has(tool.toolCall.id)) return true;
  const name = tool.toolCall.function.name;
  const renderer = pickToolRenderer(renderers, name, agentId);
  if (renderer) {
    if (isLineOnlyRender(renderer.render)) return false;
    // 失败时会返回 null 的渲染器由它自己的判断说了算。还没有结果：这一轮还在跑时画骨架，算卡片；
    // 这一轮结束了（没按停止，工具也一直没回）骨架换成「没有完成」（TranscriptToolCall），不算卡片（复审 #404 第四轮）。
    const check =
      renderer.name === name || renderer.match?.(name)
        ? getCardCheck(checks, name)
        : undefined;
    if (!check) return true;
    if (tool.result === undefined) return live;
    return check({
      args: tool.toolCall.function.arguments,
      result: tool.result,
    });
  }
  return isHostAccessRefusal(tool.toolCall.function.name, tool.result);
}

export function compactTurns(
  items: readonly TranscriptItem[],
  busy: boolean,
  stopped: ReadonlySet<string>,
  fallbacks?: ReadonlyMap<string, string>,
  /**
   * 这个工具调用在对话里画了看得见的卡片（或正在等确认）：以它收尾的一轮算有回答。ChatTranscript 传
   * `useToolCardCheck` 的结果（和真正画卡片用同一份渲染器 / 确认 / 宿主提示）；不传时只认 render_ui。
   */
  drawsCard: DrawsCard = drawsRenderUi,
  /** 当前会话存在挂起的确认 / 人工接管卡片时，绝不将最新一轮判为无回答。 */
  awaitingPerson = false,
  /** 被打断或转入后台交接的轮次（开启那一轮的用户消息 id），绝不误挂「这一轮没有回答」。 */
  handedOffTurns?: ReadonlySet<string>,
): {
  tone: Map<string, "lead" | "step" | "final">;
  hidden: Set<string>;
  /** 每回合最新一组浏览器动作画一张实时卡；其余浏览器组只聚合进唯一过程槽。 */
  browserCards: Set<string>;
  /** 被停掉的轮次：最后一个看得见的行（后面挂「已停止」）。 */
  stoppedAfter: Set<string>;
  /** 换了备用模型的轮次：最后一个看得见的行 → 说明（§61）。 */
  fallbackAfter: Map<string, string>;
  /**
   * 干活卡（§75.1）：这一轮第一个干活的工具那一行 → 这一轮的全部调用、是否还在跑；key = 这一轮开头那条消息（记用时用）。
   * 还在跑时画实时卡；这一轮一结束，那一行整行收起（§123：胶囊只在思考和干活时出现）。
   */
  work: Map<string, WorkEntry>;
  activityTurns: ActivityTurn[];
  /** 确定性回复引用（无彩条 `╭─` 胶囊）：服务端透传 `replyToMessageId`/`replyToExcerpt` 优先，其次多条插话推断。 */
  replyTo: Map<string, ReplyTarget & { label?: string }>;
  /** 记忆写入微胶囊提示（Memory Pill）：本轮调用了 memory_save / memory_update / memory_log 时挂在回复气泡下方。 */
  memories: Map<string, MemoryPillItem[]>;
  /**
   * 结束了、却一个看得见的回答都没有的轮次（工具失败后没有字、只回了「---」，或在第一个字前停止且没有任何过程行）：
   * 最后一个看得见的行 → 后面挂「这一轮没有回答」/ 停止说明；`last` = 这是最后一轮（只有它带重试）。
   */
  noAnswerAfter: Map<
    string,
    { last: boolean; stopped?: boolean; explained?: boolean }
  >;
  /** 正在跑的那一轮里的工具调用 id：其余的调用所在的那一轮都已经结束（TranscriptToolCall 据此把卡住的骨架换成「没有完成」）。 */
  liveTools: Set<string>;
  /** 正在跑的那一轮的 key（开启它的那条消息 id，同干活卡的 `key`）；不在跑为 null。胶囊的秒数按它记开始时间。 */
  liveKey: string | null;
  /** 1A 单回合唯一操作栏：仅每回合最后一段可见助手正文归属此集合。 */
  endsResponse: Set<string>;
  /** CB-160：每回合末段可见助手正文（无论流式或已完成），从首帧起占稳 26px 元信息条防流式结束跳动。 */
  footerAnchors: Set<string>;
  /** 每回合终段操作栏复制时使用的完整正文（合并该回合可见回答段）。 */
  turnCopyText: Map<string, string>;
  turnImageUrls: Map<string, ReadonlySet<string>>;
  /** 内嵌于每回合首条可见助手气泡顶部的思考/工具过程（气泡外零悬空思考条）。 */
  turnProcess: Map<string, TurnProcessEntry>;
  /** 有可见正文的停止轮：内嵌于末条可见助手气泡底部的「◼ 已停止」。 */
  stoppedInBubble: Set<string>;
  /** 有可见正文的备用模型轮：内嵌于末条可见助手气泡底部的备用说明。 */
  fallbackInBubble: Map<string, string>;
  /** 无可见正文的历史回合过程：紧跟本轮末条可见行，用统一 AI 气泡内嵌呈现。 */
  orphanWorkAfter: Map<string, WorkEntry>;
  /** 正在运行中且尚无可见正文的尾轮过程，交由尾部统一 AI 气泡原地承载。 */
  livePendingWork: WorkEntry | undefined;
  /** 正在运行中的当前尾轮过程（无论是否已有正文），用于状态同步与滚动 settleKey。 */
  liveActiveWork: WorkEntry | undefined;
  /** 已结束且无可见正文的尾轮过程（如报错或等待人工确认），供尾部 AI 气泡内嵌回看。 */
  tailPendingWork: WorkEntry | undefined;
  /** 最后一轮是否已产生可见助手正文。 */
  hasTailAssistantText: boolean;
} {
  const tone = new Map<string, "lead" | "step" | "final">();
  const hidden = new Set<string>();
  const browserCards = new Set<string>();
  const stoppedAfter = new Set<string>();
  const fallbackAfter = new Map<string, string>();
  const work = new Map<string, WorkEntry>();
  const activityTurns: ActivityTurn[] = [];
  const replyTo = new Map<string, ReplyTarget & { label?: string }>();
  const memories = new Map<string, MemoryPillItem[]>();
  const noAnswerAfter = new Map<
    string,
    { last: boolean; stopped?: boolean; explained?: boolean }
  >();
  const liveTools = new Set<string>();
  const endsResponse = new Set<string>();
  const footerAnchors = new Set<string>();
  const turnCopyText = new Map<string, string>();
  const turnImageUrls = new Map<string, ReadonlySet<string>>();
  const turnProcess = new Map<string, TurnProcessEntry>();
  const stoppedInBubble = new Set<string>();
  const fallbackInBubble = new Map<string, string>();
  const orphanWorkAfter = new Map<string, WorkEntry>();
  let livePendingWork: WorkEntry | undefined;
  let liveActiveWork: WorkEntry | undefined;
  let tailPendingWork: WorkEntry | undefined;
  let hasTailAssistantText = false;
  let liveKey: string | null = null;
  const formatQuoteText = (raw: string): string => {
    const clean = (splitChatOrigin(raw)?.text ?? raw)
      .replace(/\s+/g, " ")
      .trim();
    return clean.length > 64 ? `${clean.slice(0, 63)}…` : clean;
  };
  const userExcerptById = new Map<string, string>();
  for (const item of items) {
    if (
      item.kind === "text" &&
      item.role === "user" &&
      isPersonSentMessage(item.role, item.text)
    ) {
      const formatted = formatQuoteText(item.text);
      if (formatted) userExcerptById.set(item.id, formatted);
    }
  }
  // 一轮的开头：人发的消息，或服务器放进来、接着跑一轮的那几种（定时任务 / 任务结果 / 后来确认，CB-046）。
  const sent = (item: TranscriptItem) =>
    item.kind === "attachments" ||
    (item.kind === "text" &&
      (isPersonSentMessage(item.role, item.text) ||
        (item.role === "user" && serverRowKind(item.text) !== null)));
  let current: { users: TranscriptItem[]; rest: TranscriptItem[] } = {
    users: [],
    rest: [],
  };
  const turns: { users: TranscriptItem[]; rest: TranscriptItem[] }[] = [
    current,
  ];
  for (const item of items) {
    if (sent(item)) {
      // A stopped turn can have no assistant rows. Its attachment and caption
      // still belong together, but the next message starts a separate turn.
      const previous = current.users.at(-1);
      if (
        current.rest.length === 0 &&
        previous &&
        (!stopped.has(turnOf(previous)) || turnOf(previous) === turnOf(item))
      ) {
        current.users.push(item);
      } else {
        current = { users: [item], rest: [] };
        turns.push(current);
      }
    } else current.rest.push(item);
  }
  const isPersonText = (
    u: TranscriptItem,
  ): u is Extract<TranscriptItem, { kind: "text" }> =>
    u.kind === "text" &&
    isPersonSentMessage(u.role, u.text) &&
    u.text.trim().length > 0;
  const personTextsOf = (list: readonly TranscriptItem[]) =>
    list.filter(isPersonText);
  turns.forEach((turn, index) => {
    const live = busy && index === turns.length - 1;
    const isStopped =
      !live && turn.users.some((user) => stopped.has(turnOf(user)));
    // 真的在干活的一步（同干活卡 isWorkCall，再去掉记忆写入）：回答和过程话以最后一个这样的步骤为界。
    const doesWork = (item: TranscriptItem) =>
      item.kind === "browser" ||
      (item.kind === "tool" &&
        isWorkCall(item.toolCall.function.name) &&
        !MEMORY_WRITES.has(item.toolCall.function.name));
    const texts: Extract<TranscriptItem, { kind: "text" }>[] = [];
    const restIndex = new Map<TranscriptItem, number>();
    const pageCalls: Parameters<typeof supersededPageCalls>[0][number][] = [];
    let lastWorkAt = -1;
    for (let at = 0; at < turn.rest.length; at += 1) {
      const item = turn.rest[at];
      if (!item) continue;
      restIndex.set(item, at);
      if (live && (item.kind === "tool" || item.kind === "browser")) {
        liveTools.add(item.id);
      }
      if (item.kind === "text" && item.role === "assistant") {
        if (!isBlankNote(item.text)) {
          texts.push(item);
        } else {
          // 全量收敛纯空白与「---」等无字分隔行，彻底消除幽灵空行。
          hidden.add(item.id);
        }
      } else if (item.kind === "tool") {
        pageCalls.push({
          id: item.id,
          name: item.toolCall.function.name,
          args: item.toolCall.function.arguments,
          result: item.result,
        });
      }
      if (doesWork(item)) lastWorkAt = at;
    }
    let final: string | null = null;
    texts.forEach((item, i) => {
      const at = restIndex.get(item) ?? -1;
      const toolAfter = at >= 0 && at < lastWorkAt;
      if (i === texts.length - 1 && !live && !isStopped && !toolAfter) {
        final = item.id;
        tone.set(item.id, "final");
      } else tone.set(item.id, i === 0 ? "lead" : "step");
    });
    if (!final && !live && !isStopped && texts.length > 1) {
      let lastRest: TranscriptItem | undefined;
      for (let at = turn.rest.length - 1; at >= 0; at -= 1) {
        const candidate = turn.rest[at];
        if (
          candidate &&
          (candidate.kind !== "text" ||
            candidate.role !== "assistant" ||
            candidate.text.trim())
        ) {
          lastRest = candidate;
          break;
        }
      }
      if (
        lastRest?.kind === "tool" &&
        lastRest.toolCall.function.name === "render_ui"
      ) {
        const promoted = texts[texts.length - 1];
        if (promoted) {
          final = promoted.id;
          tone.set(promoted.id, "final");
        }
      }
    }
    if (final) {
      for (const item of texts)
        if (
          (restIndex.get(item) ?? -1) > lastWorkAt &&
          tone.get(item.id) !== "final"
        ) {
          tone.set(item.id, "final");
        }
    }
    const personUsers = personTextsOf(turn.users);
    const prevTurn = index > 0 ? turns[index - 1] : undefined;
    const prevUsers = prevTurn ? personTextsOf(prevTurn.users) : [];
    const prevTurnStopped = prevTurn?.users.some((user) =>
      stopped.has(turnOf(user)),
    );
    const prevInterjected =
      prevTurn !== undefined &&
      !prevTurnStopped &&
      prevUsers.length > 0 &&
      prevTurn.rest.length > 0 &&
      !prevTurn.rest.some(
        (r) => r.kind === "text" && tone.get(r.id) === "final",
      );
    const multiReplyTurn =
      (personUsers.length > 1 || prevInterjected) && texts.length > 1;
    // 2A：所有非空助手正文稳定保留在统一文档流中，绝不先弹出再 220ms 压扁撤回；
    // 多组浏览器动作在非锚点处去重，保留唯一过程槽锚点稳定不迁移。
    const browsers = turn.rest.filter((item) => item.kind === "browser");
    const browserCard = browsers.at(-1);
    if (browserCard) browserCards.add(browserCard.id);
    if (live) liveKey = turn.users[turn.users.length - 1]?.id ?? null;
    let workAnchor: string | null = null;
    const calls: ActivityTurn["calls"] = [];
    // 聚合整回合思考与工具步骤：所有独立 reasoning 行全部收编进 hidden，统一由 AI 气泡内部承载，绝不悬空于气泡外。
    {
      const reasoningParts: string[] = [];
      const reasoningSegments: LiveReasoningSegment[] = [];
      let anchor: string | null = null;
      for (const item of turn.rest) {
        if (item.kind === "reasoning") {
          hidden.add(item.id);
          if (anchor === null) {
            anchor = item.id;
          }
          reasoningSegments.push({ id: item.id, text: item.text });
          if (item.text.trim()) reasoningParts.push(item.text.trim());
          continue;
        }
        const tools =
          item.kind === "tool"
            ? [item]
            : item.kind === "browser"
              ? item.steps
              : [];
        for (const tool of tools) {
          const name = tool.toolCall.function.name;
          const stoppedCall = isStopped && workCallInterrupted(tool.result);
          calls.push({
            name,
            arguments: tool.toolCall.function.arguments,
            done: tool.result !== undefined && !stoppedCall,
            id: tool.toolCall.id,
            ...(tool.createdAt ? { createdAt: tool.createdAt } : {}),
            failed:
              !stoppedCall &&
              tool.result !== undefined &&
              workCallFailed(tool.result),
            ...(stoppedCall ? { stopped: true } : {}),
          });
          if (anchor === null && isWorkCall(name)) {
            anchor = item.id;
          }
        }
      }
      for (const item of browsers.slice(0, -1)) {
        hidden.add(item.id);
      }
      const reasoning = reasoningParts.join("\n\n");
      const hasWork = calls.some((call) => isWorkCall(call.name));
      const key = turn.users[turn.users.length - 1]?.id ?? anchor;
      if (anchor !== null && key && (hasWork || reasoning.length > 0)) {
        workAnchor = anchor;
        work.set(anchor, {
          calls,
          key,
          live,
          notes: [],
          ...(reasoning ? { reasoning } : {}),
          ...(reasoningSegments.length > 0 ? { reasoningSegments } : {}),
          quiet: false,
          answered: true,
          stopped: isStopped,
        });
      }
    }
    // CB-021：同一轮里同一个页面只留一张卡（§54「同一轮同一页面一张卡」）。
    if (pageCalls.length > 0) {
      for (const id of supersededPageCalls(pageCalls)) hidden.add(id);
    }
    const visibleBotTexts = texts.filter((t) => !hidden.has(t.id));
    if (!live && visibleBotTexts.length > 0) {
      const turnImages = new Set<string>();
      for (const t of visibleBotTexts) {
        for (const img of extractRichContent(t.text).images) {
          const canonical = canonicalChatFilePath(img.src);
          if (canonical.startsWith(CHAT_FILE_URL_PREFIX)) {
            turnImages.add(canonical);
          }
        }
      }
      if (turnImages.size > 0) {
        for (const item of turn.rest) {
          if (item.kind === "tool") turnImageUrls.set(item.id, turnImages);
        }
      }
    }
    if (visibleBotTexts.length > 0) {
      const endItem = visibleBotTexts[visibleBotTexts.length - 1];
      if (endItem) {
        footerAnchors.add(endItem.id);
        if (!live) {
          endsResponse.add(endItem.id);
          const finalTexts = visibleBotTexts.filter(
            (t) => tone.get(t.id) === "final",
          );
          const copySources =
            finalTexts.length > 0 ? finalTexts : visibleBotTexts;
          turnCopyText.set(
            endItem.id,
            copySources.map((t) => t.text).join("\n\n"),
          );
        }
      }
    }
    // 确定性服务端引用透传优先（含后台并行任务完成汇报与 bgtool 回投）。
    for (const botItem of visibleBotTexts) {
      if (botItem.replyToMessageId || botItem.replyToExcerpt) {
        const excerpt = formatQuoteText(
          botItem.replyToExcerpt ??
            (botItem.replyToMessageId
              ? (userExcerptById.get(botItem.replyToMessageId) ?? "")
              : ""),
        );
        if (excerpt) {
          replyTo.set(botItem.id, {
            id: botItem.replyToMessageId,
            text: excerpt,
            ...(botItem.originTaskTitle
              ? {
                  label: t("compaction.fromBackgroundTask", {
                    title: botItem.originTaskTitle,
                  }),
                }
              : {}),
          });
        }
      }
    }
    if (multiReplyTurn && visibleBotTexts.length >= 2) {
      const firstUser = prevInterjected
        ? prevUsers[prevUsers.length - 1]
        : personUsers[0];
      const lastUser = personUsers[personUsers.length - 1];
      const firstBot = visibleBotTexts[0];
      const lastBot = visibleBotTexts[visibleBotTexts.length - 1];
      if (firstUser && firstBot && !replyTo.has(firstBot.id)) {
        const q1 = formatQuoteText(firstUser.text);
        if (q1) replyTo.set(firstBot.id, { id: firstUser.id, text: q1 });
      }
      if (lastUser && lastBot && !replyTo.has(lastBot.id)) {
        const q2 = formatQuoteText(lastUser.text);
        if (q2) replyTo.set(lastBot.id, { id: lastUser.id, text: q2 });
      }
    } else {
      const replyTargetId = final ?? visibleBotTexts[0]?.id ?? null;
      if (
        replyTargetId &&
        !replyTo.has(replyTargetId) &&
        personUsers.length > 0 &&
        (personUsers.length > 1 || prevInterjected)
      ) {
        const targetUser = personUsers[personUsers.length - 1];
        if (targetUser) {
          const quoteText = formatQuoteText(targetUser.text);
          if (quoteText)
            replyTo.set(replyTargetId, { id: targetUser.id, text: quoteText });
        }
      }
    }
    const browserItemDrawsCard = (item: BrowserGroup) =>
      item.steps.some((step) => {
        const details = browserStepDetails(step);
        if (
          details.companionState === "yielded_to_human" ||
          details.companionState === "awaiting_approval"
        ) {
          return true;
        }
        if (step.toolCall.function.name === "computer_screenshot") {
          return !details.failed && drawsCard(step, live);
        }
        return drawsCard(step, live);
      });
    const turnAwaitingPerson = awaitingPerson && index === turns.length - 1;
    const visibleAnswerTexts = visibleBotTexts.filter(
      (item) => !isStoppedEmptyReplyId(item.id),
    );
    const answered =
      turnAwaitingPerson ||
      final !== null ||
      visibleAnswerTexts.some(
        (item) => (restIndex.get(item) ?? -1) > lastWorkAt,
      ) ||
      turn.rest.some(
        (item) =>
          !hidden.has(item.id) &&
          (((item.kind === "tool" || item.kind === "activity") &&
            drawsCard(item, live)) ||
            (item.kind === "browser" && browserItemDrawsCard(item))),
      );
    const entry = workAnchor === null ? undefined : work.get(workAnchor);
    const isLastTurn = index === turns.length - 1;
    const origin = turn.users.at(-1);
    const activityKey = origin?.id ?? calls[0]?.id;
    if (activityKey && (calls.length || isLastTurn)) {
      activityTurns.push({
        key: activityKey,
        title:
          userExcerptById.get(activityKey) || t("compaction.sessionActivity"),
        calls,
        live,
        stopped: isStopped,
        answered,
      });
    }
    if (isLastTurn) {
      hasTailAssistantText = visibleBotTexts.length > 0;
    }
    if (entry) {
      entry.answered = answered;
      if (live) {
        liveActiveWork = entry;
      }
      const firstBotItem = visibleBotTexts[0];
      if (firstBotItem) {
        // 本回合有可见助手正文：直接内嵌于首个 AI 气泡顶部，气泡外零悬空思考条。
        turnProcess.set(firstBotItem.id, {
          ...entry,
          ...(turnAwaitingPerson && !live ? { awaitingApproval: true } : {}),
        });
      } else if (live) {
        livePendingWork = entry;
      } else if (isLastTurn) {
        tailPendingWork = entry;
      }
    }
    let last: string | undefined;
    for (let at = turn.rest.length - 1; at >= 0; at -= 1) {
      const candidate = turn.rest[at];
      if (candidate && !hidden.has(candidate.id)) {
        last = candidate.id;
        break;
      }
    }
    if (!last) {
      for (let at = turn.users.length - 1; at >= 0; at -= 1) {
        const candidate = turn.users[at];
        if (candidate && !hidden.has(candidate.id)) {
          last = candidate.id;
          break;
        }
      }
    }
    const lastBotItem = visibleBotTexts[visibleBotTexts.length - 1];
    if (
      entry &&
      visibleBotTexts.length === 0 &&
      !live &&
      !turnAwaitingPerson &&
      last
    ) {
      orphanWorkAfter.set(last, entry);
    }
    const nextTurn = index + 1 < turns.length ? turns[index + 1] : undefined;
    const hasFailedCall = entry?.calls.some((call) => call.failed) ?? false;
    // 旧轮被用户中途插话承接（且无工具失败）或已交接转后台/打断：不误挂「这一轮没有回答」。
    const handedOff =
      Boolean(handedOffTurns?.size) &&
      turn.users.some((user) => handedOffTurns?.has(turnOf(user)));
    const interjectedByNext =
      handedOff ||
      (Boolean(nextTurn?.users.some(isPersonText)) && !hasFailedCall);
    if (isStopped) {
      if (lastBotItem) {
        stoppedInBubble.add(lastBotItem.id);
      } else if (last) {
        stoppedAfter.add(last);
      }
    }
    /*
     * CB-150：停止不是错误，但也不是回答。真正空着的停止轮（一个事件都没来得及产生，
     * 或只有服务器补写的解释）不能只留下「◼ 已停止」；在没有可见回答时挂同一条平静的
     * 可重试说明。已经开始干活的一轮不是空停止：工具 / 浏览器 / 活动 / reasoning 行哪怕稍后被
     * 尾窗藏住，也说明这一轮有过程；它保留「已停止」标记，不能被误写成「这一轮没有回答」。
     */
    const hasProcessRows = turn.rest.some((item) => item.kind !== "text");
    if (
      !live &&
      !answered &&
      !interjectedByNext &&
      (turn.rest.length > 0 || isStopped) &&
      (!isStopped || !hasProcessRows) &&
      last
    ) {
      noAnswerAfter.set(last, {
        last: isLastTurn,
        ...(isStopped ? { stopped: true } : {}),
        ...(turn.rest.some(
          (item) => item.kind === "text" && isStoppedEmptyReplyId(item.id),
        )
          ? { explained: true }
          : {}),
      });
    }
    if (!live && fallbacks?.size) {
      for (const user of turn.users) {
        const notice = fallbacks.get(turnOf(user));
        if (notice) {
          if (lastBotItem) {
            fallbackInBubble.set(lastBotItem.id, notice);
          } else if (last) {
            fallbackAfter.set(last, notice);
          }
          break;
        }
      }
    }
    // 采集本轮的记忆写入调用（memory_save / memory_update / memory_log），挂在可见的助手回复正文下方。
    const turnMemories: MemoryPillItem[] = [];
    for (const item of turn.rest) {
      if (item.kind !== "tool") continue;
      const fnName = item.toolCall.function.name;
      if (!MEMORY_WRITES.has(fnName)) continue;
      if (item.result !== undefined && workCallFailed(item.result)) continue;
      let parsedArgs: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(item.toolCall.function.arguments || "{}");
        if (raw && typeof raw === "object")
          parsedArgs = raw as Record<string, unknown>;
      } catch {
        // ignore
      }
      const resStr = typeof item.result === "string" ? item.result : "";
      const idMatch = /\[(mem_[A-Za-z0-9_-]+)\]/.exec(resStr);
      const noteId =
        idMatch?.[1] ??
        (typeof parsedArgs.id === "string" && parsedArgs.id.startsWith("mem_")
          ? parsedArgs.id
          : undefined);
      const rawSummary =
        (typeof parsedArgs.content === "string" && parsedArgs.content.trim()) ||
        (typeof parsedArgs.entry === "string" && parsedArgs.entry.trim()) ||
        resStr
          .replace(/^已(?:记下|并入|更新)[：:]\s*(?:\[mem_[^\]]+\]\s*)?/, "")
          .trim();
      if (!rawSummary) continue;
      turnMemories.push({
        id: item.toolCall.id || item.id,
        noteId,
        summary: rawSummary.slice(0, 120),
        kind:
          fnName === "memory_log"
            ? "log"
            : typeof parsedArgs.kind === "string"
              ? parsedArgs.kind
              : "fact",
        subject:
          typeof parsedArgs.subject === "string"
            ? parsedArgs.subject
            : undefined,
        action:
          fnName === "memory_save"
            ? "save"
            : fnName === "memory_update"
              ? "update"
              : "log",
      });
    }
    const memTargetId =
      final ?? visibleBotTexts[visibleBotTexts.length - 1]?.id ?? null;
    if (memTargetId && turnMemories.length > 0) {
      memories.set(memTargetId, turnMemories);
    }
  });
  return {
    tone,
    hidden,
    browserCards,
    stoppedAfter,
    fallbackAfter,
    work,
    activityTurns,
    replyTo,
    memories,
    noAnswerAfter,
    liveTools,
    liveKey,
    endsResponse,
    footerAnchors,
    turnCopyText,
    turnImageUrls,
    turnProcess,
    stoppedInBubble,
    fallbackInBubble,
    orphanWorkAfter,
    livePendingWork,
    liveActiveWork,
    tailPendingWork,
    hasTailAssistantText,
  };
}
