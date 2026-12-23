import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  backupStatus,
  beginBackup,
  completeBackup,
  failBackup,
  pruneBackups,
} from "../../deploy/updater/backup-state.mjs";

async function batch(root, name, kind, createdAt) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await beginBackup(path, kind);
  if (createdAt) {
    const manifestPath = join(path, "backup-manifest.json");
    const { readFile } = await import("node:fs/promises");
    const data = JSON.parse(await readFile(manifestPath, "utf8"));
    data.createdAt = createdAt;
    await writeFile(manifestPath, `${JSON.stringify(data, null, 2)}\n`);
  }
  return path;
}

test("complete validates required artifacts and sizes", async () => {
  const root = await mkdtemp(join(tmpdir(), "cb-backup-state-"));
  try {
    const path = await batch(root, "full-1", "full");
    await writeFile(join(path, "chisabot.dump"), "dump");
    await assert.rejects(
      completeBackup(path, {}, ["chisabot.dump", "workspace-volume.tgz"]),
      /Missing required backup artifact/,
    );
    await writeFile(join(path, "workspace-volume.tgz"), "tar");
    const result = await completeBackup(path, {}, [
      "chisabot.dump",
      "workspace-volume.tgz",
    ]);
    assert.equal(result.state, "complete");
    assert.equal(result.artifacts.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prune removes expired pending batches but keeps fresh ones", async () => {
  const root = await mkdtemp(join(tmpdir(), "cb-backup-state-"));
  try {
    const now = Date.parse("2026-12-24T00:00:00Z");
    const old = await batch(
      root,
      "pending-old",
      "full",
      "2026-12-20T00:00:00Z",
    );
    const fresh = await batch(
      root,
      "pending-fresh",
      "full",
      "2026-12-23T23:30:00Z",
    );
    const result = await pruneBackups(root, "full", 7, 4, 24, now);
    assert.equal(result.pendingRemoved, 1);
    await assert.rejects(import("node:fs/promises").then((fs) => fs.stat(old)));
    await import("node:fs/promises").then((fs) => fs.stat(fresh));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status reports pending and failed counts", async () => {
  const root = await mkdtemp(join(tmpdir(), "cb-backup-state-"));
  try {
    const complete = await batch(root, "full-ok", "full");
    await writeFile(join(complete, "chisabot.dump"), "dump");
    await completeBackup(complete);
    const pending = await batch(root, "full-pending", "full");
    await writeFile(join(pending, "chisabot.dump"), "partial");
    const failed = await batch(root, "full-failed", "full");
    await failBackup(failed, "disk-full");
    const status = await backupStatus(root, 30, false, Date.now());
    assert.equal(status.local, "ready");
    assert.equal(status.pending, 1);
    assert.equal(status.failed, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
