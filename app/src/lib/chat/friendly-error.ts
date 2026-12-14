/**
 * Turn whatever ended a turn into a short, friendly Chinese headline plus a hint, keeping the raw
 * words available as details. The raw sentence is still the truth; this only decides how loudly
 * and in which words to say it first.
 */
export type FriendlyErrorSettingsLink = {
  to: "/settings/quota" | "/admin/models";
  label: string;
};

export type FriendlyError = {
  needsModelSetup?: boolean;
  title: string;
  hint?: string;
  detail: string;
  retryable: boolean;
  suggestModelSwitch?: boolean;
  settingsLink?: FriendlyErrorSettingsLink;
  copyable?: boolean;
};

/**
 * 匹配 ChisaBot 服务端个人账号配额拦截（`server/src/quotas/service.ts`）：
 * - 结构化错误码 `quota_exceeded`
 * - `formatQuotaExceededMessage` 产出的中文配额上限文案
 */
export const ACCOUNT_QUOTA_ERROR_RE =
  /\bquota_exceeded\b|已达到(?:每日\s*Token|每月\s*Token|每日请求次数)\s*配额上限/i;

export function isAccountQuotaError(raw: string): boolean {
  return ACCOUNT_QUOTA_ERROR_RE.test(raw);
}

const ACCOUNT_QUOTA_MESSAGE_RE =
  /已达到(每日\s*Token|每月\s*Token|每日请求次数)\s*配额上限(?:[（(]([^）)]+)[）)])?(?:[，,]?\s*(将在[^。.\n]+重置))?/;

function buildAccountQuotaFriendlyError(detail: string): FriendlyError {
  const matched = ACCOUNT_QUOTA_MESSAGE_RE.exec(detail);
  const kind = matched?.[1]?.replace(/\s+/g, " ");
  const ratio = matched?.[2]?.trim();
  const reset = matched?.[3]?.trim();

  let title = "已达到账号配额上限";
  let subject = "当前账号配额已用完";
  if (kind === "每日 Token") {
    title = "已达到每日 Token 配额上限";
    subject = "当前账号今日 Token 已用完";
  } else if (kind === "每月 Token") {
    title = "已达到每月 Token 配额上限";
    subject = "当前账号本月 Token 已用完";
  } else if (kind === "每日请求次数") {
    title = "已达到每日请求次数配额上限";
    subject = "当前账号今日请求次数已用完";
  }

  const ratioPart = ratio ? `（${ratio}）` : "";
  const resetPart = reset
    ? `，${reset}`
    : kind === "每月 Token"
      ? "，将在下月 UTC 1 日 00:00 重置"
      : "，将在 UTC 00:00 重置";

  return {
    title,
    hint: `${subject}${ratioPart}${resetPart}。切换模型无法绕过账号配额。`,
    detail,
    retryable: false,
    suggestModelSwitch: false,
    settingsLink: {
      to: "/settings/quota",
      label: "查看配额与用量",
    },
    copyable: true,
  };
}

/**
 * 「这一轮发出去了，但没有留下任何回答」的标记（2026-10-20，P1）。
 *
 * 这不是一条 RUN_ERROR：刷新之后错误事件早就不在了，只剩人那条消息孤零零挂着。既然从历史里能认得出来
 * （最后一轮是人发的消息、后面什么都没有），就用这个稳定的字符串当原因，让错误卡和「重试」在刷新后
 * 照样重建出来，而不是消失。
 */
export const UNANSWERED_TURN_REASON =
  "unanswered-turn: no reply was stored for this turn";

const RULES: Array<{
  test: RegExp;
  needsModelSetup?: boolean;
  title: string;
  hint?: string;
  retryable?: boolean;
  suggestModelSwitch?: boolean;
  settingsLink?: FriendlyErrorSettingsLink;
  copyable?: boolean;
}> = [
  {
    test: /model credential is not configured|模型密钥尚未配置/i,
    needsModelSetup: true,
    title: "还没有配置模型密钥",
    hint: "请在模型设置中添加密钥，或联系管理员配置后再发送。",
    retryable: false,
    suggestModelSwitch: false,
    settingsLink: { to: "/admin/models", label: "配置模型" },
  },
  {
    test: /\bprivacy-gate:|cannot be masked locally|本地隐私脱敏/i,
    title: "当前模型网关开启了本地隐私脱敏，不能直接发送图片",
    hint: "本地隐私脱敏仅处理文字，这张图片没有发出去。请点「撤回这条消息」移除图片后再继续对话，或在网关设置（Settings → Privacy）中调整隐私策略。",
    retryable: false,
    suggestModelSwitch: false,
  },
  {
    test: /不能读取这段对话中的图片/,
    title: "当前所选模型不支持读取图片",
    hint: "点击下方「切换模型」，或展开输入框左下角工具栏点击模型名换一个模型再试，也可以点「撤回这条消息」改用文字描述。",
    retryable: false,
  },
  {
    test: /fallback model call failed:|备用模型「[^」]+」请求失败：/i,
    title: "备用模型也未能完成回答",
    hint: "主模型未能继续，切换备用模型后仍然失败。请重试或切换模型；管理员可在模型设置中检查备用模型。",
  },
  {
    test: /host gateway outcome is unknown|run is no longer authorized|工具调用没拿到确定结果|这一步可能已经执行|结果尚待核对/i,
    title: "这一步操作未能确认结果",
    hint: "工具连接中断或本轮授权已结束。已有操作可能已经执行，请先核对结果，再决定是否重试。",
    retryable: false,
    suggestModelSwitch: false,
  },
  {
    // CB-100：服务器在流开始前就连不上智能体运行时（DSH / 远程 AG-UI），发来的 RUN_ERROR。
    // 放在最前面：原因里带的 ConnectionRefused / ECONN 不能被当成「网络连接中断」（那是浏览器这边的网络）。
    test: /智能体运行时无法连接|智能体运行时在开始回答前出错|AGENT_RUNTIME_UNREACHABLE/,
    title: "智能体运行时无法连接",
    hint: "服务器连不上智能体运行时。请管理员检查运行时服务后点「重试」。",
    suggestModelSwitch: false,
  },
  {
    // 服务端内部 JS / 数据库运行时异常（如 Bun SQL 数组字面量错配、TypeError/ReferenceError、PG 结构错误）：
    // 绝不是模型不可用或被模型拒绝，切换模型无法解决；须放在 malformed / 兜底规则之前避免误导用户。
    test: /\b(?:is not a function|cannot read propert(?:y|ies) of (?:undefined|null)|is not defined|malformed array literal|invalid input syntax for type|relation "[^"]+" does not exist|column "[^"]+" (?:of relation "[^"]+" )?does not exist|database operation exceeded \d+ms|database client is closed)\b/i,
    title: "服务器内部处理出错",
    hint: "这是服务端内部异常，不是模型本身不可用，切换模型无法解决。请点「复制错误详情」发给管理员排查，或稍后点「重试」。",
    retryable: true,
    suggestModelSwitch: false,
    copyable: true,
  },
  {
    test: /实名|real[-_ ]?name|identity verification|realname|未认证|身份认证/i,
    title: "模型服务商要求先完成实名认证",
    hint: "请到该模型服务商的控制台完成实名认证，或在下方切换到其他模型后重试。",
    retryable: false,
  },
  {
    // #416 返修（历史备注，出自已移除的 Hermes 适配器）：403 不一定是密钥问题，服务商也用 403 表示「不向这个国家 / 地区提供服务」，看错误 body 认出来后发这句。
    test: /unsupported[_ ]?(region|country)|region not supported|不支持.*地区|地区限制/i,
    title: "模型服务商不支持服务器所在地区",
    hint: "该服务商不向服务器所在的国家或地区提供这个模型。请在下方切换到其他模型，或请管理员换用可用的服务商或线路。",
    retryable: false,
  },
  {
    /*
     * 2026-11-09 线上：ClinePass 返回 403「the user is not subscribed to required model plan」——选的模型
     * 不在账号订阅的套餐里。以前没有规则认它，落到兜底，用户只看到「这一轮没有收到回答」，不知道是套餐问题。
     */
    test: /ClinePass[\s\S]*(not subscribed|required model plan)|(not subscribed|required model plan)[\s\S]*ClinePass/i,
    title: "这个模型需要 ClinePass 对应套餐",
    hint: "当前 ClinePass 账号没有订阅这个模型所需的套餐。点击下方「切换模型」，或展开输入框左下角工具栏点击模型名换一个模型，也可以开通对应套餐后点「重试」。",
  },
  {
    test: /not subscribed|required (model )?plan|subscription (is )?required|未订阅|需要订阅/i,
    title: "这个模型需要对应的订阅套餐",
    hint: "当前账号没有订阅这个模型所需的套餐。换一个模型，或开通对应套餐后点「重试」。",
  },
  {
    // 服务商撤掉了登录态（如「sign-in was revoked; sign in again」或 Magpie OAuth「refresh_token_invalidated / Your session has ended」）：换 key 没用，要重新登录。
    test: /sign-in was revoked|revoked.*sign[-_ ]?in|sign in again|refresh_token_invalidated|token_invalidated|session has ended|登录已失效|登录被撤销/i,
    title: "模型登录已失效",
    hint: "服务商登录已过期或被撤销，请到管理后台（模型 / Magpie）重新登录后再试，或先切换到其他模型。",
    retryable: false,
    settingsLink: { to: "/admin/models", label: "模型设置" },
    copyable: true,
  },
  {
    test: /\b401\b|unauthori[sz]ed|invalid[_ ]?api[_ ]?key|incorrect api key|authentication|api key|密钥无效|鉴权/i,
    title: "模型密钥无效或已过期",
    hint: "请检查管理后台中的模型凭据，或切换到其他模型。",
    retryable: false,
    settingsLink: { to: "/admin/models", label: "模型设置" },
    copyable: true,
  },
  {
    test: /\b402\b|insufficient|balance|quota|余额|额度|欠费|billing|credit/i,
    title: "模型额度不足",
    hint: "账户余额或额度已用完。充值后重试，或切换到其他模型。",
    retryable: false,
    settingsLink: { to: "/admin/models", label: "模型设置" },
    copyable: true,
  },
  {
    // 其余的 403：凭据没有这个模型的权限（套餐 / 地区 / 实名各有自己的规则，在前面）。
    test: /\b403\b|forbidden|permission[_ ]?(denied|error)/i,
    title: "模型服务商拒绝了这次请求（403）",
    hint: "当前凭据没有使用这个模型的权限。换一个模型，或请管理员检查模型凭据和套餐。",
    settingsLink: { to: "/admin/models", label: "模型设置" },
    copyable: true,
  },
  {
    test: /\b429\b|rate[_ ]?limit|too many requests|频率|限流/i,
    title: "请求太频繁，被模型服务商限流",
    hint: "稍等片刻再重试，或切换到其他模型。",
  },
  {
    test: /content[_ ]?filter|safety|moderation|sensitive|违规|敏感|审核/i,
    title: "请求被模型的内容安全策略拦截",
    hint: "换个说法再试，或切换到其他模型。",
  },
  {
    test: /context compaction failed|no safe compaction range|上下文压缩未能完成/i,
    title: "上下文压缩未能完成",
    hint: "已保存的对话仍然保留。请换用上下文更大的模型后重试。",
  },
  {
    test: /context[_ ]?length|too long|maximum context|token limit|超出.*长度|上下文/i,
    title: "对话太长，超出了模型的上下文上限",
    hint: "换用上下文更长的模型后重试。",
  },
  {
    // QA1102-14：适配器把 HTTP 400/422（参数非法、格式或附件不被支持）归成 invalid_request——
    // 是这一次请求本身被主模型拒绝，不是模型坏了，不进冷却 / 断路器。
    test: /invalid[_ ]?(request|input|param)|bad request|malformed|\b(400|422)\b/i,
    title: "请求被主模型拒绝",
    hint: "这一轮的请求内容模型不接受（可能是附件或格式不被支持）。换个模型或换种问法再试。",
  },
  {
    test: /timeout|timed out|超时|stopped responding|停止响应|停止了输出|no longer streaming/i,
    title: "模型响应超时",
    hint: "可能是网络或服务商繁忙，稍后重试或切换模型。",
  },
  {
    test: /\b5\d\d\b|bad gateway|service unavailable|overloaded|internal server error|服务不可用|过载/i,
    title: "模型服务暂时不可用",
    hint: "服务商出现故障或过载，稍后重试或切换模型。",
  },
  {
    // 模型服务商回答到一半断开（ClinePass「connection lost mid-reply … GOAWAY」，AI SDK 只剩一句「AI SDK stream error」）。成熟度扫查 F7。
    test: /AI SDK stream error|stream error|connection lost|GOAWAY|server_shutting_down|terminated|premature close|aborted mid/i,
    title: "模型的连接中途断开了",
    hint: "这一轮的回答没写完。点「重试」再来一次；经常这样就换一个模型。",
  },
  {
    test: /连不上 ChisaBot 服务器|这句可能没发出去|和 ChisaBot 服务器的连接断了/i,
    title: "连不上服务器",
    hint: "消息可能还没发出去。检查网络后重新发送。",
    suggestModelSwitch: false,
  },
  {
    test: /failed to fetch|network|ECONN|ENOTFOUND|socket|fetch failed|网络|ERR_TUNNEL|tunnel_connection/i,
    title: "网络连接中断",
    hint: "请检查网络后重试。",
    suggestModelSwitch: false,
  },
  {
    test: /not found|model.*(does not exist|unavailable)|模型不存在|404/i,
    title: "找不到所选模型",
    hint: "该模型可能已下线，请在下方切换模型。",
    retryable: false,
  },
  {
    /*
     * 选中的模型被服务商下线（2026-10-20 线上：space-bunny-free 返回 410
     * 「OpenCode Zen: Model space-bunny-free has been deprecated. Use minimax-m3.1-flash-free instead.」）。
     * 以前这条落到兜底，用户只看到「机器人在回答前停止了」，以为应用坏了——真实原因是模型没了。
     */
    test: /deprecat|retired|已下线|不再提供|no longer (available|supported)/i,
    title: "这个模型已经下线了",
    hint: "服务商不再提供这个模型。点击下方「切换模型」，或展开输入框左下角工具栏点击模型名换一个模型再发。",
    retryable: false,
  },
];

export function friendlyError(raw: string): FriendlyError {
  const detail = raw.trim();
  /*
   * 历史里唯一能看出来的「这一轮没人回答」：最后一条是人发的消息，后面什么都没有（2026-10-20，P1）。
   * 刷新以后 RUN_ERROR 早没了，卡片得靠这个标记重建出来，并给一条能走的下一步。
   */
  if (/^unanswered-turn\b/i.test(detail))
    return {
      title: "这一轮没有收到回答",
      hint: "可能是模型不可用、网络中断，或服务器刚好在重启。点「重试」重发这一条；一直这样就换一个模型。",
      detail: "",
      retryable: true,
      suggestModelSwitch: true,
    };
  // 做到一半就停了（工具出错 / 续轮到上限 / 空回复，DESIGN.md §100）：原因本身已经是给人看的中文，
  // 放在提示里直接显示；放在规则前面，免得里面带的英文原文（如 timeout）被认成「模型超时」。
  if (
    /^机器人(在「[^」]*」这一步出错|做完「[^」]*」之后没有接着做|这一轮没有给出任何回复)/.test(
      detail,
    )
  ) {
    return {
      title: "这一轮没有做完",
      hint: detail,
      detail: "",
      retryable: true,
    };
  }
  if (isAccountQuotaError(detail)) {
    return buildAccountQuotaFriendlyError(detail);
  }
  for (const rule of RULES) {
    if (rule.test.test(detail)) {
      const suggestModelSwitch = rule.suggestModelSwitch !== false;
      const copyable = rule.copyable ?? detail.length > 0;
      return {
        title: rule.title,
        ...(rule.needsModelSetup ? { needsModelSetup: true } : {}),
        ...(rule.hint ? { hint: rule.hint } : {}),
        detail,
        retryable: rule.retryable ?? true,
        ...(suggestModelSwitch ? { suggestModelSwitch: true } : {}),
        ...(rule.settingsLink ? { settingsLink: rule.settingsLink } : {}),
        ...(copyable ? { copyable: true } : {}),
      };
    }
  }
  // Already a short Chinese sentence from this app: show it as the headline itself.
  if (/[\u4e00-\u9fff]/.test(detail) && detail.length <= 60) {
    return { title: detail, detail: "", retryable: true };
  }
  // 一句话都没有收到（模型不可用、这一轮被打断）：别只说「回答前停止了」，给一条能走的下一步。
  return {
    title: "这一轮没有收到回答",
    hint: "可能是模型不可用（例如已下线）或这一轮被打断了。换一个模型再试，或点「重试」。",
    detail,
    retryable: true,
    suggestModelSwitch: true,
    ...(detail.length > 0 ? { copyable: true } : {}),
  };
}
