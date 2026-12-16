"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");

const {
  createAgentFetch,
  createProxyAgent,
} = require("../src/agent-runtime/proxy");

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Minimal HTTP CONNECT proxy server on loopback for testing createProxyAgent + createAgentFetch. */
function createHttpConnectProxy() {
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on("connect", (req, clientSocket, head) => {
    const [host, portStr] = String(req.url || "").split(":");
    sockets.add(clientSocket);
    const targetSocket = net.connect(Number(portStr), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    sockets.add(targetSocket);
    const teardown = () => {
      sockets.delete(clientSocket);
      sockets.delete(targetSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!targetSocket.destroyed) targetSocket.destroy();
    };
    targetSocket.on("error", teardown);
    clientSocket.on("error", teardown);
    targetSocket.on("close", teardown);
    clientSocket.on("close", teardown);
  });
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    server.closeAllConnections?.();
    return origClose(cb);
  };
  return server;
}

describe("pc/src/agent-runtime/proxy.js redirects and TLS handshake guards", () => {
  it("createAgentFetch follows 302 redirects, strips credentials cross-origin, converts POST->GET, and respects redirect: manual & max hops", async () => {
    const proxyServer = createHttpConnectProxy();
    const seen = [];

    const originA = http.createServer((req, res) => {
      seen.push({
        origin: "A",
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || null,
        cookie: req.headers.cookie || null,
        deviceToken: req.headers["x-device-token"] || null,
        custom: req.headers["x-custom"] || null,
      });
      if (req.url === "/same-origin") {
        res.writeHead(302, { Location: "/final-a" });
        res.end();
        return;
      }
      if (req.url === "/final-a") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, at: "A" }));
        return;
      }
      if (req.url === "/cross-origin") {
        res.writeHead(302, {
          Location: `http://127.0.0.1:${originBPort}/final-b`,
        });
        res.end();
        return;
      }
      if (req.url === "/loop") {
        res.writeHead(302, { Location: "/loop" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const originB = http.createServer((req, res) => {
      seen.push({
        origin: "B",
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || null,
        cookie: req.headers.cookie || null,
        deviceToken: req.headers["x-device-token"] || null,
        custom: req.headers["x-custom"] || null,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, at: "B" }));
    });

    const proxyPort = await listenServer(proxyServer);
    const originAPort = await listenServer(originA);
    const originBPort = await listenServer(originB);

    const agentFetch = createAgentFetch(async (url) =>
      createProxyAgent(
        [{ type: "http", host: "127.0.0.1", port: proxyPort }],
        { secure: url.protocol === "https:", timeoutMs: 2000 },
      ),
    );

    try {
      // 1. Same-origin 302 preserves credentials
      const resSame = await agentFetch(
        `http://127.0.0.1:${originAPort}/same-origin`,
        {
          headers: {
            Authorization: "Bearer secret-tok",
            Cookie: "sid=abc",
            "X-Device-Token": "dev-123",
            "X-Custom": "keep-me",
          },
        },
      );
      assert.equal(resSame.status, 200);
      assert.deepEqual(await resSame.json(), { ok: true, at: "A" });
      assert.equal(seen[1].origin, "A");
      assert.equal(seen[1].auth, "Bearer secret-tok");
      assert.equal(seen[1].cookie, "sid=abc");
      assert.equal(seen[1].deviceToken, "dev-123");

      // 2. Cross-origin 302 on POST converts to GET and strips sensitive headers while keeping benign headers
      seen.length = 0;
      const resCross = await agentFetch(
        `http://127.0.0.1:${originAPort}/cross-origin`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer secret-tok",
            Cookie: "sid=abc",
            "X-Device-Token": "dev-123",
            "X-Custom": "keep-me",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ hello: 1 }),
        },
      );
      assert.equal(resCross.status, 200);
      assert.deepEqual(await resCross.json(), { ok: true, at: "B" });
      assert.equal(seen[1].origin, "B");
      assert.equal(seen[1].method, "GET");
      assert.equal(seen[1].auth, null);
      assert.equal(seen[1].cookie, null);
      assert.equal(seen[1].deviceToken, null);
      assert.equal(seen[1].custom, "keep-me");

      // 3. redirect: "manual" returns 302 untouched
      const resManual = await agentFetch(
        `http://127.0.0.1:${originAPort}/same-origin`,
        { redirect: "manual" },
      );
      assert.equal(resManual.status, 302);
      assert.equal(resManual.headers.get("location"), "/final-a");

      // 4. Infinite redirect loop stops after max hops
      await assert.rejects(
        () => agentFetch(`http://127.0.0.1:${originAPort}/loop`),
        /重定向次数过多/,
      );
    } finally {
      await Promise.all([
        closeServer(originA),
        closeServer(originB),
        closeServer(proxyServer),
      ]);
    }
  });

  it("createProxyAgent rejects on TLS handshake timeout and abrupt close instead of hanging", async () => {
    const proxyServer = createHttpConnectProxy();

    // Server 1: accepts TCP connection and never sends TLS ServerHello (simulates stalled TLS handshake)
    const stalledSockets = new Set();
    const stalledTlsServer = net.createServer((sock) => {
      stalledSockets.add(sock);
      sock.on("close", () => stalledSockets.delete(sock));
    });

    // Server 2: accepts TCP connection and immediately closes it during TLS handshake
    const closingSockets = new Set();
    const closingTlsServer = net.createServer((sock) => {
      closingSockets.add(sock);
      sock.on("close", () => closingSockets.delete(sock));
      sock.destroy();
    });

    const proxyPort = await listenServer(proxyServer);
    const stalledPort = await listenServer(stalledTlsServer);
    const closingPort = await listenServer(closingTlsServer);

    try {
      // Timeout case
      const timeoutAgent = createProxyAgent(
        [{ type: "http", host: "127.0.0.1", port: proxyPort }],
        { secure: true, timeoutMs: 120 },
      );
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            timeoutAgent.createConnection(
              { host: "127.0.0.1", port: stalledPort },
              (err, sock) => {
                if (err) reject(err);
                else resolve(sock);
              },
            );
          }),
        /TLS 握手超时/,
      );

      // Abrupt close case
      const closeAgent = createProxyAgent(
        [{ type: "http", host: "127.0.0.1", port: proxyPort }],
        { secure: true, timeoutMs: 1000 },
      );
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            closeAgent.createConnection(
              { host: "127.0.0.1", port: closingPort },
              (err, sock) => {
                if (err) reject(err);
                else resolve(sock);
              },
            );
          }),
        /TLS 握手完成前连接已关闭|socket hang up|ECONNRESET|closed|disconnected/i,
      );
    } finally {
      for (const s of stalledSockets) s.destroy();
      for (const s of closingSockets) s.destroy();
      await Promise.all([
        closeServer(stalledTlsServer),
        closeServer(closingTlsServer),
        closeServer(proxyServer),
      ]);
    }
  });
});
