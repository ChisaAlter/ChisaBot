/**
 * Lightweight server-side locale support for user-visible error copy.
 *
 * The server's source language is Simplified Chinese; English responses are produced from an
 * explicit message map so a request can ask for English via `x-chisabot-locale`, `?locale=en`,
 * or `Accept-Language: en`. Unknown messages fall back to the original text.
 */
export type ServerLocale = "zh-CN" | "en";

export function normalizeServerLocale(
  value: string | null | undefined,
): ServerLocale | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_")) {
    return "en";
  }
  if (normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh-CN";
  }
  return null;
}

function localeFromAcceptLanguage(header: string | null): ServerLocale | null {
  if (!header) return null;
  const candidates = header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params
        .map((param) => param.trim())
        .find((param) => param.startsWith("q="));
      const quality = q ? Number(q.slice(2)) : 1;
      return { tag: tag?.trim() ?? "", quality: Number.isFinite(quality) ? quality : 1 };
    })
    .filter((candidate) => candidate.tag && candidate.quality > 0)
    .sort((a, b) => b.quality - a.quality);
  for (const candidate of candidates) {
    const locale = normalizeServerLocale(candidate.tag);
    if (locale) return locale;
  }
  return null;
}

export function resolveRequestLocale(request: Request): ServerLocale {
  const headerLocale = normalizeServerLocale(
    request.headers.get("x-chisabot-locale"),
  );
  if (headerLocale) return headerLocale;
  try {
    const queryLocale = normalizeServerLocale(
      new URL(request.url).searchParams.get("locale"),
    );
    if (queryLocale) return queryLocale;
  } catch {
    // Ignore malformed URLs and fall through to Accept-Language.
  }
  return localeFromAcceptLanguage(request.headers.get("accept-language")) ?? "zh-CN";
}

const EN_MESSAGES: Record<string, string> = {
  // Platform admin routes
  "本地账号未启用。": "Local accounts are not enabled.",
  "请填写有效的邮箱地址。": "Enter a valid email address.",
  "账号数据导出暂不可用。": "Account data export is unavailable.",
  "用户 ID 无效。": "Invalid user ID.",
  "账号不存在。": "Account not found.",
  "模型列表暂时不可用。": "The model list is temporarily unavailable.",
  "模型列表暂时无法获取，请重试。": "Couldn't fetch the model list. Try again.",
  "未配置 Magpie。": "Magpie is not configured.",
  "Magpie 管理未在此部署配置。": "Magpie management is not configured in this deployment.",
  "模型设置请求过大。": "Model settings request is too large.",
  "机器人模型设置暂时不可用。": "Bot model settings are temporarily unavailable.",
  "请选择有效的模型。": "Choose a valid model.",
  "机器人模型暂时无法保存，请重试。": "Couldn't save the bot model. Try again.",
  "机器人模型暂时无法读取，请重试。": "Couldn't read the bot model. Try again.",
  "机器人核心引擎请求过大。": "Bot core engine request is too large.",
  "模型设置暂时不可用。": "Model settings are temporarily unavailable.",
  "模型配置暂时无法读取或保存，请重试。": "Couldn't read or save model settings. Try again.",
  "请求体过大。": "Request body is too large.",
  "工具调用请求体过大。": "Tool call request body is too large.",
  // Agent core routes
  "智能体核心引擎配置暂时不可用。": "Agent core engine settings are temporarily unavailable.",
  "核心引擎配置请求体过大。": "Core engine settings request body is too large.",
  "核心引擎配置参数无效。": "Invalid core engine settings.",
  "探测请求体过大。": "Probe request body is too large.",
  "DSH 探测服务暂时不可用。": "DSH probe service is temporarily unavailable.",
  "机器人核心引擎配置暂时不可用。": "Bot core engine settings are temporarily unavailable.",
  "缺少有效的机器人标识。": "Missing a valid bot ID.",
  "机器人核心引擎配置暂时无法读取，请重试。": "Couldn't read bot core engine settings. Try again.",
  "机器人核心引擎配置暂时无法保存，请重试。": "Couldn't save bot core engine settings. Try again.",
  "智能体核心引擎配置暂时无法读取，请重试。": "Couldn't read agent core engine settings. Try again.",
  "智能体核心引擎配置暂时无法保存，请重试。": "Couldn't save agent core engine settings. Try again.",
  "DSH 探测暂时失败，请重试。": "DSH probe failed. Try again.",
  // Model selection
  "此机器人在外部服务运行，模型请在其服务中配置。": "This bot runs on an external service. Configure its model there.",
  "找不到此机器人。": "Bot not found.",
  "模型列表暂时无法加载，请重试。": "Couldn't load the model list. Try again.",
  "模型列表暂时无法加载，请稍后重试。": "Couldn't load the model list. Try again.",
  "模型密钥尚未配置，请先在管理中保存模型接口。": "The model key isn't configured yet. Save the model endpoint in admin first.",
  "请选择模型列表中的模型，或使用默认模型。": "Choose a model from the list or use the default model.",
  "您无权修改此机器人的模型。": "You don't have permission to change this bot's model.",
  "此模型不在当前列表中，请刷新模型列表后重新选择。": "This model isn't in the current list. Refresh the model list and choose again.",
  // Agent core service
  "该回合固定的智能体实例配置已变更或失效，请重新发起新一轮对话。": "The agent instance fixed for this turn changed or is no longer valid. Start a new turn.",
  "目标运行环境的权限档位已收紧，低于该回合已固定的执行档位，请重新发起新一轮对话。": "The target environment's permission level was tightened below this turn's fixed level. Start a new turn.",
  "当前部署未启用外部智能体实例管理。": "External agent instance management isn't enabled in this deployment.",
  "仅管理员可修改 DSH 子代理的全局开关与配置。": "Only admins can change the global DSH subagent switch and settings.",
  "无效的核心引擎标识。": "Invalid core engine ID.",
  "仅管理员可修改部署级全局默认核心。": "Only admins can change the deployment-wide default core.",
  "部署级全局默认核心仅支持原生内核（DSH / ChisaBot 内置），个人智能体实例不能设为跨用户全站默认。": "The deployment-wide default core only supports native kernels (DSH / ChisaBot built-in); personal agent instances can't be the cross-user default.",
  "无效的外部智能体实例标识。": "Invalid external agent instance ID.",
  "仅管理员或桌面本机模式可主动探测并拉起 DSH 运行时。": "Only admins or desktop-local mode can probe and start the DSH runtime.",
  "您无权修改此机器人的共享默认核心，可改设个人覆盖。": "You don't have permission to change this bot's shared default core; set a personal override instead.",
  "此机器人在外部 AG-UI 服务运行，不能修改核心引擎。": "This bot runs on an external AG-UI service and can't change its core engine.",
  "共享机器人默认核心仅支持原生内核（DSH / ChisaBot 内置），个人实例仅可保存为您的个人核心覆盖。": "A shared bot's default core only supports native kernels (DSH / ChisaBot built-in); personal instances can only be saved as your personal core override.",
  "当前执行绑定归属不匹配，拒绝接管该回合。": "The current execution binding doesn't match; refusing to take over this turn.",
  "无法解析当前回合的核心引擎配置。": "Couldn't parse this turn's core engine settings.",
  // Model settings validation
  "请选择 OpenAI 兼容或 Anthropic 接口协议。": "Choose the OpenAI-compatible or Anthropic protocol.",
  "请填写有效的 HTTP 或 HTTPS 接口地址。": "Enter a valid HTTP or HTTPS endpoint URL.",
  "接口地址必须使用 HTTP 或 HTTPS，且不能包含登录信息、查询参数或锚点。": "The endpoint must use HTTP or HTTPS and can't include credentials, query parameters, or a fragment.",
  "请选择是否使用 API Key。": "Choose whether to use an API key.",
  "API Key 格式无效，请重新填写。": "The API key format is invalid. Enter it again.",
  "已选择不使用 API Key，请清空密钥输入框。": "You chose not to use an API key. Clear the key field.",
  "请填写模型连接配置。": "Enter the model connection settings.",
  "请填写有效的模型名称，长度不超过 200 个字符且不能包含空白。": "Enter a valid model name (up to 200 characters, no whitespace).",
  "备选 API Key 配置格式无效。": "The backup API key configuration is invalid.",
  "备选 API Key 删除标记格式无效。": "The backup API key removal flag is invalid.",
  "备选 API Key 标识格式无效。": "The backup API key ID is invalid.",
  "备选 API Key 标识不能重复。": "Backup API key IDs must be unique.",
  "请填写有效的备选 API Key 名称，长度不超过 100 个字符。": "Enter a valid backup API key name (up to 100 characters).",
  "已选择不使用 API Key，请清空备选 API Key 配置。": "You chose not to use an API key. Clear the backup API key settings.",
  "更换接口协议或地址时，请填写对应的新 API Key，或选择不使用 API Key。": "When changing the protocol or endpoint, enter the matching new API key or choose not to use one.",
  "新增备选 API Key 时必须填写密钥，或确认要保留的 Key 标识存在。": "When adding a backup API key, enter the key or confirm the existing key ID to keep.",
  "请填写 API Key，或选择不使用 API Key。": "Enter an API key or choose not to use one.",
};

const EN_PATTERNS: Array<[RegExp, string]> = [
  [/^接口地址不能使用该地址：(.*)$/u, "This endpoint can't be used: $1"],
  [/^备选 API Key 数量不能超过 (\d+) 个。$/u, "You can have at most $1 backup API keys."],
];

export function translateServerMessage(
  message: string,
  locale: ServerLocale,
): string {
  if (locale !== "en") return message;
  const exact = EN_MESSAGES[message];
  if (exact) return exact;
  for (const [pattern, replacement] of EN_PATTERNS) {
    if (pattern.test(message)) return message.replace(pattern, replacement);
  }
  return message;
}

export function localizeMessageForRequest(
  request: Request,
  message: string,
): string {
  return translateServerMessage(message, resolveRequestLocale(request));
}
