export type TurnAudience = "direct" | "group";
export type TurnSurface = "web" | "im";
export type ConversationTrigger = "message" | "schedule" | "wake_up";
export type InternalTrigger = "worker" | "subagent" | "system";
export type GroupTriggerMode = "summoned" | "policy_allowed" | "skip";

export type TurnContext =
  | {
      kind: "conversation";
      audience: TurnAudience;
      surface: TurnSurface;
      trigger: ConversationTrigger;
      conversationId: string;
      imPlatform?: string;
      isOwnerPrivate?: boolean;
      groupTriggerMode?: GroupTriggerMode;
    }
  | {
      kind: "internal";
      trigger: InternalTrigger;
      conversationId?: string;
    };

export interface TurnIngressFacts {
  kind?: "conversation" | "internal";
  audience?: TurnAudience;
  surface?: TurnSurface;
  trigger?: ConversationTrigger | InternalTrigger;
  conversationId?: string;
  threadId?: string;
  channelId?: string;
  imPlatform?: string;
  isGroupChat?: boolean;
  chatType?: string;
  isOwnerPrivate?: boolean;
  imUntrustedScope?: boolean;
  groupTriggerMode?: GroupTriggerMode;
  isSummoned?: boolean;
  policyAllowed?: boolean;
  isSchedule?: boolean;
  isWakeUp?: boolean;
  isWorker?: boolean;
  isSubagent?: boolean;
  forwardedProps?: unknown;
}

type ForwardedPropsShape = {
  isGroupChat?: unknown;
  groupChat?: unknown;
  chatType?: unknown;
  channelKind?: unknown;
  chisabotGroup?: unknown;
  chisabotIm?: { connectionId?: unknown; platform?: unknown } | unknown;
  imUntrustedScope?: unknown;
  chisabotSchedule?: unknown;
  chisabotWakeUp?: unknown;
  chisabotWorker?: unknown;
  chisabotSubagent?: unknown;
};

function asPropsRecord(raw: unknown): ForwardedPropsShape | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as ForwardedPropsShape;
}

function hasGroupForwardedProp(props: ForwardedPropsShape | null): boolean {
  if (!props) return false;
  if (props.isGroupChat === true || props.groupChat === true) return true;
  if (props.chatType === "group" || props.channelKind === "group") return true;
  return (
    props.chisabotGroup !== undefined &&
    props.chisabotGroup !== null &&
    props.chisabotGroup !== false
  );
}

/** 将各入口（Web、群聊、IM、Schedule、WakeUp、Worker）事实统一归一为可辨识联合 `TurnContext`。 */
export function resolveTurnContext(input: TurnIngressFacts): TurnContext {
  const props = asPropsRecord(input.forwardedProps);
  const rawConvId =
    input.conversationId ?? input.threadId ?? input.channelId ?? "";
  const conversationId =
    typeof rawConvId === "string" ? rawConvId.trim() : "";

  const isInternal =
    input.kind === "internal" ||
    input.isWorker === true ||
    input.isSubagent === true ||
    input.trigger === "worker" ||
    input.trigger === "subagent" ||
    input.trigger === "system" ||
    Boolean(props?.chisabotWorker) ||
    Boolean(props?.chisabotSubagent) ||
    conversationId.startsWith("worker-");

  if (isInternal) {
    const trigger: InternalTrigger =
      input.trigger === "subagent" ||
      input.isSubagent === true ||
      props?.chisabotSubagent
        ? "subagent"
        : input.trigger === "system"
          ? "system"
          : "worker";
    return {
      kind: "internal",
      trigger,
      ...(conversationId ? { conversationId } : {}),
    };
  }

  const imObj =
    props?.chisabotIm &&
    typeof props.chisabotIm === "object" &&
    !Array.isArray(props.chisabotIm)
      ? (props.chisabotIm as { platform?: unknown })
      : null;

  const imPlatformRaw =
    typeof input.imPlatform === "string"
      ? input.imPlatform
      : typeof imObj?.platform === "string"
        ? imObj.platform
        : "";
  const imPlatform = imPlatformRaw.trim();

  const surface: TurnSurface =
    input.surface === "im" || imPlatform.length > 0 || imObj
      ? "im"
      : "web";

  const chatTypeRaw =
    typeof input.chatType === "string"
      ? input.chatType
      : typeof props?.chatType === "string"
        ? props.chatType
        : "";
  const audience: TurnAudience =
    input.audience === "group" ||
    input.isGroupChat === true ||
    chatTypeRaw === "group" ||
    hasGroupForwardedProp(props)
      ? "group"
      : "direct";

  const trigger: ConversationTrigger =
    input.isWakeUp === true ||
    input.trigger === "wake_up" ||
    props?.chisabotWakeUp
      ? "wake_up"
      : input.isSchedule === true ||
          input.trigger === "schedule" ||
          props?.chisabotSchedule
        ? "schedule"
        : "message";

  const untrustedIm =
    input.imUntrustedScope === true || props?.imUntrustedScope === true;
  const isOwnerPrivate =
    typeof input.isOwnerPrivate === "boolean"
      ? input.isOwnerPrivate
      : untrustedIm
        ? false
        : audience === "group"
          ? false
          : surface === "web"
            ? true
            : undefined;

  let groupTriggerMode: GroupTriggerMode | undefined;
  if (audience === "group") {
    if (input.groupTriggerMode) {
      groupTriggerMode = input.groupTriggerMode;
    } else if (input.isSummoned === true) {
      groupTriggerMode = "summoned";
    } else if (input.policyAllowed === true) {
      groupTriggerMode = "policy_allowed";
    } else if (input.isSummoned === false && input.policyAllowed === false) {
      groupTriggerMode = "skip";
    }
  }

  return {
    kind: "conversation",
    audience,
    surface,
    trigger,
    conversationId,
    ...(imPlatform ? { imPlatform } : {}),
    ...(isOwnerPrivate !== undefined ? { isOwnerPrivate } : {}),
    ...(groupTriggerMode !== undefined ? { groupTriggerMode } : {}),
  };
}

export function isGroupTurnContext(ctx: TurnContext): boolean {
  return ctx.kind === "conversation" && ctx.audience === "group";
}

export function isImTurnContext(ctx: TurnContext): boolean {
  return ctx.kind === "conversation" && ctx.surface === "im";
}

/** 按 `TurnContext` 生成场景边界说明，约束渠道形态、群聊克制与静默标记。 */
export function chatScopeGuidance(ctx: TurnContext): string {
  if (ctx.kind === "internal") {
    if (ctx.trigger === "subagent") {
      return "当前回合：后台子代理任务。专注完成交办事项并返回核验过的事实结果，不写寒暄或过程废话。";
    }
    if (ctx.trigger === "worker") {
      return "当前回合：后台工作任务。直接交付任务结果与关键结论，保持简洁客观。";
    }
    return "当前回合：内部系统任务。直接输出清晰客观的结果。";
  }

  const lines: string[] = [];

  if (ctx.audience === "group") {
    const modeNote =
      ctx.groupTriggerMode === "policy_allowed"
        ? "当前未被直接点名，确无补充价值时仅输出 [PASS]。"
        : "若确实无需插话，仅输出 [PASS]。";
    lines.push(
      `当前场景：群聊对话。保持短平快、不抢话，不擅自新建看板或派发长后台任务；正文中提及成员名称仅作文本展示；严禁泄露主人私密记忆或个人隐私。${modeNote}`,
    );
  } else {
    lines.push(
      ctx.surface === "im"
        ? `当前场景：${ctx.imPlatform ? `${ctx.imPlatform} ` : ""}IM 私聊。`
        : "当前场景：网页私聊。",
    );
  }

  if (ctx.surface === "im") {
    lines.push(
      "IM 输出降级：仅使用自然段落、列表等简洁文本，禁止输出网页专属卡片或站内相对路径链接。",
    );
    if (ctx.isOwnerPrivate === false) {
      lines.push(
        "对方非主人本人私聊：禁止操作主人设备、泄露私密记忆或触发敏感管理操作。",
      );
    }
  }

  if (ctx.trigger === "schedule") {
    lines.push(
      "触发来源：定时任务。有实质动态或待办才提醒；巡检确认无新动态且无需打扰用户时，仅输出 ⟦chisabot:silent⟧。",
    );
  } else if (ctx.trigger === "wake_up") {
    lines.push(
      "触发来源：延时跟进唤醒。先核查最新进展并简短汇报；若确认暂无变化且无需打扰用户，仅输出 NO_REPLY。",
    );
  }

  return lines.join("\n");
}
