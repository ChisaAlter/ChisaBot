import { afterEach, describe, expect, test } from "bun:test";
import { type AddressInfo, createServer, type Socket } from "node:net";
import {
  BlockedUrlError,
  configureGuardedFetchPolicy,
  guardedFetch,
  guardedFetchResponse,
  guardedFetchStream,
  parseProxyUrl,
  resolveEnvProxyForUrl,
  resolvePublic,
  shouldBypassProxy,
} from "../../shared/net/guarded-fetch";

async function startTcpServer(
  onConnection: (socket: Socket) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function readUntilBytes(
  socket: Socket,
  predicate: (buf: Buffer) => boolean,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (predicate(buf)) {
        cleanup();
        resolve(buf);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      resolve(buf);
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

afterEach(() => {
  configureGuardedFetchPolicy({});
});

describe("proxy URL parsing and NO_PROXY matching", () => {
  test("parseProxyUrl handles http, https, socks5, socks5h, bare host:port, and credentials", () => {
    expect(parseProxyUrl("http://127.0.0.1:7890")).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7890,
    });
    expect(parseProxyUrl("127.0.0.1:7890")).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7890,
    });
    expect(parseProxyUrl("socks5h://u%3A1:p%402@[::1]:1080")).toEqual({
      protocol: "socks5",
      host: "::1",
      port: 1080,
      username: "u:1",
      password: "p@2",
    });
    expect(parseProxyUrl("ftp://proxy.example:21")).toBeNull();
    expect(parseProxyUrl("")).toBeNull();
  });

  test("shouldBypassProxy and resolveEnvProxyForUrl honor NO_PROXY domains, ports, CIDR, wildcard, and case-insensitivity", () => {
    const apiUrl = new URL("https://api.openkodo.ai/v1/models");
    const ollamaUrl = new URL("http://localhost:11434/v1/models");
    const lanUrl = new URL("http://192.168.1.50:11434/v1/models");

    expect(shouldBypassProxy(ollamaUrl, "localhost,127.0.0.1,::1")).toBe(true);
    expect(shouldBypassProxy(apiUrl, "localhost,127.0.0.1,::1")).toBe(false);
    expect(shouldBypassProxy(apiUrl, ".openkodo.ai")).toBe(true);
    expect(shouldBypassProxy(apiUrl, "openkodo.ai:8443")).toBe(false);
    expect(shouldBypassProxy(apiUrl, "openkodo.ai:443")).toBe(true);
    expect(shouldBypassProxy(lanUrl, "192.168.0.0/16")).toBe(true);
    expect(shouldBypassProxy(apiUrl, "*")).toBe(true);

    const env = {
      Https_Proxy: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7891",
      no_proxy: "localhost,127.0.0.1,::1",
    };
    expect(resolveEnvProxyForUrl(apiUrl, env)).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7890,
    });
    expect(resolveEnvProxyForUrl(ollamaUrl, env)).toBeNull();
    expect(resolveEnvProxyForUrl(lanUrl, env)).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7891,
    });
  });
});

describe("Fake-IP policy for strict public-only lookups", () => {
  test("blocks Fake-IP by default in strict mode, allows non-literal domain when configured, still blocks literal Fake-IP and cloud IMDS", async () => {
    const fakeResolve = async () => [{ address: "198.18.0.42", family: 4 }];
    const fakeV6Resolve = async () => [{ address: "fc00::42", family: 6 }];

    await expect(
      resolvePublic("api.openkodo.ai", {
        resolve: fakeResolve,
        env: {},
      }),
    ).rejects.toThrow("不能访问内网地址");

    configureGuardedFetchPolicy({ allowFakeIpForHostnames: true });

    expect(
      await resolvePublic("api.openkodo.ai", { resolve: fakeResolve }),
    ).toEqual({ address: "198.18.0.42", family: 4 });

    expect(
      await resolvePublic("api.openkodo.ai", { resolve: fakeV6Resolve }),
    ).toEqual({ address: "fc00::42", family: 6 });

    // Literal Fake-IP URLs remain blocked in strict public-only mode even when hostname Fake-IP is enabled.
    await expect(resolvePublic("198.18.0.42")).rejects.toBeInstanceOf(
      BlockedUrlError,
    );
    await expect(resolvePublic("fc00::42")).rejects.toBeInstanceOf(
      BlockedUrlError,
    );

    // Cloud metadata and RFC1918 remain strictly blocked even with Fake-IP enabled.
    for (const badIp of [
      "169.254.169.254",
      "100.100.100.200",
      "100.96.0.96",
      "fd00:ec2::254",
      "fd20:ce::254",
      "127.0.0.1",
      "10.0.0.5",
    ]) {
      const family = badIp.includes(":") ? 6 : 4;
      await expect(
        resolvePublic("rebind.example.com", {
          resolve: async () => [{ address: badIp, family }],
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });
});

describe("guardedFetch and guardedFetchStream outbound proxy support", () => {
  test("forwards HTTP requests via HTTP_PROXY without local DNS lookup, sends Proxy-Authorization, and enforces SSRF + redirectMode", async () => {
    const seenRequests: string[] = [];
    const proxyServer = await startTcpServer((socket) => {
      void (async () => {
        const raw = await readUntilBytes(socket, (b) => b.includes("\r\n\r\n"));
        const text = raw.toString("latin1");
        seenRequests.push(text);
        if (text.startsWith("GET http://api.openkodo.ai/v1/redirect ")) {
          socket.end(
            "HTTP/1.1 302 Found\r\nLocation: http://other.example.com/leak\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
          );
          return;
        }
        if (text.startsWith("GET http://other.example.com/leak ")) {
          const authLine = text
            .split("\r\n")
            .find((line) => line.toLowerCase().startsWith("authorization:"));
          const body = JSON.stringify({ hasAuth: Boolean(authLine) });
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }
        const body = JSON.stringify({ data: [{ id: "grok-4.7" }] });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      })();
    });

    try {
      const env = {
        HTTP_PROXY: `http://alice:secret@127.0.0.1:${proxyServer.port}`,
        NO_PROXY: "localhost,127.0.0.1,::1",
      };

      // Even if local DNS would fail or return a blocked IP, proxied request succeeds.
      const res = await guardedFetch("http://api.openkodo.ai/v1/models", {
        maxBytes: 64 * 1024,
        timeoutMs: 5_000,
        allowPrivate: true,
        env,
        resolve: async () => [{ address: "169.254.169.254", family: 4 }],
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body.toString("utf8"))).toEqual({
        data: [{ id: "grok-4.7" }],
      });
      expect(seenRequests[0]).toContain("GET http://api.openkodo.ai/v1/models HTTP/1.1");
      expect(seenRequests[0]?.toLowerCase()).toContain(
        `proxy-authorization: basic ${Buffer.from("alice:secret").toString("base64").toLowerCase()}`,
      );

      // Stream variant works over HTTP_PROXY too.
      const streamRes = await guardedFetchStream(
        "http://api.openkodo.ai/v1/models",
        {
          allowPrivate: true,
          connectTimeoutMs: 5_000,
          env,
        },
      );
      expect(streamRes.status).toBe(200);
      expect(await streamRes.json()).toEqual({ data: [{ id: "grok-4.7" }] });

      // redirectMode: "error" refuses 3xx responses even via proxy.
      await expect(
        guardedFetchResponse("http://api.openkodo.ai/v1/redirect", {
          maxBytes: 64 * 1024,
          timeoutMs: 5_000,
          allowPrivate: true,
          redirectMode: "error",
          env,
        }),
      ).rejects.toThrow("Redirect refused");

      // Cross-origin redirect strips Authorization header over proxy.
      const followed = await guardedFetch("http://api.openkodo.ai/v1/redirect", {
        maxBytes: 64 * 1024,
        timeoutMs: 5_000,
        headers: { Authorization: "Bearer top-secret" },
        env,
      });
      expect(JSON.parse(followed.body.toString("utf8"))).toEqual({
        hasAuth: false,
      });

      // SSRF literal metadata / private checks STILL block before touching the proxy.
      const countBeforeBlocked = seenRequests.length;
      for (const badUrl of [
        "http://169.254.169.254/latest/meta-data",
        "http://100.100.100.200/latest/meta-data",
        "http://metadata.google.internal/",
      ]) {
        await expect(
          guardedFetch(badUrl, {
            maxBytes: 4096,
            timeoutMs: 3_000,
            allowPrivate: true,
            env,
          }),
        ).rejects.toBeInstanceOf(BlockedUrlError);
      }
      await expect(
        guardedFetch("http://127.0.0.1:11434/v1/models", {
          maxBytes: 4096,
          timeoutMs: 3_000,
          allowPrivate: false,
          env: { HTTP_PROXY: `http://127.0.0.1:${proxyServer.port}` },
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
      expect(seenRequests.length).toBe(countBeforeBlocked);
    } finally {
      await proxyServer.close();
    }
  });

  test("establishes HTTP CONNECT tunnel for https:// via HTTPS_PROXY and reports non-200 CONNECT failures", async () => {
    const seenConnectLines: string[] = [];
    const proxyServer = await startTcpServer((socket) => {
      void (async () => {
        const raw = await readUntilBytes(socket, (b) => b.includes("\r\n\r\n"));
        seenConnectLines.push(raw.toString("latin1"));
        socket.end(
          "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
      })();
    });

    try {
      await expect(
        guardedFetch("https://api.openkodo.ai/v1/models", {
          maxBytes: 4096,
          timeoutMs: 5_000,
          allowPrivate: true,
          env: {
            HTTPS_PROXY: `http://user:pass@127.0.0.1:${proxyServer.port}`,
          },
        }),
      ).rejects.toThrow("CONNECT 隧道建立失败（HTTP 407）");
      expect(seenConnectLines[0]).toContain("CONNECT api.openkodo.ai:443 HTTP/1.1");
      expect(seenConnectLines[0]).toContain(
        `Proxy-Authorization: Basic ${Buffer.from("user:pass").toString("base64")}`,
      );
    } finally {
      await proxyServer.close();
    }
  });

  test("tunnels HTTP requests through SOCKS5 proxy with RFC 1929 auth and ATYP=0x03 domain connect", async () => {
    const payload = JSON.stringify({ prompt: "你好" });
    const requests: string[] = [];
    let seenDomain = "";
    let seenPort = 0;
    let seenCredentials = "";

    const socksServer = await startTcpServer((socket) => {
      void (async () => {
        // 1. Greeting
        const greeting = await readUntilBytes(
          socket,
          (b) => b.length >= 2 && b.length >= 2 + (b[1] ?? 0),
        );
        expect(greeting[0]).toBe(0x05);
        socket.write(Buffer.from([0x05, 0x02])); // require username/password

        // 2. RFC 1929 auth
        const auth = await readUntilBytes(socket, (b) => {
          if (b.length < 3) return false;
          const uLen = b[1] ?? 0;
          if (b.length < 3 + uLen) return false;
          const pLen = b[2 + uLen] ?? 0;
          return b.length >= 3 + uLen + pLen;
        });
        const uLen = auth[1] ?? 0;
        const user = auth.subarray(2, 2 + uLen).toString("utf8");
        const pLen = auth[2 + uLen] ?? 0;
        const pass = auth
          .subarray(3 + uLen, 3 + uLen + pLen)
          .toString("utf8");
        seenCredentials = `${user}:${pass}`;
        socket.write(Buffer.from([0x01, 0x00])); // auth ok

        // 3. CONNECT request (ATYP=0x03)
        const req = await readUntilBytes(socket, (b) => {
          if (b.length < 5) return false;
          const dLen = b[4] ?? 0;
          return b.length >= 5 + dLen + 2;
        });
        expect(req[0]).toBe(0x05);
        expect(req[1]).toBe(0x01);
        expect(req[3]).toBe(0x03);
        const dLen = req[4] ?? 0;
        seenDomain = req.subarray(5, 5 + dLen).toString("utf8");
        seenPort = ((req[5 + dLen] ?? 0) << 8) | (req[6 + dLen] ?? 0);
        // Reply success with bound 127.0.0.1:0
        socket.write(
          Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
        );

        // 4. Serve HTTP response directly over the established SOCKS5 tunnel
        const httpReq = await readUntilBytes(socket, (b) => {
          const end = b.indexOf("\r\n\r\n");
          if (end < 0) return false;
          const header = b.subarray(0, end).toString("latin1");
          const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1] ?? 0);
          return b.length >= end + 4 + length;
        });
        requests.push(httpReq.toString());
        const body = JSON.stringify({ via: "socks5", model: "grok-4.7" });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      })();
    });

    try {
      const env = {
        ALL_PROXY: `socks5h://bob:pw123@127.0.0.1:${socksServer.port}`,
      };
      const res = await guardedFetch("http://model.invalid/v1/models", {
        maxBytes: 64 * 1024,
        timeoutMs: 5_000,
        allowPrivate: true,
        env,
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body.toString("utf8"))).toEqual({
        via: "socks5",
        model: "grok-4.7",
      });
      expect(seenCredentials).toBe("bob:pw123");
      expect(seenDomain).toBe("model.invalid");
      expect(seenPort).toBe(80);
      expect(requests[0]).toContain("GET /v1/models HTTP/1.1");

      // Stream variant works over SOCKS5 too.
      const streamRes = await guardedFetchStream(
        "http://model.invalid/v1/chat/completions?stream=true",
        {
          method: "POST",
          body: payload,
          headers: { "content-type": "application/json" },
          allowPrivate: true,
          connectTimeoutMs: 5_000,
          env,
        },
      );
      expect(streamRes.status).toBe(200);
      expect(requests[1]).toContain("POST /v1/chat/completions?stream=true HTTP/1.1");
      expect(requests[1]?.split("\r\n\r\n")[1]).toBe(payload);
      expect(await streamRes.json()).toEqual({
        via: "socks5",
        model: "grok-4.7",
      });
    } finally {
      await socksServer.close();
    }
  });
});
