import { describe, expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const EXT_ROOT = path.resolve(import.meta.dir, "..");

describe("browser extension store readiness", () => {
  test("manifest pins a valid RSA public key for a stable extension ID", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(EXT_ROOT, "manifest.json"), "utf8"),
    ) as { key?: string; manifest_version?: number; version?: string };
    expect(manifest.manifest_version).toBe(3);
    expect(typeof manifest.key).toBe("string");
    const der = Buffer.from(manifest.key ?? "", "base64");
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    expect(key.asymmetricKeyType).toBe("rsa");
    expect(key.asymmetricKeyDetails?.modulusLength).toBe(2048);
  });

  test("store privacy policy and permission justification cover every declared permission", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(EXT_ROOT, "manifest.json"), "utf8"),
    ) as { permissions?: string[] };
    const permissionsDoc = readFileSync(
      path.join(EXT_ROOT, "store", "permissions.md"),
      "utf8",
    );
    for (const permission of manifest.permissions ?? []) {
      expect(permissionsDoc).toContain(`\`${permission}\``);
    }
    expect(permissionsDoc).toContain("host_permissions");
    const privacy = readFileSync(
      path.join(EXT_ROOT, "store", "privacy-policy.md"),
      "utf8",
    );
    expect(privacy).toContain("隐私政策");
  });
});
