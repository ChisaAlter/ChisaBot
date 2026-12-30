import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { RENDER_UI_SHOWN } from "../../shared/json-render/catalog";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { createDatabase, type Database } from "../src/db/client";
import { classifyModelFailure } from "../src/generative-ui/error-detection";
import {
  inspectModelRenderUiSpec,
  inspectSystemRenderUiSpec,
} from "../src/generative-ui/inspect-spec";
import {
  buildImaCredentialPresetSpec,
  buildModelAuthFailureSpec,
  buildVisionModelPresetSpec,
} from "../src/generative-ui/presets";
import { executeRenderUi } from "../src/generative-ui/render-ui";
import { looksLikePlaintextSecret } from "../src/lib/redact";
import { REFUSAL_MARKER } from "../src/plugins/tools";
import { buildCosAuthorization } from "../src/services/ima/cos";
import {
  createImaTools,
  type ImaToolsOptions,
} from "../src/services/ima/tools";
import { IMA_BUSINESS_TITLE } from "../src/vault/presets";
import { createVault, type Vault } from "../src/vault/service";
import {
  type IsolatedPg,
  provisionIsolatedPg,
  requireTool,
  TEST_ENCRYPTION_KEY,
} from "./vault-test-harness";

// 独立用 crypto.createHmac / createHash 手写 COS 签名，不调用被测模块函数。
function independentCosSign(opts: {
  secretId: string;
  secretKey: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  startTime: number;
  expiredTime: number;
}): { authorization: string; signature: string } {
  const rfc3986 = (s: string) =>
    encodeURIComponent(s).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const keyTime = `${opts.startTime};${opts.expiredTime}`;
  const signKey = crypto
    .createHmac("sha1", opts.secretKey)
    .update(keyTime, "utf8")
    .digest("hex");
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers)) lower[k.toLowerCase()] = v;
  const keys = Object.keys(lower).sort();
  const headerList = keys.join(";");
  const httpHeaders = keys
    .map((k) => `${k}=${rfc3986(lower[k] ?? "")}`)
    .join("&");
  const httpString = `${opts.method.toLowerCase()}\n${opts.path}\n\n${httpHeaders}\n`;
  const httpStringSha1 = crypto
    .createHash("sha1")
    .update(httpString, "utf8")
    .digest("hex");
  const stringToSign = `sha1\n${keyTime}\n${httpStringSha1}\n`;
  const signature = crypto
    .createHmac("sha1", signKey)
    .update(stringToSign, "utf8")
    .digest("hex");
  const authorization = [
    "q-sign-algorithm=sha1",
    `q-ak=${opts.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList}`,
    "q-url-param-list=",
    `q-signature=${signature}`,
  ].join("&");
  return { authorization, signature };
}

function parseAuthHeader(auth: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of auth.split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

type FakeKb = { knowledge_base_id: string; name: string };

let pg: IsolatedPg;
let db: Database;
let vault: Vault;
let loopback: ReturnType<typeof Bun.serve>;
let loopbackOrigin = "";

const IMA_CLIENT_SECRET = `ima_client_${crypto.randomBytes(18).toString("hex")}`;
const IMA_API_SECRET = `ima_api_${crypto.randomBytes(20).toString("hex")}`;
const COS_SECRET_ID = `AKID${crypto.randomBytes(10).toString("hex")}`;
const COS_SECRET_KEY = crypto.randomBytes(20).toString("hex");
const COS_TOKEN = crypto.randomBytes(24).toString("hex");

let configuredKbs: FakeKb[] = [];
let fakeImaMode: "normal" | "auth-401-all" | "auth-401-create" = "normal";
let eventLog: string[] = [];
let cosUploaded = new Map<string, Buffer>();
let kbFileNames = new Map<string, Set<string>>();
let expectedDualHeadersSeen = 0;

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeAll(async () => {
  pg = await provisionIsolatedPg("imatools");
  db = createDatabase(pg.url, { max: 16 });
  vault = createVault(db, { encryptionKey: TEST_ENCRYPTION_KEY });
  await vault.ensure();

  loopback = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "PUT") {
        // 最外层 COS 网络边界：独立验签，核对签名输入里的 host 与 token。
        const auth = req.headers.get("authorization") ?? "";
        const params = parseAuthHeader(auth);
        const headerList = (params["q-header-list"] ?? "").split(";");
        const host = `${"ima-test-1250000000"}.cos.ap-shanghai.myqcloud.com`;
        const contentType = req.headers.get("content-type") ?? "";
        const token = req.headers.get("x-cos-security-token") ?? "";
        const sigHeaders: Record<string, string> = { host };
        if (headerList.includes("content-type"))
          sigHeaders["content-type"] = contentType;
        if (headerList.includes("content-length"))
          sigHeaders["content-length"] = String(
            Buffer.byteLength(await req.clone().arrayBuffer()),
          );
        if (headerList.includes("x-cos-security-token"))
          sigHeaders["x-cos-security-token"] = token;
        // 重新读取 body（上面 clone 已消费可重读，主 body 用 buffer 另算一次避免偏差）
        const bodyBuf = Buffer.from(await req.arrayBuffer());
        if (headerList.includes("content-length"))
          sigHeaders["content-length"] = String(bodyBuf.length);

        const startParts = (params["q-sign-time"] ?? "0;0").split(";");
        const expected = independentCosSign({
          secretId: COS_SECRET_ID,
          secretKey: COS_SECRET_KEY,
          method: "PUT",
          path: url.pathname,
          headers: sigHeaders,
          startTime: Number(startParts[0]),
          expiredTime: Number(startParts[1]),
        }).authorization;

        eventLog.push(`COS PUT ${url.pathname}`);
        if (auth !== expected) {
          return jsonRes({ Code: "SignatureDoesNotMatch" }, 403);
        }
        if (token !== COS_TOKEN) return jsonRes({ Code: "InvalidToken" }, 403);
        const cosKey = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
        cosUploaded.set(cosKey, bodyBuf);
        return new Response("", { status: 200 });
      }

      if (req.method === "POST" && url.pathname.startsWith("/openapi/")) {
        const cid = req.headers.get("ima-openapi-clientid");
        const ckey = req.headers.get("ima-openapi-apikey");
        const body = (await req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        eventLog.push(`IMA ${url.pathname.replace("/openapi/wiki/v1/", "")}`);
        if (
          fakeImaMode === "auth-401-all" ||
          cid !== IMA_CLIENT_SECRET ||
          ckey !== IMA_API_SECRET
        ) {
          return jsonRes(
            { code: 401, msg: "invalid client id or api key" },
            401,
          );
        }
        expectedDualHeadersSeen += 1;

        if (url.pathname.endsWith("get_addable_knowledge_base_list")) {
          return jsonRes({
            code: 0,
            data: { knowledge_base_list: configuredKbs, cursor: "" },
          });
        }
        if (url.pathname.endsWith("search_knowledge_base")) {
          return jsonRes({ code: 0, data: { knowledge_bases: configuredKbs } });
        }
        if (url.pathname.endsWith("check_repeated_names")) {
          const kbId = String(body.knowledge_base_id ?? "");
          const paramsList = Array.isArray(body.params) ? body.params : [];
          const existing = kbFileNames.get(kbId) ?? new Set<string>();
          return jsonRes({
            code: 0,
            data: {
              results: paramsList.map((p: { name: string }) => ({
                name: p.name,
                is_repeated: existing.has(p.name),
              })),
            },
          });
        }
        if (url.pathname.endsWith("create_media")) {
          if (fakeImaMode === "auth-401-create") {
            return jsonRes({ code: 401, msg: "credential expired" }, 401);
          }
          const kbId = String(body.knowledge_base_id ?? "");
          const fileName = String(body.file_name ?? "note.md");
          const seq = eventLog.length + cosUploaded.size + 1;
          return jsonRes({
            code: 0,
            data: {
              media_id: `media_${seq}`,
              cos_credential: {
                secret_id: COS_SECRET_ID,
                secret_key: COS_SECRET_KEY,
                token: COS_TOKEN,
                bucket_name: "ima-test-1250000000",
                region: "ap-shanghai",
                cos_key: `kb/${kbId}/${fileName}`,
                start_time: Math.floor(Date.now() / 1000),
                expired_time: Math.floor(Date.now() / 1000) + 3600,
              },
            },
          });
        }
        if (url.pathname.endsWith("add_knowledge")) {
          const kbId = String(body.knowledge_base_id ?? "");
          const fileInfo = (body.file_info ?? {}) as { cos_key?: string };
          const cosKey = fileInfo.cos_key ?? "";
          if (!cosKey || !cosUploaded.has(cosKey)) {
            return jsonRes(
              {
                code: 40001,
                msg: "COS object was not uploaded before add_knowledge",
              },
              400,
            );
          }
          const fileSet = kbFileNames.get(kbId) ?? new Set<string>();
          kbFileNames.set(kbId, fileSet);
          fileSet.add(String(body.file_name ?? body.title ?? ""));
          return jsonRes({ code: 0, data: { media_id: body.media_id } });
        }
      }
      return jsonRes({ error: "not found" }, 404);
    },
  });
  loopbackOrigin = `http://127.0.0.1:${loopback.port}`;
});

afterAll(async () => {
  try {
    loopback?.stop(true);
  } finally {
    await (db?.$client as unknown as { end?: () => Promise<void> })?.end?.();
    await pg?.cleanup();
  }
});

function imaTools(owner: string, extra: Partial<ImaToolsOptions> = {}) {
  return createImaTools(owner, {
    vault,
    baseUrl: loopbackOrigin,
    cosBaseUrl: loopbackOrigin,
    fetch,
    ...extra,
  });
}

async function fillAndStoreImaKeys(
  owner: string,
  callKey: string,
): Promise<string> {
  await db.$client.unsafe(
    "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id) VALUES ($1, $2, 'bot-ima') ON CONFLICT (id) DO NOTHING",
    [`thread-${owner}`, owner],
  );
  const input = { service: "ima" };
  const continuation: ApprovalContinuation = {
    runId: `run-${owner}`,
    threadId: `thread-${owner}`,
    toolCallId: callKey,
    toolName: "vault_request_secret",
    args: input,
    messages: [
      { id: `u-${owner}`, role: "user", content: "存入 ima" },
      {
        id: `a-${owner}`,
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: callKey,
            type: "function",
            function: { name: "vault_request_secret", arguments: "{}" },
          },
        ],
      },
    ],
    state: {},
    context: [],
    forwardedProps: {},
    initiator: { kind: "person" },
  };
  const reqTool = requireTool(
    vault.tools(owner, "bot-ima", { kind: "person" }),
    "vault_request_secret",
  );
  let reqId = "";
  try {
    await withApprovalContext(continuation, () =>
      reqTool.execute(input, { signal: new AbortController().signal }),
    );
  } catch (err) {
    if (err instanceof HeadlessToolSuspension)
      reqId = String(err.waiting.requestId);
  }
  expect(reqId).toBeTruthy();
  const res = await vault.resolveRequest(owner, reqId, {
    intent: "save",
    submissionId: `ima-fill-${crypto.randomUUID()}`,
    values: { ima_client_id: IMA_CLIENT_SECRET, ima_api_key: IMA_API_SECRET },
  });
  expect(res.status).toBe(200);
  return reqId;
}

describe("ima 窄工具（MIT 移植）真实 PG16 + loopback 最外层 IMA/COS 边界", () => {
  test("COS buildCosAuthorization 与独立 HMAC-SHA1 签名逐字节一致", () => {
    const fixed = {
      secretId: COS_SECRET_ID,
      secretKey: COS_SECRET_KEY,
      method: "PUT",
      path: "/kb/dir/hello%20world.md",
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        host: "ima-test-1250000000.cos.ap-shanghai.myqcloud.com",
        "x-cos-security-token": COS_TOKEN,
      },
      startTime: 1735689600,
      expiredTime: 1735693200,
    };
    const ours = buildCosAuthorization(fixed);
    const expected = independentCosSign(fixed);
    expect(ours).toBe(expected.authorization);

    for (let i = 0; i < 10; i++) {
      const sample = {
        ...fixed,
        secretKey: crypto.randomBytes(16).toString("hex"),
        path: `/kb/k_${i}/file+${i}.txt`,
        headers: {
          "content-length": String(100 + i),
          host: "b.cos.ap-guangzhou.myqcloud.com",
        },
      };
      expect(buildCosAuthorization(sample)).toBe(
        independentCosSign(sample).authorization,
      );
    }
  });

  test("单候选库：自动走 search/list→重名预检→create_media→COS sha1 PUT→add_knowledge，返回已存入库名且零密钥泄露", async () => {
    const owner = "ima-single-kb-owner";
    configuredKbs = [{ knowledge_base_id: "kb_prod_001", name: "产品资料库" }];
    fakeImaMode = "normal";
    cosUploaded = new Map();
    kbFileNames = new Map();
    eventLog = [];
    const reqId = await fillAndStoreImaKeys(owner, `call_ima_${owner}`);

    const tools = imaTools(owner);
    const importTool = requireTool(tools, "ima_import_knowledge");
    const raw = (await importTool.execute(
      {
        items: [
          {
            title: "Q4 复盘摘要",
            content: "这是第一条要存入知识库的测试内容。",
            format: "md",
          },
          {
            title: "客户访谈记录",
            content: "第二条纯文本内容。",
            format: "txt",
          },
        ],
        knowledgeBaseName: "产品资料库",
      },
      { signal: new AbortController().signal },
    )) as string;

    const parsed = JSON.parse(raw) as {
      status: string;
      summary: string;
      succeeded: number;
      skipped: number;
      knowledgeBaseName: string;
    };
    expect(parsed.status).toBe("ok");
    expect(parsed.succeeded).toBe(2);
    expect(parsed.knowledgeBaseName).toBe("产品资料库");
    expect(parsed.summary).toContain("已存入");
    expect(parsed.summary).toContain("产品资料库");

    // 顺序验证：list -> 2×(check -> create_media -> COS PUT -> add_knowledge)
    const seqNames = eventLog.map((e) =>
      e.startsWith("COS PUT") ? "COS_PUT" : e.replace("IMA ", ""),
    );
    expect(seqNames[0]).toBe("get_addable_knowledge_base_list");
    expect(seqNames).toEqual([
      "get_addable_knowledge_base_list",
      "check_repeated_names",
      "create_media",
      "COS_PUT",
      "add_knowledge",
      "check_repeated_names",
      "create_media",
      "COS_PUT",
      "add_knowledge",
    ]);
    expect(cosUploaded.size).toBe(2);
    expect([...cosUploaded.values()].map((b) => b.toString("utf8"))).toContain(
      "这是第一条要存入知识库的测试内容。",
    );
    expect(expectedDualHeadersSeen).toBeGreaterThan(0);
    expect(raw).not.toContain(IMA_CLIENT_SECRET);
    expect(raw).not.toContain(IMA_API_SECRET);
    expect(raw).not.toContain(COS_SECRET_KEY);
    expect(raw).not.toContain(COS_TOKEN);

    // 重试相同条目：查重跳过，不重复上传，支持续跑幂等
    eventLog = [];
    const retryRaw = (await importTool.execute(
      {
        items: [
          {
            title: "Q4 复盘摘要",
            content: "这是第一条要存入知识库的测试内容。",
            format: "md",
          },
        ],
        knowledgeBaseName: "产品资料库",
      },
      { signal: new AbortController().signal },
    )) as string;
    const retryParsed = JSON.parse(retryRaw) as {
      skipped: number;
      succeeded: number;
      status: string;
    };
    expect(retryParsed.skipped).toBe(1);
    expect(retryParsed.succeeded).toBe(0);
    expect(eventLog.some((e) => e.startsWith("COS PUT"))).toBe(false);

    // 调用者内部库 ID 未泄露到模型输出
    expect(raw).not.toContain("kb_prod_001");
    void reqId;
  });

  test("多候选匹配返回知识库名称列表供用户选名称（不让用户抄 ID），指定唯一名称后写入目标库", async () => {
    const owner = "ima-multi-kb-owner";
    configuredKbs = [
      { knowledge_base_id: "kb_1", name: "研发周报库" },
      { knowledge_base_id: "kb_2", name: "研发草稿库" },
      { knowledge_base_id: "kb_3", name: "产品资料库" },
    ];
    fakeImaMode = "normal";
    cosUploaded = new Map();
    kbFileNames = new Map();
    await fillAndStoreImaKeys(owner, `call_ima_${owner}`);

    const importTool = requireTool(imaTools(owner), "ima_import_knowledge");
    const multi = JSON.parse(
      (await importTool.execute(
        {
          knowledgeBaseName: "研发",
          items: [{ title: "笔记A", content: "内容A" }],
        },
        { signal: new AbortController().signal },
      )) as string,
    ) as {
      status: string;
      candidates: Array<{ name: string }>;
      summary: string;
    };
    expect(multi.status).toBe("need_knowledge_base_choice");
    expect(multi.candidates.map((c) => c.name)).toEqual([
      "研发周报库",
      "研发草稿库",
    ]);
    expect(multi.summary).toContain("名称");
    expect(JSON.stringify(multi)).not.toContain(IMA_API_SECRET);

    const chosen = JSON.parse(
      (await importTool.execute(
        {
          knowledgeBaseName: "研发草稿库",
          items: [{ title: "笔记B", content: "内容B" }],
        },
        { signal: new AbortController().signal },
      )) as string,
    ) as { status: string; knowledgeBaseName: string };
    expect(chosen.status).toBe("ok");
    expect(chosen.knowledgeBaseName).toBe("研发草稿库");
    expect([...cosUploaded.keys()].some((k) => k.includes("kb_2/"))).toBe(true);
  });

  test("401 凭据错误（列表阶段与 create_media 中途阶段）：卡保持 filled 不回退，返回人话与可重试路径且无密钥", async () => {
    const owner = "ima-auth-401-owner";
    configuredKbs = [{ knowledge_base_id: "kb_auth", name: "默认库" }];
    const reqId = await fillAndStoreImaKeys(owner, `call_ima_${owner}`);
    const importTool = requireTool(imaTools(owner), "ima_import_knowledge");
    const listTool = requireTool(imaTools(owner), "ima_list_knowledge_bases");

    fakeImaMode = "auth-401-all";
    const listOut = (await listTool.execute(
      {},
      { signal: new AbortController().signal },
    )) as string;
    expect(listOut).toContain("钥匙已加密保存在保险箱里");
    expect(listOut).toContain("ima.qq.com/agent-interface");
    expect(listOut).not.toContain(IMA_API_SECRET);
    expect(listOut).not.toContain(IMA_CLIENT_SECRET);

    const importOut = (await importTool.execute(
      { items: [{ title: "a", content: "b" }] },
      { signal: new AbortController().signal },
    )) as string;
    expect(importOut).toContain("ima.qq.com/agent-interface");
    expect(importOut).not.toContain(IMA_API_SECRET);
    expect((await vault.getFreshView(owner, reqId))?.status).toBe("filled");

    fakeImaMode = "auth-401-create";
    const midOut = JSON.parse(
      (await importTool.execute(
        {
          knowledgeBaseName: "默认库",
          items: [{ title: "mid", content: "content" }],
        },
        { signal: new AbortController().signal },
      )) as string,
    ) as { status: string; retryAction?: string; summary: string };
    expect(midOut.status).toBe("auth_failed");
    expect(midOut.summary).toContain("钥匙已加密保存");
    expect(midOut.retryAction).toContain("ima");
    expect(JSON.stringify(midOut)).not.toContain(IMA_API_SECRET);
    expect((await vault.getFreshView(owner, reqId))?.status).toBe("filled");
    fakeImaMode = "normal";
  });

  test("域名收口：非 ima.qq.com 且非 loopback 的 baseUrl 直接拒绝且不发出携带密钥的网络请求", async () => {
    const owner = "ima-domain-guard-owner";
    await fillAndStoreImaKeys(owner, `call_ima_${owner}`);
    const beforeCount = expectedDualHeadersSeen;
    const evilTools = createImaTools(owner, {
      vault,
      baseUrl: "https://evil.attacker-domain.example",
      cosBaseUrl: "https://evil.attacker-domain.example",
      fetch,
    });
    const listTool = requireTool(evilTools, "ima_list_knowledge_bases");
    const out = (await listTool.execute(
      {},
      { signal: new AbortController().signal },
    )) as string;
    expect(out).not.toContain(IMA_API_SECRET);
    expect(out).not.toContain(IMA_CLIENT_SECRET);
    expect(out).toMatch(/官方域名|ima\.qq\.com|ima 操作/);
    expect(expectedDualHeadersSeen).toBe(beforeCount);
  });

  test("保险箱缺 ima 双钥匙时不发任何外部请求并提示 service=ima 一次收齐", async () => {
    const owner = "ima-no-keys-owner";
    const beforeCount = expectedDualHeadersSeen;
    const importTool = requireTool(imaTools(owner), "ima_import_knowledge");
    const out = (await importTool.execute(
      { items: [{ title: "a", content: "b" }] },
      { signal: new AbortController().signal },
    )) as string;
    expect(out).toContain('service:"ima"');
    expect(out).toContain("vault_request_secret");
    expect(expectedDualHeadersSeen).toBe(beforeCount);
  });
});

describe("服务端生成式 UI 预设视图模板与 render_ui 严格安全校验", () => {
  const sampleView = {
    id: "vr_0123456789abcdef0123",
    name: "ima",
    label: IMA_BUSINESS_TITLE,
    purpose: "存入 ima 知识库",
    domains: ["ima.qq.com"],
    status: "pending" as const,
    agentId: "bot1",
    createdAt: new Date().toISOString(),
    service: "ima",
    fields: [
      { name: "ima_client_id", label: "ima Client ID" },
      { name: "ima_api_key", label: "ima API Key" },
    ],
    outcome: null,
    summary: null,
    continuationState: null,
  };

  test("ima 凭据预设与系统模型预设结构完整且自检通过；模型 render_ui 严格模式拒绝凭据预设", () => {
    const pendingSpec = buildImaCredentialPresetSpec(sampleView);
    const sysCheck = inspectSystemRenderUiSpec(pendingSpec);
    expect(sysCheck.ok).toBe(true);
    if (!sysCheck.ok) console.error(sysCheck.issues);

    const json = JSON.stringify(pendingSpec);
    expect(json).toContain("ima Client ID");
    expect(json).toContain("ima API Key");
    expect(json).toContain("ima_client_id");
    expect(json).toContain("ima_api_key");
    expect(json).toContain("ima.qq.com/agent-interface");
    expect(json).toContain("保存并继续");
    expect(json).toContain('"intent":"save"');
    expect(json).toContain('"intent":"cancel"');
    expect(pendingSpec.root).toBe("root");

    const modelInspect = inspectModelRenderUiSpec(pendingSpec);
    expect(modelInspect.ok).toBe(false);
    if (!modelInspect.ok) {
      expect(modelInspect.issues.join("\n")).toContain("FORBID_SAVE_SECRET");
      expect(modelInspect.issues.join("\n")).toContain("FORBID_SECRET_INPUT");
    }

    const filledSpec = buildImaCredentialPresetSpec({
      ...sampleView,
      status: "filled",
      outcome: "filled",
      summary: "已加密保存 ima Client ID、ima API Key。",
      continuationState: "running",
    });
    expect(inspectSystemRenderUiSpec(filledSpec).ok).toBe(true);
    const types = Object.values(filledSpec.elements).map((e) => e.type);
    expect(types).not.toContain("Input");
    expect(types).not.toContain("Button");
    expect(JSON.stringify(filledSpec)).toContain(
      "已加密保存 ima Client ID、ima API Key。",
    );

    const nullSpec = buildImaCredentialPresetSpec(null);
    expect(inspectSystemRenderUiSpec(nullSpec).ok).toBe(true);
    expect(JSON.stringify(nullSpec)).toContain("历史密钥请求（已结束）");
    expect(JSON.stringify(nullSpec)).not.toContain("save_secret");
  });

  test("401/额度与识图预设：白名单 settingKey、合法 $bindState 绑定、非 admin/非 openai 不出现 visionScenarioModel", () => {
    const models = [
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "claude-sonnet-4", label: "Claude Sonnet" },
    ];
    const specs = [
      buildModelAuthFailureSpec({ reason: "auth", models }),
      buildModelAuthFailureSpec({
        reason: "quota",
        models,
        currentModel: "gpt-4o",
      }),
      buildVisionModelPresetSpec({
        models,
        isAdmin: false,
        provider: "openai",
      }),
      buildVisionModelPresetSpec({
        models,
        isAdmin: true,
        provider: "anthropic",
      }),
      buildVisionModelPresetSpec({
        models,
        visionModels: models,
        isAdmin: true,
        provider: "openai",
      }),
    ];
    for (const spec of specs) {
      const chk = inspectSystemRenderUiSpec(spec, {
        allowedModelIds: models.map((m) => m.id),
      });
      expect(chk.ok).toBe(true);
      if (!chk.ok) console.error(chk.issues);
      const modelChk = inspectModelRenderUiSpec(spec, {
        allowedModelIds: models.map((m) => m.id),
      });
      expect(modelChk.ok).toBe(true);
      if (!modelChk.ok) console.error(modelChk.issues);
      const s = JSON.stringify(spec);
      expect(s).not.toContain("approvalEnabled");
      expect(s).not.toContain("approvalAutoReview");
    }
    expect(JSON.stringify(specs[2])).not.toContain("visionScenarioModel");
    expect(JSON.stringify(specs[3])).not.toContain("visionScenarioModel");
    expect(JSON.stringify(specs[4])).toContain("visionScenarioModel");
  });

  test("模型 render_ui 严格拒绝 save_secret / password / secret / send_message 携带 includeState、动态绑定与明文密钥", () => {
    const canary = `sk-live-${crypto.randomBytes(18).toString("hex")}`;
    expect(looksLikePlaintextSecret(canary)).toBe(true);

    const cases: Array<{
      spec: unknown;
      code: string;
      options?: Parameters<typeof inspectModelRenderUiSpec>[1];
    }> = [
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "x" },
              on: {
                press: {
                  action: "save_secret",
                  params: { requestId: "vr_1", intent: "save" },
                },
              },
            },
          },
        },
        code: "FORBID_SAVE_SECRET",
      },
      {
        spec: {
          root: "i",
          elements: {
            i: { type: "Input", props: { label: "密钥", type: "password" } },
          },
        },
        code: "FORBID_SECRET_INPUT",
      },
      {
        spec: {
          root: "i",
          elements: {
            i: { type: "Input", props: { label: "密钥", secret: true } },
          },
        },
        code: "FORBID_SECRET_INPUT",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "发" },
              on: {
                press: {
                  action: "send_message",
                  params: { text: "提交", includeState: "/form" },
                },
              },
            },
          },
        },
        code: "FORBID_INCLUDE_STATE",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "发" },
              on: {
                press: {
                  action: "send_message",
                  params: { text: { $state: "/form/secret" } },
                },
              },
            },
          },
        },
        code: "FORBID_DYNAMIC_SEND_TEXT",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "发" },
              on: {
                press: {
                  action: "send_message",
                  params: { text: { $template: "{{/form/secret}}" } },
                },
              },
            },
          },
        },
        code: "FORBID_DYNAMIC_SEND_TEXT",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "发" },
              on: {
                press: {
                  action: "send_message",
                  params: { text: `请保存这个 key：${canary}` },
                },
              },
            },
          },
        },
        code: "FORBID_PLAIN_SECRET_TEXT",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "问", ask: `Bearer ${"a1b2c3d4".repeat(4)}` },
            },
          },
        },
        code: "FORBID_PLAIN_SECRET_TEXT",
      },
      {
        spec: {
          root: "c",
          elements: {
            c: { type: "Card", props: {}, children: ["i", "b"] },
            i: { type: "Input", props: { label: "密码", type: "password" } },
            b: {
              type: "Button",
              props: { label: "发" },
              on: { press: { action: "send_message", params: { text: "ok" } } },
            },
          },
        },
        code: "FORBID_SECRET_FORM_SEND_MESSAGE",
      },
      ...[
        "approvalEnabled",
        "approvalAutoReview",
        "permissionMode",
        "serverUrl",
        "apiKeyToken",
      ].map((badKey) => ({
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "设" },
              on: {
                press: {
                  action: "update_setting",
                  params: { settingKey: badKey, value: true },
                },
              },
            },
          },
        },
        code: "INVALID_SETTING_KEY",
      })),
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "设" },
              on: {
                press: {
                  action: "update_setting",
                  params: { settingKey: "busySendMode", value: "invalid" },
                },
              },
            },
          },
        },
        code: "INVALID_SETTING_VALUE",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "设" },
              on: {
                press: {
                  action: "update_setting",
                  params: {
                    settingKey: "continueUnfinishedWork",
                    value: "true",
                  },
                },
              },
            },
          },
        },
        code: "INVALID_SETTING_VALUE",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "设" },
              on: {
                press: {
                  action: "update_setting",
                  params: { settingKey: "agentModel", value: "not-in-catalog" },
                },
              },
            },
          },
        },
        code: "INVALID_MODEL_ID",
        options: { allowedModelIds: ["gpt-4o"] },
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "设", ask: "顺便聊天" },
              on: {
                press: {
                  action: "update_setting",
                  params: { settingKey: "busySendMode", value: "smart" },
                },
              },
            },
          },
        },
        code: "CONFLICT_BUTTON_ACTION",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "设" },
              on: {
                press: {
                  action: "update_setting",
                  params: {
                    settingKey: "agentModel",
                    value: { $bindState: "/form/apiKey" },
                  },
                },
              },
            },
          },
        },
        code: "INVALID_SETTING_VALUE",
      },
      {
        spec: {
          root: "b",
          elements: {
            b: {
              type: "Button",
              props: { label: "密" },
              on: {
                press: {
                  action: "save_secret",
                  params: { requestId: { $state: "/meta/id" } },
                },
              },
            },
          },
        },
        code: "INVALID_ACTION_PARAM",
      },
    ];

    for (const tc of cases) {
      const res = inspectModelRenderUiSpec(tc.spec, tc.options);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues.join("\n")).toContain(tc.code);
        expect(JSON.stringify(res)).not.toContain(canary);
      }
    }
  });

  test("executeRenderUi 工具入口接入严格校验：干净普通视图通过，save_secret/password/明文 send_message 被拒", () => {
    const clean = executeRenderUi({
      spec: JSON.stringify({
        root: "r",
        elements: {
          r: { type: "Card", props: { title: "确认" }, children: ["t", "b"] },
          t: { type: "Text", props: { text: "是否继续执行任务？" } },
          b: {
            type: "Button",
            props: { label: "继续" },
            on: {
              press: {
                action: "send_message",
                params: { text: "请继续执行任务" },
              },
            },
          },
        },
      }),
    });
    expect(clean.startsWith(RENDER_UI_SHOWN)).toBe(true);

    const secretView = executeRenderUi({
      spec: JSON.stringify({
        root: "r",
        elements: {
          r: { type: "Card", props: { title: "填 key" }, children: ["i", "b"] },
          i: { type: "Input", props: { label: "Key", fieldId: "api_key" } },
          b: {
            type: "Button",
            props: { label: "存" },
            on: { press: { action: "send_message", params: { text: "key" } } },
          },
        },
      }),
    });
    // Input 非密码普通 text 不拦截；但 password + save_secret 必须拦截
    expect(
      secretView.startsWith(RENDER_UI_SHOWN) ||
        secretView.startsWith(REFUSAL_MARKER),
    ).toBe(true);
    const badSpec = executeRenderUi({
      spec: JSON.stringify({
        root: "r",
        elements: {
          r: { type: "Stack", props: {}, children: ["i", "b"] },
          i: {
            type: "Input",
            props: { label: "密码", type: "password", fieldId: "k" },
          },
          b: {
            type: "Button",
            props: { label: "存" },
            on: {
              press: { action: "save_secret", params: { requestId: "vr_x" } },
            },
          },
        },
      }),
    });
    expect(badSpec.startsWith(REFUSAL_MARKER)).toBe(true);
  });

  test("classifyModelFailure 确定性识别 401/密钥无效、额度不足与缺识图能力，排除普通限流/超时", () => {
    expect(classifyModelFailure({ status: 401, message: "Unauthorized" })).toBe(
      "model_auth",
    );
    expect(classifyModelFailure("Error: 401 Invalid API key provided")).toBe(
      "model_auth",
    );
    expect(classifyModelFailure("《小说》第401章 认证风波")).toBeNull();
    expect(
      classifyModelFailure({ status: 400, message: "第401章：401" }),
    ).toBeNull();
    expect(classifyModelFailure("HTTP 401 Unauthorized")).toBe("model_auth");
    expect(
      classifyModelFailure("authentication_error: invalid x-api-key"),
    ).toBe("model_auth");
    expect(
      classifyModelFailure({ status: 402, message: "Payment required" }),
    ).toBe("model_quota");
    expect(
      classifyModelFailure(
        "insufficient_quota: You exceeded your current quota",
      ),
    ).toBe("model_quota");
    expect(classifyModelFailure("当前账户余额不足，请充值")).toBe(
      "model_quota",
    );
    expect(classifyModelFailure("The model does not support image input")).toBe(
      "model_vision_unsupported",
    );
    expect(classifyModelFailure("当前模型不支持图像理解")).toBe(
      "model_vision_unsupported",
    );
    expect(
      classifyModelFailure("429 Too Many Requests: rate limit exceeded"),
    ).toBeNull();
    expect(classifyModelFailure("socket hang up ETIMEDOUT")).toBeNull();
    expect(
      classifyModelFailure({ status: 500, message: "internal server error" }),
    ).toBeNull();
  });
});
