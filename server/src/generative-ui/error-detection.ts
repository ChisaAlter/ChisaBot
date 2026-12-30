export type ModelFailureKind =
  | "model_auth"
  | "model_quota"
  | "model_vision_unsupported";

/**
 * 后端确定性模型错误识别（纯函数）：只在明确的鉴权失败、额度不足、缺识图能力特征时命中，
 * 普通 429 限流（rate limit）或网络超时不误判为换模型场景。
 */
export function classifyModelFailure(input: unknown): ModelFailureKind | null {
  let text = "";
  let status: number | null = null;
  if (typeof input === "string") {
    text = input;
  } else if (input && typeof input === "object") {
    const rec = input as {
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
    };
    const st = rec.status ?? rec.statusCode;
    if (typeof st === "number") status = st;
    if (typeof rec.message === "string") text = rec.message;
  }
  if (!text && status === null) return null;
  const lower = text.toLowerCase();

  if (
    status === 401 ||
    /(?:^|[\s:(=])401(?:$|[\s),;]|\s+(?:unauthorized|invalid|authentication))/.test(
      lower,
    ) ||
    /invalid[_ ]api[_ ]key|incorrect[_ ]api[_ ]key|invalid_api_key|authentication[_ ]error|invalid bearer|unauthorized|token is invalid|key revoked|密钥无效|api key 无效|鉴权失败/.test(
      lower,
    )
  ) {
    return "model_auth";
  }

  if (
    status === 402 ||
    /insufficient[_ ]quota|exceeded your current quota|billing|credit balance|余额不足|额度不足|欠费/.test(
      lower,
    ) ||
    (status === 429 && /quota/.test(lower) && !/rate[_ ]limit/.test(lower))
  ) {
    return "model_quota";
  }

  if (
    /does not support (image|images|vision|visual)|image input is not supported|image inputs are not supported|unsupported modality|vision is not supported|multimodal.*not.*support|does not support multimodal|不支持(图像|图片|识图|视觉)|当前模型.*不支持.*(图|图片)/.test(
      lower,
    )
  ) {
    return "model_vision_unsupported";
  }

  return null;
}
