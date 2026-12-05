"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const { Duplex } = require("node:stream");

const {
  formatHostKeySha256,
  parseHostKeyAlgorithm,
  createSshTunnelManager,
} = require("../src/vps/ssh-tunnel");

function makeWireKey(algo, payload) {
  const algoBuf = Buffer.from(algo, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(algoBuf.length, 0);
  return Buffer.concat([lenBuf, algoBuf, Buffer.from(payload, "utf8")]);
}

function createEchoStream() {
  return new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      this.push(Buffer.from(`ECHO:${chunk.toString("utf8")}`));
      cb();
    },
  });
}

function createFakeSshClient({
  hostKeyBuf,
  failWith = null,
  onForwardOut = null,
  autoReady = true,
} = {}) {
  const client = new EventEmitter();
  client.connectCalls = [];
  client.forwardCalls = [];
  client.ended = false;
  client.destroyed = false;

  client.connect = (opts) => {
    client.connectCalls.push(opts);
    queueMicrotask(() => {
      if (hostKeyBuf && typeof opts.hostVerifier === "function") {
        const accepted = opts.hostVerifier(hostKeyBuf);
        if (!accepted) {
          client.emit(
            "error",
            new Error("Handshake failed: host key rejected"),
          );
          return;
        }
      }
      if (failWith) {
        client.emit("error", failWith);
        return;
      }
      if (autoReady) {
        client.emit("ready");
      }
    });
  };

  client.forwardOut = (srcIp, srcPort, dstIp, dstPort, cb) => {
    client.forwardCalls.push({ srcIp, srcPort, dstIp, dstPort });
    if (typeof onForwardOut === "function") {
      onForwardOut(srcIp, srcPort, dstIp, dstPort, cb);
      return;
    }
    cb(null, createEchoStream());
  };

  client.end = () => {
    client.ended = true;
  };
  client.destroy = () => {
    client.destroyed = true;
  };
  return client;
}

function sendTcpPayload(port, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let received = "";
    sock.setTimeout(3000);
    sock.once("error", reject);
    sock.once("timeout", () => {
      sock.destroy();
      reject(new Error("TCP probe timed out"));
    });
    sock.once("connect", () => {
      sock.write(payload);
    });
    sock.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (received.includes(payload)) {
        sock.end();
        resolve(received);
      }
    });
  });
}

test("formatHostKeySha256 and parseHostKeyAlgorithm handle wire buffers and strings", () => {
  const wire = makeWireKey("ssh-ed25519", "test-public-key-bytes");
  const expected = `SHA256:${crypto
    .createHash("sha256")
    .update(wire)
    .digest("base64")
    .replace(/=+$/, "")}`;

  assert.equal(formatHostKeySha256(wire), expected);
  assert.equal(formatHostKeySha256(new Uint8Array(wire)), expected);
  assert.equal(parseHostKeyAlgorithm(wire), "ssh-ed25519");

  const hex = crypto.createHash("sha256").update(wire).digest("hex");
  assert.equal(formatHostKeySha256(hex), expected);
  assert.equal(formatHostKeySha256(`${expected}==`), expected);
  assert.equal(parseHostKeyAlgorithm(Buffer.from("x")), "unknown");
});

test("connect validates SSH host, port, username, and auth credentials", async () => {
  const mgr = createSshTunnelManager({
    createClient: () => createFakeSshClient(),
  });

  await assert.rejects(
    mgr.connect(
      { id: "p1", ssh: { host: "bad host", authMethod: "password" } },
      "pw",
    ),
    /主机地址无效/,
  );
  await assert.rejects(
    mgr.connect(
      {
        id: "p1",
        ssh: { host: "1.2.3.4", port: 99999, authMethod: "password" },
      },
      "pw",
    ),
    /1-65535/,
  );
  await assert.rejects(
    mgr.connect(
      { id: "p1", ssh: { host: "1.2.3.4", authMethod: "password" } },
      "",
    ),
    /需要提供密码/,
  );
  await assert.rejects(
    mgr.connect({ id: "p1", ssh: { host: "1.2.3.4", authMethod: "key" } }, ""),
    /privateKeyPath/,
  );
});

test("connect verifies host key, binds loopback port, and forwards traffic to remote 127.0.0.1:3001", async () => {
  const hostKeyBuf = makeWireKey("ssh-ed25519", "vps-host-key-alpha");
  const fp = formatHostKeySha256(hostKeyBuf);
  const fakeClient = createFakeSshClient({ hostKeyBuf });
  const states = [];

  const mgr = createSshTunnelManager({
    createClient: () => fakeClient,
    onStateChange: (st) => states.push(st.state),
    keepaliveIntervalMs: 12_000,
  });

  const res = await mgr.connect(
    {
      id: "vps:alpha",
      preferredLocalPort: 0,
      ssh: {
        host: "203.0.113.10",
        port: 2222,
        username: "ubuntu",
        authMethod: "password",
        hostKeySha256: fp,
        remotePort: 3001,
      },
    },
    "secret-pw",
  );

  try {
    assert.equal(res.ok, true);
    assert.ok(res.localPort > 0);
    assert.equal(res.localOrigin, `http://127.0.0.1:${res.localPort}`);
    assert.equal(res.hostKeySha256, fp);
    assert.equal(mgr.localOrigin("vps:alpha"), res.localOrigin);
    assert.equal(mgr.localOrigin("vps:other"), "");
    assert.equal(mgr.status("vps:alpha").state, "connected");
    assert.equal(mgr.status("vps:other").state, "disconnected");
    assert.equal(fakeClient.connectCalls[0].keepaliveInterval, 12_000);
    assert.deepEqual(states.slice(-2), ["connecting", "connected"]);

    const echoed = await sendTcpPayload(res.localPort, "HELLO-TUNNEL");
    assert.equal(echoed, "ECHO:HELLO-TUNNEL");
    assert.equal(fakeClient.forwardCalls.length, 1);
    assert.equal(fakeClient.forwardCalls[0].dstIp, "127.0.0.1");
    assert.equal(fakeClient.forwardCalls[0].dstPort, 3001);
  } finally {
    await mgr.disconnect();
  }
  assert.equal(mgr.status().state, "disconnected");
  assert.equal(mgr.localOrigin(), "");
  assert.equal(fakeClient.ended, true);
});

test("connect strictly rejects HOST_KEY_MISMATCH without opening listener", async () => {
  const actualKey = makeWireKey("ssh-ed25519", "rogue-mitm-key");
  const expectedKey = makeWireKey("ssh-ed25519", "legitimate-server-key");
  const expectedFp = formatHostKeySha256(expectedKey);
  const actualFp = formatHostKeySha256(actualKey);
  const fakeClient = createFakeSshClient({ hostKeyBuf: actualKey });

  const mgr = createSshTunnelManager({
    createClient: () => fakeClient,
  });

  await assert.rejects(
    mgr.connect(
      {
        id: "vps:mitm",
        preferredLocalPort: 0,
        ssh: {
          host: "203.0.113.20",
          username: "root",
          authMethod: "password",
          hostKeySha256: expectedFp,
        },
      },
      "pw-1234",
    ),
    (err) => {
      assert.equal(err.code, "HOST_KEY_MISMATCH");
      assert.equal(err.hostKeySha256, actualFp);
      assert.equal(err.expectedHostKeySha256, expectedFp);
      return true;
    },
  );

  assert.equal(mgr.status().state, "error");
  assert.equal(mgr.localOrigin(), "");
  assert.equal(mgr.status().localPort, 0);
});

test("connect falls back to ephemeral port 0 when preferredLocalPort is already occupied", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const occupiedPort = blocker.address().port;

  const hostKeyBuf = makeWireKey("ssh-ed25519", "busy-port-host");
  const mgr = createSshTunnelManager({
    createClient: () => createFakeSshClient({ hostKeyBuf }),
  });

  try {
    const res = await mgr.connect(
      {
        id: "vps:busy",
        preferredLocalPort: occupiedPort,
        ssh: {
          host: "203.0.113.30",
          username: "root",
          authMethod: "password",
          hostKeySha256: formatHostKeySha256(hostKeyBuf),
        },
      },
      "pw-1234",
    );
    assert.equal(res.ok, true);
    assert.ok(res.localPort > 0);
    assert.notEqual(res.localPort, occupiedPort);
  } finally {
    await mgr.disconnect();
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("unexpected drop triggers exponential backoff reconnect and preserves localPort", async () => {
  const hostKeyBuf = makeWireKey("ssh-ed25519", "reconnect-host");
  const fp = formatHostKeySha256(hostKeyBuf);

  const client1 = createFakeSshClient({ hostKeyBuf });
  const client2 = createFakeSshClient({
    hostKeyBuf,
    failWith: new Error("ECONNRESET transient"),
  });
  const client3 = createFakeSshClient({ hostKeyBuf });
  const queue = [client1, client2, client3];
  const stateTransitions = [];

  let resolveReconnected;
  const reconnectedPromise = new Promise((resolve) => {
    resolveReconnected = resolve;
  });

  const mgr = createSshTunnelManager({
    createClient: () => queue.shift(),
    initialBackoffMs: 20,
    maxBackoffMs: 60,
    onStateChange: (st) => {
      stateTransitions.push(st.state);
      if (
        st.state === "connected" &&
        stateTransitions.filter((s) => s === "connected").length === 2
      ) {
        resolveReconnected(st);
      }
    },
  });

  try {
    const first = await mgr.connect(
      {
        id: "vps:recon",
        preferredLocalPort: 0,
        ssh: {
          host: "203.0.113.40",
          username: "root",
          authMethod: "password",
          hostKeySha256: fp,
        },
      },
      "pw-1234",
    );

    // Simulate sudden SSH drop on client 1
    client1.emit("close");
    assert.equal(mgr.status().state, "reconnecting");
    assert.equal(mgr.status().localPort, first.localPort);

    const recovered = await reconnectedPromise;
    assert.equal(recovered.state, "connected");
    assert.equal(recovered.localPort, first.localPort);
    assert.equal(client2.connectCalls.length, 1);
    assert.equal(client3.connectCalls.length, 1);

    const echoed = await sendTcpPayload(first.localPort, "AFTER-RECONNECT");
    assert.equal(echoed, "ECHO:AFTER-RECONNECT");
  } finally {
    await mgr.disconnect();
  }
});

test("connect rejects unknown host key when hostKeySha256 is empty without trustNewHostKey", async () => {
  const unknownKey = makeWireKey("ssh-ed25519", "untrusted-first-connect");
  const expectedFp = formatHostKeySha256(unknownKey);
  const fakeClient = createFakeSshClient({ hostKeyBuf: unknownKey });
  const mgr = createSshTunnelManager({
    createClient: () => fakeClient,
  });

  await assert.rejects(
    mgr.connect(
      {
        id: "vps:untrusted",
        preferredLocalPort: 0,
        ssh: {
          host: "203.0.113.49",
          username: "root",
          authMethod: "password",
          hostKeySha256: "",
        },
      },
      "pw-1234",
    ),
    (err) => {
      assert.equal(err.code, "HOST_KEY_UNTRUSTED");
      assert.equal(err.needsTrust, true);
      assert.equal(err.hostKeySha256, expectedFp);
      assert.equal(err.hostKeyAlgorithm, "ssh-ed25519");
      return true;
    },
  );
  assert.equal(mgr.status().state, "error");
  assert.equal(mgr.status().localPort, 0);
});

test("forwardOut immediately destroys stream if incoming local socket closed early", async () => {
  const hostKeyBuf = makeWireKey("ssh-ed25519", "early-close-host");
  let resolveForward;
  let capturedStream = null;
  const fakeClient = createFakeSshClient({
    hostKeyBuf,
    onForwardOut: (_srcIp, _srcPort, _dstIp, _dstPort, cb) => {
      resolveForward = () => {
        capturedStream = createEchoStream();
        cb(null, capturedStream);
      };
    },
  });

  const mgr = createSshTunnelManager({
    createClient: () => fakeClient,
  });

  try {
    const res = await mgr.connect(
      {
        id: "vps:early-close",
        preferredLocalPort: 0,
        ssh: {
          host: "203.0.113.51",
          username: "root",
          authMethod: "password",
          hostKeySha256: formatHostKeySha256(hostKeyBuf),
        },
      },
      "pw-1234",
    );

    const sock = net.connect(res.localPort, "127.0.0.1");
    await new Promise((resolve) => sock.once("connect", resolve));
    // Wait a tick for server to accept & call forwardOut, then destroy client socket before forwardOut responds
    await new Promise((resolve) => setTimeout(resolve, 25));
    sock.destroy();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(typeof resolveForward, "function");
    resolveForward();
    assert.equal(capturedStream.destroyed, true);
  } finally {
    await mgr.disconnect();
  }
});

test("reconnectNow stops on HOST_KEY_MISMATCH if remote key changes", async () => {
  const initialKey = makeWireKey("ssh-ed25519", "orig-key");
  const mutatedKey = makeWireKey("ssh-ed25519", "mutated-key");
  const client1 = createFakeSshClient({ hostKeyBuf: initialKey });
  const client2 = createFakeSshClient({ hostKeyBuf: mutatedKey });
  const queue = [client1, client2];

  const mgr = createSshTunnelManager({
    createClient: () => queue.shift(),
    initialBackoffMs: 5000,
  });

  try {
    // First connect with explicit trustNewHostKey=true pins initialKey
    const first = await mgr.connect(
      {
        id: "vps:tofu",
        preferredLocalPort: 0,
        ssh: {
          host: "203.0.113.50",
          username: "root",
          authMethod: "password",
          hostKeySha256: "",
          trustNewHostKey: true,
        },
      },
      "pw-1234",
    );
    assert.equal(first.hostKeySha256, formatHostKeySha256(initialKey));

    const reconnectRes = await mgr.reconnectNow();
    assert.equal(reconnectRes.ok, false);
    assert.equal(reconnectRes.code, "HOST_KEY_MISMATCH");
    assert.equal(mgr.status().state, "error");
  } finally {
    await mgr.disconnect();
  }
});
