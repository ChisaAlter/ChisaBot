import { describe, expect, test } from "bun:test";
import { CHAT_FILES_MARKER } from "../../shared/chat-files";
import {
  fileToolDrawsCard,
  imageToolDrawsCard,
  localAgentDrawsCard,
  taskIdOf,
  workerDrawsCard,
  workerIdOf,
} from "../src/lib/conversations/card-checks";
import {
  getCardCheck,
  registeredCardChecks,
} from "../src/lib/conversations/tool-renderers";

describe("UI-free card-checks synchronous registration", () => {
  test("tool-renderers registers worker, local-agent, image, and file card checks synchronously without loading tool UI modules", () => {
    expect(getCardCheck(registeredCardChecks, "delegate_task")).toBe(
      workerDrawsCard,
    );
    expect(getCardCheck(registeredCardChecks, "device_agent_run")).toBe(
      localAgentDrawsCard,
    );
    expect(getCardCheck(registeredCardChecks, "subagent_run")).toBe(
      localAgentDrawsCard,
    );
    expect(getCardCheck(registeredCardChecks, "agent_codex")).toBe(
      localAgentDrawsCard,
    );
    for (const name of [
      "image_generate",
      "image_edit",
      "image_generate_multi",
    ]) {
      expect(getCardCheck(registeredCardChecks, name)).toBe(imageToolDrawsCard);
    }
    for (const name of ["file_share", "speech_synthesize", "video_generate"]) {
      expect(getCardCheck(registeredCardChecks, name)).toBe(fileToolDrawsCard);
    }
  });

  test("workerIdOf and taskIdOf parse plain, double-encoded, and refused tool results", () => {
    const uuid = "12345678-1234-4123-8123-123456789abc";
    expect(workerIdOf(undefined)).toBeUndefined();
    expect(workerIdOf(JSON.stringify({ workerId: uuid }))).toBe(uuid);
    expect(workerIdOf(JSON.stringify(JSON.stringify({ workerId: uuid })))).toBe(
      uuid,
    );
    expect(workerIdOf("refused: disabled")).toBeNull();
    expect(workerDrawsCard({ args: "{}", result: "refused" })).toBe(false);
    expect(
      workerDrawsCard({ args: "{}", result: JSON.stringify({ workerId: uuid }) }),
    ).toBe(true);

    expect(taskIdOf(undefined)).toBeUndefined();
    expect(taskIdOf(JSON.stringify({ taskId: uuid }))).toBe(uuid);
    expect(taskIdOf("refused: offline")).toBeNull();
    expect(localAgentDrawsCard({ args: "{}", result: "refused" })).toBe(false);
    expect(
      localAgentDrawsCard({
        args: "{}",
        result: JSON.stringify({ taskId: uuid }),
      }),
    ).toBe(true);
  });

  test("imageToolDrawsCard and fileToolDrawsCard detect valid files and reject error results", () => {
    const imgResult = `已生成图片\n${CHAT_FILES_MARKER}${JSON.stringify([
      {
        id: "f1",
        name: "cat.png",
        mimeType: "image/png",
        url: "/api/chat-files/f1",
        size: 1024,
        kind: "generated",
        workspacePath: null,
        createdAt: "2026-12-13T00:00:00Z",
      },
    ])}`;
    const pdfResult = `已分享文件\n${CHAT_FILES_MARKER}${JSON.stringify([
      {
        id: "f2",
        name: "report.pdf",
        mimeType: "application/pdf",
        url: "/api/chat-files/f2",
        size: 2048,
        kind: "shared",
        workspacePath: null,
        createdAt: "2026-12-13T00:00:00Z",
      },
    ])}`;
    expect(imageToolDrawsCard({ args: "{}", result: imgResult })).toBe(true);
    expect(imageToolDrawsCard({ args: "{}", result: pdfResult })).toBe(false);
    expect(imageToolDrawsCard({ args: "{}", result: "error" })).toBe(false);
    expect(fileToolDrawsCard({ args: "{}", result: pdfResult })).toBe(true);
    expect(fileToolDrawsCard({ args: "{}", result: "error" })).toBe(false);
  });
});
