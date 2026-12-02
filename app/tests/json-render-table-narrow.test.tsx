import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createStateStore,
  JSONUIProvider,
  Renderer,
  type Spec,
} from "@json-render/react";
import { act, cleanup, render } from "@testing-library/react";
import { jsonRenderRegistry } from "@/lib/conversations/json-render/registry";
import { RichUiProvider } from "@/lib/conversations/json-render/rich-context";
import { settleReactWork } from "./settle-react-work";

if (typeof document === "undefined") GlobalRegistrator.register();

const originalResizeObserver = globalThis.ResizeObserver;

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister();
});

const TABLE_SPEC: Spec = {
  root: "tb",
  elements: {
    tb: {
      type: "Table",
      props: {
        columns: [
          { key: "region", label: "区域" },
          { key: "revenue", label: "营收", align: "right" },
          { key: "share", label: "占比", align: "right" },
        ],
        rows: [
          { region: "华东", revenue: "1,200万", share: "42%" },
          { region: "华南", revenue: "860万", share: "30%" },
        ],
      },
      children: [],
    },
  },
} as unknown as Spec;

describe("json-render Table 窄容器单态渲染与命名容器查询", () => {
  test("styles.css 显式为 .jr-tbl 与 .live-panel-body 声明命名 inline-size 容器与 440px 切换规则", () => {
    const css = readFileSync(
      path.join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.jr-tbl\s*\{[^}]*container:\s*jr-tbl\s*\/\s*inline-size;[^}]*width:\s*100%/,
    );
    expect(css).toMatch(
      /@container\s+jr-tbl\s*\(max-width:\s*440px\)\s*\{[^}]*\.jr-tbl\s*>\s*\.jr-table-wrap\s*\{\s*display:\s*none;\s*\}[^}]*\.jr-tbl\s*>\s*\.jr-rows\s*\{\s*display:\s*grid;/,
    );
    expect(css).toMatch(
      /\.live-panel-body\.jr-surface\s*\{[^}]*container:\s*live-panel\s*\/\s*inline-size;/,
    );
    expect(css).toMatch(
      /@container\s+live-panel\s*\(max-width:\s*440px\)\s*\{[^}]*\.live-panel-body\s+\.jr-tbl\s*>\s*\.jr-table-wrap\s*\{\s*display:\s*none;\s*\}/,
    );
  });

  test("宽度 <= 440px（约 300px 右栏）时只保留 .jr-rows 简表并卸载宽表 .jr-table-wrap", async () => {
    let callback: ResizeObserverCallback | null = null;
    let observedTarget: Element | null = null;
    class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callback = cb;
      }
      observe(target: Element) {
        observedTarget = target;
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    const store = createStateStore({});
    const view = render(
      <div className="jr-surface live-panel-body">
        <RichUiProvider
          value={{
            surface: "panel",
            ask: () => {},
            openLink: () => {},
            copy: async () => true,
          }}
        >
          <JSONUIProvider
            handlers={{}}
            registry={jsonRenderRegistry}
            store={store}
          >
            <Renderer registry={jsonRenderRegistry} spec={TABLE_SPEC} />
          </JSONUIProvider>
        </RichUiProvider>
      </div>,
    );

    expect(observedTarget).not.toBeNull();
    await act(async () => {
      callback?.(
        [{ contentRect: { width: 300 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(view.container.querySelector(".jr-table-wrap")).toBeNull();
    expect(view.container.querySelector(".jr-rows")).not.toBeNull();

    // 拖宽右栏超过 440px 后切回宽表、卸载简表。
    await act(async () => {
      callback?.(
        [{ contentRect: { width: 520 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(view.container.querySelector(".jr-table-wrap")).not.toBeNull();
    expect(view.container.querySelector(".jr-rows")).toBeNull();
  });
});
