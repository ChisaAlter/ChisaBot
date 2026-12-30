// 服务端 ima 知识库窄工具（薄适配 MIT chengshx/xhai-ima-kb-mcp 的上传/入库流程）。
// 流程来源：chengshx/xhai-ima-kb-mcp @ 998eb137b82902f21b1c2afca446f23e49bdf414
// （src/tools.mjs 的 checkRepeated / createMediaAndUpload / ima_upload_file 与 ima_list_addable_knowledge_bases，MIT 许可证）。
// 适配点：不启动 MCP 进程、不读写本地配置文件、不跑 shell；Client ID / API Key 仅在服务器内存由
// vault.internal.reveal 取出并放进 ima-openapi-* 请求头，模型与用户永远看不到值；候选知识库只向模型返回库名。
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

import { z } from "zod";
import { type GrantedTool, REFUSAL_MARKER } from "../../plugins/tools";
import { CosCredentialError, putToCos } from "./cos";
import {
  callIma,
  ImaApiError,
  type ImaClientConfig,
  isImaAuthError,
} from "./ima-client";

export type ImaVaultReader = {
  internal: {
    reveal: (
      owner: string,
      name: string,
    ) => Promise<{ value: string; hint: string; domains: string[] } | null>;
  };
};

export type ImaToolsOptions = {
  vault: ImaVaultReader;
  /** 测试最外层网络边界：只接受 loopback（内部校验强制）。 */
  baseUrl?: string;
  cosBaseUrl?: string;
  fetch?: typeof fetch;
};

type KnowledgeBase = { id: string; name: string };

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join("••••");
  }
  return out;
}

function extractKnowledgeBases(data: unknown): KnowledgeBase[] {
  if (!data || typeof data !== "object") return [];
  const record = data as Record<string, unknown>;
  const list =
    (Array.isArray(record.knowledge_base_list) && record.knowledge_base_list) ||
    (Array.isArray(record.knowledge_bases) && record.knowledge_bases) ||
    (Array.isArray(record.list) && record.list) ||
    (Array.isArray(record.items) && record.items) ||
    (Array.isArray(record.bases) && record.bases) ||
    (Array.isArray(data) ? data : []);
  const out: KnowledgeBase[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = String(r.knowledge_base_id ?? r.id ?? r.kb_id ?? "").trim();
    const name = String(r.name ?? r.kb_name ?? r.title ?? "").trim();
    if (id && name) out.push({ id, name });
  }
  return out;
}

function isRepeatedFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function sanitizeFileName(title: string, format: "md" | "txt"): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const base = cleaned || `note-${Date.now()}`;
  return base.toLowerCase().endsWith(`.${format}`) ? base : `${base}.${format}`;
}

async function createMediaAndUpload(
  client: ImaClientConfig,
  cosOptions: { fetch?: typeof fetch; baseUrl?: string },
  params: {
    knowledgeBaseId: string;
    fileName: string;
    bytes: Buffer;
    contentType: string;
    ext: string;
  },
): Promise<{ mediaId: string; cosKey: string }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const created = (await callIma(
      "openapi/wiki/v1/create_media",
      {
        knowledge_base_id: params.knowledgeBaseId,
        file_name: params.fileName,
        file_size: params.bytes.byteLength,
        content_type: params.contentType,
        file_ext: params.ext,
      },
      client,
    )) as Record<string, unknown> | null;
    const mediaId =
      created && typeof created.media_id === "string" ? created.media_id : "";
    const cosRaw = created?.cos_credential;
    if (!mediaId || !cosRaw) {
      throw new ImaApiError("create_media 返回缺少 media_id 或 cos_credential");
    }
    try {
      const uploaded = await putToCos(
        cosRaw,
        params.bytes,
        params.contentType,
        {
          fetch: cosOptions.fetch,
          baseUrl: cosOptions.baseUrl,
        },
      );
      return { mediaId, cosKey: uploaded.cosKey };
    } catch (error) {
      lastError = error;
      if (isImaAuthError(error)) throw error;
      if (attempt === 0) continue;
      throw error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("create_media 上传失败");
}

export function createImaTools(
  owner: string,
  options: ImaToolsOptions,
): GrantedTool[] {
  const secrets: string[] = [];

  const credentials = async (): Promise<ImaClientConfig | null> => {
    const [clientId, apiKey] = await Promise.all([
      options.vault.internal.reveal(owner, "ima_client_id"),
      options.vault.internal.reveal(owner, "ima_api_key"),
    ]);
    if (!clientId?.value || !apiKey?.value) return null;
    secrets.length = 0;
    secrets.push(clientId.value, apiKey.value);
    return {
      clientId: clientId.value,
      apiKey: apiKey.value,
      baseUrl: options.baseUrl,
      fetch: options.fetch,
    };
  };

  const listAddableBases = async (
    client: ImaClientConfig,
  ): Promise<KnowledgeBase[]> => {
    const data = await callIma(
      "openapi/wiki/v1/get_addable_knowledge_base_list",
      { cursor: "", limit: 50 },
      client,
    );
    const bases = extractKnowledgeBases(data);
    const seen = new Set<string>();
    return bases.filter((b) => {
      if (seen.has(b.id)) return false;
      seen.add(b.id);
      return true;
    });
  };

  const missingCredentialText =
    '保险箱里还没有完整的 ima 凭据（需要 ima_client_id 和 ima_api_key 两把钥匙）。请一次调用 vault_request_secret（参数 service:"ima"，可省略 name/label/domains）让用户在同一视图填齐两个值；系统会挂起等待保存回执。不要分两次索要，不要让用户把密钥发在聊天里，不要用 shell/curl 绕过。';

  const authFailureText = (reason: string) =>
    `钥匙已加密保存在保险箱里（凭据请求保持已保存状态、不回退），但 ima 不认这组 Client ID / API Key（${scrubSecrets(reason, secrets)}），可能是复制漏了、多带了空格或已被重置。请用人话告诉用户：打开 https://ima.qq.com/agent-interface 重新生成后一起复制两把钥匙，我们会重新弹出一次双字段凭据视图（调 vault_request_secret 传 service:"ima"）供重新填写，保存后自动继续重试。不要替用户重跑其它接口或改用 shell 索要。`;

  const wrapError = (error: unknown): string => {
    if (error instanceof ImaApiError || error instanceof CosCredentialError) {
      if (
        isImaAuthError(error) ||
        (error instanceof CosCredentialError && error.badCredential)
      ) {
        return authFailureText(error.message);
      }
      return scrubSecrets(`ima 操作未完成：${error.message}`, secrets);
    }
    return "ima 操作暂时失败，请稍后重试。";
  };

  const tool = <T extends z.ZodType>(
    name: string,
    effect: "read" | "write",
    description: string,
    parameters: T,
    run: (input: z.infer<T>) => Promise<string>,
  ): GrantedTool => ({
    name,
    ref: `ima/${name}`,
    effect,
    description,
    parameters,
    async execute(args, context) {
      if (context?.signal?.aborted) return `${REFUSAL_MARKER} 操作已停止。`;
      const parsed = parameters.safeParse(args);
      if (!parsed.success)
        return `${REFUSAL_MARKER} ${name} 参数不对，请检查参数格式。`;
      try {
        return await run(parsed.data);
      } catch (error) {
        return wrapError(error);
      }
    },
  });

  return [
    tool(
      "ima_list_knowledge_bases",
      "read",
      "列出用户在 ima 里可写入的知识库名称（只返回名称列表，不返回内部 ID）。需要 ima_client_id 与 ima_api_key 已在保险箱中；缺钥匙时按提示用 vault_request_secret(service:'ima') 一次收齐。",
      z.strictObject({
        query: z
          .string()
          .max(100)
          .optional()
          .describe("按库名过滤的关键词，可省略"),
      }),
      async (input) => {
        const client = await credentials();
        if (!client) return missingCredentialText;
        const bases = await listAddableBases(client);
        const query = input.query?.trim().toLowerCase();
        const filtered = query
          ? bases.filter((b) => b.name.toLowerCase().includes(query))
          : bases;
        return JSON.stringify({
          total: filtered.length,
          candidates: filtered.map((b) => ({ name: b.name })),
          message:
            filtered.length === 0
              ? "没有找到可写入的 ima 知识库。请确认这组钥匙在 ima.qq.com/agent-interface 已开通知识库写入权限，或让用户在 ima 客户端确认已有知识库。"
              : "以上是可写知识库名称列表，请用知识库名称让用户选择或直接传给 ima_import_knowledge 的 knowledgeBaseName。",
        });
      },
    ),
    tool(
      "ima_import_knowledge",
      "write",
      "把整理好的文本/条目安全写入用户的 ima 知识库（服务端自动完成选库校验、重名预检、create_media、COS 签名 PUT 与 add_knowledge；不让模型跑 shell 或手算签名，绝不暴露密钥）。knowledgeBaseName 传用户确认的库名；省略或多候选匹配时返回知识库名称候选列表供用户点选。同名已存在默认跳过以防重复入库。",
      z.strictObject({
        knowledgeBaseName: z
          .string()
          .max(120)
          .optional()
          .describe(
            "目标知识库名称（只传库名，绝不传 ID）；用户未指定时可省略",
          ),
        items: z
          .array(
            z.strictObject({
              title: z.string().min(1).max(200).describe("条目标题 / 文件名"),
              content: z
                .string()
                .min(1)
                .max(200_000)
                .describe("要写入的文本内容（Markdown 或纯文本）"),
              format: z.enum(["md", "txt"]).default("md"),
            }),
          )
          .min(1)
          .max(20)
          .describe("要入库的条目列表（1–20 条）"),
      }),
      async (input) => {
        const client = await credentials();
        if (!client) return missingCredentialText;
        const allBases = await listAddableBases(client);
        if (allBases.length === 0) {
          return JSON.stringify({
            status: "no_writable_kb",
            summary:
              "这组 ima 钥匙没有可写入的知识库，请确认已在 ima 里开通知识库写入权限或加入可写知识库。",
          });
        }
        const query = input.knowledgeBaseName?.trim();
        let candidates = allBases;
        if (query) {
          const exact = allBases.filter((b) => b.name === query);
          candidates =
            exact.length > 0
              ? exact
              : allBases.filter((b) =>
                  b.name.toLowerCase().includes(query.toLowerCase()),
                );
        }
        if (candidates.length === 0) {
          return JSON.stringify({
            status: "knowledge_base_not_found",
            candidates: allBases.map((b) => ({ name: b.name })),
            summary: `没有找到名为「${query}」的可写知识库。可写知识库名称有：${allBases.map((b) => `「${b.name}」`).join("、")}。请把名称列给用户确认（不要让用户输入 ID）。`,
          });
        }
        if (candidates.length > 1) {
          return JSON.stringify({
            status: "need_knowledge_base_choice",
            candidates: candidates.slice(0, 20).map((b) => ({ name: b.name })),
            summary: `找到 ${candidates.length} 个候选可写知识库，请列出这些名称让用户选一个（只给名称，不要让用户抄 ID）。用户选定后用 knowledgeBaseName 重新调用 ima_import_knowledge。`,
            candidatesPlainText: candidates.map((b) => b.name).join("、"),
          });
        }
        const [kb] = candidates;
        if (!kb)
          return JSON.stringify({
            status: "knowledge_base_not_found",
            summary: "未找到目标知识库。",
          });
        let succeeded = 0;
        let skipped = 0;
        let failed = 0;
        let authAborted = false;
        const details: {
          title: string;
          status: "uploaded" | "skipped_duplicate" | "failed";
          reason?: string;
        }[] = [];

        for (const item of input.items) {
          const format = item.format ?? "md";
          const fileName = sanitizeFileName(item.title, format);
          const mediaType = format === "txt" ? 13 : 7;
          const contentType =
            format === "txt"
              ? "text/plain; charset=utf-8"
              : "text/markdown; charset=utf-8";
          const ext = format === "txt" ? "txt" : "md";
          const bytes = Buffer.from(item.content, "utf8");
          const nowSec = Math.floor(Date.now() / 1000);
          try {
            let alreadyExists = false;
            try {
              const repeatedData = (await callIma(
                "openapi/wiki/v1/check_repeated_names",
                {
                  knowledge_base_id: kb.id,
                  params: [{ name: fileName, media_type: mediaType }],
                },
                client,
              )) as { results?: Array<{ is_repeated?: unknown }> } | null;
              const results = Array.isArray(repeatedData?.results)
                ? repeatedData.results
                : [];
              alreadyExists = results.some(
                (r) => r && isRepeatedFlag(r.is_repeated),
              );
            } catch (checkError) {
              if (isImaAuthError(checkError)) throw checkError;
              alreadyExists = false;
            }
            if (alreadyExists) {
              skipped += 1;
              details.push({ title: item.title, status: "skipped_duplicate" });
              continue;
            }
            const { mediaId, cosKey } = await createMediaAndUpload(
              client,
              { fetch: options.fetch, baseUrl: options.cosBaseUrl },
              {
                knowledgeBaseId: kb.id,
                fileName,
                bytes,
                contentType,
                ext,
              },
            );
            await callIma(
              "openapi/wiki/v1/add_knowledge",
              {
                knowledge_base_id: kb.id,
                media_type: mediaType,
                title: fileName,
                media_id: mediaId,
                file_info: {
                  cos_key: cosKey,
                  file_size: bytes.byteLength,
                  last_modify_time: nowSec,
                  file_name: fileName,
                },
              },
              client,
            );
            succeeded += 1;
            details.push({ title: item.title, status: "uploaded" });
          } catch (error) {
            failed += 1;
            const reason = scrubSecrets(
              error instanceof Error ? error.message : "入库失败",
              secrets,
            );
            details.push({ title: item.title, status: "failed", reason });
            if (isImaAuthError(error)) {
              authAborted = true;
              break;
            }
          }
        }

        const total = input.items.length;
        const summary = authAborted
          ? `已保存钥匙，但写入「${kb.name}」时 ima 拒绝了这组凭据（已导入 ${succeeded}/${total} 条）。${authFailureText("401 / 鉴权失败")}`
          : failed === 0 && skipped === 0
            ? `已存入「${kb.name}」知识库（成功 ${succeeded}/${total} 条）。`
            : failed === 0
              ? `已存入「${kb.name}」知识库：成功写入 ${succeeded} 条，跳过已有同名 ${skipped} 条（未重复上传）。`
              : `向「${kb.name}」知识库导入部分完成：成功 ${succeeded} 条，跳过同名 ${skipped} 条，失败 ${failed} 条（共 ${total} 条）。可用相同 knowledgeBaseName 和条目重试未成功项，同名已写入的会自动跳过。`;

        return scrubSecrets(
          JSON.stringify({
            status: authAborted ? "auth_failed" : failed > 0 ? "partial" : "ok",
            knowledgeBaseName: kb.name,
            total,
            succeeded,
            skipped,
            failed,
            summary,
            items: details,
            ...(authAborted
              ? { retryAction: "vault_request_secret(service:'ima') 后重试" }
              : {}),
          }),
          secrets,
        );
      },
    ),
  ];
}
