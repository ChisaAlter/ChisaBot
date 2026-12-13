import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { domMax, LazyMotion, MotionConfig } from "motion/react";
import { PresenceItem, PresenceList } from "../src/components/ui/presence";
import {
  clearRememberedShots,
  extractChatShotId,
  isChatShotConfirmed,
  keepShot,
  markChatShotPersisted,
  shotFor,
} from "../src/lib/computers/screenshot-cache";
import {
  selectChisaBotManualChunk,
  shellChunkMap,
} from "../vite.config";

afterEach(() => {
  cleanup();
  clearRememberedShots();
});

function createMockMeta(
  graph: Record<string, { importedIds: string[]; isEntry?: boolean }>,
) {
  const keys = Object.keys(graph);
  return {
    getModuleIds: () => keys[Symbol.iterator](),
    getModuleInfo: (id: string) => {
      const node = graph[id];
      if (!node) return null;
      return {
        importedIds: node.importedIds,
        isEntry: Boolean(node.isEntry),
      };
    },
  };
}

describe("selectChisaBotManualChunk area shell splitting & UI boundaries", () => {
  test("splits chat rails, settings rails, and shared shell modules while stopping at Base UI, Floating UI, Motion, and authedBase", () => {
    const entry = "/repo/app/src/main.tsx";
    const authed = "/repo/app/src/routes/_authed.tsx";
    const searchFocus = "/repo/app/src/lib/settings/search-focus.ts";
    const leftRail = "/repo/app/src/components/layout/left-rail.tsx";
    const panelRail = "/repo/app/src/components/panels/panel-rail.tsx";
    const settingsSidebar =
      "/repo/app/src/components/settings/settings-sidebar.tsx";
    const adminSidebar = "/repo/app/src/components/admin/admin-sidebar.tsx";
    const chatOnlyMod = "/repo/app/src/components/app-sidebar/chat-only.ts";
    const settingsRegistry = "/repo/app/src/lib/settings/registry.ts";
    const sharedRailHelper = "/repo/app/src/components/layout/shared-rail.ts";
    const baseUiTooltip =
      "/repo/node_modules/@base-ui/react/esm/tooltip/index.js";
    const floatingTree =
      "/repo/node_modules/@floating-ui/react/dist/floating-ui.react.mjs";
    const motionPkg = "/repo/node_modules/motion/dist/es/react-m.mjs";
    const framerPkg = "/repo/node_modules/framer-motion/dist/es/index.mjs";

    const meta = createMockMeta({
      [entry]: { importedIds: [], isEntry: true },
      [authed]: { importedIds: [searchFocus] },
      [searchFocus]: { importedIds: [] },
      [leftRail]: {
        importedIds: [
          chatOnlyMod,
          sharedRailHelper,
          baseUiTooltip,
          motionPkg,
        ],
      },
      [panelRail]: { importedIds: [sharedRailHelper] },
      [chatOnlyMod]: { importedIds: [floatingTree] },
      [settingsSidebar]: {
        importedIds: [
          settingsRegistry,
          sharedRailHelper,
          searchFocus,
          baseUiTooltip,
        ],
      },
      [adminSidebar]: { importedIds: [settingsSidebar] },
      [settingsRegistry]: { importedIds: [] },
      [sharedRailHelper]: { importedIds: [] },
      [baseUiTooltip]: { importedIds: [floatingTree] },
      [floatingTree]: { importedIds: [] },
      [motionPkg]: { importedIds: [framerPkg] },
      [framerPkg]: { importedIds: [] },
    });

    const map = shellChunkMap(meta);
    expect(map.get(leftRail)).toBe("shell-chat");
    expect(map.get(panelRail)).toBe("shell-chat");
    expect(map.get(chatOnlyMod)).toBe("shell-chat");

    expect(map.get(settingsSidebar)).toBe("shell-settings");
    expect(map.get(adminSidebar)).toBe("shell-settings");
    expect(map.get(settingsRegistry)).toBe("shell-settings");

    expect(map.get(sharedRailHelper)).toBe("shell-common");

    // Boundaries excluded from all shell chunks:
    expect(map.has(baseUiTooltip)).toBe(false);
    expect(map.has(floatingTree)).toBe(false);
    expect(map.has(motionPkg)).toBe(false);
    expect(map.has(framerPkg)).toBe(false);
    expect(map.has(searchFocus)).toBe(false);

    expect(selectChisaBotManualChunk(chatOnlyMod, meta)).toBe("shell-chat");
    expect(selectChisaBotManualChunk(settingsRegistry, meta)).toBe(
      "shell-settings",
    );
    expect(selectChisaBotManualChunk(sharedRailHelper, meta)).toBe(
      "shell-common",
    );
    expect(selectChisaBotManualChunk(baseUiTooltip, meta)).toBeUndefined();
    expect(selectChisaBotManualChunk(floatingTree, meta)).toBeUndefined();
    expect(selectChisaBotManualChunk(motionPkg, meta)).toBeUndefined();
  });
});

describe("screenshot-cache sign-out clearing", () => {
  test("tracks and clears persisted & localStorage screenshots without UI imports", () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      expect(extractChatShotId("/api/chat-shots/shot%201?meta=1")).toBe(
        "shot 1",
      );
      markChatShotPersisted("shot-1");
      expect(isChatShotConfirmed("shot-1")).toBe(true);

      keepShot(
        "shot-local",
        "data:image/jpeg;base64,abc",
        "https://example.com",
      );
      expect(shotFor("shot-local")?.src).toBe("data:image/jpeg;base64,abc");

      clearRememberedShots();
      expect(isChatShotConfirmed("shot-1")).toBe(false);
      expect(shotFor("shot-local")).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("PresenceList under LazyMotion", () => {
  test("renders and updates items using m.div inside LazyMotion without strict errors", () => {
    const { container, rerender } = render(
      <LazyMotion features={domMax}>
        <MotionConfig reducedMotion="user">
          <PresenceList>
            <PresenceItem key="a" layoutKey={0}>
              <span>Alpha</span>
            </PresenceItem>
            <PresenceItem key="b" layoutKey={1}>
              <span>Beta</span>
            </PresenceItem>
          </PresenceList>
        </MotionConfig>
      </LazyMotion>,
    );

    expect(container.textContent).toContain("Alpha");
    expect(container.textContent).toContain("Beta");

    rerender(
      <LazyMotion features={domMax}>
        <MotionConfig reducedMotion="user">
          <PresenceList>
            <PresenceItem key="b" layoutKey={0}>
              <span>Beta</span>
            </PresenceItem>
          </PresenceList>
        </MotionConfig>
      </LazyMotion>,
    );

    expect(container.textContent).toContain("Beta");
  });
});
