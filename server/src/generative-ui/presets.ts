import type { VaultRequestViewV2 } from "../../../shared/vault";
import {
  IMA_AGENT_INTERFACE_URL,
  IMA_BUSINESS_TITLE,
  IMA_DESCRIPTION,
  IMA_VAULT_FIELDS,
} from "../vault/presets";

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

function isImaView(view: VaultRequestViewV2 | null): boolean {
  return (
    !!view &&
    (view.service === "ima" ||
      view.name === "ima" ||
      view.name === "ima_client_id" ||
      view.name === "ima_api_key")
  );
}

function terminalStatusLabel(view: VaultRequestViewV2): string {
  if (view.status === "filled" || view.outcome === "filled") return "已保存";
  if (view.outcome === "stopped") return "已停止";
  if (view.outcome === "invalidated") return "已失效";
  if (view.outcome === "user_cancelled" || view.status === "cancelled")
    return "已取消";
  if (view.status === "expired" || view.outcome === "expired") return "已过期";
  return "已结束";
}

function continuationLabel(state: string | null): string | null {
  if (!state) return null;
  switch (state) {
    case "running":
      return "正在继续原任务…";
    case "queued":
      return "已排队继续原任务…";
    default:
      return null;
  }
}

/**
 * 系统凭据视图预设（模板 ID `vault.credential.ima`）：
 * 与前端共享模板同一契约字段（requestId、fields、summary），只用现有 catalog 组件。
 * pending 显示固定密码框与 save_secret 保存/取消按钮；非 pending 只显示后端 summary 与状态；
 * view 为 null 只读显示「历史密钥请求（已结束）」。
 */
export function buildImaCredentialPresetSpec(
  view: VaultRequestViewV2 | null,
): PresetSpec {
  return buildVaultCredentialPresetSpec(view, true);
}

export function buildVaultCredentialPresetSpec(
  view: VaultRequestViewV2 | null,
  forceIma = false,
): PresetSpec {
  if (!view) {
    return {
      root: "root",
      elements: {
        root: {
          type: "Card",
          props: { title: "凭据请求", icon: "lock" },
          children: ["history_status", "history_text"],
        },
        history_status: {
          type: "Status",
          props: { label: "已结束", tone: "default" },
        },
        history_text: {
          type: "Text",
          props: { text: "历史密钥请求（已结束）", tone: "muted" },
        },
      },
    };
  }

  const ima = forceIma || isImaView(view);
  if (view.status !== "pending") {
    const children = ["terminal_status", "summary_text"];
    const elements: PresetSpec["elements"] = {
      root: {
        type: "Card",
        props: {
          title: ima ? IMA_BUSINESS_TITLE : view.label || "凭据请求",
          icon: "lock",
          tone: view.status === "filled" ? "success" : "default",
        },
        children,
      },
      terminal_status: {
        type: "Status",
        props: {
          label: terminalStatusLabel(view),
          tone: view.status === "filled" ? "success" : "default",
        },
      },
      summary_text: {
        type: "Text",
        props: {
          text: view.summary ?? "该凭据请求已结束。",
          tone: "muted",
        },
      },
    };
    const contText = continuationLabel(view.continuationState);
    if (view.status === "filled" && contText) {
      children.push("continuation_text");
      elements.continuation_text = {
        type: "Text",
        props: { text: contText, tone: "muted", size: "sm" },
      };
    }
    return { root: "root", elements };
  }

  const fields = ima
    ? IMA_VAULT_FIELDS.map((f) => ({ ...f }))
    : view.fields.length > 0
      ? view.fields.map((f) => ({ name: f.name, label: f.label || f.name }))
      : [{ name: view.name || "credential", label: view.label || "密钥" }];

  const elements: PresetSpec["elements"] = {
    root: {
      type: "Card",
      props: {
        title: ima ? IMA_BUSINESS_TITLE : view.label || "需要凭据",
        description: ima
          ? IMA_DESCRIPTION
          : `${view.purpose?.trim() || "机器人需要以下凭据才能继续。"} 填在下方不会发到聊天里。`,
        icon: "lock",
      },
      children: [
        "pending_status",
        ...fields.map((_, i) => `secret_input_${i}`),
        "open_ima_page",
        "secret_actions",
      ],
    },
    pending_status: {
      type: "Status",
      props: { label: "等待填写凭据", tone: "accent", pulse: true },
    },
    open_ima_page: {
      type: "Button",
      props: { label: "打开 ima 开放平台获取钥匙", variant: "ghost" },
      on: {
        press: {
          action: "open_link",
          params: { url: IMA_AGENT_INTERFACE_URL },
        },
      },
    },
    secret_actions: {
      type: "Stack",
      props: { direction: "horizontal", gap: "sm", justify: "end" },
      children: ["cancel_button", "save_button"],
    },
    cancel_button: {
      type: "Button",
      props: { label: "取消", variant: "ghost" },
      on: {
        press: {
          action: "save_secret",
          params: { requestId: view.id, intent: "cancel" },
        },
      },
    },
    save_button: {
      type: "Button",
      props: {
        label: "保存并继续",
        variant: "primary",
        feedback: {
          pending: "保存中…",
          success: "已保存",
          error: "保存失败",
        },
      },
      on: {
        press: {
          action: "save_secret",
          params: { requestId: view.id, intent: "save" },
        },
      },
    },
  };

  fields.forEach((field, idx) => {
    elements[`secret_input_${idx}`] = {
      type: "Input",
      props: {
        label: field.label,
        fieldId: field.name,
        type: "password",
        secret: true,
        placeholder: "粘贴到这里（不会发到聊天里）",
        helper: "只写入加密保险箱，机器人看不到值。",
      },
    };
  });

  return { root: "root", elements };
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
