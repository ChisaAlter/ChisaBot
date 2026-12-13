import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect, createServer as createNetServer, type Server, type Socket } from "node:net";
import {
  ANONYMOUS_LOG_LIMIT,
  ANONYMOUS_LOG_WINDOW_MS,
  botProxyKey,
  egressShellEnvironmentForBot,
  handleEgressPolicyRequest,
  isAlwaysDenied,
  isPrivateEgressHost,
  noteAnonymousEgress,
  proxyCallerFrom,
  setEgressLogger,
  setEgressPolicy,
  setEgressResolver,
  splitProxyCredentials,
  startEgressFilter,
  stopEgressFilter,
} from "../src/egress";

const openServers: Server[] = [];
const openSockets: Socket[] = [];

afterEach(async () => {
  setEgressResolver(null);
  setEgressLogger(null);
  for (const sock of openSockets.splice(0)) {
    sock.destroy();
  }
  await stopEgressFilter();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function startMockUpstreamProxy(): Promise<{ port: number; server: Server }> {
  return new Promise((resolve, reject) => {
    const server = createNetServer((socket) => {
      openSockets.push(socket);
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("latin1");
        if (!buf.includes("\r\n\r\n")) return;
        socket.off("data", onData);
        if (buf.startsWith("CONNECT ")) {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          // Echo back any tunneled payload so callers can verify the tunnel is still alive
          socket.on("data", (data) => socket.write(data));
        } else {
          socket.end(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
          );
        }
      };
      socket.on("data", onData);
      socket.on("error", () => {});
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("no server address"));
        return;
      }
      openServers.push(server);
      resolve({ port: addr.port, server });
    });
  });
}

function sendProxyConnect(
  proxyPort: number,
  targetHostPort: string,
  proxyAuthHeader?: string,
): Promise<{ statusLine: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => {
      openSockets.push(socket);
      const lines = [
        `CONNECT ${targetHostPort} HTTP/1.1`,
        `Host: ${targetHostPort}`,
        ...(proxyAuthHeader ? [`Proxy-Authorization: ${proxyAuthHeader}`] : []),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      const statusLine = head.slice(0, head.indexOf("\r\n"));
      resolve({ statusLine, socket });
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

function basicHeaderFromProxyUrl(proxyUrl: string): string {
  const parsed = new URL(proxyUrl);
  const raw = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
  return `Basic ${Buffer.from(raw).toString("base64")}`;
}

describe("agent-computer/egress SSRF floor and proxy credentials", () => {
  test("isAlwaysDenied blocks all RFC1918, loopback, metadata, CGNAT, embedded IPv4, NAT64, and private/reserved 6to4 addresses", () => {
    const denied = [
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "127.0.0.1",
      "0.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "100.100.100.200",
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fec0::1",
      "64:ff9b:1::1",
      "fd00:ec2::254",
      "fd20:ce::254",
      // Embedded IPv4-in-IPv6 & malformed 0000::/16 forms
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:fffe:127.0.0.1",
      // NAT64 well-known prefix wrapping private IPv4
      "64:ff9b::10.0.0.1",
      "64:ff9b::169.254.169.254",
      // 6to4 wrapping private (10.0.0.1) and reserved TEST-NET-1 (192.0.2.1)
      "2002:0a00:0001::1",
      "2002:c000:0201::1",
    ];
    for (const ip of denied) {
      expect(isAlwaysDenied(ip)).toBe(true);
    }

    // Public addresses (including public 6to4 carrying 93.184.216.34 = 0x5db8d822) are allowed
    expect(isAlwaysDenied("93.184.216.34")).toBe(false);
    expect(isAlwaysDenied("2606:2800:220:1::1")).toBe(false);
    expect(isAlwaysDenied("2002:5db8:d822::1")).toBe(false);

    expect(isPrivateEgressHost("localhost")).toBe(true);
    expect(isPrivateEgressHost("app.localhost")).toBe(true);
    expect(isPrivateEgressHost("127.0.0.1")).toBe(true);
    expect(isPrivateEgressHost("example.com")).toBe(false);
  });

  test("splitProxyCredentials and proxyCallerFrom validate HMAC keys without downgrading bad credentials to anonymous", () => {
    expect(splitProxyCredentials("http://user%40a:p%3Ass@proxy.example:3128")).toEqual({
      server: "http://proxy.example:3128",
      username: "user@a",
      password: "p:ss",
    });

    const masterKey = randomBytes(32);
    const botKey = botProxyKey(masterKey, "bot-alpha");
    const validHeader = `Basic ${Buffer.from(`bot-alpha:${botKey}`).toString("base64")}`;

    expect(proxyCallerFrom(undefined, masterKey)).toEqual({ kind: "anonymous" });
    expect(proxyCallerFrom("   ", masterKey)).toEqual({ kind: "anonymous" });
    expect(proxyCallerFrom(validHeader, masterKey)).toEqual({
      kind: "bot",
      botId: "bot-alpha",
    });

    // Wrong key, cross-bot key, non-Basic, empty password -> rejected (never anonymous)
    const wrongBotHeader = `Basic ${Buffer.from(`bot-beta:${botKey}`).toString("base64")}`;
    expect(proxyCallerFrom(wrongBotHeader, masterKey).kind).toBe("rejected");
    expect(proxyCallerFrom("Bearer token", masterKey).kind).toBe("rejected");
    expect(
      proxyCallerFrom(
        `Basic ${Buffer.from("bot-alpha:").toString("base64")}`,
        masterKey,
      ).kind,
    ).toBe("rejected");
  });

  test("noteAnonymousEgress throttles logs per window and handleEgressPolicyRequest validates payloads", async () => {
    const lines: string[] = [];
    setEgressLogger((line) => lines.push(line));
    const t0 = 1_000_000;
    for (let i = 0; i < ANONYMOUS_LOG_LIMIT + 3; i++) {
      const wrote = noteAnonymousEgress(
        { via: "CONNECT", target: "example.com:443", from: "127.0.0.1:1234" },
        t0 + i,
      );
      expect(wrote).toBe(i < ANONYMOUS_LOG_LIMIT);
    }
    expect(lines).toHaveLength(ANONYMOUS_LOG_LIMIT);

    // Next window reports suppressedSinceLastLine = 3
    expect(
      noteAnonymousEgress(
        { via: "HTTP", target: "example.com:80", from: "127.0.0.1:1234" },
        t0 + ANONYMOUS_LOG_WINDOW_MS + 10,
      ),
    ).toBe(true);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({
      suppressedSinceLastLine: 3,
    });

    // handleEgressPolicyRequest validation
    const badReq = await handleEgressPolicyRequest(
      "bot-1",
      new Request("http://127.0.0.1/egress-policy", {
        method: "PUT",
        body: "{}",
      }),
    );
    expect(badReq.status).toBe(400);

    const okReq = await handleEgressPolicyRequest(
      "bot-1",
      new Request("http://127.0.0.1/egress-policy", {
        method: "PUT",
        body: JSON.stringify({ policy: { mode: "allow_all", rules: [] } }),
      }),
    );
    expect(okReq.status).toBe(200);
  });
});

describe("agent-computer/egress live filter, DNS pinning, and tunnel revocation", () => {
  test("fails closed on unresolved/private DNS and cuts only newly refused tunnels when policy tightens", async () => {
    const upstream = await startMockUpstreamProxy();
    const running = await startEgressFilter({
      port: 0,
      forShell: true,
      env: {
        EGRESS_POLICY_REQUIRED: "1",
        EGRESS_PROXY_DEFAULT: `http://127.0.0.1:${upstream.port}`,
      },
    });

    setEgressResolver(async (host) => {
      if (host === "public.example") return ["93.184.216.34"];
      if (host === "rebind-private.example") return ["169.254.169.254"];
      throw new Error("ENOTFOUND");
    });

    // No policy pushed yet -> refused (403)
    const envBotA = egressShellEnvironmentForBot("bot-a");
    const envBotB = egressShellEnvironmentForBot("bot-b");
    const authA = basicHeaderFromProxyUrl(envBotA.HTTP_PROXY ?? "");
    const authB = basicHeaderFromProxyUrl(envBotB.HTTP_PROXY ?? "");

    const beforePush = await sendProxyConnect(
      running.port,
      "public.example:443",
      authA,
    );
    expect(beforePush.statusLine).toContain("403");
    beforePush.socket.destroy();

    // Push allow_all to bot-a and bot-b
    setEgressPolicy("bot-a", { mode: "allow_all", rules: [] });
    setEgressPolicy("bot-b", { mode: "allow_all", rules: [] });

    // Unresolved host fails closed (403)
    const unresolved = await sendProxyConnect(
      running.port,
      "missing.example:443",
      authA,
    );
    expect(unresolved.statusLine).toContain("403");
    unresolved.socket.destroy();

    // Host resolving to cloud metadata fails closed even under allow_all
    const metadata = await sendProxyConnect(
      running.port,
      "rebind-private.example:443",
      authA,
    );
    expect(metadata.statusLine).toContain("403");
    metadata.socket.destroy();

    // Open two live tunnels: bot-a and bot-b to public.example:443
    const tunA = await sendProxyConnect(
      running.port,
      "public.example:443",
      authA,
    );
    expect(tunA.statusLine).toContain("200");
    const tunB = await sendProxyConnect(
      running.port,
      "public.example:443",
      authB,
    );
    expect(tunB.statusLine).toContain("200");

    // Track bot-a tunnel close when bot-a's policy tightens to deny_all
    const tunAClosed = new Promise<void>((resolve) => {
      tunA.socket.once("close", () => resolve());
      tunA.socket.once("end", () => resolve());
    });
    setEgressPolicy("bot-a", { mode: "deny_all", rules: [] });
    await tunAClosed;

    // Anonymous fallback must also refuse now that bot-a is deny_all
    const anonAfterTighten = await sendProxyConnect(
      running.port,
      "public.example:443",
    );
    expect(anonAfterTighten.statusLine).toContain("403");
    anonAfterTighten.socket.destroy();

    // bot-b's unrelated tunnel stays open and echoes traffic
    const echoed = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("echo timeout")), 1_000);
      tunB.socket.once("data", (chunk) => {
        clearTimeout(timer);
        resolve(chunk.toString("utf8"));
      });
      tunB.socket.write("ping-b");
    });
    expect(echoed).toBe("ping-b");
  });
});
