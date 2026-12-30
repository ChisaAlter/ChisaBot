import { ClientError } from "@/lib/client";

const CODE_MESSAGES: Record<string, string> = {
  invalid_body: "提交内容格式不正确，请检查后重新填写。",
  missing_fields: "请把所有密钥项填写完整后再保存。",
  unexpected_fields: "提交的字段与本次请求不符，请刷新卡片后重试。",
  empty_value: "密钥不能为空或只包含空格，请重新填写。",
  secret_looks_invalid: "密钥格式看起来不正确，请核对后再粘贴。",
  request_not_found: "找不到这个凭据请求，它可能已结束或被清理。",
  already_cancelled: "这次凭据请求已取消，不能再保存。",
  already_expired: "这次凭据请求已过期，请让机器人重新发起请求。",
  already_stopped: "这次任务已停止，凭据未保存。",
  conflict_filled: "这次凭据请求已经保存过了，不会重复覆盖。",
  conflict_submission: "这次提交与另一次操作冲突，请刷新查看最新状态。",
  forbidden: "没有执行这项操作的权限，请改用当前账号可修改的设置。",
};

/**
 * 唯一中文错误映射：绝不把英文机器码、HTTP code 或堆栈原样抛到卡片 UI。
 * 只保留本身含中文的人话原因；其余一律映射为固定中文句子。
 */
export function toChineseActionError(error: unknown, fallback: string): Error {
  if (error instanceof ClientError) {
    const byCode = error.code ? CODE_MESSAGES[error.code] : undefined;
    if (byCode) return new Error(byCode);
    if (error.status === 401)
      return new Error("登录状态已失效，请重新登录后再试。");
    if (error.status === 403)
      return new Error(
        "没有修改这项设置的权限，请联系管理员或改用个人可修改的设置。",
      );
    if (error.status === 404)
      return new Error("找不到对应的服务接口或请求，请刷新后重试。");
    if (error.status === 409)
      return new Error("当前状态已发生变化，请刷新查看最新结果。");
    if (error.message && /[\u4e00-\u9fff]/.test(error.message)) {
      return new Error(error.message);
    }
    return new Error(fallback);
  }
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) {
    return new Error(error.message);
  }
  return new Error(fallback);
}
