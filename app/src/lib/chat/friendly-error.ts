import { t } from "@/lib/i18n";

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

  let title = t("friendly.quota.title");
  let subject = t("friendly.quota.subject");
  if (kind === "每日 Token") {
    title = t("friendly.quota.dailyTokenTitle");
    subject = t("friendly.quota.dailyTokenSubject");
  } else if (kind === "每月 Token") {
    title = t("friendly.quota.monthlyTokenTitle");
    subject = t("friendly.quota.monthlyTokenSubject");
  } else if (kind === "每日请求次数") {
    title = t("friendly.quota.dailyRequestsTitle");
    subject = t("friendly.quota.dailyRequestsSubject");
  }

  const ratioPart = ratio ? t("friendly.quota.ratio", { ratio }) : "";
  const resetPart = reset
    ? `，${reset}`
    : kind === "每月 Token"
      ? t("friendly.quota.resetMonthly")
      : t("friendly.quota.resetDefault");

  return {
    title,
    hint: `${subject}${ratioPart}${resetPart}${t("friendly.quota.hintSuffix")}`,
    detail,
    retryable: false,
    suggestModelSwitch: false,
    settingsLink: {
      to: "/settings/quota",
      label: t("friendly.quota.link"),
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
    title: t("friendly.r0.title"),
    hint: t("friendly.r0.hint"),
    retryable: false,
    suggestModelSwitch: false,
    settingsLink: { to: "/admin/models", label: t("friendly.r0.link") },
  },
  {
    test: /\bprivacy-gate:|cannot be masked locally|本地隐私脱敏/i,
    title: t("friendly.r1.title"),
    hint: t("friendly.r1.hint"),
    retryable: false,
    suggestModelSwitch: false,
  },
  {
    test: /不能读取这段对话中的图片/,
    title: t("friendly.r2.title"),
    hint: t("friendly.r2.hint"),
    retryable: false,
  },
  {
    test: /fallback model call failed:|备用模型「[^」]+」请求失败：/i,
    title: t("friendly.r3.title"),
    hint: t("friendly.r3.hint"),
  },
  {
    test: /host gateway outcome is unknown|run is no longer authorized|工具调用没拿到确定结果|这一步可能已经执行|结果尚待核对/i,
    title: t("friendly.r4.title"),
    hint: t("friendly.r4.hint"),
    retryable: false,
    suggestModelSwitch: false,
  },
  {
    // CB-100：服务器在流开始前就连不上智能体运行时（DSH / 远程 AG-UI），发来的 RUN_ERROR。
    // 放在最前面：原因里带的 ConnectionRefused / ECONN 不能被当成「网络连接中断」（那是浏览器这边的网络）。
    test: /智能体运行时无法连接|智能体运行时在开始回答前出错|AGENT_RUNTIME_UNREACHABLE/,
    title: t("friendly.r5.title"),
    hint: t("friendly.r5.hint"),
    suggestModelSwitch: false,
  },
  {
    // 服务端内部 JS / 数据库运行时异常（如 Bun SQL 数组字面量错配、TypeError/ReferenceError、PG 结构错误）：
    // 绝不是模型不可用或被模型拒绝，切换模型无法解决；须放在 malformed / 兜底规则之前避免误导用户。
    test: /\b(?:is not a function|cannot read propert(?:y|ies) of (?:undefined|null)|is not defined|malformed array literal|invalid input syntax for type|relation "[^"]+" does not exist|column "[^"]+" (?:of relation "[^"]+" )?does not exist|database operation exceeded \d+ms|database client is closed)\b/i,
    title: t("friendly.r6.title"),
    hint: t("friendly.r6.hint"),
    retryable: true,
    suggestModelSwitch: false,
    copyable: true,
  },
  {
    test: /实名|real[-_ ]?name|identity verification|realname|未认证|身份认证/i,
    title: t("friendly.r7.title"),
    hint: t("friendly.r7.hint"),
    retryable: false,
  },
  {
    // #416 返修（历史备注，出自已移除的 Hermes 适配器）：403 不一定是密钥问题，服务商也用 403 表示「不向这个国家 / 地区提供服务」，看错误 body 认出来后发这句。
    test: /unsupported[_ ]?(region|country)|region not supported|不支持.*地区|地区限制/i,
    title: t("friendly.r8.title"),
    hint: t("friendly.r8.hint"),
    retryable: false,
  },
  {
    /*
     * 2026-11-09 线上：ClinePass 返回 403「the user is not subscribed to required model plan」——选的模型
     * 不在账号订阅的套餐里。以前没有规则认它，落到兜底，用户只看到「这一轮没有收到回答」，不知道是套餐问题。
     */
    test: /ClinePass[\s\S]*(not subscribed|required model plan)|(not subscribed|required model plan)[\s\S]*ClinePass/i,
    title: t("friendly.r9.title"),
    hint: t("friendly.r9.hint"),
  },
  {
    test: /not subscribed|required (model )?plan|subscription (is )?required|未订阅|需要订阅/i,
    title: t("friendly.r10.title"),
    hint: t("friendly.r10.hint"),
  },
  {
    // 服务商撤掉了登录态（如「sign-in was revoked; sign in again」或 Magpie OAuth「refresh_token_invalidated / Your session has ended」）：换 key 没用，要重新登录。
    test: /sign-in was revoked|revoked.*sign[-_ ]?in|sign in again|refresh_token_invalidated|token_invalidated|session has ended|登录已失效|登录被撤销/i,
    title: t("friendly.r11.title"),
    hint: t("friendly.r11.hint"),
    retryable: false,
    settingsLink: {
      to: "/admin/models",
      label: t("friendly.link.modelSettings"),
    },
    copyable: true,
  },
  {
    test: /\b401\b|unauthori[sz]ed|invalid[_ ]?api[_ ]?key|incorrect api key|authentication|api key|密钥无效|鉴权/i,
    title: t("friendly.r12.title"),
    hint: t("friendly.r12.hint"),
    retryable: false,
    settingsLink: {
      to: "/admin/models",
      label: t("friendly.link.modelSettings"),
    },
    copyable: true,
  },
  {
    test: /\b402\b|insufficient|balance|quota|余额|额度|欠费|billing|credit/i,
    title: t("friendly.r13.title"),
    hint: t("friendly.r13.hint"),
    retryable: false,
    settingsLink: {
      to: "/admin/models",
      label: t("friendly.link.modelSettings"),
    },
    copyable: true,
  },
  {
    // 其余的 403：凭据没有这个模型的权限（套餐 / 地区 / 实名各有自己的规则，在前面）。
    test: /\b403\b|forbidden|permission[_ ]?(denied|error)/i,
    title: t("friendly.r14.title"),
    hint: t("friendly.r14.hint"),
    settingsLink: {
      to: "/admin/models",
      label: t("friendly.link.modelSettings"),
    },
    copyable: true,
  },
  {
    test: /\b429\b|rate[_ ]?limit|too many requests|频率|限流/i,
    title: t("friendly.r15.title"),
    hint: t("friendly.r15.hint"),
  },
  {
    test: /content[_ ]?filter|safety|moderation|sensitive|违规|敏感|审核/i,
    title: t("friendly.r16.title"),
    hint: t("friendly.r16.hint"),
  },
  {
    test: /context compaction failed|no safe compaction range|上下文压缩未能完成/i,
    title: t("friendly.r17.title"),
    hint: t("friendly.r17.hint"),
  },
  {
    test: /context[_ ]?length|too long|maximum context|token limit|超出.*长度|上下文/i,
    title: t("friendly.r18.title"),
    hint: t("friendly.r18.hint"),
  },
  {
    // QA1102-14：适配器把 HTTP 400/422（参数非法、格式或附件不被支持）归成 invalid_request——
    // 是这一次请求本身被主模型拒绝，不是模型坏了，不进冷却 / 断路器。
    test: /invalid[_ ]?(request|input|param)|bad request|malformed|\b(400|422)\b/i,
    title: t("friendly.r19.title"),
    hint: t("friendly.r19.hint"),
  },
  {
    test: /timeout|timed out|超时|stopped responding|停止响应|停止了输出|no longer streaming/i,
    title: t("friendly.r20.title"),
    hint: t("friendly.r20.hint"),
  },
  {
    test: /\b5\d\d\b|bad gateway|service unavailable|overloaded|internal server error|服务不可用|过载/i,
    title: t("friendly.r21.title"),
    hint: t("friendly.r21.hint"),
  },
  {
    // 模型服务商回答到一半断开（ClinePass「connection lost mid-reply … GOAWAY」，AI SDK 只剩一句「AI SDK stream error」）。成熟度扫查 F7。
    test: /AI SDK stream error|stream error|connection lost|GOAWAY|server_shutting_down|terminated|premature close|aborted mid/i,
    title: t("friendly.r22.title"),
    hint: t("friendly.r22.hint"),
  },
  {
    test: /连不上 ChisaBot 服务器|这句可能没发出去|和 ChisaBot 服务器的连接断了/i,
    title: t("friendly.r23.title"),
    hint: t("friendly.r23.hint"),
    suggestModelSwitch: false,
  },
  {
    test: /failed to fetch|network|ECONN|ENOTFOUND|socket|fetch failed|网络|ERR_TUNNEL|tunnel_connection/i,
    title: t("friendly.r24.title"),
    hint: t("friendly.r24.hint"),
    suggestModelSwitch: false,
  },
  {
    test: /not found|model.*(does not exist|unavailable)|模型不存在|404/i,
    title: t("friendly.r25.title"),
    hint: t("friendly.r25.hint"),
    retryable: false,
  },
  {
    /*
     * 选中的模型被服务商下线（2026-10-20 线上：space-bunny-free 返回 410
     * 「OpenCode Zen: Model space-bunny-free has been deprecated. Use minimax-m3.1-flash-free instead.」）。
     * 以前这条落到兜底，用户只看到「机器人在回答前停止了」，以为应用坏了——真实原因是模型没了。
     */
    test: /deprecat|retired|已下线|不再提供|no longer (available|supported)/i,
    title: t("friendly.r26.title"),
    hint: t("friendly.r26.hint"),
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
      title: t("friendly.unanswered.title"),
      hint: t("friendly.unanswered.hint"),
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
      title: t("friendly.unfinished.title"),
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
    title: t("friendly.unanswered.title"),
    hint: t("friendly.fallback.hint"),
    detail,
    retryable: true,
    suggestModelSwitch: true,
    ...(detail.length > 0 ? { copyable: true } : {}),
  };
}
