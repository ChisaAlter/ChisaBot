/**
 * 活动记录脱敏入口：实现已收敛到 `server/src/lib/redact.ts`，这里保留原有导出路径。
 */
export {
  clip,
  isSensitiveConfigName,
  isSensitiveField,
  looksLikeSecret,
  MASK,
  redactDetail,
  redactText,
  redactUrl,
  redactUserinfo,
} from "../lib/redact";
