import {
  type ChatFileView,
  filesFromToolResult,
} from "../../../../shared/chat-files";

export type CardCheckOutcome = {
  /** 工具调用的参数（JSON 字符串，和 `toolCall.function.arguments` 一样）。 */
  args: string;
  /** 工具结果（和渲染器拿到的 `result` 一样）。 */
  result: string;
};

export type PureCardCheck = (call: CardCheckOutcome) => boolean;

/** 还没有结果：undefined；有结果但没有 workerId（被拒绝）：null。 */
export function workerIdOf(result: unknown): string | undefined | null {
  if (typeof result !== "string") return undefined;
  // 服务器工具的结果有时被再包一层 JSON 字符串（"\"{…}\""），最多拆两层。
  let value: unknown = result;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
  }
  const id =
    value && typeof value === "object"
      ? (value as { workerId?: unknown }).workerId
      : undefined;
  if (typeof id === "string") return id;
  const match = /"workerId"\s*:\s*\\?"([0-9a-f-]{36})/.exec(result);
  if (match?.[1]) return match[1];
  // 有结果但没有 workerId = 被拒绝。
  return null;
}

/** delegate_task 完成后画不画卡片：拿到 workerId 才画；被拒绝时渲染器画空，这一轮不算有回答。 */
export const workerDrawsCard: PureCardCheck = ({ result }) =>
  workerIdOf(result) !== null;

/** 还没有结果：undefined；有结果但没有 taskId（被拒绝）：null。 */
export function taskIdOf(result: unknown): string | undefined | null {
  if (typeof result !== "string") return undefined;
  let value: unknown = result;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
  }
  const id =
    value && typeof value === "object"
      ? (value as { taskId?: unknown }).taskId
      : undefined;
  if (typeof id === "string") return id;
  const match = /"taskId"\s*:\s*\\?"([0-9a-f-]{36})/.exec(result);
  if (match?.[1]) return match[1];
  // 有结果但没有 taskId = 被拒绝。
  return null;
}

/** device_agent_run / subagent_run 完成后画不画卡片：拿到 taskId 才画；被拒绝时渲染器画空。 */
export const localAgentDrawsCard: PureCardCheck = ({ result }) =>
  taskIdOf(result) !== null;

/** 结果里的图片（报错、没给文件时为空）。 */
export function toolImages(result?: string): ChatFileView[] {
  return filesFromToolResult(result).filter((f) =>
    f.mimeType.startsWith("image/"),
  );
}

/** image_generate / image_edit / image_generate_multi 完成后画不画卡片：结果里有图片才画。 */
export const imageToolDrawsCard: PureCardCheck = ({ result }) =>
  toolImages(result).length > 0;

/** file_share / speech_synthesize / video_generate 完成后画不画卡片：结果里有文件才画。 */
export const fileToolDrawsCard: PureCardCheck = ({ result }) =>
  filesFromToolResult(result).length > 0;

export const BUILTIN_CARD_CHECK_ENTRIES: ReadonlyArray<{
  names: readonly string[];
  check: PureCardCheck;
}> = [
  { names: ["delegate_task"], check: workerDrawsCard },
  { names: ["device_agent_run", "subagent_run"], check: localAgentDrawsCard },
  {
    names: ["image_generate", "image_edit", "image_generate_multi"],
    check: imageToolDrawsCard,
  },
  {
    names: ["file_share", "speech_synthesize", "video_generate"],
    check: fileToolDrawsCard,
  },
];
