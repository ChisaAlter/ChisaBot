import { afterEach, describe, expect, test } from "bun:test";
import type { Spec } from "@json-render/react";
import { createStateStore, JSONUIProvider, Renderer } from "@json-render/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";
import { jsonRenderCatalog } from "../../shared/json-render/catalog";
import { jsonRenderRegistry } from "../src/lib/conversations/json-render/registry";

afterEach(() => {
  cleanup();
});

function renderWithStore(
  spec: Spec,
  store = createStateStore(spec.state ?? {}),
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const view = render(
    h(
      QueryClientProvider,
      { client },
      h(
        JSONUIProvider,
        {
          store,
          handlers: {
            send_message: () => ({}),
            update_setting: () => ({}),
            save_secret: () => ({}),
            open_link: () => ({}),
            copy_text: () => ({}),
            refresh_panel: () => ({}),
          },
          registry: jsonRenderRegistry,
        } as never,
        h(Renderer, { spec, registry: jsonRenderRegistry }),
      ),
    ),
  );
  return { view, store, client };
}

const representativeSpec: Spec = {
  root: "root",
  state: {
    form: { textInput: "初始文本", choice: "opt_a", agreed: true },
  },
  elements: {
    root: {
      type: "Card",
      props: { title: "运营概览面板", description: "0.24.0 固定规范冒烟" },
      children: ["metrics", "chart", "table", "form_card"],
    },
    metrics: {
      type: "Grid",
      props: { columns: 2 },
      children: ["m1", "m2"],
    },
    m1: {
      type: "Metric",
      props: {
        label: "活跃用户",
        value: "12,480",
        delta: "+8.2%",
        trend: "up",
      },
    },
    m2: {
      type: "Metric",
      props: {
        label: "响应耗时",
        value: "186 ms",
        trend: "down",
        delta: "-12ms",
      },
    },
    chart: {
      type: "Chart",
      props: {
        kind: "bar",
        labels: ["周一", "周二", "周三"],
        data: [10, 25, 18],
        unit: "次",
        caption: "每日调用量柱状图",
      },
    },
    table: {
      type: "Table",
      props: {
        columns: [
          { key: "name", label: "名称" },
          { key: "count", label: "数量", align: "right" },
        ],
        rows: [
          { name: "阿尔法", count: 42 },
          { name: "贝塔", count: 17 },
        ],
        caption: "明细数据表",
      },
    },
    form_card: {
      type: "Card",
      props: { title: "偏好表单" },
      children: ["inp", "sel", "chk"],
    },
    inp: {
      type: "Input",
      props: {
        label: "备注名称",
        value: { $bindState: "/form/textInput" },
      },
    },
    sel: {
      type: "Select",
      props: {
        label: "模式选择",
        value: { $bindState: "/form/choice" },
        options: [
          { label: "选项甲", value: "opt_a" },
          { label: "选项乙", value: "opt_b" },
        ],
      },
    },
    chk: {
      type: "Checkbox",
      props: { label: "同意开启", checked: { $bindState: "/form/agreed" } },
    },
  },
} as unknown as Spec;

describe("@json-render 0.24.0 代表性组件固定 spec 冒烟", () => {
  test("Metric / Chart / Table / Card / Form(Input) / Select / Checkbox 全部真实渲染关键节点且不抛错", () => {
    const { view } = renderWithStore(representativeSpec);
    const { container } = view;

    // Card 标题与描述
    expect(container.textContent).toContain("运营概览面板");
    expect(container.textContent).toContain("0.24.0 固定规范冒烟");
    // Metric 数值与 label
    expect(container.textContent).toContain("活跃用户");
    expect(container.textContent).toContain("12,480");
    expect(container.textContent).toContain("186");
    // Chart SVG 节点真实存在且非空
    const svgs = container.querySelectorAll("svg");
    expect(svgs.length).toBeGreaterThan(0);
    expect(container.textContent).toContain("每日调用量柱状图");
    // Table 表头与单元格
    const rows = container.querySelectorAll("table tr");
    expect(rows.length).toBe(3);
    expect(container.textContent).toContain("阿尔法");
    expect(container.textContent).toContain("42");
    // Input 受控值来自 state store
    const textInput = container.querySelector(
      'input[type="text"]',
    ) as HTMLInputElement | null;
    expect(textInput).not.toBeNull();
    expect(textInput?.value).toBe("初始文本");
    // Select 显示选中 label（而非 raw value）
    expect(container.textContent).toContain("选项甲");
    expect(container.textContent).toContain("同意开启");
    // 没有渲染错误边界兜底
    expect(container.textContent).not.toContain("组件渲染失败");
  });

  test("jsonRenderCatalog 0.24.0 validateSpec 对代表性规范返回 valid", async () => {
    const { validateSpec } = await import("@json-render/core");
    const result = validateSpec(representativeSpec);
    expect(result.valid).toBe(true);
    expect(jsonRenderCatalog.componentNames.length).toBeGreaterThan(25);
  });
});
