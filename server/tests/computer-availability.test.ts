import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";

const environment = {
  NODE_ENV: "test",
  DATABASE_URL: "pglite://memory",
  CHISABOT_SINGLE_USER: "true",
  KEY_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"),
  AGENT_COMPUTER_URL: "http://127.0.0.1:4100",
};

describe("optional browser deployment", () => {
  test("disabling the embedded service drops the image default and preserves other providers", () => {
    const disabled = { ...environment, EMBEDDED_COMPUTER: "off" };
    expect(loadConfig(environment).computer?.provider).toBe("shared");
    expect(loadConfig(disabled).computer).toBeUndefined();
    expect(
      loadConfig({ ...disabled, AGENT_COMPUTER_URL: "http://localhost:4100/" })
        .computer,
    ).toBeUndefined();
    expect(
      loadConfig({ ...disabled, AGENT_COMPUTER_URL: "https://node.example" })
        .computer,
    ).toMatchObject({ provider: "shared", baseUrl: "https://node.example" });
    expect(
      loadConfig({ ...disabled, COMPUTER_SANDBOX_NAMESPACE: "test-sandbox" })
        .computer?.provider,
    ).toBe("sandbox");
  });

  test("capabilities reflect a remote node being activated and deactivated without restart", async () => {
    const config = loadConfig({ ...environment, EMBEDDED_COMPUTER: "off" });
    let active = false;
    // The final options argument follows all optional positional services.
    const args: Parameters<typeof createApp> = [config];
    args[createApp.length] = { hasConfiguredComputer: () => active };
    const app = createApp(...args);
    for (const enabled of [false, true, false]) {
      active = enabled;
      const response = await app.request("/api/capabilities");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ computerAvailable: enabled });
    }
  });
});
