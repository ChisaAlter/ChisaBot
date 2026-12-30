import type { Spec } from "@json-render/core";
import type { VaultRequestView, VaultRequestViewV2 } from "../vault";

export const IMA_VAULT_FIELDS = [
  { name: "ima_client_id", label: "ima Client ID" },
  { name: "ima_api_key", label: "ima API Key" },
] as const;

export const IMA_BUSINESS_TITLE = "配置 ima 知识库访问";
export const IMA_VAULT_DESCRIPTION =
  "存入 ima 知识库需要 Client ID 和 API Key 两个值。打开 ima.qq.com/agent-interface 登录后一起复制，填在下方不会发到聊天里。";

export const IMA_AGENT_INTERFACE_URL = "https://ima.qq.com/agent-interface";

function isImaRequest(view: VaultRequestView): boolean {
  return (
    view.name === "ima" ||
    view.name === "ima_api_key" ||
    view.name === "ima_client_id"
  );
}

function continuationLabel(state: string | null | undefined): string | null {
  if (!state) return null;
  switch (state) {
    case "running":
    case "in_progress":
    case "resuming":
      return "正在继续原任务…";
    case "queued":
    case "pending":
      return "已排队继续原任务…";
    case "retrying":
      return "正在重试继续原任务…";
    default:
      return null;
  }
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

function fieldNodes(
  fields: ReadonlyArray<{ name: string; label: string }>,
  startIndex = 0,
): {
  elements: Spec["elements"];
  childKeys: string[];
} {
  const elements: Spec["elements"] = {};
  const childKeys: string[] = [];
  fields.forEach((field, offset) => {
    const idx = startIndex + offset;
    const inputKey = `secret_input_${idx}`;
    elements[inputKey] = {
      type: "Input",
      props: {
        label: field.label,
        fieldId: field.name,
        type: "password",
        secret: true,
        placeholder: "粘贴到这里（不会发到聊天里）",
        helper: "只写入加密保险箱，机器人看不到值。",
      },
    } as Spec["elements"][string];
    childKeys.push(inputKey);
  });
  return { elements, childKeys };
}

/**
 * 唯一凭据模板构造器（纯函数）：只拼装现有 catalog 组件（Card/Stack/Heading/Text/Status/Input/Button）。
 * - ima 请求固定双字段标签 ima Client ID / ima API Key（ima_client_id / ima_api_key），不信模型自定义 label。
 * - generic 请求按 view.fields 渲染同模板。
 * - 非 pending 只显示后端 request.summary 与状态行，隐藏全部输入与操作按钮。
 * - view 为 null（历史查不到行）只读显示中性摘要，不渲染输入框。
 */
export function buildVaultRequestSpec(view: VaultRequestViewV2 | null): Spec {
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
          props: {
            text: "历史密钥请求（已结束）",
            tone: "muted",
          },
        },
      },
    } as unknown as Spec;
  }

  const ima = isImaRequest(view) || view.service === "ima";
  const isPending = view.status === "pending";

  if (!isPending) {
    const children = ["terminal_status", "summary_text"];
    const elements: Record<string, unknown> = {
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
    return { root: "root", elements } as unknown as Spec;
  }

  const fields: ReadonlyArray<{ name: string; label: string }> = ima
    ? IMA_VAULT_FIELDS
    : view.fields.length > 0
      ? view.fields.map((field) => ({
          name: field.name,
          label: field.label || field.name,
        }))
      : [{ name: view.name || "credential", label: view.label || "密钥" }];

  const { elements: inputElements, childKeys: inputKeys } = fieldNodes(fields);
  const description = ima
    ? IMA_VAULT_DESCRIPTION
    : `${view.purpose?.trim() || "机器人需要以下凭据才能继续。"}${
        view.domains.length > 0
          ? ` 只会发往 ${view.domains.join("、")}，不会发到聊天里。`
          : " 填在下方不会发到聊天里。"
      }`;

  const elements: Record<string, unknown> = {
    root: {
      type: "Card",
      props: {
        title: ima ? IMA_BUSINESS_TITLE : view.label || "需要凭据",
        description,
        icon: "lock",
      },
      children: [
        "pending_status",
        ...inputKeys,
        ...(ima ? ["open_ima_page"] : []),
        "secret_actions",
        "secret_feedback",
        "secret_error",
      ],
    },
    pending_status: {
      type: "Status",
      props: { label: "等待填写凭据", tone: "accent", pulse: true },
    },
    ...inputElements,
    ...(ima
      ? {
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
        }
      : {}),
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
          onError: [{ set: { "/ui/error": "$error.message" } }],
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
          onSuccess: [
            {
              set: {
                "/ui/status": "已提交加密保存，正在唤醒原任务…",
                "/ui/error": "",
              },
            },
          ],
          onError: [
            { set: { "/ui/status": "", "/ui/error": "$error.message" } },
          ],
        },
      },
    },
    secret_feedback: {
      type: "Text",
      props: { text: { $state: "/ui/status" }, tone: "success", size: "sm" },
    },
    secret_error: {
      type: "Text",
      props: { text: { $state: "/ui/error" }, tone: "danger", size: "sm" },
    },
  };

  return {
    root: "root",
    elements,
    state: { ui: { status: "", error: "" } },
  } as unknown as Spec;
}
