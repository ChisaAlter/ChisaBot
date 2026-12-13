import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h } from "react";
import type { UserFormField } from "../../shared/user-form";

let UserFormFields: typeof import("@/components/approvals/user-form-fields").UserFormFields;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  ({ UserFormFields } = await import(
    "@/components/approvals/user-form-fields"
  ));
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

const ALL_FIVE_FIELDS: UserFormField[] = [
  {
    id: "target",
    type: "text",
    label: "目标服务",
    hint: "请输入要操作的服务名称",
    placeholder: "如 api-gateway",
  },
  {
    id: "reason",
    type: "textarea",
    label: "变更说明",
    hint: "简述本次操作背景",
  },
  {
    id: "env",
    type: "select",
    label: "部署环境",
    hint: "选择执行环境",
    options: ["staging", "production"],
  },
  {
    id: "regions",
    type: "multiselect",
    label: "目标地域",
    hint: "可选择多个地域",
    options: ["华东", "华北", "新加坡"],
  },
  {
    id: "ack",
    type: "confirm",
    label: "确认已备份",
    hint: "请明确切换确认",
  },
];

describe("UserFormFields accessibility and shared validation", () => {
  test("scopes DOM IDs uniquely across two simultaneous cards with identical field keys", () => {
    const { container } = render(
      h(
        "div",
        null,
        h(UserFormFields, {
          fields: ALL_FIVE_FIELDS,
          busy: false,
          expired: false,
          onSubmit: () => {},
        }),
        h(UserFormFields, {
          fields: ALL_FIVE_FIELDS,
          busy: false,
          expired: false,
          onSubmit: () => {},
        }),
      ),
    );

    const nodesWithId = Array.from(container.querySelectorAll<HTMLElement>("[id]"));
    const ids = nodesWithId.map((node) => node.id);
    expect(ids.length).toBeGreaterThanOrEqual(20);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("wires labels, required state, hints, inline role=alert errors, and focus movement across all five field types", () => {
    const submitted: Record<string, unknown>[] = [];
    const { container } = render(
      h(UserFormFields, {
        fields: ALL_FIVE_FIELDS,
        busy: false,
        expired: false,
        onSubmit: (answers) => submitted.push(answers),
      }),
    );

    const form = container.querySelector<HTMLFormElement>(
      'form[data-testid="user-form-fields"]',
    );
    expect(form).not.toBeNull();
    expect(form?.noValidate).toBe(true);

    // Decorative required asterisks carry aria-hidden="true"
    const stars = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.textContent?.trim() === "*",
    );
    expect(stars.length).toBe(5);
    for (const star of stars) {
      expect(star.getAttribute("aria-hidden")).toBe("true");
    }

    // Text, textarea, select, confirm have matching <label htmlFor> -> unique control id
    const textInput = container.querySelector<HTMLInputElement>("input");
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    const selectTrigger = container.querySelector<HTMLElement>(
      '[data-slot="select-trigger"]',
    );
    const multiselectGroup = container.querySelector<HTMLElement>(
      'div[role="group"]',
    );
    const confirmSwitch = container.querySelector<HTMLElement>('[role="switch"]');

    expect(textInput?.required).toBe(true);
    expect(textInput?.getAttribute("aria-required")).toBe("true");
    expect(textarea?.required).toBe(true);
    expect(textarea?.getAttribute("aria-required")).toBe("true");
    expect(selectTrigger?.getAttribute("aria-required")).toBe("true");
    expect(multiselectGroup?.getAttribute("data-required")).toBe("true");
    expect(confirmSwitch?.getAttribute("aria-required")).toBe("true");

    for (const ctrl of [textInput, textarea, selectTrigger]) {
      expect(ctrl?.id).toBeTruthy();
      const label = container.querySelector(`label[for="${ctrl?.id}"]`);
      expect(label).not.toBeNull();
      // Hint is wired via aria-describedby
      const describedBy = ctrl?.getAttribute("aria-describedby") ?? "";
      expect(describedBy).toContain("-hint");
    }

    // Confirm switch associates with FieldLabel via aria-labelledby and hidden checkbox for/id
    const switchLabelId = confirmSwitch?.getAttribute("aria-labelledby");
    expect(switchLabelId).toBeTruthy();
    const switchLabelEl = switchLabelId
      ? document.getElementById(switchLabelId)
      : null;
    expect(switchLabelEl?.tagName).toBe("LABEL");
    expect(switchLabelEl?.textContent).toContain("确认已备份");
    expect(confirmSwitch?.getAttribute("aria-describedby")).toContain("-hint");

    // Multiselect uses non-<label> label linked via aria-labelledby (no dangling htmlFor)
    const multiLabelId = multiselectGroup?.getAttribute("aria-labelledby");
    expect(multiLabelId).toBeTruthy();
    const multiLabelEl = multiLabelId
      ? document.getElementById(multiLabelId)
      : null;
    expect(multiLabelEl?.tagName).toBe("DIV");
    expect(multiLabelEl?.textContent).toContain("目标地域");
    expect(multiselectGroup?.getAttribute("aria-describedby")).toContain("-hint");

    // Submit empty form: does not call onSubmit, shows all 5 inline role=alert errors, focuses first invalid control
    const submitBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    expect(submitBtn).not.toBeNull();
    if (!form || !textInput) throw new Error("expected form and textInput");
    fireEvent.submit(form);

    expect(submitted).toHaveLength(0);
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBe(5);
    expect(textInput.getAttribute("aria-invalid")).toBe("true");
    expect(textarea?.getAttribute("aria-invalid")).toBe("true");
    expect(selectTrigger?.getAttribute("aria-invalid")).toBe("true");
    expect(multiselectGroup?.getAttribute("aria-invalid")).toBe("true");
    expect(confirmSwitch?.getAttribute("aria-invalid")).toBe("true");
    expect(textInput.getAttribute("aria-describedby")).toContain("-error");
    expect(multiselectGroup?.getAttribute("aria-describedby")).toContain("-error");
    expect(document.activeElement).toBe(textInput);

    // Editing text field clears its error and resets aria-invalid
    fireEvent.change(textInput, { target: { value: "api-gateway" } });
    expect(textInput.getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]').length).toBe(4);
  });

  test("focuses first enabled option button when multiselect is the first invalid field and submits normalized answers", () => {
    const submitted: Record<string, unknown>[] = [];
    const fields: UserFormField[] = [
      {
        id: "regions",
        type: "multiselect",
        label: "目标地域",
        options: ["华东", "华北"],
      },
      {
        id: "note",
        type: "text",
        label: "备注",
        required: false,
      },
    ];
    const { container } = render(
      h(UserFormFields, {
        fields,
        busy: false,
        expired: false,
        onSubmit: (answers) => submitted.push(answers),
      }),
    );

    const form = container.querySelector<HTMLFormElement>(
      'form[data-testid="user-form-fields"]',
    );
    const group = container.querySelector<HTMLElement>('div[role="group"]');
    const firstOpt = group?.querySelector<HTMLButtonElement>("button");

    if (!form || !firstOpt) throw new Error("expected form and first option");
    fireEvent.submit(form);
    expect(submitted).toHaveLength(0);
    expect(group?.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(firstOpt);

    // Selecting an option clears error and allows valid submit
    fireEvent.click(firstOpt);
    expect(group?.getAttribute("aria-invalid")).toBeNull();

    fireEvent.submit(form);
    expect(submitted).toEqual([{ regions: ["华东"], note: "" }]);
  });
});
