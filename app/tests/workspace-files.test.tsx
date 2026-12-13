import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

type WorkspaceFilesLib = typeof import("../src/lib/computers/workspace-files");
type WorkspaceFilesPanelMod =
  typeof import("../src/components/computer/workspace-files-panel");
type ComputerActivityMod =
  typeof import("../src/lib/conversations/computer-activity");

let lib: WorkspaceFilesLib;
let panelMod: WorkspaceFilesPanelMod;
let activityMod: ComputerActivityMod;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [lib, panelMod, activityMod] = await Promise.all([
    import("../src/lib/computers/workspace-files"),
    import("../src/components/computer/workspace-files-panel"),
    import("../src/lib/conversations/computer-activity"),
  ]);
}, 20_000);

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("workspace-files tree helpers", () => {
  test("builds deterministic folder-first tree and strips scope prefix", () => {
    const entries = [
      { path: "notes.txt", kind: "file" as const, bytes: 120 },
      { path: "reports/summary.csv", kind: "file" as const, bytes: 18400 },
      { path: "reports", kind: "folder" as const },
      {
        path: "reports/quarterly-report.md",
        kind: "file" as const,
        bytes: 42100,
      },
      { path: "alpha", kind: "folder" as const },
    ];
    const tree = lib.buildWorkspaceTree(entries);
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual([
      "folder:alpha",
      "folder:reports",
      "file:notes.txt",
    ]);
    expect(tree[1]?.children.map((n) => n.name)).toEqual([
      "quarterly-report.md",
      "summary.csv",
    ]);

    const scoped = lib.buildWorkspaceTree(
      [
        { path: "reports/summary.csv", kind: "file", bytes: 18400 },
        { path: "reports/nested/q3.md", kind: "file", bytes: 500 },
      ],
      "reports",
    );
    expect(scoped.map((n) => `${n.kind}:${n.name}:${n.path}`)).toEqual([
      "folder:nested:reports/nested",
      "file:summary.csv:reports/summary.csv",
    ]);
  });

  test("filters tree case-insensitively while preserving ancestor folders", () => {
    const tree = lib.buildWorkspaceTree([
      { path: "reports/quarterly-report.md", kind: "file", bytes: 42100 },
      { path: "scripts/analysis.py", kind: "file", bytes: 3600 },
    ]);
    const filtered = lib.filterWorkspaceTree(tree, "QUARTERLY");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.name).toBe("reports");
    expect(filtered[0]?.children.map((c) => c.name)).toEqual([
      "quarterly-report.md",
    ]);
  });

  test("detects previewable rich binary extensions, unsupported binary extensions, and NUL bytes", () => {
    expect(lib.isLikelyBinaryFile("uploads/chart.png")).toBe(true);
    expect(lib.isLikelyBinaryFile("docs/report.pdf")).toBe(true);
    expect(lib.isLikelyBinaryFile("docs/spec.docx")).toBe(true);
    expect(lib.isLikelyBinaryFile("archives/backup.zip")).toBe(true);
    expect(lib.isLikelyBinaryFile("reports/quarterly-report.md")).toBe(false);
    expect(lib.previewKindOfFile("uploads/chart.png")).toBe("image");
    expect(lib.previewKindOfFile("docs/report.pdf")).toBe("pdf");
    expect(lib.previewKindOfFile("docs/spec.docx")).toBe("docx");
    expect(lib.previewKindOfFile("archives/backup.zip")).toBe("binary");
    expect(lib.previewKindOfFile("reports/quarterly-report.md")).toBe("text");
    expect(lib.hasBinaryContent("hello\0world")).toBe(true);
    expect(lib.hasBinaryContent("plain utf-8 text")).toBe(false);
  });
});

describe("WorkspaceFilesPanel", () => {
  test("lists files, expands/collapses folders, searches, previews escaped text with truncation, and prompts download for binary", async () => {
    const { WorkspaceFilesPanel } = panelMod;
    const listCalls: Array<{ botId: string; path?: string }> = [];
    const readCalls: string[] = [];

    const view = render(
      <WorkspaceFilesPanel
        active
        agentId="bot-42"
        api={{
          listFiles: async (botId, path) => {
            listCalls.push({ botId, path });
            return {
              path: path ?? ".",
              truncated: true,
              entries: [
                { path: "reports", kind: "folder" },
                {
                  path: "reports/quarterly-report.md",
                  kind: "file",
                  bytes: 70_000,
                },
                { path: "uploads", kind: "folder" },
                { path: "uploads/chart.png", kind: "file", bytes: 412_000 },
                { path: "uploads/archive.zip", kind: "file", bytes: 512_000 },
              ],
            };
          },
          readFile: async (_botId, path) => {
            readCalls.push(path);
            return {
              path,
              text: "# Q3 Report\n<script>window.__xss=1</script>",
              truncated: true,
              bytes: 70_000,
            };
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByText("quarterly-report.md")).toBeTruthy();
    });
    expect(listCalls).toEqual([{ botId: "bot-42", path: undefined }]);
    expect(view.getByTestId("workspace-list-truncated")).toBeTruthy();

    // Download link uses workspaceDownloadUrl
    const downloadLink = view.getByLabelText(
      "下载 quarterly-report.md",
    ) as HTMLAnchorElement;
    expect(downloadLink.getAttribute("href")).toBe(
      "/api/computers/bot-42/files/download?path=reports%2Fquarterly-report.md",
    );

    // Click text file -> renders escaped plain text + truncation banner
    fireEvent.click(view.getByText("quarterly-report.md"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-preview-truncated")).toBeTruthy();
    });
    expect(readCalls).toEqual(["reports/quarterly-report.md"]);
    const pre = view.container.querySelector(".computer-files-preview-pre");
    expect(pre?.textContent).toContain("<script>window.__xss=1</script>");
    expect(view.container.querySelector("script")).toBeNull();

    // Click previewable image -> inline image preview, no /files/read call
    fireEvent.click(view.getByText("chart.png"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-image-preview")).toBeTruthy();
    });
    expect(readCalls).toEqual(["reports/quarterly-report.md"]);

    // Click unsupported binary file -> direct download prompt, no /files/read call
    fireEvent.click(view.getByText("archive.zip"));
    await waitFor(() => {
      expect(view.getByTestId("workspace-binary-prompt")).toBeTruthy();
    });
    expect(readCalls).toEqual(["reports/quarterly-report.md"]);

    // Collapse folder hides its children
    fireEvent.click(view.getByText("reports/"));
    expect(view.queryByText("quarterly-report.md")).toBeNull();

    // Search auto-expands matching folder
    fireEvent.change(view.getByLabelText("搜索文件"), {
      target: { value: "quarterly" },
    });
    expect(view.getByText("quarterly-report.md")).toBeTruthy();
  });

  test("handles >25 MB rejection, collision confirmation, upload + refresh, and auto-refresh on /files/write", async () => {
    const { WorkspaceFilesPanel } = panelMod;
    let listCount = 0;
    const uploaded: Array<{ name: string; dir: string }> = [];

    const view = render(
      <WorkspaceFilesPanel
        active
        agentId="bot-upload"
        api={{
          listFiles: async () => {
            listCount += 1;
            return {
              path: ".",
              truncated: false,
              entries: [
                { path: "existing.csv", kind: "file", bytes: 100 },
                ...(uploaded.length > 0
                  ? [{ path: "new.csv", kind: "file" as const, bytes: 12 }]
                  : []),
              ],
            };
          },
          uploadFile: async (_botId, file, directory, onProgress) => {
            onProgress?.(0.5);
            uploaded.push({ name: file.name, dir: directory });
            onProgress?.(1);
            return {
              path: directory ? `${directory}/${file.name}` : file.name,
              bytes: file.size,
            };
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByText("existing.csv")).toBeTruthy();
    });

    const input = view.getByTestId("workspace-file-input") as HTMLInputElement;

    // 1. Oversized file (> 25 MB) shows error and does not upload
    const oversized = new File(["x"], "huge.bin");
    Object.defineProperty(oversized, "size", {
      value: lib.WORKSPACE_UPLOAD_MAX_BYTES + 10,
    });
    fireEvent.change(input, { target: { files: [oversized] } });
    expect(view.getByTestId("workspace-upload-error").textContent).toContain(
      "25 MB",
    );
    expect(uploaded).toHaveLength(0);

    // 2. Colliding filename prompts confirmation before overwriting
    const colliding = new File(["a,b\n1,2"], "existing.csv", {
      type: "text/csv",
    });
    fireEvent.change(input, { target: { files: [colliding] } });
    expect(view.getByTestId("workspace-upload-collision")).toBeTruthy();
    expect(uploaded).toHaveLength(0);

    // Confirm overwrite
    fireEvent.click(view.getByText("覆盖上传"));
    await waitFor(() => {
      expect(uploaded).toEqual([{ name: "existing.csv", dir: "" }]);
    });

    // 3. Auto-refresh when /files/write activity completes
    const beforeWriteCount = listCount;
    act(() => {
      activityMod.reportComputerStatus(
        "bot-upload",
        "正在写文件 reports/out.md",
        false,
      );
    });
    await waitFor(() => {
      expect(listCount).toBeGreaterThan(beforeWriteCount);
    });

    // 4. Auto-refresh when browser click or navigation completes (for saved downloads)
    const beforeClickCount = listCount;
    act(() => {
      activityMod.reportComputerStatus("bot-upload", "正在点击", true);
    });
    expect(listCount).toBe(beforeClickCount);
    act(() => {
      activityMod.reportComputerStatus("bot-upload", "正在点击", false);
    });
    await waitFor(() => {
      expect(listCount).toBeGreaterThan(beforeClickCount);
    });

    const beforeNavCount = listCount;
    act(() => {
      activityMod.reportComputerStatus(
        "bot-upload",
        "正在打开 billing.example.com",
        false,
      );
    });
    await waitFor(() => {
      expect(listCount).toBeGreaterThan(beforeNavCount);
    });

    const beforeScrollCount = listCount;
    act(() => {
      activityMod.reportComputerStatus("bot-upload", "正在滚动页面", false);
    });
    expect(listCount).toBe(beforeScrollCount);
  });

  test("displays actionable error with retry on HTTP 403 policy refusal", async () => {
    const { WorkspaceFilesPanel } = panelMod;
    let attempts = 0;

    const view = render(
      <WorkspaceFilesPanel
        active
        agentId="bot-denied"
        api={{
          listFiles: async () => {
            attempts += 1;
            if (attempts === 1) {
              throw new lib.WorkspaceApiError(
                lib.formatWorkspaceError(403, "Policy blocked", "deny-list"),
                403,
                "deny-list",
              );
            }
            return {
              path: ".",
              truncated: false,
              entries: [{ path: "ok.txt", kind: "file", bytes: 4 }],
            };
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByTestId("workspace-list-error")).toBeTruthy();
    });
    expect(view.getByTestId("workspace-list-error").textContent).toContain(
      "deny-list",
    );

    fireEvent.click(view.getByText("重试"));
    await waitFor(() => {
      expect(view.getByText("ok.txt")).toBeTruthy();
    });
  });
});
