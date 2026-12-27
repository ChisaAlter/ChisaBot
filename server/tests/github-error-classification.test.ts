import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createGithub,
  formatGithubFailure,
  GITHUB_MAX_REQUEST_BYTES,
  type GithubError,
  redactGithubErrorText,
  serializeGithubRequestBody,
} from "../src/github/service";
import {
  createModelSettingsService,
  type ModelSettingsSnapshot,
  type ModelSettingsStore,
} from "../src/model-settings";
import type { Vault } from "../src/vault/service";

let handle: PgliteDatabaseHandle;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory");
});

afterAll(async () => {
  await handle.close();
});

const joinSecret = (...parts: string[]) => parts.join("");
const makeFakeSk = (suffix: string) => joinSecret("sk", "-", suffix);
const makeFakeGhp = (suffix: string) => joinSecret("ghp", "_", suffix);
const CONNECT_TOKEN = makeFakeGhp("connecttokenabcdefghijklmnopqrstuvwxyz0123");

function createFakeVault(): Vault {
  const secrets = new Map<string, string>();
  return {
    list: async (owner: string) => {
      const value = secrets.get(owner);
      return value ? [{ name: "github", hint: value.slice(-4) }] : [];
    },
    internal: {
      save: async (owner: string, input: { value: string }) => {
        secrets.set(owner, input.value);
      },
      reveal: async (owner: string) => {
        const value = secrets.get(owner);
        return value
          ? { value, hint: value.slice(-4), domains: ["api.github.com"] }
          : null;
      },
      remove: async (owner: string) => {
        secrets.delete(owner);
      },
    },
  } as unknown as Vault;
}

type RouteHandler = (url: URL, init?: RequestInit) => Promise<Response>;

async function createTestGithub(onRequest?: RouteHandler) {
  const calls: Array<{ url: URL; method: string; body?: string }> = [];
  const github = createGithub(handle.db, {
    vault: createFakeVault(),
    apiBase: "https://api.github.com",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method: init?.method ?? "GET", body });
      if (url.pathname === "/user") {
        return Response.json({ login: "octocat", name: "Octo Cat" });
      }
      if (!onRequest)
        return Response.json({ message: "no handler" }, { status: 500 });
      return onRequest(url, init);
    }) as typeof fetch,
  });
  await github.ensure();
  return { github, calls };
}

async function connectOwner(owner: string, onRequest?: RouteHandler) {
  const ctx = await createTestGithub(onRequest);
  await ctx.github.connect(owner, CONNECT_TOKEN);
  return ctx;
}

function toolByName(
  tools: Awaited<
    ReturnType<Awaited<ReturnType<typeof createTestGithub>>["github"]["tools"]>
  >,
  name: string,
) {
  const found = tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("GitHub deterministic failure classification", () => {
  test("oversized / invalid tool input is a structured pre-send refusal, not a transport error", async () => {
    const owner = "owner-validation";
    const { github, calls } = await connectOwner(owner, async () =>
      Response.json({}),
    );
    const tools = await github.tools(owner, "bot-1");
    const createIssue = toolByName(tools, "github_create_issue");

    const tooBig = await createIssue.execute({
      repo: "octocat/hello",
      title: "too big",
      body: "x".repeat(60_001),
    });
    expect(tooBig.startsWith("Refused.")).toBe(true);
    expect(tooBig).toContain("code=request_too_large");
    expect(tooBig).toContain("retryable=false");
    expect(tooBig).toContain("sent=false");
    expect(tooBig).toContain("没有发送");
    expect(tooBig).toContain("拆分");
    expect(tooBig).not.toContain("连不上 GitHub");
    expect(tooBig).not.toContain("超时");

    const badRepo = await createIssue.execute({
      repo: "bad repo",
      title: "bad",
      body: "body",
    });
    expect(badRepo.startsWith("Refused.")).toBe(true);
    expect(badRepo).toContain("code=invalid_argument");
    expect(badRepo).toContain("retryable=false");
    expect(badRepo).toContain("sent=false");
    expect(badRepo).toContain("没有发送");
    expect(badRepo).not.toContain("连不上 GitHub");

    const before = calls.filter((call) => call.method === "POST").length;
    let caught: unknown;
    try {
      serializeGithubRequestBody({
        body: "x".repeat(GITHUB_MAX_REQUEST_BYTES),
      });
    } catch (error) {
      caught = error;
    }
    const failure = caught as GithubError;
    expect(GITHUB_MAX_REQUEST_BYTES).toBe(4 * 1024 * 1024);
    expect(failure.code).toBe("request_too_large");
    expect(failure.sent).toBe(false);
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("请求太大");
    expect(failure.message).toContain("没有发送");
    expect(failure.message).toContain("拆分");
    expect(calls.filter((call) => call.method === "POST").length).toBe(before);
  });

  test("GitHub HTTP rejections pass through the real reason with retryability and sent fields", async () => {
    const owner = "owner-http";
    let respond: RouteHandler = async () =>
      Response.json({ message: "unset" }, { status: 500 });
    const { github } = await connectOwner(owner, (url, init) =>
      respond(url, init),
    );
    const tools = await github.tools(owner, "bot-1");
    const listRepos = toolByName(tools, "github_list_repos");

    respond = async () =>
      Response.json(
        {
          message: "Validation Failed",
          errors: [
            {
              field: "title",
              code: "missing_field",
              message: "title is required",
            },
          ],
        },
        { status: 422 },
      );
    const validation = await listRepos.execute({});
    expect(validation).toContain("code=validation_failed");
    expect(validation).toContain("retryable=false");
    expect(validation).toContain("sent=true");
    expect(validation).toContain("status=422");
    expect(validation).toContain("title is required");
    expect(validation).not.toContain("连不上 GitHub");

    respond = async () =>
      Response.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      );
    const permission = await listRepos.execute({});
    expect(permission).toContain("code=permission_denied");
    expect(permission).toContain("retryable=false");
    expect(permission).toContain("Resource not accessible by integration");

    respond = async () =>
      Response.json({ message: "Bad credentials" }, { status: 401 });
    const unauthorized = await listRepos.execute({});
    expect(unauthorized).toContain("code=invalid_token");
    expect(unauthorized).toContain("retryable=false");
    expect(unauthorized).toContain("github_connect");

    respond = async () =>
      Response.json({ message: "Request Entity Too Large" }, { status: 413 });
    const tooLarge = await listRepos.execute({});
    expect(tooLarge).toContain("code=request_too_large");
    expect(tooLarge).toContain("retryable=false");
    expect(tooLarge).toContain("sent=true");
    expect(tooLarge).toContain("没有创建任何内容");
    expect(tooLarge).toContain("拆分");

    respond = async () =>
      Response.json(
        { message: "API rate limit exceeded" },
        { status: 429, headers: { "retry-after": "30" } },
      );
    const limited = await listRepos.execute({});
    expect(limited).toContain("code=rate_limited");
    expect(limited).toContain("retryable=true");
    expect(limited).toContain("retry_after_s=30");
    expect(limited).toContain("可重试");

    respond = async () =>
      Response.json({ message: "Service Unavailable" }, { status: 503 });
    const upstream = await listRepos.execute({});
    expect(upstream).toContain("code=upstream_error");
    expect(upstream).toContain("retryable=true");
    expect(upstream).toContain("可重试");

    respond = async () => {
      throw new TypeError("fetch failed");
    };
    const transport = await listRepos.execute({});
    expect(transport).toContain("code=transport_error");
    expect(transport).toContain("retryable=true");
    expect(transport).toContain("可重试");

    respond = async () => {
      const timeout = new Error("timed out");
      timeout.name = "TimeoutError";
      throw timeout;
    };
    const timeoutResult = await listRepos.execute({});
    expect(timeoutResult).toContain("code=timeout");
    expect(timeoutResult).toContain("retryable=true");
    expect(timeoutResult).toContain("可重试");
  });

  test("error bodies and headers are redacted before reaching the agent context", async () => {
    const owner = "owner-redaction";
    const fakeSk = makeFakeSk("live-FAKEKEY1234567890abcdef");
    const fakeGhp = makeFakeGhp("fakekeyabcdefghijklmnopqrstuvwxyz0123456789");
    const fakeBearer = joinSecret("FAKE", "-BEARER-SECRET-", "1234567890");
    const fakeAuth = `Bearer ${fakeBearer}`;
    const { github } = await connectOwner(owner, async () =>
      Response.json(
        {
          message: `Validation Failed for Authorization: ${fakeAuth}; api_key=${fakeSk}; "token": "${fakeGhp}"`,
        },
        { status: 422 },
      ),
    );
    const listRepos = toolByName(
      await github.tools(owner, "bot-1"),
      "github_list_repos",
    );
    const result = await listRepos.execute({});
    expect(result).toContain("code=validation_failed");
    expect(result).toContain("Validation Failed");
    expect(result).not.toContain(fakeSk);
    expect(result).not.toContain(fakeGhp);
    expect(result).not.toContain(fakeBearer);
    expect(redactGithubErrorText(`Authorization: ${fakeAuth}`)).not.toContain(
      fakeBearer,
    );
    expect(
      formatGithubFailure({
        code: "validation_failed",
        message: `bad ${fakeSk}`,
        retryable: false,
        sent: true,
      }),
    ).not.toContain(fakeSk);
  });

  test("failed write stores redacted structured failure and surfaces it to the agent", async () => {
    const owner = "owner-write-fail";
    const fakeKey = makeFakeSk("write-FAKEKEY1234567890abcdef");
    let postStatus = 0;
    const { github, calls } = await connectOwner(owner, async (url) => {
      if (url.pathname.endsWith("/issues")) {
        postStatus += 1;
        return Response.json(
          {
            message: `Validation Failed: api_key=${fakeKey}`,
            errors: [
              {
                field: "title",
                message: `title is too long (api_key=${fakeKey})`,
              },
            ],
          },
          { status: 422 },
        );
      }
      return Response.json({ message: "unexpected" }, { status: 404 });
    });
    const createIssue = toolByName(
      await github.tools(owner, "bot-1"),
      "github_create_issue",
    );
    const pending = createIssue.execute({
      repo: "octocat/hello",
      title: "hello",
      body: "body",
    });
    let actionId = "";
    for (let attempt = 0; attempt < 100; attempt++) {
      const rows = await handle.db.$client.unsafe<
        { id: string; status: string }[]
      >(
        "SELECT id, status FROM chisabot_github_actions WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT 1",
        [owner],
      );
      if (rows[0]?.status === "pending") {
        actionId = rows[0].id;
        break;
      }
      await sleep(10);
    }
    expect(actionId).not.toBe("");
    expect(postStatus).toBe(0);
    const decided = await github.decide(owner, actionId, true);
    expect(decided.status).toBe("failed");
    expect(postStatus).toBe(1);
    const toolResult = await pending;
    expect(toolResult).toContain("⟦github:error code=validation_failed");
    expect(toolResult).toContain("retryable=false");
    expect(toolResult).toContain("sent=true");
    expect(toolResult).toContain("title is too long");
    expect(toolResult).toContain("api_key=••••");
    expect(toolResult).not.toContain(fakeKey);
    expect(toolResult).not.toContain("连不上 GitHub");
    const stored = await handle.db.$client.unsafe<
      {
        result: {
          error?: string;
          code?: string;
          retryable?: boolean;
          sent?: boolean;
        };
      }[]
    >(
      "SELECT result FROM chisabot_github_actions WHERE id = $1 AND owner_user_id = $2",
      [actionId, owner],
    );
    expect(stored[0]?.result.error).not.toContain(fakeKey);
    expect(stored[0]?.result.error).toContain("title is too long");
    expect(stored[0]?.result.code).toBe("validation_failed");
    expect(stored[0]?.result.retryable).toBe(false);
    expect(stored[0]?.result.sent).toBe(true);
    expect(calls.filter((call) => call.method === "POST").length).toBe(1);
  });

  test("provider/model configuration change does not auto-approve or execute a pending high-risk GitHub write", async () => {
    const owner = "owner-pending-fail-closed";
    let postCalls = 0;
    const { github } = await connectOwner(owner, async (url) => {
      if (url.pathname.endsWith("/issues")) {
        postCalls += 1;
        return Response.json(
          { html_url: "https://github.com/octocat/hello/issues/1", number: 1 },
          { status: 201 },
        );
      }
      return Response.json({ message: "unexpected" }, { status: 404 });
    });
    const createIssue = toolByName(
      await github.tools(owner, "bot-1"),
      "github_create_issue",
    );
    const pendingCall = createIssue.execute({
      repo: "octocat/hello",
      title: "needs approval",
      body: "body",
    });
    let actionId = "";
    for (let attempt = 0; attempt < 100; attempt++) {
      const rows = await handle.db.$client.unsafe<
        { id: string; status: string }[]
      >(
        "SELECT id, status FROM chisabot_github_actions WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT 1",
        [owner],
      );
      if (rows[0]?.status === "pending") {
        actionId = rows[0].id;
        break;
      }
      await sleep(10);
    }
    expect(actionId).not.toBe("");
    expect(postCalls).toBe(0);

    // Provider/model configuration change during a pending high-risk call must invalidate holds only.
    let snapshot: ModelSettingsSnapshot | null = null;
    const store: ModelSettingsStore = {
      read: async () => snapshot,
      update: async (change) => {
        snapshot = await change(snapshot);
        return snapshot;
      },
    };
    const encryptionKey = Buffer.alloc(32, 9).toString("base64");
    const settings = createModelSettingsService({
      store,
      encryptionKey,
      fallback: {
        provider: "openai",
        model: "gpt-4o",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
      },
      fallbackApiKey: async () => makeFakeSk("env-placeholder"),
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
    });
    await settings.save({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      useApiKey: true,
      apiKey: makeFakeSk("new-provider-config-key-123456"),
    });

    await sleep(40);
    expect(postCalls).toBe(0);
    const whilePending = await Promise.race([
      pendingCall.then(() => "settled"),
      sleep(30).then(() => "pending"),
    ]);
    expect(whilePending).toBe("pending");
    const rows = await handle.db.$client.unsafe<
      { id: string; status: string }[]
    >(
      "SELECT id, status FROM chisabot_github_actions WHERE id = $1 AND owner_user_id = $2",
      [actionId, owner],
    );
    expect(rows[0]?.status).toBe("pending");
    expect(postCalls).toBe(0);

    // Only an explicit human decision settles it; rejection still sends nothing.
    const rejected = await github.decide(owner, actionId, false);
    expect(rejected.status).toBe("rejected");
    const settled = await pendingCall;
    expect(settled).toContain("用户拒绝了");
    expect(postCalls).toBe(0);
  });
});
