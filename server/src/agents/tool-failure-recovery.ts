import { TOOL_STOPPED_ZH } from "../confirmations/context";
import { REFUSAL_MARKER } from "../plugins/tools";

/**
 * 工具失败后的确定性恢复结构。
 *
 * 工作行只能告诉人「几步失败」；模型需要同一份事实里的三件东西：哪一步、为什么失败、
 * 下一步怎么办。这里从真实工具结果抽出这三项，追加进模型会读到的工具结果；
 * 最终答复兜底也复用同一结构，避免提示词和兜底文案各自漂移。
 */
export type ToolFailure = { name: string; reason: string };

export type ToolFailureRecovery = {
  step: string;
  reason: string;
  nextStep: string;
};

const STEP_NAMES: Record<string, string> = {
  web_fetch: "读取网页",
  web_search: "联网搜索",
  device_list: "查看设备列表",
  device_system_info: "读取设备状态",
  device_run_shell: "在用户的电脑上运行命令",
  device_shell_output: "查看设备命令输出",
  device_shell_kill: "结束设备命令",
  device_open: "在用户的电脑上打开网址 / 文件",
  device_windows: "操作用户电脑上的窗口",
  device_input: "操作用户电脑的鼠标键盘",
  device_screenshot: "截取用户电脑屏幕",
  device_clipboard: "读写用户电脑剪贴板",
  device_list_files: "列出用户电脑文件",
  device_read_file: "读取用户电脑文件",
  device_write_file: "写入用户电脑文件",
  device_edit_file: "修改用户电脑文件",
  device_apply_patch: "应用补丁",
  device_search: "搜索用户电脑文件",
  device_git: "在用户电脑上运行 git",
  device_processes: "管理用户电脑进程",
  device_upload: "传文件到用户电脑",
  device_download: "从用户电脑取回文件",
};

const FAILURE_PREFIXES = [
  REFUSAL_MARKER,
  "Error:",
  "工具未完成：",
  "设备操作失败：",
  "The vendor reported an error:",
] as const;

const RECOVERY_NOTE_START = "【系统提示：工具失败恢复】";

/** 工具结果在事件流里有时是 JSON 编码过的字符串（外面多一层引号）。 */
export function unwrapToolResultText(content: unknown): string {
  if (typeof content !== "string") {
    if (
      content &&
      typeof content === "object" &&
      !Array.isArray(content) &&
      typeof (content as { content?: unknown }).content === "string"
    )
      return (content as { content: string }).content;
    return "";
  }
  if (!content.startsWith('"')) return content;
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "string" ? parsed : content;
  } catch {
    return content;
  }
}

/** 只有工具自己明确标记的失败 / 拒绝才算；用户按停止不是工具失败。 */
export function toolFailureOf(
  name: string,
  content: unknown,
): ToolFailure | null {
  const text = unwrapToolResultText(content).trim();
  if (!text || text.includes(TOOL_STOPPED_ZH)) return null;
  const marker = FAILURE_PREFIXES.find((prefix) => text.startsWith(prefix));
  if (!marker) return null;
  const firstLine = text
    .slice(marker.length)
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return { name, reason: (firstLine ?? "").slice(0, 180) };
}

function stepName(name: string): string {
  return STEP_NAMES[name] ?? name;
}

function includesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/** 从失败原因推出一个具体、可执行、适合直接说给用户的下一步。 */
export function recoveryForFailure(failure: ToolFailure): ToolFailureRecovery {
  const step = stepName(failure.name);
  const reason = failure.reason || "工具没有返回可读原因";
  const text = `${failure.name}\n${reason}`.toLowerCase();

  let nextStep: string;
  if (includesAny(text, [/离线/, /offline/, /not connected/])) {
    nextStep =
      "请在这台电脑上打开 ChisaBot 桌面客户端，等托盘图标变蓝后再试；如果已经打开但仍显示离线，在托盘菜单选择「重新登记这台电脑」，或退出登录后重新登录。若人就在这台电脑旁，也可以直接在电脑本地处理。";
  } else if (
    includesAny(text, [/能力是关闭的/, /能力.*关闭/, /设置\s*→\s*设备/])
  ) {
    nextStep =
      "请在 设置 → 设备 → 这台电脑 → 权限 中把对应能力改成「询问」或「允许」，然后再发一次让我再试。";
  } else if (
    includesAny(text, [
      /not granted/,
      /not registered/,
      /not loaded/,
      /was not granted/,
      /unknown tool/,
      /未注册/,
      /没有加载/,
      /未加载/,
      /没有此工具/,
      /权限已被撤销/,
    ])
  ) {
    nextStep =
      "这一轮不要再调用这个工具；请改用当前已经提供的工具。若确实是设备能力或连接器权限没有开启，请在 设置 → 设备 或连接器授权里开启后再发一次。";
  } else if (includesAny(text, [/审批超时/, /无人处理/])) {
    nextStep =
      "请再发一次让我重新执行，并在电脑上或网页审批卡片里及时点「允许」；如果不想执行这一步，也可以直接告诉我换一个做法。";
  } else if (includesAny(text, [/拒绝了这次操作/, /用户.*拒绝/])) {
    nextStep =
      "这一步已被拒绝，不能绕过；请告诉我是换一个做法，还是在确认风险后重新发起并批准。";
  } else if (
    includesAny(text, [/超时/, /timeout/, /timed out/, /没有返回结果/])
  ) {
    if (failure.name === "web_fetch") {
      nextStep =
        "可以再发一次让我再试；如果仍读不到，请把网页正文或关键截图直接贴过来，我可以据此继续。";
    } else if (failure.name === "web_search") {
      nextStep =
        "可以再发一次让我换一个更具体的搜索词再试；如果仍搜不到，我会说明哪些内容没能联网核验。";
    } else if (failure.name.startsWith("device_")) {
      nextStep =
        "不要原样重跑同一条设备操作；请按工具结果里的提示改用后台执行、调整超时或处理交互输入，确认电脑仍在线后再发一次。";
    } else {
      nextStep =
        "可以再发一次让我再试；如果仍然超时，请把相关报错或内容贴过来，我会改用可行路径继续。";
    }
  } else if (failure.name === "web_fetch") {
    nextStep =
      "可以再发一次让我再试；如果仍读不到，请把网页正文或关键截图直接贴过来，我可以据此继续。";
  } else if (failure.name === "web_search") {
    nextStep =
      "可以再发一次让我换一个更具体的搜索词再试；如果仍搜不到，我会说明哪些内容没能联网核验。";
  } else {
    nextStep =
      "可以再发一次让我再试；如果仍失败，请检查相关授权或设置，或把需要的内容和报错贴给我，我会改用可行路径继续。";
  }

  return { step, reason, nextStep };
}

/** 模型在工具结果里实际看到的恢复义务。 */
export function toolFailureGuidance(
  failedSteps: readonly ToolFailure[],
): string {
  if (!failedSteps.length) return "";
  const lines = failedSteps.map((failure) => {
    const recovery = recoveryForFailure(failure);
    return `- 步骤「${recovery.step}」失败原因：${recovery.reason}。下一步：${recovery.nextStep}`;
  });
  return [
    RECOVERY_NOTE_START,
    ...lines,
    "回答用户时必须说清这一步为什么失败，并给出上面的具体下一步；不要只说「工具没加载」「设备离线」或「做了 N 步失败」。如果同一工具结果里已有更具体的替代方案，优先按那个方案继续。",
  ].join("\n");
}

/** 给失败工具结果追加恢复义务；成功结果、用户停止和已经追加过的结果原样返回。 */
export function withToolFailureRecovery<T>(name: string, result: T): T {
  if (typeof result !== "string") return result;
  const failure = toolFailureOf(name, result);
  if (!failure || result.includes(RECOVERY_NOTE_START)) return result;
  return `${result}\n\n${toolFailureGuidance([failure])}` as T;
}

/** 模型沉默或答得太薄时使用的完整兜底句。 */
export function finalAnswerForFailure(failure: ToolFailure): string {
  const recovery = recoveryForFailure(failure);
  const why = recovery.reason ? `（${recovery.reason}）` : "";
  return `抱歉，这一轮没能完成：「${recovery.step}」这一步失败了${why}。${recovery.nextStep}`;
}

const FAILURE_FACT_RE =
  /失败|没能|未能|无法|不能|用不了|读不到|打不开|连不上|超时|离线|拒绝|错误|没加载|未加载|未注册|不可用|不存在|找不到|failed?|timeout|offline|refused|not loaded|not registered|unavailable|not found/i;
const NEXT_STEP_RE =
  /下一步|你可以|你需要|请你|请在|请把|请打开|请稍|请确认|建议|再发一次|再试一次|重试|贴过来|粘贴|设置\s*→|重新登记|重新登录|等.*(?:变蓝|连上线|连接)|打开\s*ChisaBot|桌面客户端|手动|改用|换一个|try again|retry|paste|open\s+chisabot|re-register|sign in|wait until|enable|turn on|use another/i;
const STILL_FAILED_TAIL_RE =
  /(?:还是|依然|仍然|最终|始终|还是没|依然没|仍然没).{0,16}(?:失败|没能|未能|无法|不能|用不了|读不到|打不开|连不上|超时|离线|拒绝|不可用)|(?:设备工具|这个工具|该工具).{0,8}(?:用不了|不可用|没法用)|没有(?:在线|可用)设备|找不到(?:可用)?设备|无可用设备/i;
const RECOVERY_OUTCOME_RE =
  /已(?:经)?(?:改用|换用|切换|通过|完成|解决|处理|生成|创建|写入|保存|更新|修改|修复|启动|运行|执行|验证|确认|查到|找到|获取|拿到|整理|恢复|部署|汇总|总结)|(?:改用|换用|通过).{0,18}(?:完成|解决|成功|拿到|查到|找到|获取|整理|生成|写入)|成功(?:完成|执行|获取|找到|查到|写入|创建|启动|解决|恢复|验证)|(?:全部|顺利|已经)(?:完成|通过|解决)|(?:运行|启动|工作|访问)正常|问题已解决|总结如下|结论如下|结果如下|为你整理|resolved|recovered|completed|succeeded|successfully|workaround|fixed|verified|produced|generated|created|wrote|found|fetched|finished|here is|summary/i;
const FILLER_ONLY_RE =
  /^(?:好的?|收到|明白|了解|ok|okay|sure|got it|让我(?:先)?(?:看看|查一下|试试)|我(?:先)?(?:看看|查一下|试试|看下)|稍等|等一下)[。！!….~\s]*$/i;

export type FailureFallbackContext = {
  replyAfterTools: string;
  replyAfterFailure?: string;
  subsequentSuccesses: number;
};

function visibleCharCount(text: string): number {
  return text.replace(/[\p{P}\p{S}\s]/gu, "").length;
}

/**
 * 失败后的模型答复是否已经同时包含「原因」和「下一步」。
 * 这不是文风评分，只是防止「电脑离线」这种半截事实成为最终答案。
 */
export function failureReplyComplete(reply: string): boolean {
  return FAILURE_FACT_RE.test(reply) && NEXT_STEP_RE.test(reply);
}

/**
 * 判断经历过工具失败的回合是否已由模型完成恢复或说明，不再需要追加兜底失败句：
 * 1. 模型已给出完整的原因 + 下一步（failureReplyComplete）；
 * 2. 或在失败步骤之后已有后续工具成功推进，且模型产出了完整实质回复
 *    （或清楚解释预期失败并完成后续步骤），而非静默、敷衍占位或滞留「仍无法/用不了」半截失败陈述。
 */
export function failureReplyRecovered(
  context: FailureFallbackContext,
): boolean {
  const tail = context.replyAfterTools.trim();
  if (!tail || visibleCharCount(tail) === 0) return false;
  if (failureReplyComplete(tail)) return true;

  const full = (context.replyAfterFailure ?? tail).trim();
  if (failureReplyComplete(full)) return true;

  if (context.subsequentSuccesses <= 0) return false;
  if (FILLER_ONLY_RE.test(tail)) return false;
  if (STILL_FAILED_TAIL_RE.test(tail)) return false;

  if (FAILURE_FACT_RE.test(tail) || FAILURE_FACT_RE.test(full)) {
    return RECOVERY_OUTCOME_RE.test(full);
  }

  return RECOVERY_OUTCOME_RE.test(full) || visibleCharCount(full) >= 8;
}
