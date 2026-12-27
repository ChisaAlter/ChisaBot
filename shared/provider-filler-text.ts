/**
 * 第三方 CLI provider 的「自作主张」填充文本识别（借鉴 OpenBot `#41960` 的思路，只借思路不借代码）。
 *
 * 安静回合结束于工具结果、会话被 resume 续接之后，有的 provider（Claude Code 等）看到末尾是
 * tool result 而没有助手回答时，会自己补写一行占位文本（目前已观测到的形态是
 * `No response requested.`）。这一行不是 agent 对用户任务的真实回复：
 * - 把它当助手正文透出，用户会读到一个莫名其妙的英文短句；
 * - 把它当最终答复摘要，agent 还可能把这行当成「自己的错误」向上汇报。
 *
 * 适配层的职责是识别并抑制这种填充文本：行级匹配（整行 trim 后精确等于已知填充串，
 * 大小写不敏感、容忍尾部标点），正常文本绝不误伤——包括填充句出现在更长文本中间的情况。
 */

/**
 * 已知的 provider 填充文本（规范化后比较：小写、去尾部标点）。
 * 新增观测到的形态时往这里加；必须是「provider 自己会写、用户任务里几乎不可能作为整行出现」的串。
 */
const KNOWN_FILLER_LINES: readonly string[] = ["no response requested"];

/** 规范化一行文本：trim、小写、去掉尾部连续的句号/感叹号/省略号，用于与已知填充串比较。 */
function normalizeLine(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[.!…。！]+$/u, "")
    .trim();
}

/**
 * 判断一条 provider 事件文本是否「整行都是已知填充文本」。
 *
 * 行级精确匹配，不是子串匹配：`「先看一下。No response requested. 不过我还是回答一下」`
 * 这类含有实质内容的文本不算填充，照样透出。多行文本只要有一行不是填充也不算。
 */
export function isProviderFillerText(text: string): boolean {
  if (!text) return false;
  const lines = text.split(/\r?\n/u);
  if (!lines.length) return false;
  return lines.every((line) => {
    const normalized = normalizeLine(line);
    return normalized.length > 0 && KNOWN_FILLER_LINES.includes(normalized);
  });
}
