/**
 * OpenBot #41957 借鉴（只借思路）：脱敏读取路径的派生值不能再写回覆盖真值。
 *
 * ChisaBot 的设置视图把已存密钥的末 4 位作为 keyHint/hint 返回给前端做「已保存」提示。
 * 这些写路径对 apiKey/value 原本只验最大长度：脚本把 hint 原样回填进同一字段是合法调用，
 * 服务器不会拒绝，加密真密钥就被 4 个字符的垃圾静默覆盖——与 OpenBot routine update 把
 * `[redacted-email]` 存回原文同一个错误形态。
 *
 * 防护规则（参照 github/service.ts 的长度校验先例）：
 *   1. 写回值与当前已存密钥的 hint 完全相同 → 拒绝（几乎确定是脚本回填了视图值）；
 *   2. 写回值短于真密钥的合理最小长度（8 字符）→ 拒绝（hint 最多 4 字符，真密钥不会这么短；
 *      用户 deliberately 清空走 clearApiKey / 空串分支，不经这条路）。
 *
 * 只在「确实要覆盖」的分支调用；继承旧值（apiKey undefined / clearApiKey）不经过这里。
 */

export class RedactedWritebackError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "RedactedWritebackError";
  }
}

/** 路由 onError/catch 统一识别：是写回防护拒绝时按 400 处理。 */
export function isRedactedWritebackError(
  error: unknown,
): error is RedactedWritebackError {
  return error instanceof RedactedWritebackError;
}

export const MIN_SECRET_WRITEBACK_LENGTH = 8;

/**
 * 校验一个即将覆盖已存密钥的新值不是脱敏派生值。
 * @param next 即将写入的新密钥（已 trim，非空）
 * @param currentHint 当前已存密钥的 hint（视图里回显的末 4 位；无则传空串）
 * @param label 错误消息里的字段名（中文，面向用户/脚本作者）
 * @param options.minLength false 时跳过最小长度校验（如保险箱可存任意短密码，此时仅靠 hint 碰撞防护）
 */
export function assertNotRedactedWriteback(
  next: string,
  currentHint: string,
  label: string,
  options?: { minLength?: boolean },
): void {
  if (!next) return;
  if (currentHint && next === currentHint) {
    throw new RedactedWritebackError(
      `${label}不能保存界面上回显的末四位提示：那是已存密钥的脱敏摘要，不是密钥本身。请粘贴完整密钥；要清除已存密钥请使用清除选项。`,
    );
  }
  if (options?.minLength === false) return;
  if (next.length < MIN_SECRET_WRITEBACK_LENGTH) {
    throw new RedactedWritebackError(
      `${label}太短，看起来不像完整密钥。请粘贴完整密钥；要清除已存密钥请使用清除选项。`,
    );
  }
}
