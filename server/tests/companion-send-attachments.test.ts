import { describe, expect, test } from "bun:test";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_BYTES,
} from "../../shared/attachments";
import { BROWSER_EXTENSION_PLATFORM } from "../../shared/devices";
import { createDeviceHub } from "../src/devices/hub";
import {
  type CompanionRouteBridge,
  type CompanionSendAttachment,
  createDeviceRoutes,
} from "../src/devices/routes";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";

const EXTENSION_DEVICE: DeviceRecord = {
  id: "dev-ext-1",
  ownerUserId: "user-1",
  name: "Chrome Companion",
  platform: BROWSER_EXTENSION_PLATFORM,
  osVersion: null,
  hostname: null,
  arch: null,
  clientVersion: "0.1.219",
  capabilities: {
    shell: "off",
    files_read: "off",
    files_write: "off",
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
  tokenHash: "hash-ext-1",
};

function makeFakeDeviceStore(): DeviceStore {
  return {
    authenticate: async (token: string) =>
      token === "valid-token" ? EXTENSION_DEVICE : null,
    list: async () => [EXTENSION_DEVICE],
    get: async () => EXTENSION_DEVICE,
    create: async () => {
      throw new Error("not used");
    },
    update: async () => EXTENSION_DEVICE,
    revoke: async () => true,
    audit: async () => {},
    listAudits: async () => [],
    touchSeen: async () => {},
  } as unknown as DeviceStore;
}

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString("base64");

describe("POST /api/devices/agent/companion/send multimodal attachments", () => {
  function setupApp() {
    const receivedCalls: Array<{
      text: string;
      attachments?: CompanionSendAttachment[];
    }> = [];

    const bridge: CompanionRouteBridge = {
      bootstrap: async () => ({
        user: { id: "user-1", name: "Test", email: null },
        device: {
          id: EXTENSION_DEVICE.id,
          name: EXTENSION_DEVICE.name,
          platform: EXTENSION_DEVICE.platform,
          paused: false,
          revoked: false,
        },
        bots: [],
        defaultBotId: null,
      }),
      openThread: async () => ({
        ok: true,
        data: {
          channelId: "ch-1",
          threadId: "th-1",
          botId: "bot-1",
          botName: "ChisaBot",
          running: false,
          messages: [],
        },
      }),
      send: async (_device, input) => {
        receivedCalls.push({
          text: input.text,
          attachments: input.attachments,
        });
        return {
          ok: true,
          status: 202,
          body: {
            commandId: "cmd-1",
            threadId: "th-1",
            attachmentCount: input.attachments?.length ?? 0,
          },
        };
      },
      events: async () => ({
        ok: true,
        response: new Response("", { status: 200 }),
      }),
      stop: async () => ({ ok: true, stopped: true }),
    };

    const store = makeFakeDeviceStore();
    const app = createDeviceRoutes({
      store,
      hub: createDeviceHub({ store }),
      requireUser: async (_c, next) => next(),
      companionBridge: bridge,
    });

    return { app, receivedCalls };
  }

  test("accepts valid image and text attachments (including empty text) and sniffs MIME types", async () => {
    const { app, receivedCalls } = setupApp();

    const resp = await app.request("/agent/companion/send", {
      method: "POST",
      headers: {
        "X-Device-Token": "valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "",
        attachments: [
          {
            name: "chart.png",
            mimeType: "application/octet-stream",
            data: VALID_PNG_BASE64,
          },
          {
            name: "notes.txt",
            mimeType: "text/plain",
            data: Buffer.from("Hello companion bridge", "utf8").toString(
              "base64",
            ),
          },
        ],
      }),
    });

    expect(resp.status).toBe(202);
    expect(receivedCalls.length).toBe(1);
    const atts = receivedCalls[0]?.attachments ?? [];
    expect(atts.length).toBe(2);
    const first = atts[0];
    const second = atts[1];
    expect(first?.mimeType).toBe("image/png");
    expect(first?.kind).toBe("image");
    expect(second?.mimeType).toBe("text/plain");
    expect(second?.kind).toBe("text");
    if (!first || !second) {
      throw new Error("expected two parsed attachments");
    }

    // Verify AG-UI RunAgentInputSchema accepts the multimodal parts shape
    const parsed = RunAgentInputSchema.parse({
      threadId: "th-1",
      runId: "run-1",
      state: {},
      messages: [
        {
          id: "msg-1",
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "data",
                value: first.base64,
                mimeType: first.mimeType,
              },
              metadata: { filename: first.name },
            },
            {
              type: "text",
              text: `Attached file "${second.name}":\n\n${second.bytes.toString("utf8")}`,
            },
          ],
        },
      ],
      tools: [],
      context: [],
      forwardedProps: {},
    });
    expect(parsed.messages.length).toBe(1);
  });

  test("enforces MAX_ATTACHMENTS_PER_MESSAGE, rejects SVG (415), oversized text (413), and invalid base64 (400)", async () => {
    const { app } = setupApp();

    // Too many attachments
    const tooMany = Array.from(
      { length: MAX_ATTACHMENTS_PER_MESSAGE + 1 },
      (_, idx) => ({
        name: `img-${idx}.png`,
        mimeType: "image/png",
        data: VALID_PNG_BASE64,
      }),
    );
    const rTooMany = await app.request("/agent/companion/send", {
      method: "POST",
      headers: {
        "X-Device-Token": "valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "hi", attachments: tooMany }),
    });
    expect(rTooMany.status).toBe(400);

    // SVG rejected with 415
    const rSvg = await app.request("/agent/companion/send", {
      method: "POST",
      headers: {
        "X-Device-Token": "valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "check svg",
        attachments: [
          {
            name: "evil.svg",
            mimeType: "image/svg+xml",
            data: Buffer.from("<svg><script>alert(1)</script></svg>").toString(
              "base64",
            ),
          },
        ],
      }),
    });
    expect(rSvg.status).toBe(415);

    // Oversized text file rejected with 413
    const hugeText = Buffer.alloc(MAX_FILE_BYTES + 16, 0x61).toString("base64");
    const rHuge = await app.request("/agent/companion/send", {
      method: "POST",
      headers: {
        "X-Device-Token": "valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "check huge",
        attachments: [
          {
            name: "huge.txt",
            mimeType: "text/plain",
            data: hugeText,
          },
        ],
      }),
    });
    expect(rHuge.status).toBe(413);

    // Invalid base64 rejected with 400
    const rBad = await app.request("/agent/companion/send", {
      method: "POST",
      headers: {
        "X-Device-Token": "valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "bad",
        attachments: [
          {
            name: "broken.png",
            mimeType: "image/png",
            data: "!!!not-base64!!!",
          },
        ],
      }),
    });
    expect(rBad.status).toBe(400);
  });
});
