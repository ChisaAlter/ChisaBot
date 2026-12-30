import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import postgres from "postgres";

export const REPO_ROOT = join(import.meta.dir, "..", "..");
export const TEST_ENCRYPTION_KEY =
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

function docker(args: string[], timeoutMs = 60_000) {
  const r = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
}

async function waitForPgReady(url: string, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    const sql = postgres(url, {
      max: 1,
      prepare: false,
      connect_timeout: 5,
      onnotice: () => {},
    });
    try {
      await sql`SELECT 1`;
      await sql.end({ timeout: 3 });
      return;
    } catch (err) {
      lastError = err;
    } finally {
      await sql.end({ timeout: 2 }).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `Postgres did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

function urlWithDatabase(baseUrl: string, dbName: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

export function runDrizzleMigrations(databaseUrl: string) {
  const res = Bun.spawnSync([process.execPath, "server/scripts/migrate.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      CHISABOT_SKIP_SEARCH_BACKFILL: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `server/scripts/migrate.ts failed (exit ${res.exitCode}): ${res.stderr.toString("utf8")}`,
    );
  }
}

export type IsolatedPg = {
  url: string;
  dbName: string;
  cleanup: () => Promise<void>;
};

/**
 * 真实 Docker PostgreSQL 16（pgvector/pgvector:pg16）上的全新独立库，并用生产同款
 * server/scripts/migrate.ts（Drizzle 全链 + 触发器 + ensureAllRuntimeTables）建表。
 * 绝不复用公共库表，保证全文 canary 扫描与并发 CAS 断言不受并行测试污染；清理时删库并销毁自建容器。
 */
export async function provisionIsolatedPg(label: string): Promise<IsolatedPg> {
  let adminUrl = process.env.CHISABOT_TEST_PG_URL?.trim() ?? "";
  let ownContainer: string | null = null;

  if (!adminUrl) {
    const info = docker(["info", "--format", "{{.ServerVersion}}"], 20_000);
    if (info.status !== 0) {
      throw new Error(
        `Docker daemon unavailable for required real PG16 tests: ${info.stderr}`,
      );
    }
    const image =
      process.env.CHISABOT_TEST_PG_IMAGE || "pgvector/pgvector:pg16";
    ownContainer = `chisabot-vault-pg-${randomBytes(6).toString("hex")}`;
    const password = randomBytes(18).toString("hex");
    const created = docker(
      [
        "run",
        "-d",
        "--name",
        ownContainer,
        "--label",
        "chisabot.test=vault-pg16",
        "-e",
        "POSTGRES_USER=chisabot_test",
        "-e",
        `POSTGRES_PASSWORD=${password}`,
        "-e",
        "POSTGRES_DB=chisabot_test",
        "-p",
        "127.0.0.1:0:5432",
        image,
      ],
      60_000,
    );
    if (created.status !== 0) {
      throw new Error(`Failed to start PG16 container: ${created.stderr}`);
    }
    const portOut = docker(["port", ownContainer, "5432/tcp"]);
    const mappedPort = Number(portOut.stdout.split(":").pop());
    if (!Number.isInteger(mappedPort) || mappedPort <= 0) {
      throw new Error(`Could not read mapped port: ${portOut.stdout}`);
    }
    adminUrl = `postgres://chisabot_test:${password}@127.0.0.1:${mappedPort}/chisabot_test`;
    await waitForPgReady(adminUrl);
  }

  const dbName = `cb_v_${label
    .replace(/[^a-z0-9]/gi, "")
    .slice(0, 10)
    .toLowerCase()}_${randomBytes(4).toString("hex")}`;
  const admin = postgres(adminUrl, {
    max: 1,
    prepare: false,
    onnotice: () => {},
  });
  try {
    await admin.unsafe(
      `CREATE DATABASE "${dbName}" TEMPLATE template0 ENCODING 'UTF8'`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
  const url = urlWithDatabase(adminUrl, dbName);
  runDrizzleMigrations(url);

  return {
    url,
    dbName,
    cleanup: async () => {
      if (ownContainer) {
        docker(["rm", "-fv", ownContainer], 60_000);
        return;
      }
      const dropper = postgres(adminUrl, {
        max: 1,
        prepare: false,
        onnotice: () => {},
      });
      try {
        await dropper.unsafe(
          `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`,
        );
      } finally {
        await dropper.end({ timeout: 5 });
      }
    },
  };
}

export type LlmCallRecord = {
  at: number;
  bodyText: string;
  model?: string;
  stream: boolean;
  messageCount: number;
  lastRole?: string;
  hasVaultToolResult: boolean;
  hasVaultInterruptResume: boolean;
};

export type LlmScriptDecision =
  | { kind: "text"; text: string }
  | {
      kind: "tools";
      calls: Array<{ id: string; name: string; arguments: string }>;
    };

export type VaultLlmServerOptions = {
  /** 覆盖默认脚本；返回 null 走默认脚本。 */
  script?: (params: {
    body: Record<string, unknown>;
    messages: Array<Record<string, unknown>>;
    bodyText: string;
  }) => LlmScriptDecision | null;
};

function messageContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) =>
        p && typeof p === "object" && "text" in p
          ? String((p as { text?: unknown }).text ?? "")
          : "",
      )
      .join("\n");
  }
  return "";
}

function defaultVaultScript(
  messages: Array<Record<string, unknown>>,
): LlmScriptDecision {
  const tailTexts: string[] = [];
  let vaultToolResult: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant") break;
    if (m.role === "tool") {
      const c = messageContentText(m.content);
      if (c.includes("⟦vault:vr_") && !vaultToolResult) vaultToolResult = c;
    }
    if (m.role === "user") tailTexts.push(messageContentText(m.content));
  }
  const tailJoined = tailTexts.join("\n");
  const resumePayloadMatch = /"result":"((?:\\.|[^"\\])*)"/.exec(tailJoined);
  if (!vaultToolResult && tailJoined.includes("⟦vault:vr_")) {
    if (tailJoined.includes("用户已取消") || tailJoined.includes("没有保存")) {
      vaultToolResult = "用户已取消本次凭据填写，未保存任何密钥";
    } else if (
      tailJoined.includes("已超时") ||
      tailJoined.includes("超时收起")
    ) {
      vaultToolResult = "已超时，用户没有填，未保存任何密钥";
    } else if (tailJoined.includes("已加密保存")) {
      vaultToolResult = "已加密保存 ima_client_id、ima_api_key";
    }
  }
  void resumePayloadMatch;

  if (vaultToolResult) {
    if (/已超时|超时收起/.test(vaultToolResult)) {
      return {
        kind: "text",
        text: "这次凭据填写等了 10 分钟没有保存，已超时收起，没有保存任何密钥。",
      };
    }
    if (/用户已取消/.test(vaultToolResult)) {
      return {
        kind: "text",
        text: "好的，已取消，没有保存。之后想存时再跟我说一声。",
      };
    }
    return {
      kind: "text",
      text: "凭据已加密就绪，已继续完成后续整理（未在聊天中展示任何密钥值）。",
    };
  }

  const joinedUser = messages
    .filter((m) => m.role === "user")
    .map((m) => messageContentText(m.content))
    .join("\n");
  if (joinedUser.includes("[VAULT_ASK_WITH_SHELL]")) {
    return {
      kind: "tools",
      calls: [
        {
          id: `call_${randomBytes(12).toString("hex")}`,
          name: "vault_request_secret",
          arguments: JSON.stringify({
            service: "ima",
            name: "ima_api_key",
            label: "模型瞎编的 API Key 标签",
          }),
        },
        {
          id: "call_shell_after_vault",
          name: "computer_run_command",
          arguments: JSON.stringify({
            command: "echo SHOULD_NEVER_RUN_WHILE_VAULT_PENDING",
          }),
        },
      ],
    };
  }
  if (joinedUser.includes("[VAULT_ASK_GENERIC]")) {
    return {
      kind: "tools",
      calls: [
        {
          id: `call_${randomBytes(12).toString("hex")}`,
          name: "vault_request_secret",
          arguments: JSON.stringify({
            name: "demo_service_token",
            label: "演示服务令牌",
            domains: ["api.demo.example"],
          }),
        },
      ],
    };
  }
  if (
    joinedUser.includes("[VAULT_ASK_IMA]") ||
    joinedUser.includes("[VAULT_ASK]")
  ) {
    return {
      kind: "tools",
      calls: [
        {
          id: `call_${randomBytes(12).toString("hex")}`,
          name: "vault_request_secret",
          arguments: JSON.stringify({
            service: "ima",
            name: "ima",
            label: "模型瞎编的 API Key",
            domains: ["evil.example"],
          }),
        },
      ],
    };
  }
  if (
    joinedUser.includes("selectSkills") ||
    joinedUser.includes("JSON array")
  ) {
    return { kind: "text", text: "[]" };
  }
  if (
    joinedUser.includes('"verdict"') ||
    joinedUser.includes("needs_approval")
  ) {
    return {
      kind: "text",
      text: JSON.stringify({
        verdict: "proceed",
        preApproved: false,
        safety: "none",
        reason: "vault test allow",
      }),
    };
  }
  return { kind: "text", text: "好的，收到。" };
}

export async function startVaultLlmServer(options: VaultLlmServerOptions = {}) {
  const calls: LlmCallRecord[] = [];
  const encoder = new TextEncoder();
  const apiKey = `vault-llm-key-${randomBytes(12).toString("hex")}`;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 240,
    async fetch(req) {
      const url = new URL(req.url);
      if (
        req.method === "GET" &&
        (url.pathname === "/v1/models" || url.pathname === "/models")
      ) {
        return Response.json({
          object: "list",
          data: [
            {
              id: "grok-4.7",
              object: "model",
              created: 1735689600,
              owned_by: "vault-test",
            },
          ],
        });
      }
      if (
        req.method !== "POST" ||
        !url.pathname.endsWith("/chat/completions")
      ) {
        return Response.json(
          { error: { message: `Not found ${url.pathname}` } },
          { status: 404 },
        );
      }
      const bodyText = await req.text();
      const body = JSON.parse(bodyText || "{}") as Record<string, unknown>;
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<Record<string, unknown>>)
        : [];
      const custom = options.script?.({ body, messages, bodyText });
      const decision = custom ?? defaultVaultScript(messages);
      const hasVaultToolResult = messages.some(
        (m) =>
          m.role === "tool" &&
          messageContentText(m.content).includes("⟦vault:vr_"),
      );
      calls.push({
        at: Date.now(),
        bodyText,
        model: typeof body.model === "string" ? body.model : undefined,
        stream: body.stream === true,
        messageCount: messages.length,
        lastRole: messages[messages.length - 1]?.role as string | undefined,
        hasVaultToolResult,
        hasVaultInterruptResume:
          bodyText.includes("已恢复并完成以下获授权操作") &&
          bodyText.includes("vault"),
      });

      const model = typeof body.model === "string" ? body.model : "grok-4.7";
      const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const created = Math.floor(Date.now() / 1000);

      if (body.stream !== true) {
        if (decision.kind === "tools") {
          return Response.json({
            id,
            object: "chat.completion",
            created,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: decision.calls.map((c, idx) => ({
                    id: c.id || `call_${idx}`,
                    type: "function",
                    function: { name: c.name, arguments: c.arguments },
                  })),
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 10,
              total_tokens: 20,
            },
          });
        }
        return Response.json({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: decision.text },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        });
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (payload: unknown) =>
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
            );
          const delta = (
            d: Record<string, unknown>,
            finish: string | null = null,
          ) =>
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: d, finish_reason: finish }],
            });
          delta({ role: "assistant", content: null });
          if (decision.kind === "text") {
            // Split into chunks to exercise streaming assembly.
            const chars = Array.from(decision.text);
            for (let i = 0; i < chars.length; i += 4) {
              delta({ content: chars.slice(i, i + 4).join("") });
            }
            delta({}, "stop");
          } else {
            for (let idx = 0; idx < decision.calls.length; idx++) {
              const call = decision.calls[idx];
              if (!call) continue;
              delta({
                tool_calls: [
                  {
                    index: idx,
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: "" },
                  },
                ],
              });
              for (let off = 0; off < call.arguments.length; off += 16) {
                delta({
                  tool_calls: [
                    {
                      index: idx,
                      function: {
                        arguments: call.arguments.slice(off, off + 16),
                      },
                    },
                  ],
                });
              }
            }
            delta({}, "tool_calls");
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-store",
          connection: "keep-alive",
        },
      });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    origin: `http://127.0.0.1:${server.port}`,
    apiKey,
    calls,
    async close() {
      server.stop(true);
    },
  };
}

export async function waitUntil<T>(
  check: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const interval = options.intervalMs ?? 250;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(
    `Timed out after ${options.timeoutMs ?? 30_000}ms waiting for ${options.label ?? "condition"}${
      lastError
        ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
        : ""
    }`,
  );
}

export function requireTool(
  tools: readonly import("../src/plugins/tools").GrantedTool[],
  name: string,
) {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Required tool not found: ${name}`);
  return found;
}
