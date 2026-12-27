import { describe, expect, test } from "bun:test";
import { createDeviceHub } from "../src/devices/hub";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev-pc-1",
    ownerUserId: "user-1",
    name: "My PC",
    platform: "win32",
    osVersion: null,
    hostname: "pc",
    arch: "x64",
    clientVersion: "0.1.226",
    capabilities: {
      shell: "allow",
      files_read: "allow",
      files_write: "allow",
      screenshot: "allow",
      input: "off",
      open: "off",
      clipboard: "off",
    },
    allowedRoots: [],
    paused: false,
    revoked: false,
    fullAccessUntil: null,
    lastSeenAt: new Date().toISOString(),
    lastIp: "127.0.0.1",
    createdAt: new Date().toISOString(),
    botIds: [],
    lastUsedBy: null,
    tokenHash: "hash",
    ...overrides,
  } as DeviceRecord;
}

function makeStore(device: DeviceRecord): DeviceStore {
  return {
    get: async (id: string) => (id === device.id ? device : null),
    touch: async () => {},
    update: async () => device,
    audit: async () => "audit_1",
    finishAudit: async () => {},
    seedRoots: async () => true,
  } as unknown as DeviceStore;
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function harness() {
  const device = makeDevice();
  const store = makeStore(device);
  const hub = createDeviceHub({ store, environment: {} });
  const sent: Array<Record<string, unknown>> = [];
  const ws = {
    send: (data: string) => {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close: () => {},
  };
  const session = hub.attach(device, ws, "127.0.0.1");
  return { device, hub, session, sent };
}

function invokeScreenshot(
  hub: ReturnType<typeof createDeviceHub>,
  device: DeviceRecord,
  timeoutMs: number,
) {
  return hub.invoke({
    device,
    operation: "screenshot",
    args: {},
    bot: { id: "bot-1", name: "ChisaBot" },
    summary: "截屏",
    timeoutMs,
  });
}

describe("device local approval pause", () => {
  test("a call waiting on PC local approval is not killed by the execution timeout", async () => {
    const { device, hub, session, sent } = harness();
    try {
      await session.onMessage(
        JSON.stringify({
          type: "hello",
          platform: "win32",
          features: ["screenshot"],
        }),
      );
      const pending = invokeScreenshot(hub, device, 1_000);
      await wait(20);
      const call = sent.find((m) => m.type === "call");
      expect(call).toBeTruthy();
      const callId = String(call?.id);
      await session.onMessage(
        JSON.stringify({ type: "local_approval_pending", id: callId }),
      );
      // 等待超过 1 秒执行超时：本机确认期间不应超时。
      await wait(1_150);
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await wait(20);
      expect(settled).toBe(false);
      await session.onMessage(
        JSON.stringify({ type: "local_approval_done", id: callId }),
      );
      await session.onMessage(
        JSON.stringify({
          type: "result",
          id: callId,
          ok: true,
          result: { base64: "AAA" },
        }),
      );
      await expect(pending).resolves.toBeTruthy();
    } finally {
      session.onClose();
    }
  });

  test("without a local approval pause the call still times out as before", async () => {
    const { device, hub, session } = harness();
    try {
      await session.onMessage(
        JSON.stringify({
          type: "hello",
          platform: "win32",
          features: ["screenshot"],
        }),
      );
      await expect(invokeScreenshot(hub, device, 1_000)).rejects.toThrow(
        /没有返回结果/,
      );
    } finally {
      session.onClose();
    }
  });

  test("the resume after local approval gives the call its full timeout again", async () => {
    const { device, hub, session, sent } = harness();
    try {
      await session.onMessage(
        JSON.stringify({
          type: "hello",
          platform: "win32",
          features: ["screenshot"],
        }),
      );
      const pending = invokeScreenshot(hub, device, 1_000);
      await wait(20);
      const callId = String(sent.find((m) => m.type === "call")?.id);
      await session.onMessage(
        JSON.stringify({ type: "local_approval_pending", id: callId }),
      );
      await wait(1_150);
      await session.onMessage(
        JSON.stringify({ type: "local_approval_done", id: callId }),
      );
      // 恢复后仍有一段完整的执行超时（而不是立即到期）。
      await wait(300);
      await session.onMessage(
        JSON.stringify({
          type: "result",
          id: callId,
          ok: true,
          result: { base64: "BBB" },
        }),
      );
      await expect(pending).resolves.toBeTruthy();
    } finally {
      session.onClose();
    }
  });
});

describe("device invoke re-verifies Bot access at execution time", () => {
  test("refuses after approval when the Bot is no longer available to the device owner", async () => {
    const device = makeDevice({
      capabilities: {
        shell: "allow",
        files_read: "allow",
        files_write: "allow",
        screenshot: "ask",
        input: "off",
        open: "off",
        clipboard: "off",
      },
    });
    const store = makeStore(device);
    let approvedFirst = false;
    let checkedAfterApproval = false;
    const hub = createDeviceHub({
      store,
      environment: {},
      authorizeBot: async () => {
        // 审批挂起期间 Bot 被删除/改私有：审批通过后执行前的那次复验必须拒绝。
        checkedAfterApproval = approvedFirst;
        return false;
      },
    });
    const sent: Array<Record<string, unknown>> = [];
    const ws = {
      send: (data: string) => {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      },
      close: () => {},
    };
    const session = hub.attach(device, ws, "127.0.0.1");
    try {
      await session.onMessage(
        JSON.stringify({
          type: "hello",
          platform: "win32",
          features: ["screenshot"],
        }),
      );
      const pending = hub.invoke({
        device,
        operation: "screenshot",
        args: {},
        bot: { id: "bot-1", name: "ChisaBot" },
        summary: "截屏",
        timeoutMs: 2_000,
      });
      await wait(20);
      const approval = sent.find((m) => m.type === "approval_request");
      expect(approval).toBeTruthy();
      expect(hub.decide(String(approval?.id), true, "web")).toBe(true);
      approvedFirst = true;
      await expect(pending).rejects.toThrow(/不再对该设备主人可用/);
      expect(checkedAfterApproval).toBe(true);
      expect(sent.some((m) => m.type === "call")).toBe(false);
    } finally {
      session.onClose();
    }
  });

  test("dispatches normally when the Bot is still available", async () => {
    const device = makeDevice({
      capabilities: {
        shell: "allow",
        files_read: "allow",
        files_write: "allow",
        screenshot: "ask",
        input: "off",
        open: "off",
        clipboard: "off",
      },
    });
    const store = makeStore(device);
    const hub = createDeviceHub({
      store,
      environment: {},
      authorizeBot: async () => true,
    });
    const sent: Array<Record<string, unknown>> = [];
    const ws = {
      send: (data: string) => {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      },
      close: () => {},
    };
    const session = hub.attach(device, ws, "127.0.0.1");
    try {
      await session.onMessage(
        JSON.stringify({
          type: "hello",
          platform: "win32",
          features: ["screenshot"],
        }),
      );
      const pending = hub.invoke({
        device,
        operation: "screenshot",
        args: {},
        bot: { id: "bot-1", name: "ChisaBot" },
        summary: "截屏",
        timeoutMs: 2_000,
      });
      await wait(20);
      const approval = sent.find((m) => m.type === "approval_request");
      expect(hub.decide(String(approval?.id), true, "web")).toBe(true);
      await wait(20);
      const call = sent.find((m) => m.type === "call");
      expect(call).toBeTruthy();
      await session.onMessage(
        JSON.stringify({
          type: "result",
          id: String(call?.id),
          ok: true,
          result: { base64: "CCC" },
        }),
      );
      await expect(pending).resolves.toBeTruthy();
    } finally {
      session.onClose();
    }
  });
});
