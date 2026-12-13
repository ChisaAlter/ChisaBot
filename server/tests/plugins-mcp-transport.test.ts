import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  authorizationHeader,
  callTool,
  dialAddress,
  McpServerError,
  pinnedMcpFetch,
  probeTools,
} from "../src/plugins/mcp";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("plugins/mcp dialAddress, authorizationHeader, and pinnedMcpFetch", () => {
  test("authorizationHeader preserves Basic/Bearer schemes and prefixes bare tokens", () => {
    expect(authorizationHeader("abc123")).toBe("Bearer abc123");
    expect(authorizationHeader("  Bearer tok-1  ")).toBe("Bearer tok-1");
    expect(authorizationHeader("Basic dXNlcjpwYXNz")).toBe(
      "Basic dXNlcjpwYXNz",
    );
    expect(authorizationHeader("bearer lowercase-ok")).toBe(
      "bearer lowercase-ok",
    );
  });

  test("dialAddress places credentials into keyParam, keyHeader, or Authorization with case-insensitive header merging", () => {
    const viaParam = dialAddress({
      url: "https://vendor.example/mcp",
      token: "secret-qp",
      keyParam: "api_key",
    });
    expect(viaParam.url.searchParams.get("api_key")).toBe("secret-qp");
    expect(viaParam.headers).toBeUndefined();

    const viaHeader = dialAddress({
      url: "https://vendor.example/mcp",
      token: "secret-hdr",
      keyHeader: "X-API-Key",
      extraHeaders: { "x-api-key": "stale", "X-Custom": "1" },
    });
    expect(viaHeader.url.search).toBe("");
    expect(viaHeader.headers).toEqual({
      "X-Custom": "1",
      "X-API-Key": "secret-hdr",
    });

    const viaBearer = dialAddress({
      url: "https://vendor.example/mcp",
      token: "raw-token",
      extraHeaders: { authorization: "Bearer old" },
    });
    expect(viaBearer.headers).toEqual({
      Authorization: "Bearer raw-token",
    });
  });

  test("pinnedMcpFetch enforces exact URL lock, same-origin SSE lock, 3xx redirect rejection, and AbortSignal", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://127.0.0.1/other" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: req.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const target = new URL(`${baseUrl}/mcp`);
      const exactFetch = pinnedMcpFetch(target, {
        address: "127.0.0.1",
        family: 4,
      });

      // Exact URL succeeds
      const okRes = await exactFetch(`${baseUrl}/mcp`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ path: "/mcp" });

      // Altered path rejected when allowSameOriginPath is false
      await expect(exactFetch(`${baseUrl}/other`)).rejects.toThrow(
        "endpoint changed",
      );

      // Non-string body rejected
      await expect(
        exactFetch(`${baseUrl}/mcp`, {
          method: "POST",
          body: new Uint8Array([1, 2, 3]),
        }),
      ).rejects.toThrow("JSON text");

      // Already-aborted signal fails immediately
      const ac = new AbortController();
      ac.abort();
      await expect(
        exactFetch(`${baseUrl}/mcp`, { signal: ac.signal }),
      ).rejects.toThrow();

      // Same-origin SSE fetch permits same-origin paths, blocks cross-origin and 3xx redirects
      const sseFetch = pinnedMcpFetch(
        target,
        { address: "127.0.0.1", family: 4 },
        { allowSameOriginPath: true },
      );
      const sameOriginRes = await sseFetch(`${baseUrl}/messages?sessionId=1`);
      expect(sameOriginRes.status).toBe(200);

      await expect(
        sseFetch("https://evil.example.com/messages"),
      ).rejects.toThrow("cross-origin");

      await expect(sseFetch(`${baseUrl}/redirect`)).rejects.toThrow(
        "redirected",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("plugins/mcp loopback transport (SSRF block, auto->SSE fallback, 401/403 redaction, AbortSignal)", () => {
  let server: Server;
  let baseUrl = "";
  let requestCount = 0;
  const sseClients = new Map<string, ServerResponse>();

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      requestCount += 1;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname === "/auth-401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "secret internal stack trace detail" },
          }),
        );
        return;
      }

      if (url.pathname === "/auth-403") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "API not enabled for project" },
          }),
        );
        return;
      }

      // SSE-only MCP endpoint: POST returns 405 so `transport: "auto"` falls back to SSE on the pinned IP
      if (url.pathname === "/sse-only") {
        if (req.method === "POST") {
          res.writeHead(405, { "Content-Type": "text/plain" });
          res.end("Method Not Allowed");
          return;
        }
        if (req.method === "GET") {
          const sid = "sess-1";
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          sseClients.set(sid, res);
          req.on("close", () => {
            sseClients.delete(sid);
          });
          res.write(`event: endpoint\ndata: /sse-messages?sessionId=${sid}\n\n`);
          return;
        }
      }

      if (url.pathname === "/sse-messages" && req.method === "POST") {
        const sid = url.searchParams.get("sessionId") ?? "";
        const stream = sseClients.get(sid);
        const raw = await readBody(req);
        const msg = JSON.parse(raw) as {
          id?: string | number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        res.writeHead(202);
        res.end("Accepted");

        if (!stream || msg.id === undefined) return;
        let result: unknown = {};
        if (msg.method === "initialize") {
          result = {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "loopback-sse-mcp", version: "1.0.0" },
          };
        } else if (msg.method === "tools/list") {
          result = {
            tools: [
              {
                name: "echo",
                description: "Echo input",
                inputSchema: {
                  type: "object",
                  properties: { msg: { type: "string" } },
                },
              },
            ],
          };
        } else if (msg.method === "tools/call") {
          const argMsg = String(msg.params?.arguments?.msg ?? "");
          result = {
            content: [{ type: "text", text: `echoed:${argMsg}` }],
            isError: false,
          };
        }
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result,
        });
        stream.write(`event: message\ndata: ${payload}\n\n`);
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    for (const stream of sseClients.values()) {
      stream.end();
    }
    sseClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("refuses loopback/private host with SSRF error when allowPrivateHost is not set", async () => {
    const before = requestCount;
    await expect(
      probeTools({ url: `${baseUrl}/sse-only`, transport: "auto" }),
    ).rejects.toBeInstanceOf(McpServerError);
    expect(requestCount).toBe(before);
  });

  test("auto transport falls back to SSE over pinned IP when allowPrivateHost is true, and executes tools/call", async () => {
    const probed = await probeTools({
      url: `${baseUrl}/sse-only`,
      transport: "auto",
      allowPrivateHost: true,
    });
    expect(probed.transport).toBe("sse");
    expect(probed.tools.map((t) => t.name)).toEqual(["echo"]);

    const called = await callTool(
      {
        url: `${baseUrl}/sse-only`,
        transport: "auto",
        allowPrivateHost: true,
      },
      "echo",
      { msg: "hello-sse" },
    );
    expect(called).toEqual({
      text: "echoed:hello-sse",
      isError: false,
      truncated: false,
    });
  });

  test("redacts 401/403 vendor errors and honors pre-aborted AbortSignal", async () => {
    // 401 returns a clean credential rejection message without leaking raw internal body
    await expect(
      probeTools({
        url: `${baseUrl}/auth-401`,
        transport: "streamable-http",
        allowPrivateHost: true,
      }),
    ).rejects.toThrow(/401|rejected|credential/i);

    // 403 surfaces concise vendor reason
    await expect(
      probeTools({
        url: `${baseUrl}/auth-403`,
        transport: "streamable-http",
        allowPrivateHost: true,
      }),
    ).rejects.toThrow("API not enabled for project");

    // Pre-aborted signal throws AbortError immediately
    const ac = new AbortController();
    ac.abort();
    let caught: unknown;
    try {
      await probeTools(
        {
          url: `${baseUrl}/sse-only`,
          transport: "auto",
          allowPrivateHost: true,
        },
        ac.signal,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("AbortError");
  });
});
