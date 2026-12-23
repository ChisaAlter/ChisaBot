#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifests = [
  "package.json",
  "app/package.json",
  "server/package.json",
  "agent-computer/package.json",
  "pc/package.json",
  "runtime/dsh/package.json",
  "browser-extension/package.json",
];

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function licenseOf(name) {
  for (const base of [root, join(root, "node_modules"), join(root, "app/node_modules"), join(root, "server/node_modules")]) {
    const pkg = readJson(join(base, name, "package.json"));
    if (pkg) {
      if (typeof pkg.license === "string") return pkg.license;
      if (pkg.license && typeof pkg.license.type === "string") return pkg.license.type;
      if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(" OR ");
    }
  }
  return "UNKNOWN";
}

const components = new Map();
for (const manifest of manifests) {
  const pkg = readJson(join(root, manifest));
  if (!pkg) continue;
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [name, version] of Object.entries(pkg[section] ?? {})) {
      if (components.has(name)) continue;
      components.set(name, {
        name,
        version: String(version),
        license: licenseOf(name),
        manifest,
        scope: section === "devDependencies" ? "optional" : "required",
      });
    }
  }
}

const sorted = [...components.values()].sort((a, b) => a.name.localeCompare(b.name));
const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: { type: "application", name: "chisabot", version: readJson(join(root, "package.json"))?.version ?? "0.0.0" },
  },
  components: sorted.map((c) => ({
    type: "library",
    name: c.name,
    version: c.version,
    licenses: [{ license: { name: c.license } }],
    properties: [
      { name: "chisabot:manifest", value: c.manifest },
      { name: "chisabot:scope", value: c.scope },
    ],
  })),
};

const outDir = join(root, "docs/licenses");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "sbom.json"), `${JSON.stringify(sbom, null, 2)}\n`);

const byLicense = new Map();
for (const c of sorted) {
  const list = byLicense.get(c.license) ?? [];
  list.push(c);
  byLicense.set(c.license, list);
}
const lines = [
  "# 第三方依赖许可摘要",
  "",
  `生成时间：${sbom.metadata.timestamp}`,
  "",
  "本文件由 `bun run license:report` 生成，列出各 manifest 声明的直接依赖与解析到的许可证。完整许可证文本与源码署名见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 与 [platform-licensing.md](../platform-licensing.md)。",
  "",
  "| 许可证 | 数量 | 组件 |",
  "| --- | --- | --- |",
];
for (const [license, list] of [...byLicense.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  lines.push(`| ${license} | ${list.length} | ${list.map((c) => `\`${c.name}\``).join(", ")} |`);
}
writeFileSync(join(outDir, "summary.md"), `${lines.join("\n")}\n`);
console.log(`Wrote docs/licenses/sbom.json (${sorted.length} components) and docs/licenses/summary.md`);
