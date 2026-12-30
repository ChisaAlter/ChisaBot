import { z } from "zod";
import {
  inspectRenderUiSpec,
  parseRenderUiSpec,
  type RenderUiValidation,
} from "../../../shared/json-render/catalog";
import { NOTIFICATION_SOUNDS } from "../../../shared/notifications";
import { looksLikePlaintextSecret } from "../lib/redact";

const MODEL_KEY_PATTERN = /^\S{1,256}$/;

/**
 * `update_setting` 12 项白名单精确值 schema（冻结契约 updateSettingWhitelist）。
 * 永久禁入：approvalEnabled / approvalAutoReview / 权限模式 / 沙箱 / 账户鉴权 / 服务器地址 / 密钥 token password 类 key。
 */
export const SETTING_VALUE_SCHEMAS = {
  busySendMode: z.enum(["smart", "queue"]),
  notificationFrequency: z.enum(["every-reply", "task-complete", "muted"]),
  notificationSound: z.enum(NOTIFICATION_SOUNDS),
  messageListEmphasis: z.enum(["thread", "agent"]),
  continueUnfinishedWork: z.boolean(),
  mainBotId: z.string().min(1).max(200).nullable(),
  primaryAgentId: z.string().min(1).max(200),
  agentModel: z
    .string()
    .regex(MODEL_KEY_PATTERN)
    .refine((v) => !/\s/.test(v)),
  visionScenarioModel: z
    .string()
    .regex(MODEL_KEY_PATTERN)
    .refine((v) => !/\s/.test(v)),
  composerEnabled: z.boolean(),
  desktopNotificationsEnabled: z.boolean(),
  notificationExcerptEnabled: z.boolean(),
} as const;

export type SettingKey = keyof typeof SETTING_VALUE_SCHEMAS;
export const SETTING_WHITELIST = Object.keys(SETTING_VALUE_SCHEMAS) as [
  SettingKey,
  ...SettingKey[],
];

const DYNAMIC_KEYS = new Set(["$state", "$bindState", "$template"]);

function isDynamic(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).some((k) => DYNAMIC_KEYS.has(k))
  );
}

function isBindStateOnly(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "$bindState" &&
    typeof (value as { $bindState?: unknown }).$bindState === "string"
  );
}

type BindingStep = {
  action?: unknown;
  params?: unknown;
};

function collectSteps(binding: unknown, out: BindingStep[]): void {
  if (Array.isArray(binding)) {
    for (const b of binding) collectSteps(b, out);
    return;
  }
  if (!binding || typeof binding !== "object") return;
  const b = binding as Record<string, unknown>;
  out.push(b);
  for (const chainKey of ["onSuccess", "onError"]) {
    const chain = b[chainKey];
    if (chain) collectSteps(chain, out);
  }
}

function elementActions(el: { on?: unknown }): string[] {
  if (!el.on || typeof el.on !== "object" || Array.isArray(el.on)) return [];
  const steps: BindingStep[] = [];
  for (const v of Object.values(el.on as Record<string, unknown>)) {
    collectSteps(v, steps);
  }
  return steps
    .map((s) => s.action)
    .filter((a): a is string => typeof a === "string");
}

export type SpecSafetyOptions = {
  allowSystemSecretTemplate?: boolean;
  /** 传入时校验 agentModel / visionScenarioModel 字面量必须在真实可选模型列表内。 */
  allowedModelIds?: readonly string[];
  /** 非 admin 或 provider 非 openai 时禁用 visionScenarioModel。 */
  isAdmin?: boolean;
  connectionProvider?: string | null;
};

type RawElement = {
  type?: unknown;
  props?: Record<string, unknown>;
  children?: unknown;
  on?: unknown;
};

function walkSpecSafety(input: unknown, options: SpecSafetyOptions): string[] {
  const allowSecret = options.allowSystemSecretTemplate === true;
  const spec = parseRenderUiSpec(input);
  if (!spec?.elements || typeof spec.elements !== "object") {
    return [
      "[MISSING_SPEC] /spec: 需要可解析的 json-render spec（root + elements）。",
    ];
  }
  const elements = spec.elements as unknown as Record<string, RawElement>;
  const issues: string[] = [];
  const secretInputKeys: string[] = [];
  const sendMessageKeys: string[] = [];

  for (const [key, el] of Object.entries(elements)) {
    if (!el || typeof el !== "object") continue;
    const props = (el.props ?? {}) as Record<string, unknown>;
    const actions = elementActions(el);

    if (el.type === "Input") {
      const isSecretInput = props.secret === true || props.type === "password";
      if (isSecretInput) {
        secretInputKeys.push(key);
        if (!allowSecret) {
          issues.push(
            `[FORBID_SECRET_INPUT] /elements/${key}/props/type: 模型视图禁止使用 password 或 secret 输入框，凭据只能由系统凭据模板收集。`,
          );
        }
        if (
          "value" in props &&
          props.value !== undefined &&
          props.value !== null
        ) {
          issues.push(
            `[SECRET_INPUT_BINDING] /elements/${key}/props/value: secret/password 输入框禁止传 value，必须保持非受控。`,
          );
        }
        if (props.multiline === true) {
          issues.push(
            `[SECRET_INPUT_BINDING] /elements/${key}/props/multiline: secret/password 输入框不能是多行输入。`,
          );
        }
        const fieldId = props.fieldId;
        if (allowSecret && typeof fieldId !== "string") {
          issues.push(
            `[MISSING_FIELD_ID] /elements/${key}/props/fieldId: 系统凭据模板的 secret 输入必须指定 fieldId。`,
          );
        }
      }
    }

    if (
      (actions.includes("save_secret") || actions.includes("update_setting")) &&
      typeof props.ask === "string" &&
      props.ask.length > 0
    ) {
      issues.push(
        `[CONFLICT_BUTTON_ACTION] /elements/${key}/props/ask: 绑定 save_secret 或 update_setting 的按钮禁止同时设置 ask。`,
      );
    }
    if (typeof props.ask === "string" && looksLikePlaintextSecret(props.ask)) {
      issues.push(
        `[FORBID_PLAIN_SECRET_TEXT] /elements/${key}/props/ask: ask 文本疑似包含密钥，已拒绝显示。`,
      );
    }

    const onObj =
      el.on && typeof el.on === "object" && !Array.isArray(el.on)
        ? (el.on as Record<string, unknown>)
        : {};
    for (const [event, value] of Object.entries(onObj)) {
      const steps: BindingStep[] = [];
      collectSteps(value, steps);
      for (const step of steps) {
        if (step.action === undefined) continue;
        const action = step.action;
        const pathBase = `/elements/${key}/on/${event}/params`;
        const given =
          step.params &&
          typeof step.params === "object" &&
          !Array.isArray(step.params)
            ? (step.params as Record<string, unknown>)
            : {};

        if (action === "save_secret") {
          if (!allowSecret) {
            issues.push(
              `[FORBID_SAVE_SECRET] ${pathBase}: 模型 render_ui 禁止使用 save_secret 动作，凭据收集只能由系统凭据模板发起。`,
            );
          }
          const extraKeys = Object.keys(given).filter(
            (k) => k !== "requestId" && k !== "intent",
          );
          if (extraKeys.length > 0) {
            issues.push(
              `[INVALID_ACTION_PARAM] ${pathBase}: save_secret 不支持额外参数（绝不传 values）。`,
            );
          }
          if (
            typeof given.requestId !== "string" ||
            given.requestId.length < 1 ||
            given.requestId.length > 200 ||
            isDynamic(given.requestId)
          ) {
            issues.push(
              `[INVALID_ACTION_PARAM] ${pathBase}/requestId: save_secret.requestId 必须是固定字符串字面量。`,
            );
          }
          if (
            given.intent !== undefined &&
            given.intent !== "save" &&
            given.intent !== "cancel"
          ) {
            issues.push(
              `[INVALID_ACTION_PARAM] ${pathBase}/intent: save_secret.intent 只能是 save 或 cancel。`,
            );
          }
        }

        if (action === "send_message") {
          sendMessageKeys.push(`${key}:${pathBase}`);
          if ("includeState" in given && given.includeState != null) {
            issues.push(
              `[FORBID_INCLUDE_STATE] ${pathBase}/includeState: send_message 禁止携带 includeState，禁止把 state 拼进聊天消息。`,
            );
          }
          if (given.text !== undefined) {
            if (typeof given.text !== "string" || isDynamic(given.text)) {
              issues.push(
                `[FORBID_DYNAMIC_SEND_TEXT] ${pathBase}/text: send_message.text 只能是固定纯文字字面量，禁止引用 state、表单值或模板。`,
              );
            } else if (looksLikePlaintextSecret(given.text)) {
              issues.push(
                `[FORBID_PLAIN_SECRET_TEXT] ${pathBase}/text: 文本疑似包含明文密钥，禁止通过 send_message 发送。`,
              );
            }
          }
        }

        if (action === "update_setting") {
          const settingKey = given.settingKey;
          if (
            typeof settingKey !== "string" ||
            isDynamic(settingKey) ||
            !Object.hasOwn(SETTING_VALUE_SCHEMAS, settingKey)
          ) {
            issues.push(
              `[INVALID_SETTING_KEY] ${pathBase}/settingKey: settingKey 不在 12 项白名单内（审批/权限/密钥/账户类设置永久禁入）。`,
            );
            continue;
          }
          const key = settingKey as SettingKey;
          if (key === "visionScenarioModel") {
            if (options.isAdmin === false) {
              issues.push(
                `[INVALID_SETTING_KEY] ${pathBase}/settingKey: 非管理员不能使用 visionScenarioModel，请改用 agentModel。`,
              );
            }
            if (
              options.connectionProvider != null &&
              options.connectionProvider !== "openai"
            ) {
              issues.push(
                `[INVALID_SETTING_KEY] ${pathBase}/settingKey: 当前连接协议非 openai，不能使用 visionScenarioModel，请改用 agentModel。`,
              );
            }
          }
          const value = given.value;
          if (value === undefined) {
            issues.push(
              `[INVALID_SETTING_VALUE] ${pathBase}/value: update_setting 必须提供 value。`,
            );
          } else if (isDynamic(value)) {
            if (!isBindStateOnly(value)) {
              issues.push(
                `[INVALID_SETTING_VALUE] ${pathBase}/value: update_setting.value 动态绑定只支持 $bindState。`,
              );
            } else {
              const path = String((value as { $bindState: string }).$bindState);
              if (/secret|password|token|apikey/i.test(path)) {
                issues.push(
                  `[INVALID_SETTING_VALUE] ${pathBase}/value: 禁止把密钥字段路径绑定到 update_setting。`,
                );
              }
            }
          } else {
            const parsed = SETTING_VALUE_SCHEMAS[key].safeParse(value);
            if (!parsed.success) {
              issues.push(
                `[INVALID_SETTING_VALUE] ${pathBase}/value: 设置项 ${key} 的值不符合枚举或类型要求。`,
              );
            } else if (
              (key === "agentModel" || key === "visionScenarioModel") &&
              options.allowedModelIds &&
              !options.allowedModelIds.includes(value as string)
            ) {
              issues.push(
                `[INVALID_MODEL_ID] ${pathBase}/value: 模型 id 不在当前真实可选模型列表内。`,
              );
            }
          }
          for (const extra of Object.keys(given)) {
            if (extra !== "settingKey" && extra !== "value") {
              issues.push(
                `[INVALID_ACTION_PARAM] ${pathBase}/${extra}: update_setting 不支持额外参数 ${extra}。`,
              );
            }
          }
        }
      }
    }
  }

  if (secretInputKeys.length > 0 && sendMessageKeys.length > 0) {
    issues.push(
      `[FORBID_SECRET_FORM_SEND_MESSAGE] /elements/${secretInputKeys[0]}: 含 password/secret 输入的视图禁止绑定 send_message（${sendMessageKeys[0]}）。`,
    );
  }
  return issues;
}

/**
 * 模型 `render_ui` 专用严格校验（默认 allowSystemSecretTemplate=false）：
 * 合并共享 catalog 结构校验 + 服务端同源安全规则 + `looksLikePlaintextSecret` 拦截。
 * 永不改 `shared/json-render/catalog.ts`，也绝不把密钥明文回显到 issues。
 */
export function inspectModelRenderUiSpec(
  input: unknown,
  options: Omit<SpecSafetyOptions, "allowSystemSecretTemplate"> = {},
): RenderUiValidation {
  const base = inspectRenderUiSpec(input);
  const extra = walkSpecSafety(input, {
    ...options,
    allowSystemSecretTemplate: false,
  });
  // update_setting / save_secret 由上面冻结契约同源规则做精确参数校验；
  // 在 G0 合并前 main catalog 尚未收录这两个动作名时，避免把「旧目录未收录」误报成模型写错动作。
  const baseIssues = base.ok
    ? []
    : base.issues.filter(
        (issue) =>
          !(
            issue.includes("[UNKNOWN_ACTION]") &&
            (issue.includes('"update_setting"') ||
              issue.includes('"save_secret"'))
          ),
      );
  const issues = [...new Set([...extra, ...baseIssues])].slice(0, 20);
  if (issues.length > 0) return { ok: false, issues };
  if (base.ok) return base;
  const parsed = parseRenderUiSpec(input);
  if (!parsed) {
    return { ok: false, issues: base.issues.slice(0, 20) };
  }
  return {
    ok: true,
    spec: parsed,
    elementCount: Object.keys(parsed.elements ?? {}).length,
  };
}

/** 后端系统预设模板自检（系统凭据模板内部使用；绝不开放给模型 render_ui）。 */
export function inspectSystemRenderUiSpec(
  input: unknown,
  options: Omit<SpecSafetyOptions, "allowSystemSecretTemplate"> = {},
): { ok: true } | { ok: false; issues: string[] } {
  const issues = walkSpecSafety(input, {
    ...options,
    allowSystemSecretTemplate: true,
  });
  return issues.length > 0 ? { ok: false, issues } : { ok: true };
}
