"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Duplex } = require("node:stream");

function makeFakeDuplex() {
  const written = [];
  const duplex = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      written.push(chunk.toString("utf8"));
      cb();
    },
  });
  duplex.written = written;
  return duplex;
}

const {
  createSshTunnelManager,
  formatHostKeySha256,
  parseHostKeyAlgorithm,
} = require("../src/vps/ssh-tunnel");

function makeWireKey(algoName, payload) {
  const nameBuf = Buffer.from(algoName, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(nameBuf.length, 0);
  return Buffer.concat([lenBuf, nameBuf, Buffer.from(payload, "utf8")]);
}

class FakeSshClient extends EventEmitter {
  constructor(onConnect) {
    super();
    this._onConnect = onConnect;
    this.ended = false;
    this.destroyed = false;
    this.forwardCalls = [];
  }

  connect(opts) {
    this.connectOpts = opts;
    this._onConnect(this, opts);
  }

  forwardOut(srcIP, srcPort, dstIP, dstPort, cb) {
    this.forwardCalls.push({ srcIP, srcPort, dstIP, dstPort });
    if (this._forwardHandler) {
      this._forwardHandler(srcIP, srcPort, dstIP, dstPort, cb);
      return;
    }
    const stream = makeFakeDuplex();
    this.lastStream = stream;
    cb(null, stream);
  }

  end() {
    this.ended = true;
  }

  destroy() {
    this.destroyed = true;
  }
}

function makeFakeNetImpl() {
  const servers = [];
  return {
    servers,
    createServer(connectionListener) {
      const server = new EventEmitter();
      server.connectionListener = connectionListener;
      server.closed = false;
      server.listen = (port) => {
        queueMicrotask(() => {
          server._boundPort = port || 18599;
          server.emit("listening");
        });
      };
      server.address = () => ({ port: server._boundPort || 18599 });
      server.close = (cb) => {
        server.closed = true;
        if (typeof cb === "function") queueMicrotask(cb);
      };
      servers.push(server);
      return server;
    },
  };
}

describe("createSshTunnelManager", () => {
  const hostKeyA = makeWireKey("ssh-ed25519", "host-key-alpha");
  const hostKeyB = makeWireKey("ssh-ed25519", "host-key-beta");
  const fpA = formatHostKeySha256(hostKeyA);

  it("verifies matching SHA-256 host keys, pipes incoming sockets, and cleans up on disconnect", async () => {
    const fakeNet = makeFakeNetImpl();
    const clients = [];
    const states = [];

    const mgr = createSshTunnelManager({
      netImpl: fakeNet,
      onStateChange: (s) => states.push(s.state),
      createClient: () => {
        const client = new FakeSshClient((c, opts) => {
          queueMicrotask(() => {
            const ok = opts.hostVerifier(hostKeyA);
            assert.equal(ok, true);
            c.emit("ready");
          });
        });
        clients.push(client);
        return client;
      },
    });

    const profile = {
      id: "vps-1",
      preferredLocalPort: 18510,
      ssh: {
        host: "vps.example.com",
        port: 22,
        username: "ubuntu",
        remotePort: 3001,
        authMethod: "password",
        hostKeySha256: fpA,
      },
    };

    const res = await mgr.connect(profile, "top-secret");
    assert.equal(res.ok, true);
    assert.equal(res.localPort, 18510);
    assert.equal(res.localOrigin, "http://127.0.0.1:18510");
    assert.equal(res.hostKeySha256, fpA);
    assert.equal(mgr.status("vps-1").state, "connected");
    assert.equal(mgr.status("other-id").state, "disconnected");

    // Simulate incoming local socket piped to SSH forwardOut stream
    const incoming = makeFakeDuplex();
    incoming.remotePort = 54321;
    const remoteOut = makeFakeDuplex();

    clients[0]._forwardHandler = (_sIp, _sPort, dIp, dPort, cb) => {
      assert.equal(dIp, "127.0.0.1");
      assert.equal(dPort, 3001);
      cb(null, remoteOut);
    };

    fakeNet.servers[0].connectionListener(incoming);
    assert.equal(clients[0].forwardCalls.length, 1);

    // Push readable chunks on each side -> piped to the opposite side's write()
    incoming.push("ping-remote");
    remoteOut.push("pong-local");
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(remoteOut.written.join("").includes("ping-remote"));
    assert.ok(incoming.written.join("").includes("pong-local"));

    // Disconnect destroys active sockets, closes client and local server
    await mgr.disconnect();
    assert.equal(mgr.status().state, "disconnected");
    assert.equal(mgr.localOrigin(), "");
    assert.equal(incoming.destroyed, true);
    assert.equal(remoteOut.destroyed, true);
    assert.equal(fakeNet.servers[0].closed, true);
    assert.equal(clients[0].ended || clients[0].destroyed, true);
    assert.ok(states.includes("connected"));
  });

  it("rejects mismatched host key with HOST_KEY_MISMATCH", async () => {
    const fakeNet = makeFakeNetImpl();
    const mgr = createSshTunnelManager({
      netImpl: fakeNet,
      createClient: () =>
        new FakeSshClient((c, opts) => {
          queueMicrotask(() => {
            const ok = opts.hostVerifier(hostKeyB);
            assert.equal(ok, false);
            c.emit("error", new Error("Handshake failed"));
          });
        }),
    });

    await assert.rejects(
      () =>
        mgr.connect(
          {
            id: "vps-mismatch",
            ssh: {
              host: "vps.example.com",
              username: "root",
              authMethod: "password",
              hostKeySha256: fpA,
            },
          },
          "pw",
        ),
      (err) => {
        assert.equal(err.code, "HOST_KEY_MISMATCH");
        assert.equal(err.hostKeySha256, formatHostKeySha256(hostKeyB));
        assert.equal(err.expectedHostKeySha256, fpA);
        return true;
      },
    );
    assert.equal(mgr.status().state, "error");
    await mgr.disconnect();
  });

  it("rejects untrusted new host key with HOST_KEY_UNTRUSTED and exposes algorithm", async () => {
    assert.equal(parseHostKeyAlgorithm(hostKeyA), "ssh-ed25519");
    const fakeNet = makeFakeNetImpl();
    const mgr = createSshTunnelManager({
      netImpl: fakeNet,
      createClient: () =>
        new FakeSshClient((c, opts) => {
          queueMicrotask(() => {
            const ok = opts.hostVerifier(hostKeyA);
            assert.equal(ok, false);
            c.emit("close");
          });
        }),
    });

    await assert.rejects(
      () =>
        mgr.connect(
          {
            id: "vps-new",
            ssh: {
              host: "new.example.com",
              username: "root",
              authMethod: "password",
              trustNewHostKey: false,
            },
          },
          "pw",
        ),
      (err) => {
        assert.equal(err.code, "HOST_KEY_UNTRUSTED");
        assert.equal(err.needsTrust, true);
        assert.equal(err.hostKeySha256, fpA);
        assert.equal(err.hostKeyAlgorithm, "ssh-ed25519");
        return true;
      },
    );
    await mgr.disconnect();
  });
});
