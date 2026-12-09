import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";
import type { WorkflowDefinition } from "../../shared/workflows";

type FieldModule = typeof import("../src/components/ui/field");
type InputModule = typeof import("../src/components/ui/input");
type TextareaModule = typeof import("../src/components/ui/textarea");
type SelectModule = typeof import("../src/components/ui/select");
type SwitchModule = typeof import("../src/components/ui/switch");
type TableModule = typeof import("../src/components/ui/table");
type SettingsPrimitivesModule = typeof import("../src/components/settings/settings-primitives");
type WorkflowEditorModule = typeof import("../src/components/workflows/editor");

let fieldMod: FieldModule;
let inputMod: InputModule;
let textareaMod: TextareaModule;
let selectMod: SelectModule;
let switchMod: SwitchModule;
let tableMod: TableModule;
let settingsPrimitivesMod: SettingsPrimitivesModule;
let workflowEditorMod: WorkflowEditorModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [
    fieldMod,
    inputMod,
    textareaMod,
    selectMod,
    switchMod,
    tableMod,
    settingsPrimitivesMod,
    workflowEditorMod,
  ] = await Promise.all([
    import("../src/components/ui/field"),
    import("../src/components/ui/input"),
    import("../src/components/ui/textarea"),
    import("../src/components/ui/select"),
    import("../src/components/ui/switch"),
    import("../src/components/ui/table"),
    import("../src/components/settings/settings-primitives"),
    import("../src/components/workflows/editor"),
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

describe("Base UI Field & Textarea accessibility wiring", () => {
  test("Field merges FieldDescription and FieldError IDs into aria-describedby and sets aria-invalid on Input", () => {
    const { Field, FieldLabel, FieldDescription, FieldError } = fieldMod;
    const { Input } = inputMod;

    const { container } = render(
      h(
        Field,
        { "data-invalid": true },
        h(FieldLabel, null, "模型名称"),
        h(Input, { value: "", onChange: () => {} }),
        h(FieldDescription, null, "填写接口支持的完整模型 ID。"),
        h(FieldError, null, "请填写模型名称"),
      ),
    );

    const label = container.querySelector("label");
    const input = container.querySelector("input");
    const description = container.querySelector('[data-slot="field-description"]');
    const error = container.querySelector('[data-slot="field-error"]');

    expect(label).not.toBeNull();
    expect(input).not.toBeNull();
    expect(description).not.toBeNull();
    expect(error).not.toBeNull();

    expect(input?.id).toBeTruthy();
    expect(label?.getAttribute("for")).toBe(input?.id);
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(description?.id).toBeTruthy();
    expect(error?.id).toBeTruthy();

    const describedBy = (input?.getAttribute("aria-describedby") ?? "").split(/\s+/);
    expect(describedBy).toContain(description?.id ?? "");
    expect(describedBy).toContain(error?.id ?? "");
  });

  test("FieldError supports TanStack Form errors array and returns null when empty", () => {
    const { Field, FieldLabel, FieldDescription, FieldError } = fieldMod;
    const { SecretInput } = settingsPrimitivesMod;

    const { container, rerender } = render(
      h(
        Field,
        { "data-invalid": true },
        h(FieldLabel, null, "密钥"),
        h(SecretInput, { value: "", onChange: () => {} }),
        h(FieldDescription, null, "密钥加密保存。"),
        h(FieldError, { errors: [{ message: "密钥不能为空" }] }),
      ),
    );

    const input = container.querySelector("input");
    const description = container.querySelector('[data-slot="field-description"]');
    const error = container.querySelector('[data-slot="field-error"]');

    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(error?.textContent).toBe("密钥不能为空");
    expect(error?.getAttribute("role")).toBe("alert");
    expect((input?.getAttribute("aria-describedby") ?? "").split(/\s+/)).toContain(
      error?.id ?? "",
    );

    rerender(
      h(
        Field,
        { "data-invalid": false },
        h(FieldLabel, null, "密钥"),
        h(SecretInput, { value: "sk-1234", onChange: () => {} }),
        h(FieldDescription, null, "密钥加密保存。"),
        h(FieldError, { errors: [] }),
      ),
    );

    expect(container.querySelector('[data-slot="field-error"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(input?.getAttribute("aria-invalid")).not.toBe("true");
    expect((input?.getAttribute("aria-describedby") ?? "").split(/\s+/)).toEqual([
      description?.id ?? "",
    ]);
  });

  test("Textarea consumes FieldRootContext inside Field and renders safely outside Field", () => {
    const { Field, FieldLabel, FieldDescription, FieldError } = fieldMod;
    const { Textarea } = textareaMod;

    const { container } = render(
      h(
        "div",
        null,
        h(
          Field,
          { invalid: true },
          h(FieldLabel, null, "连接器专属使用指引"),
          h(Textarea, { rows: 4, value: "", onChange: () => {} }),
          h(FieldDescription, null, "仅在持有可用工具时注入系统提示词。"),
          h(FieldError, null, "指引内容过长"),
        ),
        h(Textarea, {
          "aria-label": "独立多行输入框",
          rows: 3,
          value: "standalone",
          onChange: () => {},
        }),
      ),
    );

    const textareas = container.querySelectorAll("textarea");
    expect(textareas.length).toBe(2);

    const fieldTextarea = textareas[0];
    const standaloneTextarea = textareas[1];
    const label = container.querySelector("label");
    const description = container.querySelector('[data-slot="field-description"]');
    const error = container.querySelector('[data-slot="field-error"]');

    expect(fieldTextarea?.id).toBeTruthy();
    expect(label?.getAttribute("for")).toBe(fieldTextarea?.id);
    expect(fieldTextarea?.getAttribute("aria-invalid")).toBe("true");
    expect(fieldTextarea?.getAttribute("rows")).toBe("4");
    const describedBy = (fieldTextarea?.getAttribute("aria-describedby") ?? "").split(/\s+/);
    expect(describedBy).toContain(description?.id ?? "");
    expect(describedBy).toContain(error?.id ?? "");

    expect(standaloneTextarea?.getAttribute("aria-label")).toBe("独立多行输入框");
    expect(standaloneTextarea?.getAttribute("rows")).toBe("3");
  });

  test("FieldLabel, FieldDescription, and FieldError fall back safely outside Field", () => {
    const { FieldLabel, FieldDescription, FieldError } = fieldMod;

    const { container } = render(
      h(
        "div",
        null,
        h(FieldLabel, { htmlFor: "orphan-input" }, "独立标签"),
        h(FieldDescription, null, "独立说明"),
        h(FieldError, null, "独立错误提示"),
      ),
    );

    expect(container.querySelector("label")?.getAttribute("for")).toBe("orphan-input");
    expect(container.querySelector('[data-slot="field-description"]')?.textContent).toBe(
      "独立说明",
    );
    const err = container.querySelector('[data-slot="field-error"]');
    expect(err?.getAttribute("role")).toBe("alert");
    expect(err?.textContent).toBe("独立错误提示");
  });

  test("SelectTrigger and Switch automatically associate with FieldLabel inside Field", () => {
    const { Field, FieldLabel } = fieldMod;
    const { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } = selectMod;
    const { Switch } = switchMod;

    const { container } = render(
      h(
        "div",
        null,
        h(
          Field,
          null,
          h(FieldLabel, null, "远端传输协议"),
          h(
            Select,
            { value: "auto" },
            h(SelectTrigger, null, h(SelectValue, null, "自动")),
            h(SelectContent, null, h(SelectItem, { value: "auto" }, "自动")),
          ),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, "启用开关"),
          h(Switch, { checked: true, onCheckedChange: () => {} }),
        ),
      ),
    );

    const labels = container.querySelectorAll("label");
    const trigger = container.querySelector('[data-slot="select-trigger"]');
    const switchEl = container.querySelector('[role="switch"]');
    const switchInput = container.querySelector('input[type="checkbox"]');

    expect(labels.length).toBe(2);
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(switchEl).not.toBeNull();
    expect(switchEl?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(switchInput?.id).toBeTruthy();
    expect(labels[1]?.getAttribute("for")).toBe(switchInput?.id ?? null);
  });
});

describe("Semantic Table primitives", () => {
  test("TableHead defaults to scope='col' and TableCaption defaults to sr-only", () => {
    const {
      Table,
      TableCaption,
      TableHeader,
      TableBody,
      TableRow,
      TableHead,
      TableCell,
    } = tableMod;

    const { container } = render(
      h(
        Table,
        null,
        h(TableCaption, null, "活动审计日志"),
        h(
          TableHeader,
          null,
          h(
            TableRow,
            null,
            h(TableHead, null, "时间"),
            h(TableHead, null, "操作"),
          ),
        ),
        h(
          TableBody,
          null,
          h(
            TableRow,
            null,
            h(TableHead, { scope: "row" }, "12:00"),
            h(TableCell, null, "允许"),
          ),
        ),
      ),
    );

    const caption = container.querySelector("caption");
    expect(caption?.textContent).toBe("活动审计日志");
    expect(caption?.className).toContain("sr-only");

    const colHeaders = container.querySelectorAll("thead th");
    expect(colHeaders.length).toBe(2);
    for (const th of colHeaders) {
      expect(th.getAttribute("scope")).toBe("col");
    }

    const rowHeader = container.querySelector("tbody th");
    expect(rowHeader?.getAttribute("scope")).toBe("row");
  });
});

describe("WorkflowEditor switches accessibility", () => {
  test("all four workflow switches are bound to labels via htmlFor/id and have aria-label", () => {
    const { WorkflowEditor } = workflowEditorMod;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, enabled: false } },
    });

    const def: WorkflowDefinition = {
      format: "chisabot.workflow/v1",
      slug: "wf-test",
      name: "测试工作流",
      icon: "⚙️",
      description: "用于验证开关可访问性",
      bots: [{ key: "role1", name: "角色 1" }],
      constraints: {},
      inputs: [
        {
          key: "topic",
          label: "主题",
          type: "text",
          required: true,
        },
      ],
      steps: [
        {
          id: "step_1",
          name: "第一步",
          bot: "role1",
          prompt: "执行测试任务",
          approval: true,
          gate: { enabled: true, maxLoops: 2 },
          panel: false,
        },
      ],
    };

    const { container } = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(WorkflowEditor, {
          value: def,
          onChange: () => {},
          readOnly: false,
        }),
      ),
    );

    const expectedLabels = [
      "必填",
      "开始前需要人工批准",
      "结构化验收门禁",
      "可以保存面板",
    ];

    const switches = Array.from(container.querySelectorAll('[role="switch"]'));
    expect(switches.length).toBe(4);

    for (const expected of expectedLabels) {
      const sw = switches.find((el) => el.getAttribute("aria-label") === expected);
      expect(sw).toBeDefined();
      const label = sw?.closest("label");
      expect(label).not.toBeNull();
      expect(label?.textContent).toContain(expected);
      const forId = label?.getAttribute("for");
      expect(forId).toBeTruthy();
      const boundInput = forId ? container.querySelector(`#${forId}`) : null;
      expect(boundInput).not.toBeNull();
    }
  });
});
