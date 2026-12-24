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

describe("parseMcpServersJson command paste (claude mcp add / npx / uvx / docker run)", () => {
  test("parses claude mcp add remote commands with transport and headers", () => {
    const result = parseMcpServersJson(
      'claude mcp add --transport http docs https://mcp.example.com/mcp --header "Authorization: Bearer tok-123" --header "X-Tenant: t1"',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toEqual([
      {
        sourceKey: "docs",
        id: "docs",
        title: "docs",
        url: "https://mcp.example.com/mcp",
        transport: "streamable-http",
        token: "tok-123",
        customHeaders: [{ key: "X-Tenant", value: "t1" }],
      },
    ]);
    expect(result.stdioEntries).toEqual([]);
  });

  test("parses claude mcp add sse and infers remote from https URL", () => {
    const sse = parseMcpServersJson(
      "claude mcp add --transport sse kb https://kb.example.com/sse",
    );
    expect(sse.ok).toBe(true);
    if (sse.ok) expect(sse.entries[0]?.transport).toBe("sse");

    const inferred = parseMcpServersJson(
      "claude mcp add docs https://docs.example.com/mcp",
    );
    expect(inferred.ok).toBe(true);
    if (inferred.ok) {
      expect(inferred.entries[0]?.url).toBe("https://docs.example.com/mcp");
      expect(inferred.entries[0]?.transport).toBe("auto");
    }
  });

  test("parses claude mcp add stdio commands with env flags", () => {
    const result = parseMcpServersJson(
      "claude mcp add --env API_KEY=abc --env DEBUG=1 postgres uvx mcp-server-postgres",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("stdio");
    expect(result.stdioEntries).toEqual([
      {
        sourceKey: "postgres",
        id: "postgres",
        title: "postgres",
        command: "uvx",
        args: ["mcp-server-postgres"],
        envKeys: ["API_KEY", "DEBUG"],
      },
    ]);
  });

  test("parses bare npx, uvx, and docker run commands into stdio entries", () => {
    const npx = parseMcpServersJson(
      "npx -y @modelcontextprotocol/server-filesystem /workspace",
    );
    expect(npx.ok).toBe(false);
    if (!npx.ok) {
      expect(npx.kind).toBe("stdio");
      expect(npx.stdioEntries[0]).toEqual({
        sourceKey: "modelcontextprotocol-server-filesystem",
        id: "modelcontextprotocol-server-filesystem",
        title: "modelcontextprotocol-server-filesystem",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
        envKeys: [],
      });
    }

    const uvx = parseMcpServersJson("uvx mcp-server-postgres@latest");
    expect(uvx.ok).toBe(false);
    if (!uvx.ok) {
      expect(uvx.stdioEntries[0]?.id).toBe("mcp-server-postgres");
      expect(uvx.stdioEntries[0]?.command).toBe("uvx");
    }

    const docker = parseMcpServersJson(
      "docker run -i --rm --name github-mcp -e GITHUB_TOKEN=ghp_abc ghcr.io/github/github-mcp-server",
    );
    expect(docker.ok).toBe(false);
    if (!docker.ok) {
      expect(docker.stdioEntries[0]).toEqual({
        sourceKey: "github-mcp",
        id: "github-mcp",
        title: "github-mcp",
        command: "docker",
        args: [
          "run",
          "-i",
          "--rm",
          "--name",
          "github-mcp",
          "-e",
          "GITHUB_TOKEN=ghp_abc",
          "ghcr.io/github/github-mcp-server",
        ],
        envKeys: ["GITHUB_TOKEN"],
      });
    }
  });

  test("parses claude mcp add-json and mixed remote + stdio command lines", () => {
    const addJson = parseMcpServersJson(
      `claude mcp add-json docs '{"url":"https://docs.example.com/mcp","headers":{"Authorization":"Bearer tok-9"}}'`,
    );
    expect(addJson.ok).toBe(true);
    if (addJson.ok) {
      expect(addJson.entries[0]?.id).toBe("docs");
      expect(addJson.entries[0]?.token).toBe("tok-9");
    }

    const mixed = parseMcpServersJson(
      [
        "claude mcp add --transport http docs https://docs.example.com/mcp",
        "npx -y @modelcontextprotocol/server-filesystem /tmp",
      ].join("\n"),
    );
    expect(mixed.ok).toBe(true);
    if (!mixed.ok) return;
    expect(mixed.entries.map((entry) => entry.id)).toEqual(["docs"]);
    expect(mixed.stdioEntries.map((entry) => entry.id)).toEqual([
      "modelcontextprotocol-server-filesystem",
    ]);
    expect(
      mixed.warnings.some((warning) =>
        warning.includes("已跳过 1 个本地 stdio"),
      ),
    ).toBe(true);
  });

  test("warns on placeholder credentials and reserved env keys, and rejects reserved ids / http URLs", () => {
    const placeholder = parseMcpServersJson(
      'claude mcp add --transport http docs https://mcp.example.com/mcp --header "Authorization: Bearer <YOUR_API_KEY>"',
    );
    expect(placeholder.ok).toBe(true);
    if (placeholder.ok) {
      expect(
        placeholder.warnings.some((warning) => warning.includes("占位符")),
      ).toBe(true);
    }

    const reservedEnv = parseMcpServersJson(
      "docker run --name bad-env -e 1BAD=x -e NODE_ENV=prod image",
    );
    expect(reservedEnv.ok).toBe(false);
    if (!reservedEnv.ok) {
      expect(reservedEnv.stdioEntries[0]?.envKeys).toEqual([
        "1BAD",
        "NODE_ENV",
      ]);
    }

    const reservedId = parseMcpServersJson(
      "claude mcp add composio https://mcp.example.com/mcp",
    );
    expect(reservedId.ok).toBe(false);
    if (!reservedId.ok) expect(reservedId.error).toContain("保留");

    const http = parseMcpServersJson(
      "claude mcp add --transport http docs http://mcp.example.com/mcp",
    );
    expect(http.ok).toBe(false);
    if (!http.ok) expect(http.error).toContain("https://");
  });

  test("tokenizes quoted arguments and line continuations", () => {
    const quoted = parseMcpServersJson(
      "npx -y some-mcp --root \"/tmp/my dir\" --flag 'a b'",
    );
    expect(quoted.ok).toBe(false);
    if (!quoted.ok) {
      expect(quoted.stdioEntries[0]?.args).toEqual([
        "-y",
        "some-mcp",
        "--root",
        "/tmp/my dir",
        "--flag",
        "a b",
      ]);
    }

    const continued = parseMcpServersJson(
      "claude mcp add --transport http \\\n  docs https://docs.example.com/mcp",
    );
    expect(continued.ok).toBe(true);
    if (continued.ok) expect(continued.entries[0]?.id).toBe("docs");
  });
});
