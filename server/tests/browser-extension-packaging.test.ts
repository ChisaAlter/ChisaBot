import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

describe("browser extension release packaging", () => {
  test("the production image builds and ships the MV3 extension zip", () => {
    const dockerfile = readFileSync(
      resolve(import.meta.dir, "../../Dockerfile"),
      "utf8",
    );
    const copySource = dockerfile.indexOf(
      "COPY browser-extension browser-extension",
    );
    const build = dockerfile.indexOf("bun browser-extension/scripts/build.mjs");
    const runtimeCopy = dockerfile.indexOf(
      "--from=app-build /src/browser-extension/dist browser-extension/dist",
    );

    expect(copySource).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThanOrEqual(0);
    expect(runtimeCopy).toBeGreaterThanOrEqual(0);
    expect(copySource).toBeLessThan(build);
    expect(build).toBeLessThan(runtimeCopy);
  });
});
