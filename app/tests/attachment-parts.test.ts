import { describe, expect, test } from "bun:test";
import {
  toAttachmentPart,
  toMessageContent,
  uploadedAttachment,
} from "@/components/channels/attachment-parts";
import type { Attachment } from "@/lib/chat/attachment-state";

function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "client-placeholder-1",
    type: "document",
    source: {
      type: "url",
      value: "https://example.invalid/uploaded",
      mimeType: "application/pdf",
    },
    status: "ready",
    ...overrides,
  };
}

describe("uploadedAttachment", () => {
  test("extracts chat-file upload ref with and without filename", () => {
    expect(
      uploadedAttachment(
        makeAttachment({
          metadata: { chatFileId: "cf-123", filename: "report.pdf" },
        }),
      ),
    ).toEqual({
      kind: "chat-file",
      chatFileId: "cf-123",
      filename: "report.pdf",
    });

    expect(
      uploadedAttachment(
        makeAttachment({
          metadata: { chatFileId: "cf-456" },
        }),
      ),
    ).toEqual({
      kind: "chat-file",
      chatFileId: "cf-456",
    });
  });

  test("prefers chatFileId when both chatFileId and attachmentId are present", () => {
    expect(
      uploadedAttachment(
        makeAttachment({
          metadata: {
            chatFileId: "cf-1",
            attachmentId: "att-1",
            filename: "dual.pdf",
          },
        }),
      ),
    ).toEqual({
      kind: "chat-file",
      chatFileId: "cf-1",
      filename: "dual.pdf",
    });
  });

  test("extracts stored attachment ref with and without filename", () => {
    expect(
      uploadedAttachment(
        makeAttachment({
          type: "image",
          metadata: { attachmentId: "att-123", filename: "photo.png" },
        }),
      ),
    ).toEqual({
      kind: "attachment",
      attachmentId: "att-123",
      filename: "photo.png",
    });

    expect(
      uploadedAttachment(
        makeAttachment({
          type: "image",
          metadata: { attachmentId: "att-456", filename: 42 },
        }),
      ),
    ).toEqual({
      kind: "attachment",
      attachmentId: "att-456",
    });
  });

  test("throws exact Chinese error when upload IDs are missing or empty", () => {
    expect(() => uploadedAttachment(makeAttachment())).toThrow(
      "附件缺少其上传的 ID。",
    );
    expect(() =>
      uploadedAttachment(
        makeAttachment({ metadata: { chatFileId: "", attachmentId: "" } }),
      ),
    ).toThrow("附件缺少其上传的 ID。");
  });
});

describe("toAttachmentPart", () => {
  test("serializes chat-file attachments with chatFileUrl and metadata", () => {
    const part = toAttachmentPart(
      makeAttachment({
        type: "document",
        source: {
          type: "url",
          value: "/ignored",
          mimeType: "application/pdf",
        },
        metadata: {
          chatFileId: "cf-99",
          filename: "spec.pdf",
          width: 800,
          height: 600,
        },
      }),
    );

    expect(part).toEqual({
      type: "document",
      source: {
        type: "url",
        value: "/api/chat-files/cf-99",
        mimeType: "application/pdf",
      },
      metadata: {
        chatFileId: "cf-99",
        filename: "spec.pdf",
      },
    });
  });

  test("serializes stored attachments with attachmentUrl, sniffed modality, and valid image dimensions", () => {
    const part = toAttachmentPart(
      makeAttachment({
        type: "document",
        source: {
          type: "url",
          value: "/ignored",
          mimeType: "image/png",
        },
        metadata: {
          attachmentId: "att-77",
          filename: "screenshot.png",
          width: 1280,
          height: 720,
        },
      }),
    );

    expect(part).toEqual({
      type: "image",
      source: {
        type: "url",
        value: "/api/attachments/att-77",
        mimeType: "image/png",
      },
      metadata: {
        attachmentId: "att-77",
        filename: "screenshot.png",
        width: 1280,
        height: 720,
      },
    });
  });

  test("omits invalid or incomplete image dimensions and falls back to declared type for non-url sources", () => {
    const part = toAttachmentPart(
      makeAttachment({
        type: "image",
        source: {
          type: "data",
          value: "base64...",
          mimeType: "application/octet-stream",
        },
        metadata: {
          attachmentId: "att-88",
          width: 0,
          height: 720,
        },
      }),
    );

    expect(part).toEqual({
      type: "image",
      source: {
        type: "url",
        value: "/api/attachments/att-88",
      },
      metadata: {
        attachmentId: "att-88",
      },
    });
  });
});

describe("toMessageContent", () => {
  test("returns plain string when there are no attachments", () => {
    expect(toMessageContent("hello world", [])).toBe("hello world");
    expect(toMessageContent("", [])).toBe("");
  });

  test("prepends text part before attachment parts when trimmed text is non-empty", () => {
    const content = toMessageContent("check these", [
      makeAttachment({
        type: "image",
        source: { type: "url", value: "", mimeType: "image/jpeg" },
        metadata: {
          attachmentId: "att-1",
          filename: "pic.jpg",
          width: 640,
          height: 480,
        },
      }),
      makeAttachment({
        type: "document",
        source: { type: "url", value: "", mimeType: "application/pdf" },
        metadata: { chatFileId: "cf-2", filename: "doc.pdf" },
      }),
    ]);

    expect(content).toEqual([
      { type: "text", text: "check these" },
      {
        type: "image",
        source: {
          type: "url",
          value: "/api/attachments/att-1",
          mimeType: "image/jpeg",
        },
        metadata: {
          attachmentId: "att-1",
          filename: "pic.jpg",
          width: 640,
          height: 480,
        },
      },
      {
        type: "document",
        source: {
          type: "url",
          value: "/api/chat-files/cf-2",
          mimeType: "application/pdf",
        },
        metadata: {
          chatFileId: "cf-2",
          filename: "doc.pdf",
        },
      },
    ]);
  });

  test("omits text part when trimmed text is empty and attachments are present", () => {
    const content = toMessageContent("", [
      makeAttachment({
        type: "document",
        source: { type: "url", value: "", mimeType: "application/pdf" },
        metadata: { chatFileId: "cf-3" },
      }),
    ]);

    expect(content).toEqual([
      {
        type: "document",
        source: {
          type: "url",
          value: "/api/chat-files/cf-3",
          mimeType: "application/pdf",
        },
        metadata: {
          chatFileId: "cf-3",
        },
      },
    ]);
  });

  test("propagates missing upload ID error from attachment serialization", () => {
    expect(() =>
      toMessageContent("broken", [makeAttachment({ metadata: {} })]),
    ).toThrow("附件缺少其上传的 ID。");
  });
});
