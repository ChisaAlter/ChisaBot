import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireHostLease } from "../src/host-lease.mjs";

test("one Host per home, reusable immediately after release", {
  timeout: 5000,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh lease-"));
  const acquire = () => acquireHostLease(home, () => assert.fail("lease lost"));
  try {
    const release = await acquire();
    try {
      await assert.rejects(acquire(), /Another Host still owns/);
    } finally {
      await release();
    }
    const releaseNext = await acquire();
    await releaseNext();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
