"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const { formatHostKeySha256 } = require("../src/vps/ssh-tunnel");
const {
  parseStepLine,
  parseResultLine,
  redactDeployLog,
  buildManualCommand,
  preflightVps,
  deployVps,
} = require("../src/vps/ssh-deployer");

function makeWireKey(algo, payload) {
  const algoBuf = Buffer.from(algo, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(algoBuf.length, 0);
  return Buffer.concat([lenBuf, algoBuf, Buffer.from(payload, "utf8")]);
}

function createFakeExecStream() {
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  stream.stdinChunks = [];
  stream.stdinEnded = false;
  stream.signals = [];
  stream.closed = false;
  stream.destroyed = false;

  stream.write = (chunk) => {
    stream.stdinChunks.push(
      Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk),
    );
    return true;
  };
  stream.end = (chunk) => {
    if (chunk !== undefined) stream.write(chunk);
    stream.stdinEnded = true;
  };
  stream.signal = (sig) => {
    stream.signals.push(sig);
  };
  stream.close = () => {
    stream.closed = true;
  };
  stream.destroy = () => {
    stream.destroyed = true;
  };
  return stream;
}

function createFakeDeployClient({ hostKeyBuf, onExec }) {
  const client = new EventEmitter();
  client.execCalls = [];
  client.ended = false;

  client.connect = (opts) => {
    queueMicrotask(() => {
      if (hostKeyBuf && typeof opts.hostVerifier === "function") {
        const accepted = opts.hostVerifier(hostKeyBuf);
        if (!accepted) {
          client.emit("error", new Error("Host key verification failed"));
          return;
        }
      }
      client.emit("ready");
    });
  };

  client.exec = (cmd, cb) => {
    client.execCalls.push(cmd);
    const stream = createFakeExecStream();
    cb(null, stream);
    if (typeof onExec === "function") {
      onExec(cmd, stream);
    }
  };

  client.end = () => {
    client.ended = true;
  };
  client.destroy = () => {};
  return client;
}

test("parseStepLine and parseResultLine parse structured protocol lines accurately", () => {
  assert.deepEqual(
    parseStepLine("::CHISA_STEP::preflight::start::正在检查环境…\r"),
    { step: "preflight", status: "start", message: "正在检查环境…" },
  );
  assert.deepEqual(
    parseStepLine("::CHISA_STEP::env::ok::保留密钥::127.0.0.1:3001"),
    { step: "env", status: "ok", message: "保留密钥::127.0.0.1:3001" },
  );
  assert.equal(parseStepLine("::CHISA_STEP::env::unknown::nope"), null);
  assert.equal(parseStepLine("regular docker build output"), null);

  assert.deepEqual(
    parseResultLine(
      '::CHISA_RESULT::{"ok":true,"accessMode":"ssh-tunnel","endpoint":"http://127.0.0.1:3001","version":"0.1.99","commit":"abc123"}',
    ),
    {
      ok: true,
      accessMode: "ssh-tunnel",
      endpoint: "http://127.0.0.1:3001",
      version: "0.1.99",
      commit: "abc123",
    },
  );
  assert.equal(parseResultLine("::CHISA_RESULT::not-json"), null);
  assert.equal(parseResultLine("::CHISA_RESULT::[1,2,3]"), null);
  assert.equal(parseResultLine("plain line"), null);
});

test("redactDeployLog scrubs secrets >= 4 chars, regex metacharacters, and CHISA_SECRET assignments", () => {
  const longSecret = "sk-proj-abc$123*(xyz)[0]\\end";
  const shortPrefix = "sk-proj";
  const tiny = "abc";

  const raw = `Auth failed with ${longSecret} and ${shortPrefix} and ${tiny} CHISA_SECRET_ADMIN_PASSWORD=inlinePw999`;
  const redacted = redactDeployLog(raw, [
    shortPrefix,
    longSecret,
    tiny,
    "",
    null,
  ]);

  assert.ok(!redacted.includes(longSecret));
  assert.ok(!redacted.includes(shortPrefix));
  assert.ok(!redacted.includes("inlinePw999"));
  assert.ok(redacted.includes(tiny));
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("CHISA_SECRET_ADMIN_PASSWORD=[REDACTED]"));
});

test("buildManualCommand builds clean secret-free commands and rejects invalid inputs", () => {
  const sshCmd = buildManualCommand({
    mode: "ssh-tunnel",
    dir: "/opt/chisabot",
    provider: "openai",
    model: "gpt-4o-mini",
    adminPassword: "DO_NOT_LEAK_PASSWORD",
    modelApiKey: "DO_NOT_LEAK_API_KEY",
  });
  assert.ok(
    sshCmd.startsWith(
      "curl -fsSL https://raw.githubusercontent.com/ChisaAlter/ChisaBot/main/deploy/vps-bootstrap.sh | sh -s -- ",
    ),
  );
  assert.ok(sshCmd.includes("--mode=ssh-tunnel"));
  assert.ok(sshCmd.includes("--provider=openai"));
  assert.ok(sshCmd.includes("--model=gpt-4o-mini"));
  assert.ok(!sshCmd.includes("DO_NOT_LEAK_PASSWORD"));
  assert.ok(!sshCmd.includes("DO_NOT_LEAK_API_KEY"));
  assert.ok(!sshCmd.includes("--non-interactive"));

  const domCmd = buildManualCommand({
    mode: "domain",
    domain: "Chat.Example.ORG",
    httpsPort: 8443,
    tls: "letsencrypt",
    adminUser: "owner",
    adminPassword: "SECRET_ADMIN_PASSWORD",
  });
  assert.ok(domCmd.includes("--mode=domain"));
  assert.ok(domCmd.includes("--domain=chat.example.org"));
  assert.ok(domCmd.includes("--https-port=8443"));
  assert.ok(domCmd.includes("--tls=letsencrypt"));
  assert.ok(domCmd.includes("--admin-user=owner"));
  assert.ok(!domCmd.includes("SECRET_ADMIN_PASSWORD"));

  assert.throws(
    () => buildManualCommand({ mode: "domain", domain: "bad;rm -rf /" }),
    /域名格式无效/,
  );
  assert.throws(
    () => buildManualCommand({ mode: "ssh-tunnel", dir: "/opt/bad\nrm" }),
    /格式无效/,
  );
});

test("preflightVps enforces TOFU trust prompt, mismatch rejection, and parses host probe", async () => {
  const keyA = makeWireKey("ssh-ed25519", "vps-preflight-key-A");
  const keyB = makeWireKey("ssh-ed25519", "vps-preflight-key-B");
  const fpA = formatHostKeySha256(keyA);
  const fpB = formatHostKeySha256(keyB);

  // 1) Unknown host key with trustNewHostKey=false -> needsTrust
  const clientNeedTrust = createFakeDeployClient({ hostKeyBuf: keyA });
  const r1 = await preflightVps(
    {
      host: "198.51.100.1",
      username: "root",
      authMethod: "password",
      password: "ssh-pw-secret",
      trustNewHostKey: false,
    },
    { createClient: () => clientNeedTrust },
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.needsTrust, true);
  assert.equal(r1.hostKeySha256, fpA);
  assert.equal(r1.hostKeyAlgorithm, "ssh-ed25519");
  assert.equal(clientNeedTrust.execCalls.length, 0);

  // 2) Expected fingerprint mismatch -> hostKeyMismatch
  const clientMismatch = createFakeDeployClient({ hostKeyBuf: keyA });
  const r2 = await preflightVps(
    {
      host: "198.51.100.1",
      username: "root",
      authMethod: "password",
      password: "ssh-pw-secret",
      expectedHostKeySha256: fpB,
    },
    { createClient: () => clientMismatch },
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.hostKeyMismatch, true);
  assert.equal(r2.hostKeySha256, fpA);
  assert.equal(r2.expectedHostKeySha256, fpB);
  assert.equal(clientMismatch.execCalls.length, 0);

  // 3) Trusted host key -> runs read-only probe and parses output
  const clientOk = createFakeDeployClient({
    hostKeyBuf: keyA,
    onExec: (_cmd, stream) => {
      queueMicrotask(() => {
        stream.emit(
          "data",
          Buffer.from(
            [
              "Welcome to Ubuntu",
              "__CHISA_PROBE__OS=Ubuntu 24.04.1 LTS",
              "__CHISA_PROBE__ARCH=x86_64",
              "__CHISA_PROBE__MEM_KB=4096000",
              "__CHISA_PROBE__AVAIL_KB=26214400",
              "__CHISA_PROBE__HAS_DOCKER=1",
              "__CHISA_PROBE__HAS_COMPOSE=1",
              "__CHISA_PROBE__EXISTING=1",
            ].join("\n"),
          ),
        );
        stream.emit("close", 0);
      });
    },
  });
  const r3 = await preflightVps(
    {
      host: "198.51.100.1",
      username: "root",
      authMethod: "password",
      password: "ssh-pw-secret",
      expectedHostKeySha256: fpA,
      deploymentDir: "/opt/chisabot",
    },
    { createClient: () => clientOk },
  );
  assert.equal(r3.ok, true);
  assert.equal(r3.hostKeySha256, fpA);
  assert.equal(r3.os, "Ubuntu 24.04.1 LTS");
  assert.equal(r3.arch, "x86_64");
  assert.equal(r3.memMb, 4000);
  assert.equal(r3.diskFreeGb, 25);
  assert.equal(r3.hasDocker, true);
  assert.equal(r3.hasCompose, true);
  assert.equal(r3.existingInstall, true);
  assert.equal(clientOk.ended, true);
});

test("deployVps passes secrets strictly via stdin, redacts logs, and returns parsed CHISA_RESULT", async () => {
  const hostKey = makeWireKey("ssh-ed25519", "vps-deploy-key");
  const fp = formatHostKeySha256(hostKey);
  const adminPassword = "AdminSuperSecret#2026";
  const modelApiKey = "sk-live-secret-key-987654";
  const sshPassword = "SshRootPassword!99";

  let capturedCmd = "";
  let capturedStdin = "";
  const events = [];

  const fakeClient = createFakeDeployClient({
    hostKeyBuf: hostKey,
    onExec: (cmd, stream) => {
      capturedCmd = cmd;
      queueMicrotask(() => {
        capturedStdin = stream.stdinChunks.join("");
        // Split protocol lines across arbitrary TCP chunks to test line buffering
        stream.emit("data", "::CHISA_STEP::preflight::start::检查中");
        stream.emit("data", "...\n::CHISA_STEP::preflight::ok::通过\n");
        stream.emit(
          "data",
          `echo leaked ${adminPassword} and ${modelApiKey}\n`,
        );
        stream.stderr.emit("data", `warn ${sshPassword}\n`);
        stream.emit(
          "data",
          '::CHISA_RESULT::{"ok":true,"accessMode":"domain","endpoint":"https://bot.example.test:8443","version":"0.2.0","commit":"deadbeef"}\n',
        );
        stream.emit("close", 0);
      });
    },
  });

  const bootstrapScriptPath = path.resolve(
    __dirname,
    "../../deploy/vps-bootstrap.sh",
  );

  const handle = deployVps(
    {
      host: "198.51.100.2",
      username: "root",
      authMethod: "password",
      password: sshPassword,
      expectedHostKeySha256: fp,
    },
    {
      mode: "domain",
      domain: "bot.example.test",
      httpsPort: 8443,
      tls: "letsencrypt",
      adminUser: "owner",
      adminPassword,
      provider: "openai",
      model: "gpt-4o",
      modelApiKey,
    },
    (ev) => events.push(ev),
    {
      createClient: () => fakeClient,
      bootstrapScriptPath,
    },
  );

  const res = await handle.promise;
  assert.equal(res.ok, true);
  assert.equal(res.accessMode, "domain");
  assert.equal(res.endpoint, "https://bot.example.test:8443");
  assert.equal(res.version, "0.2.0");
  assert.equal(res.commit, "deadbeef");
  assert.equal(res.hostKeySha256, fp);

  // Command line MUST stay tiny (<< 35,000B SSH2 MAX_PACKET_SIZE), use BusyBox-safe mktemp, and NEVER contain secrets
  assert.ok(capturedCmd.length < 2048);
  assert.ok(capturedCmd.includes("mktemp /tmp/chisa-bootstrap.XXXXXX)"));
  assert.ok(!capturedCmd.includes(".XXXXXX.sh"));
  assert.ok(!capturedCmd.includes(adminPassword));
  assert.ok(!capturedCmd.includes(modelApiKey));
  assert.ok(!capturedCmd.includes(sshPassword));
  assert.ok(capturedCmd.includes("--non-interactive"));
  assert.ok(capturedCmd.includes("--domain=bot.example.test"));

  // Secrets arrive strictly on stdin after the random script marker
  assert.ok(
    capturedStdin.includes(`CHISA_SECRET_ADMIN_PASSWORD=${adminPassword}\n`),
  );
  assert.ok(
    capturedStdin.includes(`CHISA_SECRET_MODEL_API_KEY=${modelApiKey}\n`),
  );

  // All streamed events are redacted
  const serializedEvents = JSON.stringify(events);
  assert.ok(!serializedEvents.includes(adminPassword));
  assert.ok(!serializedEvents.includes(modelApiKey));
  assert.ok(!serializedEvents.includes(sshPassword));
  assert.ok(
    events.some(
      (e) => e.type === "step" && e.step === "preflight" && e.status === "ok",
    ),
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "log" &&
        e.stream === "stdout" &&
        e.line.includes("[REDACTED]"),
    ),
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "log" &&
        e.stream === "stderr" &&
        e.line.includes("[REDACTED]"),
    ),
  );
});

test("preflightVps redacts SSH password/passphrase from error messages", async () => {
  const hostKey = makeWireKey("ssh-ed25519", "preflight-redact-key");
  const fp = formatHostKeySha256(hostKey);
  const sshSecret = "SuperSecretSshPw#9876";
  const client = createFakeDeployClient({
    hostKeyBuf: hostKey,
    onExec: (_cmd, stream) => {
      queueMicrotask(() => {
        stream.stderr.emit("data", `fatal error leaking ${sshSecret}`);
        stream.emit("close", 1);
      });
    },
  });

  const res = await preflightVps(
    {
      host: "198.51.100.9",
      username: "root",
      authMethod: "password",
      password: sshSecret,
      expectedHostKeySha256: fp,
    },
    { createClient: () => client },
  );
  assert.equal(res.ok, false);
  assert.ok(!res.error.includes(sshSecret));
  assert.ok(res.error.includes("[REDACTED]"));
});

test("deployVps cancel() sends TERM and resolves promptly even if remote peer hangs", async () => {
  const hostKey = makeWireKey("ssh-ed25519", "vps-cancel-key");
  const fp = formatHostKeySha256(hostKey);
  let activeStream = null;
  let resolveExecStarted;
  const execStarted = new Promise((resolve) => {
    resolveExecStarted = resolve;
  });

  const fakeClient = createFakeDeployClient({
    hostKeyBuf: hostKey,
    onExec: (_cmd, stream) => {
      activeStream = stream;
      resolveExecStarted();
      // Intentionally never emit "close" to simulate hung remote server
    },
  });

  const handle = deployVps(
    {
      host: "198.51.100.3",
      username: "root",
      authMethod: "password",
      password: "pw-cancel-test",
      expectedHostKeySha256: fp,
    },
    { mode: "ssh-tunnel" },
    () => {},
    {
      createClient: () => fakeClient,
      bootstrapScriptPath: path.resolve(
        __dirname,
        "../../deploy/vps-bootstrap.sh",
      ),
    },
  );

  await execStarted;
  handle.cancel();
  const res = await handle.promise;
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.deepEqual(activeStream.signals, ["TERM"]);
  assert.equal(activeStream.closed, true);
  assert.equal(fakeClient.ended, true);
});

test("generated remote exec commands run cleanly under real /bin/sh on Linux", async () => {
  if (process.platform !== "linux") return;
  const { execFileSync } = require("node:child_process");
  const os = require("node:os");
  const fs = require("node:fs");

  const hostKey = makeWireKey("ssh-ed25519", "real-sh-exec-key");
  const fp = formatHostKeySha256(hostKey);

  // 1) Verify preflight probe command executes cleanly under real /bin/sh
  const preflightClient = createFakeDeployClient({
    hostKeyBuf: hostKey,
    onExec: (cmd, stream) => {
      queueMicrotask(() => {
        const out = execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
        stream.emit("data", out);
        stream.emit("close", 0);
      });
    },
  });
  const preflightRes = await preflightVps(
    {
      host: "127.0.0.1",
      username: "root",
      authMethod: "password",
      password: "pw-real-sh",
      expectedHostKeySha256: fp,
      deploymentDir: os.tmpdir(),
    },
    { createClient: () => preflightClient },
  );
  assert.equal(preflightRes.ok, true);
  assert.ok(preflightRes.os.length > 0);
  assert.ok(preflightRes.arch.length > 0);
  assert.ok(preflightRes.memMb > 0);

  // 2) Verify deployVps stdin-streamed script+marker+secrets wrapper executes cleanly under real /bin/sh
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisa-deployer-sh-"));
  const tinyScript = path.join(tmpDir, "mini-bootstrap.sh");
  fs.writeFileSync(
    tinyScript,
    [
      "#!/bin/sh",
      "set -eu",
      'echo "::CHISA_STEP::preflight::start::running"',
      "body=$(cat)",
      'case "$body" in *CHISA_SECRET_MODEL_API_KEY=sk-real-sh-test*) echo "::CHISA_STEP::preflight::ok::stdin-ok" ;; *) exit 2 ;; esac',
      'echo \'::CHISA_RESULT::{"ok":true,"accessMode":"ssh-tunnel","endpoint":"http://127.0.0.1:3001","version":"1.0.0","commit":"cafe"}\'',
    ].join("\n"),
    "utf8",
  );

  try {
    const deployClient = createFakeDeployClient({
      hostKeyBuf: hostKey,
      onExec: (cmd, stream) => {
        queueMicrotask(() => {
          const stdinText = stream.stdinChunks.join("");
          const out = execFileSync("/bin/sh", ["-c", cmd], {
            input: stdinText,
            encoding: "utf8",
          });
          stream.emit("data", out);
          stream.emit("close", 0);
        });
      },
    });
    const events = [];
    const { promise } = deployVps(
      {
        host: "127.0.0.1",
        username: "root",
        authMethod: "password",
        password: "pw-real-sh",
        expectedHostKeySha256: fp,
      },
      {
        mode: "ssh-tunnel",
        modelApiKey: "sk-real-sh-test",
      },
      (ev) => events.push(ev),
      {
        createClient: () => deployClient,
        bootstrapScriptPath: tinyScript,
      },
    );
    const res = await promise;
    assert.equal(res.ok, true);
    assert.equal(res.version, "1.0.0");
    assert.equal(res.commit, "cafe");
    assert.ok(
      events.some(
        (e) =>
          e.type === "step" &&
          e.step === "preflight" &&
          e.status === "ok" &&
          e.message === "stdin-ok",
      ),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live loopback ssh2.Server + ssh2.Client deploys full real deploy/vps-bootstrap.sh", async () => {
  if (process.platform !== "linux") return;
  let ssh2;
  try {
    ssh2 = require("ssh2");
  } catch {
    return;
  }
  const crypto = require("node:crypto");
  const { spawn } = require("node:child_process");
  const fs = require("node:fs");
  const os = require("node:os");

  const repoRoot = path.resolve(__dirname, "../..");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisa-live-ssh2-"));
  const mockBin = path.join(tmpDir, "bin");
  const installDir = path.join(tmpDir, "install");
  fs.mkdirSync(mockBin, { recursive: true });
  fs.mkdirSync(path.join(installDir, "deploy"), { recursive: true });

  // Copy real repo templates into isolated installDir + mock docker/curl/sudo
  fs.copyFileSync(
    path.join(repoRoot, "deploy/friend.env.example"),
    path.join(installDir, "deploy/friend.env.example"),
  );
  fs.copyFileSync(
    path.join(repoRoot, "deploy/compose.yaml"),
    path.join(installDir, "deploy/compose.yaml"),
  );
  fs.writeFileSync(
    path.join(installDir, "package.json"),
    '{\n  "version": "0.2.5"\n}\n',
  );
  const startSh = path.join(installDir, "deploy/start.sh");
  fs.writeFileSync(
    startSh,
    '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\ntest -f .env\necho mock-start-ok\n',
  );
  fs.chmodSync(startSh, 0o755);

  const mockDocker = path.join(mockBin, "docker");
  fs.writeFileSync(
    mockDocker,
    '#!/bin/sh\ncase "$1" in --version) echo "Docker 27.0" ;; compose) echo "Compose v2" ;; *) ;; esac\nexit 0\n',
  );
  fs.chmodSync(mockDocker, 0o755);

  const mockCurl = path.join(mockBin, "curl");
  fs.writeFileSync(
    mockCurl,
    '#!/bin/sh\ncase "$*" in */health*) echo \'{"status":"ok"}\' ;; */api/version*) echo \'{"version":"0.2.5","commit":"live1234"}\' ;; *) exit 1 ;; esac\n',
  );
  fs.chmodSync(mockCurl, 0o755);

  const mockSudo = path.join(mockBin, "sudo");
  fs.writeFileSync(mockSudo, "#!/bin/sh\nexit 1\n");
  fs.chmodSync(mockSudo, 0o755);

  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });

  const receivedExecCommands = [];
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (
        ctx.method === "password" &&
        ctx.username === "root" &&
        ctx.password === "live-ssh-pw-99"
      ) {
        ctx.accept();
      } else {
        ctx.reject();
      }
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _rejectExec, info) => {
          receivedExecCommands.push(info.command);
          const stream = acceptExec();
          const child = spawn("/bin/sh", ["-c", info.command], {
            cwd: tmpDir,
            env: {
              ...process.env,
              PATH: `${mockBin}:${process.env.PATH || "/usr/bin:/bin"}`,
            },
          });
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on("close", (code) => {
            stream.exit(code ?? 0);
            stream.end();
          });
        });
      });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sshPort = server.address().port;

  try {
    // 1) Preflight TOFU discovers real server hostKeySha256
    const probe1 = await preflightVps(
      {
        host: "127.0.0.1",
        port: sshPort,
        username: "root",
        authMethod: "password",
        password: "live-ssh-pw-99",
        trustNewHostKey: false,
        deploymentDir: installDir,
      },
      { createClient: () => new ssh2.Client() },
    );
    assert.equal(probe1.ok, false);
    assert.equal(probe1.needsTrust, true);
    assert.match(probe1.hostKeySha256, /^SHA256:[A-Za-z0-9+/]+$/);

    // 2) Deploy FULL 33KB real deploy/vps-bootstrap.sh over real ssh2 protocol
    const liveApiKey = "sk-live-ssh2-secret-value-7777";
    const events = [];
    const { promise } = deployVps(
      {
        host: "127.0.0.1",
        port: sshPort,
        username: "root",
        authMethod: "password",
        password: "live-ssh-pw-99",
        expectedHostKeySha256: probe1.hostKeySha256,
      },
      {
        mode: "ssh-tunnel",
        dir: installDir,
        provider: "openai",
        model: "gpt-4o-mini",
        modelApiKey: liveApiKey,
      },
      (ev) => events.push(ev),
      {
        createClient: () => new ssh2.Client(),
        bootstrapScriptPath: path.join(repoRoot, "deploy/vps-bootstrap.sh"),
      },
    );

    const deployRes = await promise;
    assert.equal(deployRes.ok, true, deployRes.error || "deploy failed");
    assert.equal(deployRes.accessMode, "ssh-tunnel");
    assert.equal(deployRes.endpoint, "http://127.0.0.1:3001");
    assert.equal(deployRes.version, "0.2.5");
    assert.equal(deployRes.commit, "live1234");
    assert.equal(receivedExecCommands.length, 1);
    assert.ok(receivedExecCommands[0].length < 2048);
    assert.ok(!receivedExecCommands[0].includes(liveApiKey));

    // Verify all 7 stages completed and secret was written to deploy/.env without leaking in events
    for (const stage of [
      "preflight",
      "docker",
      "repo",
      "env",
      "app",
      "gateway",
      "health",
    ]) {
      assert.ok(
        events.some(
          (e) => e.type === "step" && e.step === stage && e.status === "ok",
        ),
        `missing ok step for ${stage}`,
      );
    }
    assert.ok(!JSON.stringify(events).includes(liveApiKey));
    const envContent = fs.readFileSync(
      path.join(installDir, "deploy/.env"),
      "utf8",
    );
    assert.ok(envContent.includes(`OPENAI_API_KEY=${liveApiKey}`));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
