import { describe, expect, test } from "bun:test";
import {
  LOCAL_STDIO_NOTICE,
  MAX_CUSTOM_HEADERS,
  parseMcpServersJson,
  validateCustomHeaderKey,
} from "../src/lib/plugins/mcp-json-import";

describe("parseMcpServersJson", () => {
  test("parses standard mcpServers JSON with Authorization Bearer extraction and custom headers", () => {
    const raw = JSON.stringify({
      mcpServers: {
        "company-kb": {
          name: "内部知识库 MCP",
          url: "https://mcp.example.com/sse",
          transport: "sse",
          headers: {
            Authorization: "Bearer sk-prod-12345",
            "X-Tenant-Id": "tenant-88",
            "X-API-Key": "key-xyz",
          },
        },
      },
    });

    const result = parseMcpServersJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toEqual({
      sourceKey: "company-kb",
      id: "company-kb",
      title: "内部知识库 MCP",
      url: "https://mcp.example.com/sse",
      transport: "sse",
      token: "sk-prod-12345",
      customHeaders: [
        { key: "X-Tenant-Id", value: "tenant-88" },
        { key: "X-API-Key", value: "key-xyz" },
      ],
    });
  });

  test("parses single-server object with serverUrl and type aliases", () => {
    const raw = JSON.stringify({
      id: "Docs_Search",
      serverUrl: "https://docs.example.com/mcp",
      type: "streamableHttp",
      headers: {
        authorization: "bearer tok-abc",
        "X-Region": "cn-shanghai",
      },
    });

    const result = parseMcpServersJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.id).toBe("docs-search");
    expect(result.entries[0]?.url).toBe("https://docs.example.com/mcp");
    expect(result.entries[0]?.transport).toBe("streamable-http");
    expect(result.entries[0]?.token).toBe("tok-abc");
    expect(result.entries[0]?.customHeaders).toEqual([
      { key: "X-Region", value: "cn-shanghai" },
    ]);
  });

  test("returns multiple remote server entries for dropdown selection", () => {
    const raw = JSON.stringify({
      mcpServers: {
        first: { url: "https://one.example.com/mcp" },
        second: { url: "https://two.example.com/sse", type: "sse" },
      },
    });

    const result = parseMcpServersJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.entries.map((entry) => entry.id)).toEqual([
      "first",
      "second",
    ]);
    expect(result.entries[1]?.transport).toBe("sse");
  });

  test("detects local stdio config and blocks invalid submission with clear notice", () => {
    const raw = JSON.stringify({
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
      },
    });

    const result = parseMcpServersJson(raw);
    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.kind).toBe("stdio");
    expect(result.error).toBe(LOCAL_STDIO_NOTICE);
    expect(result.skippedStdioNames).toEqual(["filesystem"]);
  });

  test("skips local stdio entries with warning when mixed with a remote entry", () => {
    const raw = JSON.stringify({
      mcpServers: {
        localFs: { command: "npx", args: ["-y", "fs-mcp"] },
        remoteKb: { url: "https://kb.example.com/mcp" },
      },
    });

    const result = parseMcpServersJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.entries.map((entry) => entry.id)).toEqual(["remotekb"]);
    expect(result.skippedStdioNames).toEqual(["localFs"]);
    expect(result.warnings).toHaveLength(1);
  });

  test("rejects invalid JSON, non-HTTPS URLs, forbidden headers, and > 24 headers", () => {
    const badJson = parseMcpServersJson("{ not json");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.kind).toBe("syntax");

    const httpUrl = parseMcpServersJson(
      JSON.stringify({ url: "http://mcp.example.com/mcp" }),
    );
    expect(httpUrl.ok).toBe(false);

    const forbiddenHeader = parseMcpServersJson(
      JSON.stringify({
        url: "https://mcp.example.com/mcp",
        headers: { Host: "evil.example.com" },
      }),
    );
    expect(forbiddenHeader.ok).toBe(false);

    const tooManyHeaders: Record<string, string> = {};
    for (let i = 0; i <= MAX_CUSTOM_HEADERS; i += 1) {
      tooManyHeaders[`X-H-${i}`] = `v-${i}`;
    }
    const overLimit = parseMcpServersJson(
      JSON.stringify({
        url: "https://mcp.example.com/mcp",
        headers: tooManyHeaders,
      }),
    );
    expect(overLimit.ok).toBe(false);

    expect(validateCustomHeaderKey("Transfer-Encoding")).not.toBeNull();
    expect(validateCustomHeaderKey("X-API-Key")).toBeNull();
  });

  test("returns structured stdioEntries with command, args, and envKeys for mixed and stdio-only payloads", () => {
    const mixed = JSON.stringify({
      mcpServers: {
        "github-mcp": {
          name: "GitHub MCP",
          url: "https://api.githubcopilot.com/mcp/",
          headers: { Authorization: "Bearer ghp_123" },
        },
        "local-fs": {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
          env: {
            FS_ROOT: "/workspace",
            LOG_LEVEL: "info",
          },
        },
      },
    });

    const mixedResult = parseMcpServersJson(mixed);
    expect(mixedResult.ok).toBe(true);
    if (!mixedResult.ok) return;

    expect(mixedResult.entries).toHaveLength(1);
    expect(mixedResult.stdioEntries).toEqual([
      {
        sourceKey: "local-fs",
        id: "local-fs",
        title: "local-fs",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
        envKeys: ["FS_ROOT", "LOG_LEVEL"],
      },
    ]);

    const stdioOnly = JSON.stringify({
      mcpServers: {
        postgres: {
          command: "uvx",
          args: ["mcp-server-postgres"],
          env: { DATABASE_URL: "postgres://localhost/app" },
        },
      },
    });
    const stdioResult = parseMcpServersJson(stdioOnly);
    expect(stdioResult.ok).toBe(false);
    if (stdioResult.ok) return;

    expect(stdioResult.kind).toBe("stdio");
    expect(stdioResult.stdioEntries).toEqual([
      {
        sourceKey: "postgres",
        id: "postgres",
        title: "postgres",
        command: "uvx",
        args: ["mcp-server-postgres"],
        envKeys: ["DATABASE_URL"],
      },
    ]);
  });
});
