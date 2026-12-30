// IMA OpenAPI 双请求头客户端（官方接口：https://ima.qq.com/openapi/...）
// 移植自开源项目 chengshx/xhai-ima-kb-mcp @ 998eb137b82902f21b1c2afca446f23e49bdf414（src/ima-client.mjs）。
// 适配点：凭证由调用方（服务端窄工具从 vault.internal.reveal 内部读取）显式传入，不读进程环境变量或配置文件；
// 强制 baseUrl 为 https://ima.qq.com 或 loopback 测试地址，禁止重定向并抹除返回/异常中的密钥明文。
//
// MIT License
//
// Copyright (c) 2026 程少 (xhai)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

export const DEFAULT_IMA_BASE_URL = "https://ima.qq.com";

export class ImaApiError extends Error {
  constructor(
    message: string,
    readonly code: number = -1,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ImaApiError";
  }
}

export type ImaClientConfig = {
  clientId: string;
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

function scrub(text: string, cfg: ImaClientConfig): string {
  let out = text;
  for (const value of [cfg.clientId, cfg.apiKey]) {
    if (value) out = out.split(value).join("••••");
  }
  return out;
}

function resolveBaseUrl(cfg: ImaClientConfig): string {
  const base = (cfg.baseUrl ?? DEFAULT_IMA_BASE_URL).replace(/\/+$/, "");
  if (base === DEFAULT_IMA_BASE_URL) return base;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new ImaApiError("ima 接口地址不合法", -100);
  }
  const loopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (!loopback || parsed.protocol !== "http:") {
    throw new ImaApiError("ima 接口只允许发往官方域名 ima.qq.com", -100);
  }
  return base;
}

export function isImaAuthError(error: unknown): boolean {
  if (!(error instanceof ImaApiError)) return false;
  if (error.code === 401 || error.code === 403) return true;
  return /鉴权|认证|unauthorized|invalid.*key|credential/i.test(error.message);
}

/** 调用 IMA OpenAPI（POST + ima-openapi-clientid / ima-openapi-apikey 双头），成功返回 data 字段。 */
export async function callIma(
  apiPath: string,
  body: Record<string, unknown>,
  cfg: ImaClientConfig,
): Promise<unknown> {
  if (
    typeof apiPath !== "string" ||
    !apiPath ||
    apiPath.startsWith("/") ||
    apiPath.includes("://") ||
    apiPath.includes("..")
  ) {
    throw new ImaApiError(
      "api_path 必须是相对路径，例如 openapi/wiki/v1/search_knowledge_base",
      -100,
    );
  }
  const base = resolveBaseUrl(cfg);
  const url = `${base}/${apiPath}`;
  const fetchImpl = cfg.fetch ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "ima-openapi-clientid": cfg.clientId,
        "ima-openapi-apikey": cfg.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body ?? {}),
      redirect: "error",
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ImaApiError(`请求 IMA 接口失败：${scrub(msg, cfg)}`, -100);
  }
  const text = await res.text().catch(() => "");
  const cleanText = scrub(text, cfg);
  let parsed: unknown = null;
  try {
    parsed = cleanText ? JSON.parse(cleanText) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const detail =
      parsed && typeof parsed === "object" && parsed !== null
        ? `${"msg" in parsed ? String((parsed as { msg?: unknown }).msg ?? "") : ""}`
        : cleanText.slice(0, 200);
    throw new ImaApiError(
      `IMA 接口 HTTP ${res.status}：${detail || "请求失败"}`,
      res.status,
    );
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    "code" in parsed &&
    typeof (parsed as { code?: unknown }).code === "number" &&
    (parsed as { code: number }).code !== 0
  ) {
    const code = (parsed as { code: number }).code;
    const msg =
      "msg" in parsed ? String((parsed as { msg?: unknown }).msg ?? "") : "";
    throw new ImaApiError(`IMA 接口错误 [${code}]：${msg || "未知错误"}`, code);
  }
  if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "data")) {
    return (parsed as { data?: unknown }).data ?? null;
  }
  return parsed;
}
