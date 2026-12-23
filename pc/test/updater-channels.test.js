"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function findPython() {
  const candidates = [
    ["python3", []],
    ["python", []],
    ["uv", ["run", "--no-project", "python"]],
  ];
  for (const [cmd, prefix] of candidates) {
    const res = spawnSync(cmd, [...prefix, "--version"], { encoding: "utf8" });
    if (res.status === 0 && /Python 3/.test(`${res.stdout}${res.stderr}`)) {
      return { cmd, prefix };
    }
  }
  return null;
}

const PY_SCRIPT = String.raw`
import base64, json, os, pathlib, runpy, shutil, subprocess, sys, tempfile
root = pathlib.Path(tempfile.mkdtemp(prefix="cb-upd-test-"))
try:
    mirror = root / "mirror.git"
    subprocess.run(["git", "init", "--bare", "-q", str(mirror)], check=True)
    work = root / "work"
    subprocess.run(["git", "init", "-q", str(work)], check=True)
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
    def commit(msg):
        (work / "f.txt").write_text(msg)
        subprocess.run(["git", "-C", str(work), "add", "f.txt"], check=True, env=env)
        subprocess.run(["git", "-C", str(work), "commit", "-q", "-m", msg], check=True, env=env)
        return subprocess.check_output(["git", "-C", str(work), "rev-parse", "HEAD"], env=env).decode().strip()
    c1 = commit("v0.1.0")
    subprocess.run(["git", "-C", str(work), "tag", "v0.1.0"], check=True, env=env)
    c2 = commit("v0.1.1")
    subprocess.run(["git", "-C", str(work), "tag", "v0.1.1"], check=True, env=env)
    c3 = commit("v0.1.2-beta.1")
    subprocess.run(["git", "-C", str(work), "tag", "v0.1.2-beta.1"], check=True, env=env)
    c4 = commit("main tip")
    subprocess.run(["git", "-C", str(work), "push", "-q", str(mirror), "HEAD:refs/heads/main", "--tags"], check=True, env=env)
    (root / "releases").mkdir()
    for d in ("spool/requests", "spool/state", "jobs"):
        (root / d).mkdir(parents=True)
    os.environ["CHISABOT_UPDATER_HOME"] = str(root)
    (root / "config.env").write_text("GITHUB_FETCH=off\n")
    mod = runpy.run_path("deploy/updater/chisabot-updater.py")
    Updater = mod["Updater"]
    def set_channel(channel, extra=""):
        (root / "config.env").write_text("GITHUB_FETCH=off\nCHISABOT_UPDATE_CHANNEL=%s\n%s" % (channel, extra))
    set_channel("stable")
    info = Updater().resolve_target()
    assert info["tag"] == "v0.1.1" and info["commit"] == c2, info
    set_channel("beta")
    info = Updater().resolve_target()
    assert info["tag"] == "v0.1.2-beta.1" and info["commit"] == c3, info
    set_channel("edge")
    info = Updater().resolve_target()
    assert info["tag"] is None and info["commit"] == c4, info
    # signed manifest verification (requires openssl)
    if shutil.which("openssl"):
        keydir = root / "keys"
        keydir.mkdir()
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(keydir / "priv.pem")], check=True, capture_output=True)
        subprocess.run(["openssl", "pkey", "-in", str(keydir / "priv.pem"), "-pubout", "-out", str(keydir / "pub.pem")], check=True, capture_output=True)
        manifest = {"version": "0.1.1", "tag": "v0.1.1", "commit": c2, "channel": "stable", "imageDigest": "sha256:" + "a" * 64}
        payload = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        (root / "payload.json").write_bytes(payload)
        subprocess.run(["openssl", "pkeyutl", "-sign", "-inkey", str(keydir / "priv.pem"), "-rawin", "-in", str(root / "payload.json"), "-out", str(root / "sig.bin")], check=True)
        manifest["signature"] = base64.b64encode((root / "sig.bin").read_bytes()).decode()
        (root / "releases" / "v0.1.1.json").write_text(json.dumps(manifest))
        set_channel("stable", "RELEASE_PUBKEY_FILE=%s\n" % (keydir / "pub.pem"))
        info = Updater().resolve_target()
        assert info["releaseVerified"] is True and info["imageDigest"] == "sha256:" + "a" * 64, info
        bad = dict(manifest, commit=c1)
        (root / "releases" / "v0.1.1.json").write_text(json.dumps(bad))
        info = Updater().resolve_target()
        assert info["releaseError"], info
    print("updater channels ok")
finally:
    shutil.rmtree(root, ignore_errors=True)
`;

describe("PLAT-06 updater channels and release manifest verification", () => {
  const python = findPython();
  test(
    "stable/beta/edge resolve tags and verify signed release manifests",
    { skip: python ? false : "python3/uv not available" },
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-upd-script-"));
      try {
        const scriptPath = path.join(dir, "check.py");
        fs.writeFileSync(scriptPath, PY_SCRIPT, "utf8");
        const res = spawnSync(python.cmd, [...python.prefix, scriptPath], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 120000,
        });
        assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /updater channels ok/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
