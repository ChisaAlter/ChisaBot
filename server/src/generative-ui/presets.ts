import { buildVaultRequestSpec } from "../../../shared/json-render/vault-spec";
import type { VaultRequestViewV2 } from "../../../shared/vault";

/** 纯 JSON Spec 结构（只用现有 catalog 组件，兼容 json-render 0.21.3 与 0.24.0）。 */
export type PresetSpec = {
  root: string;
  elements: Record<
    string,
    {
      type: string;
      props: Record<string, unknown>;
      children?: string[];
      on?: Record<string, unknown>;
    }
  >;
  state?: Record<string, unknown>;
};

export type ModelOption = { id: string; label?: string };

export const IMA_CREDENTIAL_TEMPLATE_ID = "vault.credential.ima";

/**
 * 系统凭据视图预设与前端挂载共用 shared/json-render/vault-spec.ts 唯一模板构造器，
 * 后端不再保留第二份凭据卡片 spec 拼装实现（删旧收口，契约字段与标签完全同源）。
 */
export function buildImaCredentialPresetSpec(
  view: VaultRequestViewV2 | null,
): PresetSpec {
  return buildVaultRequestSpec(view) as unknown as PresetSpec;
}

export function buildVaultCredentialPresetSpec(
  view: VaultRequestViewV2 | null,
  forceIma = false,
): PresetSpec {
  const effective: VaultRequestViewV2 | null =
    forceIma && view ? { ...view, service: "ima" } : view;
  return buildVaultRequestSpec(effective) as unknown as PresetSpec;
}

function modelOptions(models: readonly ModelOption[]) {
  return models.map((m) => ({ label: m.label || m.id, value: m.id }));
}

function validModels(models: readonly ModelOption[]): ModelOption[] {
  return models.filter(
    (m) => typeof m.id === "string" && m.id.trim().length > 0,
  );
}

/** 模型 401/密钥无效或额度不足预设：换当前 Bot 模型（agentModel + update_setting），绝不走聊天收 key。 */
export function buildModelAuthFailureSpec(options: {
  reason: "auth" | "quota";
  models: readonly ModelOption[];
  currentModel?: string | null;
  agentName?: string;
}): PresetSpec {
  const models = validModels(options.models);
  const initial =
    (options.currentModel && models.some((m) => m.id === options.currentModel)
      ? options.currentModel
      : models[0]?.id) ?? "";
  const title =
    options.reason === "auth"
      ? "当前模型密钥无效或鉴权失败"
      : "当前模型额度不足，需要更换模型";
  const description =
    options.reason === "auth"
      ? "平台返回了 401 / 模型鉴权失败。可以直接换用下方可选列表里的其它模型立即继续（发 API Key 给机器人也不会写进这里）。"
      : "平台返回了额度不足（insufficient_quota / billing）。可以直接换用下方可选列表里的其它模型继续。";
  return {
    root: "root",
    elements: {
      root: {
        type: "Card",
        props: {
          title: options.agentName ? `${options.agentName}：${title}` : title,
          description,
          tone: "warn",
          icon: "settings",
        },
        children: ["failure_status", "model_select", "actions_row"],
      },
      failure_status: {
        type: "Status",
        props: {
          label: options.reason === "auth" ? "模型鉴权未通过" : "模型额度不足",
          tone: "warn",
        },
      },
      model_select: {
        type: "Select",
        props: {
          label: "选择可用模型（agentModel）",
          value: { $bindState: "/form/agentModel" },
          options: modelOptions(models),
          placeholder: models.length ? undefined : "暂无可选模型",
        },
      },
      actions_row: {
        type: "Stack",
        props: { direction: "horizontal", gap: "sm", justify: "end" },
        children: ["save_model_button", "retry_button"],
      },
      save_model_button: {
        type: "Button",
        props: {
          label: "保存模型设置",
          variant: "primary",
          feedback: {
            pending: "保存中…",
            success: "已保存",
            error: "保存失败",
          },
        },
        on: {
          press: {
            action: "update_setting",
            params: {
              settingKey: "agentModel",
              value: { $bindState: "/form/agentModel" },
            },
          },
        },
      },
      retry_button: {
        type: "Button",
        props: {
          label: "换好模型后重试刚才任务",
          variant: "secondary",
          ask: "请换好可用模型后重试刚才失败的请求。",
        },
      },
    },
    state: { form: { agentModel: initial } },
  };
}

/** 当前模型不支持图像 / 缺识图模型预设：换 agentModel，或在 admin+openai 条件下提供 visionScenarioModel。 */
export function buildVisionModelPresetSpec(options: {
  models: readonly ModelOption[];
  visionModels?: readonly ModelOption[];
  isAdmin: boolean;
  provider?: string | null;
  currentModel?: string | null;
}): PresetSpec {
  const models = validModels(options.models);
  const visionModels = validModels(options.visionModels ?? options.models);
  const allowVisionScenario =
    options.isAdmin === true &&
    options.provider === "openai" &&
    visionModels.length > 0;

  const elements: PresetSpec["elements"] = {
    root: {
      type: "Card",
      props: {
        title: "当前模型不支持图像理解，请选择识图模型",
        description:
          "这张图片需要支持视觉输入的模型才能读取。在下方选择并保存模型设置（不会发送聊天消息），保存后点重试继续。",
        tone: "warn",
        icon: "settings",
      },
      children: [
        "vision_status",
        "model_select",
        "save_model_button",
        ...(allowVisionScenario
          ? ["vision_model_select", "save_vision_button"]
          : []),
        "retry_button",
      ],
    },
    vision_status: {
      type: "Status",
      props: { label: "当前模型缺少图像能力", tone: "warn" },
    },
    model_select: {
      type: "Select",
      props: {
        label: "当前 Bot 对话模型（agentModel）",
        value: { $bindState: "/form/agentModel" },
        options: modelOptions(models),
      },
    },
    save_model_button: {
      type: "Button",
      props: { label: "保存对话模型", variant: "primary" },
      on: {
        press: {
          action: "update_setting",
          params: {
            settingKey: "agentModel",
            value: { $bindState: "/form/agentModel" },
          },
        },
      },
    },
    retry_button: {
      type: "Button",
      props: {
        label: "已保存模型，重试图像任务",
        variant: "secondary",
        ask: "模型已切换，请重新尝试处理刚才的图片任务。",
      },
    },
  };

  const stateForm: Record<string, string> = {
    agentModel:
      (options.currentModel && models.some((m) => m.id === options.currentModel)
        ? options.currentModel
        : models[0]?.id) ?? "",
  };

  if (allowVisionScenario) {
    stateForm.visionScenarioModel = visionModels[0]?.id ?? "";
    elements.vision_model_select = {
      type: "Select",
      props: {
        label: "识图场景专用模型（管理员，仅影响 vision 场景）",
        value: { $bindState: "/form/visionScenarioModel" },
        options: modelOptions(visionModels),
      },
    };
    elements.save_vision_button = {
      type: "Button",
      props: { label: "保存识图场景模型", variant: "secondary" },
      on: {
        press: {
          action: "update_setting",
          params: {
            settingKey: "visionScenarioModel",
            value: { $bindState: "/form/visionScenarioModel" },
          },
        },
      },
    };
  }

  return {
    root: "root",
    elements,
    state: { form: stateForm },
  };
}
