import type { QueryClient } from "@tanstack/react-query";
import { submitVaultRequestFill, vaultKeys } from "@/lib/vault";
import { saveSecretParamsSchema } from "../../../../shared/json-render/catalog";
import { toChineseActionError } from "./action-errors";
import type { SecretFieldRegistry } from "./secret-field-registry";

export type SaveSecretContext = {
  secretFields: SecretFieldRegistry;
  queryClient: QueryClient;
};

/**
 * `save_secret` 唯一 handler：
 * - cancel：先清空全部密码框 DOM，POST { intent:'cancel', submissionId }（不传 values）。
 * - save：仅从当前 surface 的 SecretFieldRegistry 收集非受控 DOM 值（忽略 params 里任何塞入的 values），
 *   空值先报中文错误不发请求；否则序列化后立刻清空 DOM input.value=''（不等网络），再 POST fill。
 * - submissionId 每次动作点击生成一个 crypto.randomUUID()（按钮 busy 期间禁用防连点，重试沿用幂等协议）。
 * - 成功后失效 ['vault-request', requestId] 查询；失败只抛映射后的中文错误，绝不回填明文。
 */
export async function executeSaveSecret(
  params: Record<string, unknown>,
  ctx: SaveSecretContext,
): Promise<{ ok: true }> {
  const parsed = saveSecretParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw new Error("凭据操作参数不正确，未发送请求。");
  }
  const requestId = parsed.data.requestId;
  const intent = parsed.data.intent ?? "save";
  const submissionId = crypto.randomUUID();

  if (intent === "cancel") {
    ctx.secretFields.clearAll();
    try {
      await submitVaultRequestFill(requestId, {
        intent: "cancel",
        submissionId,
      });
    } catch (error) {
      throw toChineseActionError(error, "取消凭据请求失败，请稍后重试。");
    }
    await ctx.queryClient.invalidateQueries({
      queryKey: ["vault-request", requestId],
    });
    return { ok: true };
  }

  const entries = ctx.secretFields.entries();
  const values: Record<string, string> = {};
  let missing = entries.length === 0;
  for (const [fieldId, handle] of entries) {
    const trimmed = handle.get().trim();
    if (!trimmed) missing = true;
    values[fieldId] = trimmed;
  }
  if (missing) {
    throw new Error("请把所有密钥项填写完整后再保存。");
  }

  // 立刻清空所有 DOM 密码框（不等网络返回），明文只活在即将发送的请求体对象里。
  ctx.secretFields.clearAll();
  try {
    await submitVaultRequestFill(requestId, {
      intent: "save",
      submissionId,
      values,
    });
  } catch (error) {
    throw toChineseActionError(error, "保存失败，请重新粘贴密钥后再试。");
  } finally {
    for (const field of Object.keys(values)) values[field] = "";
  }

  await ctx.queryClient.invalidateQueries({
    queryKey: ["vault-request", requestId],
  });
  await ctx.queryClient.invalidateQueries({
    queryKey: vaultKeys.all,
  });
  return { ok: true };
}
