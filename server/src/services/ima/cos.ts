// IMA 文件上传用的腾讯云 COS PUT（临时凭证 + HMAC-SHA1 签名）。
// 移植自开源项目 chengshx/xhai-ima-kb-mcp @ 998eb137b82902f21b1c2afca446f23e49bdf414（src/cos.mjs）。
// 适配点：改为纯函数 TypeScript 模块（可注入 fetch/baseUrl 供最外层网络边界隔离测试），限定官方
// *.myqcloud.com 或 loopback 测试地址，禁止自动重定向并抹除错误中的临时密钥/token。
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

import crypto from "node:crypto";

export class CosCredentialError extends Error {
  constructor(
    message: string,
    readonly badCredential: boolean = false,
  ) {
    super(message);
    this.name = "CosCredentialError";
  }
}

export type CosCredential = {
  secretId: string;
  secretKey: string;
  token: string;
  bucket: string;
  region: string;
  cosKey: string;
  startTime: number;
  expiredTime: number;
};

export type CosTransportOptions = {
  fetch?: typeof fetch;
  /** 仅允许官方默认地址或 loopback（隔离测试最外层网络边界）。 */
  baseUrl?: string;
  timeoutMs?: number;
};

function pick(
  obj: Record<string, unknown>,
  keys: string[],
  fallback: unknown = "",
): unknown {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== "") {
      return obj[k];
    }
  }
  return fallback;
}

export function normalizeCosCredential(raw: unknown): CosCredential {
  if (!raw || typeof raw !== "object") {
    throw new CosCredentialError("create_media 未返回 cos_credential");
  }
  const record = raw as Record<string, unknown>;
  const cred: CosCredential = {
    secretId: String(pick(record, ["secret_id", "secretId", "SecretId"]) ?? ""),
    secretKey: String(
      pick(record, ["secret_key", "secretKey", "SecretKey"]) ?? "",
    ),
    token: String(pick(record, ["token", "Token"]) ?? ""),
    bucket: String(
      pick(record, ["bucket_name", "bucketName", "BucketName"]) ?? "",
    ),
    region: String(
      pick(record, ["region", "Region"], "ap-shanghai") ?? "ap-shanghai",
    ),
    cosKey: String(
      pick(record, ["cos_key", "cosKey", "Key", "key"]) ?? "",
    ).replace(/^\/+/, ""),
    startTime: Number(
      pick(
        record,
        ["start_time", "startTime", "StartTime"],
        Math.floor(Date.now() / 1000),
      ),
    ),
    expiredTime: Number(
      pick(record, ["expired_time", "expiredTime", "ExpiredTime"], 0),
    ),
  };
  if (
    !cred.secretId ||
    !cred.secretKey ||
    !cred.token ||
    !cred.bucket ||
    !cred.cosKey
  ) {
    throw new CosCredentialError(
      "create_media 返回的 cos_credential 不完整（缺少 secret_id/secret_key/token/bucket_name/cos_key）",
    );
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(cred.bucket)) {
    throw new CosCredentialError("create_media 返回的 bucket_name 含非法字符");
  }
  if (!/^[a-z]{2}-[a-z0-9-]{2,28}$/.test(cred.region)) {
    throw new CosCredentialError("create_media 返回的 region 含非法字符");
  }
  if (cred.cosKey.startsWith("..") || cred.cosKey.includes("/../")) {
    throw new CosCredentialError("create_media 返回的 cos_key 含非法路径段");
  }
  if (!Number.isFinite(cred.startTime) || cred.startTime <= 0) {
    cred.startTime = Math.floor(Date.now() / 1000);
  }
  if (
    !Number.isFinite(cred.expiredTime) ||
    cred.expiredTime <= cred.startTime
  ) {
    cred.expiredTime = cred.startTime + 3600;
  }
  return cred;
}

export function encodeRFC3986(value: string, keepSlash = false): string {
  let s = encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  if (keepSlash) s = s.replace(/%2F/g, "/");
  return s;
}

export function hmacSha1Hex(key: string, data: string): string {
  return crypto.createHmac("sha1", key).update(data, "utf8").digest("hex");
}

export function sha1Hex(data: string): string {
  return crypto.createHash("sha1").update(data, "utf8").digest("hex");
}

/** 生成腾讯云 COS 请求签名（HMAC-SHA1）。headers 的 key 用小写。 */
export function buildCosAuthorization(input: {
  secretId: string;
  secretKey: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  startTime: number;
  expiredTime: number;
}): string {
  const keyTime = `${input.startTime};${input.expiredTime}`;
  const signKey = hmacSha1Hex(input.secretKey, keyTime);
  const keys = Object.keys(input.headers)
    .map((k) => k.toLowerCase())
    .sort();
  const headerMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) {
    headerMap[k.toLowerCase()] = String(v);
  }
  const headerPairs = keys
    .map((k) => `${k}=${encodeRFC3986(headerMap[k] ?? "")}`)
    .join("&");
  const httpString = `${input.method.toLowerCase()}\n${input.path}\n\n${headerPairs}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signature = hmacSha1Hex(signKey, stringToSign);
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${input.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${keys.join(";")}`,
    "q-url-param-list=",
    `q-signature=${signature}`,
  ].join("&");
}

function buildAuthVariant(
  variant: string,
  cred: CosCredential,
  host: string,
  path: string,
  contentType: string,
  bodyLength: number,
): string {
  const headers: Record<string, string> =
    variant === "signed-token"
      ? {
          "content-type": contentType,
          host,
          "x-cos-security-token": cred.token,
        }
      : {
          "content-length": String(bodyLength),
          host,
        };
  return buildCosAuthorization({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    method: "PUT",
    path,
    headers,
    startTime: cred.startTime,
    expiredTime: cred.expiredTime,
  });
}

export function assertLoopbackOrExpectedOrigin(
  baseUrl: string,
  expectedOrigin: string,
  label: string,
): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  const expected = expectedOrigin.replace(/\/+$/, "");
  if (normalized === expected) return normalized;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new CosCredentialError(`${label} 地址不合法`, true);
  }
  const loopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (!loopback || parsed.protocol !== "http:") {
    throw new CosCredentialError(
      `${label} 只允许发往官方域名或本机 loopback 测试地址`,
      true,
    );
  }
  return normalized;
}

function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const value of secrets) {
    if (value) out = out.split(value).join("••••");
  }
  return out;
}

/** 把 Buffer 上传到 COS：先签 token 头，400/403 时换 content-length 签名头重试一次。 */
export async function putToCos(
  rawCredential: unknown,
  bodyBuffer: Buffer | Uint8Array,
  contentType: string,
  options: CosTransportOptions = {},
): Promise<{
  host: string;
  cosKey: string;
  status: number;
  variant: string;
}> {
  const cred = normalizeCosCredential(rawCredential);
  const host = `${cred.bucket}.cos.${cred.region}.myqcloud.com`;
  const base = assertLoopbackOrExpectedOrigin(
    options.baseUrl ?? `https://${host}`,
    `https://${host}`,
    "COS 上传",
  );
  const encodedKey = encodeRFC3986(cred.cosKey, true);
  const cosPath = `/${encodedKey}`;
  const url = `${base}${cosPath}`;
  const fetchImpl = options.fetch ?? fetch;
  const body =
    bodyBuffer instanceof Buffer
      ? bodyBuffer
      : Buffer.from(
          bodyBuffer.buffer,
          bodyBuffer.byteOffset,
          bodyBuffer.byteLength,
        );
  const variants = ["signed-token", "signed-length"];
  let lastError = "";
  for (const variant of variants) {
    const authorization = buildAuthVariant(
      variant,
      cred,
      host,
      cosPath,
      contentType,
      body.length,
    );
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "x-cos-security-token": cred.token,
          Authorization: authorization,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new CosCredentialError(
        `上传到 COS 失败：${scrub(msg, [cred.secretKey, cred.token])}`,
      );
    }
    if (res.status >= 200 && res.status < 300) {
      return {
        host,
        cosKey: cred.cosKey,
        status: res.status,
        variant,
      };
    }
    const text = await res.text().catch(() => "");
    lastError = `COS HTTP ${res.status}（${variant}）：${scrub(text.slice(0, 300), [cred.secretKey, cred.token])}`;
    if (![400, 403].includes(res.status)) break;
  }
  throw new CosCredentialError(
    `上传到 COS 失败：${lastError || "未知错误"}`,
    lastError.includes("HTTP 403"),
  );
}
