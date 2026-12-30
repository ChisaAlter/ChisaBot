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
const originalExecCommand = document.execCommand;
const hadBridge = "chisabotClipboard" in window;
const originalBridge = window.chisabotClipboard;

function installClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

function installBridge(value: unknown): void {
  Object.defineProperty(window, "chisabotClipboard", {
    configurable: true,
    writable: true,
    value,
  });
}

afterEach(() => {
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  document.execCommand = originalExecCommand;
  if (hadBridge) {
    Object.defineProperty(window, "chisabotClipboard", {
      configurable: true,
      writable: true,
      value: originalBridge,
    });
  } else {
    Reflect.deleteProperty(window, "chisabotClipboard");
  }
});

describe("clipboard helper (unit branch tests; acceptance uses real OS clipboard)", () => {
  test("prefers desktop bridge for write and read without touching navigator.clipboard", async () => {
    const written: string[] = [];
    let webCalls = 0;
    installBridge({
      writeText: async (text: string) => {
        written.push(text);
      },
      readText: async () => "bridge clip",
    });
    installClipboard({
      writeText: async () => {
        webCalls += 1;
      },
      readText: async () => {
        webCalls += 1;
        return "web clip";
      },
    });

    expect(canWriteClipboard()).toBe(true);
    expect(canReadClipboard()).toBe(true);
    await writeClipboard("hello\n桥");
    expect(written).toEqual(["hello\n桥"]);
    expect(await readClipboard()).toBe("bridge clip");
    expect(webCalls).toBe(0);
  });

  test("falls back to Web Clipboard API when bridge write rejects or is absent", async () => {
    const written: string[] = [];
    installBridge({
      writeText: async () => {
        throw new Error("bridge unavailable");
      },
      readText: async () => {
        throw new Error("bridge read failed");
      },
    });
    installClipboard({
      writeText: async (text: string) => {
        written.push(text);
      },
      readText: async () => "web fallback clip",
    });

    await writeClipboard("web fallback");
    expect(written).toEqual(["web fallback"]);
    expect(await readClipboard()).toBe("web fallback clip");

    installBridge(undefined);
    await writeClipboard("web only");
    expect(written).toEqual(["web fallback", "web only"]);
  });

  test("falls back to execCommand and restores focus when bridge and Web API fail", async () => {
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    const execCalls: string[] = [];
    document.execCommand = ((cmd: string) => {
      execCalls.push(cmd);
      const area = document.activeElement as HTMLTextAreaElement | null;
      return cmd === "copy" && area?.value === "dom fallback text";
    }) as typeof document.execCommand;

    installBridge(undefined);
    installClipboard({
      writeText: async () => {
        throw new Error("NotAllowedError: Document is not focused.");
      },
    });

    await writeClipboard("dom fallback text");
    expect(execCalls).toEqual(["copy"]);
    expect(document.querySelectorAll("textarea").length).toBe(0);
    expect(document.activeElement).toBe(button);
    button.remove();
  });

  test("works with desktop bridge alone when navigator.clipboard and execCommand are missing", async () => {
    const written: string[] = [];
    installBridge({
      writeText: async (text: string) => {
        written.push(text);
      },
      readText: async () => "native read",
    });
    installClipboard(undefined);
    document.execCommand = undefined as unknown as typeof document.execCommand;

    expect(canWriteClipboard()).toBe(true);
    expect(canReadClipboard()).toBe(true);
    await writeClipboard("bridge only");
    expect(written).toEqual(["bridge only"]);
    expect(await readClipboard()).toBe("native read");
  });

  test("rejects with real errors and never fakes success when all write/read paths fail", async () => {
    installBridge(undefined);
    installClipboard(undefined);
    document.execCommand = (() => false) as typeof document.execCommand;

    await expect(writeClipboard("hello")).rejects.toThrow(
      "浏览器不允许访问剪贴板",
    );
    document.execCommand = undefined as unknown as typeof document.execCommand;
    expect(canWriteClipboard()).toBe(false);
    expect(canReadClipboard()).toBe(false);
    await expect(writeClipboard("hello")).rejects.toThrow(
      "浏览器不允许访问剪贴板",
    );
    await expect(readClipboard()).rejects.toThrow("浏览器不允许读取剪贴板");

    installBridge({
      writeText: async () => {
        throw new Error("IPC write denied");
      },
      readText: async () => {
        throw new Error("IPC read denied");
      },
    });
    installClipboard({
      writeText: async () => {
        throw new Error("Web write denied");
      },
      readText: async () => {
        throw new Error("Web read denied");
      },
    });
    await expect(writeClipboard("hello")).rejects.toThrow("Web write denied");
    await expect(readClipboard()).rejects.toThrow("Web read denied");
  });
});
