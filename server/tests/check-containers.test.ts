import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkShellScriptsSyntax,
  collectAgentComputerSharedImports,
  validateDockerfileText,
  validateRepositoryContainers,
} from "../../scripts/check-containers";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/check-containers.ts static container validation", () => {
  test("passes cleanly on the current repository (all 5 Dockerfiles, s6 scripts, and trust boundary)", () => {
    const violations = validateRepositoryContainers(REPO_ROOT);
    expect(violations).toEqual([]);
  });

  test("extracts agent-computer shared imports via TS AST including computer-control and egress-policy", () => {
    const imports = collectAgentComputerSharedImports(REPO_ROOT);
    expect(imports).toContain("shared/computer-control.ts");
    expect(imports).toContain("shared/egress-policy.ts");
    expect(imports).toContain("shared/file-download.ts");
    expect(imports).toContain("shared/net/ssrf.ts");
    expect(imports).toContain("shared/net/guarded-fetch.ts");
  });

  test("catches missing COPY paths, omitted patches, missing --linker hoisted, Playwright drift, and uncopied shared imports", () => {
    const badServerDockerfile = `
      FROM oven/bun:1.3.14 AS deps
      WORKDIR /app
      COPY package.json bun.lock ./
      COPY worker/package.json worker/package.json
      RUN bun install --frozen-lockfile
    `;
    const serverViolations = validateDockerfileText({
      relPath: "server/Dockerfile",
      text: badServerDockerfile,
      rootDir: REPO_ROOT,
      hasPatchedDependencies: true,
      expectedPlaywrightVersion: "1.64.1",
    });
    expect(
      serverViolations.some((v) => v.check === "dockerfile-copy-exists"),
    ).toBe(true);
    expect(
      serverViolations.some((v) => v.check === "dockerfile-workspace-patches"),
    ).toBe(true);
    expect(
      serverViolations.some((v) => v.check === "dockerfile-hoisted-linker"),
    ).toBe(true);

    const badAcDockerfile = `
      FROM ubuntu:24.04
      ARG PLAYWRIGHT_VERSION=1.62.1
      RUN bunx --bun "playwright@\${PLAYWRIGHT_VERSION}" install chromium
      COPY agent-computer/src ./src
      COPY shared/file-download.ts /shared/file-download.ts
    `;
    const acViolations = validateDockerfileText({
      relPath: "agent-computer/Dockerfile",
      text: badAcDockerfile,
      rootDir: REPO_ROOT,
      hasPatchedDependencies: true,
      expectedPlaywrightVersion: "1.64.1",
      agentComputerSharedImports: [
        "shared/computer-control.ts",
        "shared/egress-policy.ts",
        "shared/file-download.ts",
      ],
    });
    expect(
      acViolations.some((v) => v.check === "playwright-version-parity"),
    ).toBe(true);
    expect(
      acViolations.filter((v) => v.check === "agent-computer-shared-copy"),
    ).toHaveLength(2);
  });

  test("handles template and overlay Dockerfiles cleanly without false failures", () => {
    const templateDockerfile = `
      FROM @BASE_IMAGE@
      COPY --chown=apiuser:apiuser app/dist /app/app/dist
      COPY --chown=apiuser:apiuser build-info.json /app/build-info.json
      COPY --chown=apiuser:apiuser shared /app/shared
    `;
    const violations = validateDockerfileText({
      relPath: "deploy/updater/Dockerfile.update",
      text: templateDockerfile,
      rootDir: REPO_ROOT,
      hasPatchedDependencies: true,
      expectedPlaywrightVersion: "1.64.1",
    });
    expect(violations).toEqual([]);
  });

  test("fails sh -n validation when a shell script has invalid syntax", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "chisabot-sh-test-"));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, "broken.sh"), "#!/bin/sh\nif [ 1 = 1 ]; then\n  echo missing-fi\n");

    const violations = checkShellScriptsSyntax(dir, ["broken.sh"]);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.check).toBe("shell-syntax");
  });
});
