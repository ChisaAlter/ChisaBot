import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { z } from "zod";
import { useRenderTool } from "@/lib/chat/renderers";
import { toChineseActionError } from "@/lib/generative-ui/action-errors";
import {
  vaultRequestByIdQueryOptions,
  vaultRequestLookupQueryOptions,
} from "@/lib/vault";
import { buildVaultRequestSpec } from "../../../../shared/json-render/vault-spec";
import type { VaultRequestViewV2 } from "../../../../shared/vault";

const LazySurface = lazy(() =>
  import("@/lib/conversations/json-render-surface").then((m) => ({
    default: m.JsonRenderSurface,
  })),
);

const parameters = z.object({
  name: z.string().optional(),
  label: z.string().optional(),
  purpose: z.string().optional(),
  servicePreset: z.string().optional(),
  domains: z.array(z.string()).optional(),
});

/**
 * `vault_request_secret` 唯一前端挂载组件（替代并删除旧的手搓凭据表单卡）：
 * - 用 useRenderTool 的 callKey（平台唯一行身份）lookup 请求行；
 * - 拿到 request.id 后按 :id 查询并仅在 pending / 续跑活跃时轮询；
 * - 统一用 JsonRenderSurface 渲染 buildVaultRequestSpec 模板，密钥绝不进聊天或 store。
 */
export function VaultRequestSecretTool() {
  useRenderTool({
    name: "vault_request_secret",
    parameters,
    render: ({ status, callKey }) => (
      <VaultRequestMount
        callKey={typeof callKey === "string" ? callKey : undefined}
        toolComplete={status === "complete"}
      />
    ),
  });
  return null;
}

export function VaultRequestMount({
  callKey,
  toolComplete,
}: {
  callKey?: string;
  toolComplete: boolean;
}) {
  const lookup = useQuery(
    vaultRequestLookupQueryOptions(callKey, toolComplete),
  );
  const requestId = lookup.data?.id ?? "";
  const detail = useQuery(vaultRequestByIdQueryOptions(requestId));
  const view: VaultRequestViewV2 | null = detail.data ?? lookup.data ?? null;
  const spec = buildVaultRequestSpec(view);

  if (!view) {
    if (lookup.error) {
      return (
        <p className="jr-text is-muted jr-el" role="status">
          {
            toChineseActionError(
              lookup.error,
              "无法读取凭据请求，请稍后刷新重试。",
            ).message
          }
        </p>
      );
    }
    if (callKey && !toolComplete) {
      return (
        <p className="jr-text is-muted jr-el" role="status">
          正在准备安全凭据输入…
        </p>
      );
    }
    // 历史行查不到（已结束/已失效）：只读中性摘要，不渲染任何输入框。
    const historySpec = buildVaultRequestSpec(null);
    return (
      <Suspense fallback={<p className="jr-text is-muted jr-el">加载中…</p>}>
        <LazySurface
          spec={historySpec}
          streaming={false}
          title="凭据请求记录"
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<p className="jr-text is-muted jr-el">加载中…</p>}>
      <LazySurface
        spec={spec}
        streaming={false}
        title={view.label || "凭据请求"}
        allowSystemSecretTemplate={view.status === "pending"}
      />
    </Suspense>
  );
}
