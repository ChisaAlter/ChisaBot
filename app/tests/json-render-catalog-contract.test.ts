import { describe, expect, test } from "bun:test";
import {
  inspectRenderUiSpec,
  jsonRenderCatalog,
  renderUiPrompt,
  SETTING_DEFINITIONS,
  saveSecretParamsSchema,
  updateSettingParamsSchema,
} from "../../shared/json-render/catalog";
import { buildVaultRequestSpec } from "../../shared/json-render/vault-spec";
import type { VaultRequestViewV2 } from "../../shared/vault";

const CONTRACT_12_KEYS = [
  "busySendMode",
  "notificationFrequency",
  "notificationSound",
  "messageListEmphasis",
  "continueUnfinishedWork",
  "mainBotId",
  "primaryAgentId",
  "agentModel",
  "visionScenarioModel",
  "composerEnabled",
  "desktopNotificationsEnabled",
  "notificationExcerptEnabled",
];

function baseView(
  overrides: Partial<VaultRequestViewV2> = {},
): VaultRequestViewV2 {
  return {
    id: "vr_0123456789abcdefabcd",
    name: "ima",
    label: "ima 密钥",
    purpose: "连接知识库",
    domains: ["ima.qq.com"],
    status: "pending",
    agentId: "agent_1",
    createdAt: "2026-12-30T12:00:00Z",
    service: "ima",
    fields: [
      { name: "ima_client_id", label: "模型乱写的标签1" },
      { name: "ima_api_key", label: "模型乱写的标签2" },
    ],
    outcome: null,
    summary: null,
    continuationState: null,
    ...overrides,
  };
}

function buttonSpec(
  action: string,
  params: Record<string, unknown>,
  extraProps: Record<string, unknown> = {},
  bindingExtra: Record<string, unknown> = {},
) {
  return {
    root: "b",
    elements: {
      b: {
        type: "Button",
        props: { label: "按钮", ...extraProps },
        on: {
          press: { action, params, ...bindingExtra },
        },
      },
    },
  };
}

describe("json-render catalog 冻结契约与安全规则", () => {
  test("白名单精确为契约 12 项，approval/权限/密钥/rightRailOpen 永久禁入", () => {
    expect(Object.keys(SETTING_DEFINITIONS).sort()).toEqual(
      [...CONTRACT_12_KEYS].sort(),
    );
    const banned = [
      "approvalEnabled",
      "approvalAutoReview",
      "rightRailOpen",
      "apiKey",
      "token",
      "secretKey",
      "password",
      "permissionMode",
      "sandboxMode",
      "serverUrl",
      "accountAuth",
    ];
    for (const key of banned) {
      expect(
        updateSettingParamsSchema.safeParse({ settingKey: key, value: true })
          .success,
      ).toBe(false);
      const verdict = inspectRenderUiSpec(
        buttonSpec("update_setting", { settingKey: key, value: true }),
      );
      expect(verdict.ok).toBe(false);
    }
  });

  test("prompt ≤3500 字，包含 12 白名单 key 与最高优先级规则，不引导 password 与永久禁入 key", () => {
    const prompt = renderUiPrompt();
    expect(prompt.length).toBeLessThanOrEqual(3500);
    expect(prompt).toContain("最高优先级");
    expect(prompt).toContain("严禁在正文让用户自己去");
    expect(prompt).toContain("update_setting");
    expect(prompt).toContain("send_message");
    for (const key of CONTRACT_12_KEYS) expect(prompt).toContain(key);
    for (const banned of [
      "approvalEnabled",
      "approvalAutoReview",
      "includeState:",
    ])
      expect(prompt.includes(banned)).toBe(false);
    expect(prompt).not.toContain('"password"');
    for (const name of jsonRenderCatalog.componentNames)
      expect(prompt).toContain(name);
  });

  test("send_message 删 includeState、禁动态 text（$state/$bindState/$template），允许固定字面量与旧别名归一", () => {
    const inc = inspectRenderUiSpec(
      buttonSpec("send_message", { text: "提交", includeState: "/form" }),
    );
    expect(inc.ok).toBe(false);
    if (!inc.ok)
      expect(inc.issues.join("\n")).toContain("[FORBID_INCLUDE_STATE]");

    for (const dynamic of [
      { $state: "/form/x" },
      { $bindState: "/form/x" },
      { $template: "${" + "/form/x}" },
    ]) {
      const verdict = inspectRenderUiSpec(
        buttonSpec("send_message", { text: dynamic }),
      );
      expect(verdict.ok).toBe(false);
      if (!verdict.ok)
        expect(verdict.issues.join("\n")).toContain(
          "[FORBID_DYNAMIC_SEND_TEXT]",
        );
    }

    const literal = inspectRenderUiSpec(
      buttonSpec("send_message", { text: "我选方案 A" }),
    );
    expect(literal.ok).toBe(true);

    const alias = inspectRenderUiSpec(
      buttonSpec("send_message", { message: "确认执行" }),
    );
    expect(alias.ok).toBe(true);

    const smuggled = inspectRenderUiSpec(
      buttonSpec("send_message", { text: "ok", state: "/form" }),
    );
    expect(smuggled.ok).toBe(false);
  });

  test("save_secret 与 password/secret Input：模型模式拒绝、系统模板放行；strict 参数禁 values 与动态", () => {
    const modelSave = inspectRenderUiSpec(
      buttonSpec("save_secret", { requestId: "vr_1", intent: "save" }),
    );
    expect(modelSave.ok).toBe(false);
    if (!modelSave.ok)
      expect(modelSave.issues.join("\n")).toContain("[FORBID_SAVE_SECRET]");

    const modelChain = inspectRenderUiSpec(
      buttonSpec(
        "open_link",
        { url: "https://example.com" },
        {},
        {
          onSuccess: [{ action: "save_secret", params: { requestId: "vr_1" } }],
        },
      ),
    );
    expect(modelChain.ok).toBe(false);

    const sysSave = inspectRenderUiSpec(
      buttonSpec("save_secret", { requestId: "vr_1", intent: "cancel" }),
      { allowSystemSecretTemplate: true },
    );
    expect(sysSave.ok).toBe(true);

    // strictObject 禁传 values（即使系统模板也拒绝）
    const withValues = inspectRenderUiSpec(
      buttonSpec("save_secret", {
        requestId: "vr_1",
        values: { ima_api_key: "fake" },
      }),
      { allowSystemSecretTemplate: true },
    );
    expect(withValues.ok).toBe(false);
    if (!withValues.ok)
      expect(withValues.issues.join("\n")).toContain("INVALID_ACTION_PARAM");
    expect(
      saveSecretParamsSchema.safeParse({
        requestId: "vr_1",
        values: { a: "b" },
      }).success,
    ).toBe(false);

    for (const props of [
      { label: "密码", type: "password" },
      { label: "密钥", secret: true, fieldId: "api_key" },
    ]) {
      const modelView = inspectRenderUiSpec({
        root: "i",
        elements: { i: { type: "Input", props } },
      });
      expect(modelView.ok).toBe(false);
      if (!modelView.ok)
        expect(modelView.issues.join("\n")).toContain("[FORBID_SECRET_INPUT]");

      const bound = inspectRenderUiSpec(
        {
          root: "i",
          elements: {
            i: {
              type: "Input",
              props: { ...props, value: { $bindState: "/form/pw" } },
            },
          },
        },
        { allowSystemSecretTemplate: true },
      );
      expect(bound.ok).toBe(false);
      if (!bound.ok)
        expect(bound.issues.join("\n")).toContain("[SECRET_INPUT_BINDING]");
    }
  });

  test("含秘密字段视图禁 send_message；受控按钮禁同时带 ask（校验与 schema 双拦）", () => {
    const mixed = inspectRenderUiSpec(
      {
        root: "s",
        elements: {
          s: { type: "Stack", props: {}, children: ["pw", "send"] },
          pw: {
            type: "Input",
            props: { label: "密钥", secret: true, fieldId: "k1" },
          },
          send: {
            type: "Button",
            props: { label: "发" },
            on: {
              press: { action: "send_message", params: { text: "好了" } },
            },
          },
        },
      },
      { allowSystemSecretTemplate: true },
    );
    expect(mixed.ok).toBe(false);
    if (!mixed.ok)
      expect(mixed.issues.join("\n")).toContain(
        "[FORBID_SECRET_FORM_SEND_MESSAGE]",
      );

    for (const controlled of ["update_setting", "save_secret"]) {
      const verdict = inspectRenderUiSpec(
        buttonSpec(
          controlled,
          controlled === "update_setting"
            ? { settingKey: "composerEnabled", value: true }
            : { requestId: "vr_1" },
          { ask: "顺便帮我开启" },
        ),
        { allowSystemSecretTemplate: true },
      );
      expect(verdict.ok).toBe(false);
      if (!verdict.ok)
        expect(verdict.issues.join("\n")).toContain("[CONFLICT_BUTTON_ACTION]");
    }
  });

  test("buildVaultRequestSpec：ima 固定双字段与说明、只用既有组件、非 pending 与 null 只读", () => {
    const pending = buildVaultRequestSpec(baseView());
    const check = inspectRenderUiSpec(pending, {
      allowSystemSecretTemplate: true,
    });
    expect(check.ok).toBe(true);

    const types = new Set(
      Object.values(pending.elements).map(
        (el) => (el as { type: string }).type,
      ),
    );
    const allowedTypes = new Set([
      "Card",
      "Stack",
      "Heading",
      "Text",
      "Status",
      "Input",
      "Button",
    ]);
    for (const t of types) expect(allowedTypes.has(t)).toBe(true);

    const inputs = Object.values(pending.elements).filter(
      (el) => (el as { type: string }).type === "Input",
    ) as Array<{ props: Record<string, unknown> }>;
    expect(inputs.map((i) => i.props.label)).toEqual([
      "ima Client ID",
      "ima API Key",
    ]);
    expect(inputs.map((i) => i.props.fieldId)).toEqual([
      "ima_client_id",
      "ima_api_key",
    ]);
    expect(JSON.stringify(pending)).toContain("ima.qq.com/agent-interface");
    expect(JSON.stringify(pending)).toContain(
      "存入 ima 知识库需要 Client ID 和 API Key 两个值",
    );
    expect(JSON.stringify(pending)).not.toContain('"values"');

    // generic 按 view.fields 渲染
    const generic = buildVaultRequestSpec(
      baseView({
        service: "generic",
        name: "acme_token",
        label: "ACME 令牌",
        fields: [
          { name: "acme_key", label: "ACME Key" },
          { name: "acme_secret", label: "ACME Secret" },
          { name: "acme_org", label: "ACME Org" },
        ],
      }),
    );
    const gInputs = Object.values(generic.elements)
      .filter((el) => (el as { type: string }).type === "Input")
      .map((el) => String(el.props.label));
    expect(gInputs).toEqual(["ACME Key", "ACME Secret", "ACME Org"]);

    // 非 pending 各状态只显示后端 summary，不渲染输入与按钮
    for (const status of ["filled", "cancelled", "expired"] as const) {
      const doneSpec = buildVaultRequestSpec(
        baseView({
          status,
          summary: `后端终态摘要：${status}`,
        }),
      );
      const elems = Object.values(doneSpec.elements) as Array<{
        type: string;
        props: Record<string, unknown>;
      }>;
      expect(elems.some((e) => e.type === "Input")).toBe(false);
      expect(elems.some((e) => e.type === "Button")).toBe(false);
      expect(
        elems.some((e) => e.props.text === `后端终态摘要：${status}`),
      ).toBe(true);
      expect(inspectRenderUiSpec(doneSpec).ok).toBe(true);
    }

    // view=null 历史查不到行只读
    const nullSpec = buildVaultRequestSpec(null);
    const nElems = Object.values(nullSpec.elements) as Array<{
      type: string;
    }>;
    expect(nElems.some((e) => e.type === "Input")).toBe(false);
    expect(nElems.some((e) => e.type === "Button")).toBe(false);
    expect(JSON.stringify(nullSpec)).toContain("历史密钥请求（已结束）");
  });
});
