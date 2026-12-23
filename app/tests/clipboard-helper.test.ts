import { afterEach, describe, expect, test } from "bun:test";
import {
  canReadClipboard,
  canWriteClipboard,
  readClipboard,
  writeClipboard,
} from "@/lib/clipboard";

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

function installClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

afterEach(() => {
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

describe("clipboard helper", () => {
  test("writes and reads through navigator.clipboard", async () => {
    let written = "";
    installClipboard({
      readText: async () => "from clipboard",
      writeText: async (text: string) => {
        written = text;
      },
    });

    expect(canWriteClipboard()).toBe(true);
    expect(canReadClipboard()).toBe(true);
    await writeClipboard("hello");
    expect(written).toBe("hello");
    expect(await readClipboard()).toBe("from clipboard");
  });

  test("rejects with a readable error when clipboard is unavailable", async () => {
    installClipboard(undefined);

    expect(canWriteClipboard()).toBe(false);
    expect(canReadClipboard()).toBe(false);
    await expect(writeClipboard("hello")).rejects.toThrow(
      "浏览器不允许访问剪贴板",
    );
    await expect(readClipboard()).rejects.toThrow("浏览器不允许读取剪贴板");
  });
});
