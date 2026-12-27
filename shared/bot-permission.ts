/**
 * 权限词汇（全产品唯一来源）。
 *
 * 「这个动作要不要先问人」在三个不同的作用域里各有一套档位，以前它们共用 `ask` / `full` / `auto`
 * 这些词，同一个词在不同作用域里意思不同（`full` 在机器人权限里只指设备动作、在审批级别里指默认
 * 放行全部动作；`ask` 在三处覆盖的范围也各不相同）。现在每个词带作用域前缀、只属于一个作用域、
 * 只有一个含义（`PERMISSION_WORD_INFO` 写清含义与对应行为），判定逻辑只认规范词：
 *
 * - `device.ask` / `device.allow` —— 机器人设备权限（输入框「请求批准 / 完全访问」，DESIGN.md §97），
 *   只管机器人在用户电脑上运行命令、改写文件、安装软件这类设备动作；
 * - `confirm.ask` / `confirm.auto` —— 确认类别模式（审批偏好、用户规则），管某一类有后果的动作
 *   （对外发消息、删除、付款购买、操作你的电脑、添加连接器）要不要先出确认卡；
 * - `level.ask` / `level.edits` / `level.auto` / `level.full` —— 审批级别，管委派运行时没有规则
 *   或会话授权时非只读动作的默认放行程度。
 *
 * 旧词（`ask` / `full` / `auto` / `edits`）仍出现在存储（`chisabot_bot_permissions.mode`、
 * `chisabot_confirm_prefs.mode`、`agents.configuration.approvalLevel`）和 API 请求体这些边界上：
 * 每个作用域有且只有一个 `legacy*` 解析函数把旧词映射到规范词，规范词也有回到旧词的写出函数
 * （写库、回给网页仍用旧词，老配置升级后行为不变）。旧词不再出现在任何判定里。
 */

/** 规范词的几个作用域。一个词只属于一个作用域。 */
export const PERMISSION_WORD_SCOPES = [
  "bot-device-access",
  "confirm-category",
  "approval-level",
] as const;
export type PermissionWordScope = (typeof PERMISSION_WORD_SCOPES)[number];

/**
 * 机器人设备权限（按「谁的设备 / 谁的审批」分人存，表 `chisabot_bot_permissions`）。
 * 只放宽设备动作，从放宽不了付款购买、对外发消息、删除、策略禁止的事。
 */
export const BOT_DEVICE_ACCESS_WORDS = ["device.ask", "device.allow"] as const;
export type BotDeviceAccessWord = (typeof BOT_DEVICE_ACCESS_WORDS)[number];

/** 确认类别模式（审批偏好 / 用户规则）：这一类有后果的动作先出确认卡，还是直接做。 */
export const CONFIRM_CATEGORY_WORDS = ["confirm.ask", "confirm.auto"] as const;
export type ConfirmCategoryWord = (typeof CONFIRM_CATEGORY_WORDS)[number];

/** 审批级别：委派运行时没有规则、会话授权放行时的默认信任档。 */
export const APPROVAL_LEVEL_WORDS = [
  "level.ask",
  "level.edits",
  "level.auto",
  "level.full",
] as const;
export type ApprovalLevelWord = (typeof APPROVAL_LEVEL_WORDS)[number];

export type PermissionWord =
  | BotDeviceAccessWord
  | ConfirmCategoryWord
  | ApprovalLevelWord;

export type PermissionWordInfo = {
  scope: PermissionWordScope;
  /** 界面上给用户看的名字。 */
  label: string;
  /** 这个词的含义。 */
  meaning: string;
  /** 判定时对应的行为。 */
  behaviour: string;
};

export const PERMISSION_WORD_INFO: Record<PermissionWord, PermissionWordInfo> =
  {
    "device.ask": {
      scope: "bot-device-access",
      label: "请求批准",
      meaning: "机器人在用户电脑上的设备动作一律先问人",
      behaviour:
        "运行命令、改写文件、安装软件这类设备动作始终先出确认卡；「操作你的电脑」偏好设成「直接做」对这台机器人不生效",
    },
    "device.allow": {
      scope: "bot-device-access",
      label: "完全访问",
      meaning: "机器人在用户电脑上的设备动作不再问",
      behaviour:
        "运行命令、改写文件直接做，允许的文件夹以外的路径也直接加进去再做（写审计）；付款购买、对外发消息、删除、策略禁止、带关键词的「先问我」规则、污点回合安全升格照旧",
    },
    "confirm.ask": {
      scope: "confirm-category",
      label: "先问我",
      meaning: "这一类的动作要先在聊天里出一张确认卡",
      behaviour: "工具调用前出确认卡并等用户点「确认 / 取消」，确认后才执行",
    },
    "confirm.auto": {
      scope: "confirm-category",
      label: "直接做",
      meaning: "这一类的动作按当前偏好直接做，不再出确认卡",
      behaviour:
        "跳过确认卡直接执行（固定类别付款购买与添加连接器不可设成这个档；安全底线、污点升格、审批层照旧）",
    },
    "level.ask": {
      scope: "approval-level",
      label: "逐项询问",
      meaning: "没有规则或会话授权放行时，每个非只读动作都要审批",
      behaviour: "没有规则或会话授权放行时，非只读动作都开审批请求",
    },
    "level.edits": {
      scope: "approval-level",
      label: "允许编辑",
      meaning: "工作区文件改写直接放行，其余非只读动作仍要审批",
      behaviour:
        "只对工作区文件改写类工具（computer_write_file 等）默认放行，其余非只读动作开审批请求",
    },
    "level.auto": {
      scope: "approval-level",
      label: "自动审批",
      meaning: "非只读动作默认放行",
      behaviour:
        "安全底线、规则、自动复核仍可拦下或交给用户；没有被拦下的非只读动作直接放行",
    },
    "level.full": {
      scope: "approval-level",
      label: "完全访问",
      meaning: "非只读动作默认放行，且目标引擎按完全访问运行",
      behaviour:
        "与 level.auto 同样默认放行；安全底线、规则、自动复核仍可拦下或交给用户",
    },
  };

/**
 * 旧词 → 规范词。只用于边界（存储行、API 请求体、forwarded props）。
 * 每个作用域各一张表：`ask` 在三张表里都出现过，含义各不相同，只能按作用域解释。
 */
export const LEGACY_BOT_DEVICE_ACCESS_ALIASES: Record<
  "ask" | "full",
  BotDeviceAccessWord
> = {
  ask: "device.ask",
  full: "device.allow",
};
export const LEGACY_CONFIRM_CATEGORY_ALIASES: Record<
  "ask" | "auto",
  ConfirmCategoryWord
> = {
  ask: "confirm.ask",
  auto: "confirm.auto",
};
export const LEGACY_APPROVAL_LEVEL_ALIASES: Record<
  "ask" | "edits" | "auto" | "full",
  ApprovalLevelWord
> = {
  ask: "level.ask",
  edits: "level.edits",
  auto: "level.auto",
  full: "level.full",
};

export type LegacyBotDeviceAccessWord =
  keyof typeof LEGACY_BOT_DEVICE_ACCESS_ALIASES;
export type LegacyConfirmCategoryWord =
  keyof typeof LEGACY_CONFIRM_CATEGORY_ALIASES;
export type LegacyApprovalLevelWord =
  keyof typeof LEGACY_APPROVAL_LEVEL_ALIASES;

const wordOf = <T extends string>(
  words: readonly T[],
  aliases: Record<string, T>,
  value: unknown,
): T | undefined => {
  if (typeof value !== "string") return undefined;
  if ((words as readonly string[]).includes(value)) return value as T;
  return Object.hasOwn(aliases, value) ? aliases[value] : undefined;
};

/** 规范词或旧词的判别：返回规范词（`ask` → `device.ask`）。 */
export function botDeviceAccessWord(
  value: unknown,
): BotDeviceAccessWord | undefined {
  return wordOf(
    BOT_DEVICE_ACCESS_WORDS,
    LEGACY_BOT_DEVICE_ACCESS_ALIASES,
    value,
  );
}
export function confirmCategoryWord(
  value: unknown,
): ConfirmCategoryWord | undefined {
  return wordOf(CONFIRM_CATEGORY_WORDS, LEGACY_CONFIRM_CATEGORY_ALIASES, value);
}
export function approvalLevelWord(
  value: unknown,
): ApprovalLevelWord | undefined {
  return wordOf(APPROVAL_LEVEL_WORDS, LEGACY_APPROVAL_LEVEL_ALIASES, value);
}

/** 规范词 → 旧词：写库、回给旧 API 时用，保证老数据与网页的读法不变。 */
export function legacyBotDeviceAccess(
  word: BotDeviceAccessWord,
): LegacyBotDeviceAccessWord {
  return word === "device.ask" ? "ask" : "full";
}
export function legacyConfirmCategory(
  word: ConfirmCategoryWord,
): LegacyConfirmCategoryWord {
  return word === "confirm.ask" ? "ask" : "auto";
}
export function legacyApprovalLevel(
  word: ApprovalLevelWord,
): LegacyApprovalLevelWord {
  switch (word) {
    case "level.ask":
      return "ask";
    case "level.edits":
      return "edits";
    case "level.auto":
      return "auto";
    case "level.full":
      return "full";
  }
}

/**
 * 机器人权限：输入框里的「请求批准 / 完全访问」（DESIGN.md §97）。服务器（server/src/confirmations）和网页共用。
 *
 * 每个机器人一个开关（按「谁的设备 / 谁的审批」分人存，表 chisabot_bot_permissions）：
 * - ask  请求批准（规范词 device.ask）……
 * - full 完全访问（规范词 device.allow）……
 * - 没设过（null）：沿用 设置 → 权限与审批 里「操作你的电脑」那一类的偏好（旧行为，不动现有数据）。
 *
 * 完全访问从不放宽硬性限制：设备能力「关闭」、紧急停止 / 撤销、管理员身份运行（只在设备自己的完全访问下）、
 * 付款购买（一律先问）、权限规则里禁止的事、PC 本机的「强制本机审批」，以及用户写的带关键词的「先问我」规则，都照旧。
 *
 * @deprecated 旧词，仅用于 `chisabot_bot_permissions.mode` 与 `BotPermissionView` 的读写边界。
 * 判定逻辑用 `BotDeviceAccessWord`（`botDeviceAccessWord()` 解析）。
 */
export const BOT_PERMISSION_MODES = ["ask", "full"] as const;
/** @deprecated 见 `BOT_PERMISSION_MODES`；判定逻辑用 `BotDeviceAccessWord`。 */
export type BotPermissionMode = (typeof BOT_PERMISSION_MODES)[number];

/** @deprecated 旧词索引的文案表，给网页与旧 API 用；规范词文案见 `PERMISSION_WORD_INFO`。 */
export const BOT_PERMISSION_INFO: Record<
  BotPermissionMode,
  { label: string; short: string; description: string }
> = {
  ask: {
    label: PERMISSION_WORD_INFO["device.ask"].label,
    short: PERMISSION_WORD_INFO["device.ask"].label,
    description: "运行命令、改写电脑上的文件、安装软件等敏感操作，始终先问你",
  },
  full: {
    label: PERMISSION_WORD_INFO["device.allow"].label,
    short: PERMISSION_WORD_INFO["device.allow"].label,
    description: "机器人可直接执行命令和读写电脑上的文件，不再询问",
  },
};

export type BotPermissionView = {
  agentId: string;
  /** 现在实际生效的档位（旧词，边界写法）。 */
  mode: BotPermissionMode;
  /** 用户给这个机器人存过的档位；null = 没设过，沿用审批偏好里「操作你的电脑」。 */
  stored: BotPermissionMode | null;
  updatedAt: string | null;
};
