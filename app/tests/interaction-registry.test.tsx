import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import {
  DeclarativeTemplateCard,
  getInteractionRenderer,
  getLearnedTemplate,
  InteractionBlockRenderer,
  InteractionRuntimeProvider,
  listLearnedTemplates,
  listRegisteredInteractionTypes,
  registerInteractionRenderer,
  registerLearnedTemplate,
  unregisterInteractionRenderer,
  unregisterLearnedTemplate,
} from "@/components/chat/interaction-registry";
import {
  type InteractionActionEvent,
  type InteractionBlockSpec,
  type InteractionFollowupEvent,
  type InteractionObservationSink,
  isInteractionBlockSpec,
  isLearnedCardTemplate,
  isMidTurnTriageStatus,
  isTriageOverrideAction,
  type LearnedCardTemplate,
  NOOP_INTERACTION_OBSERVATION_SINK,
  type ParallelTaskSummary,
} from "../../shared/interaction-protocol";
import { settleReactWork } from "./settle-react-work";

function makeLearnedTemplate(
  overrides: Partial<LearnedCardTemplate> = {},
): LearnedCardTemplate {
  return {
    templateId: "weekly-pr-check",
    schemaVersion: 1,
    family: "content",
    widthTier: "sub",
    origin: "learned",
    header: {
      title: "每周 PR 巡检清单 · 沉淀模板",
      subtitle: "由声明式槽位渲染，零手写 TSX",
    },
    metrics: [
      { id: "prs", label: "待合入 PR", value: 4 },
      { id: "ci", label: "CI 门禁绿灯", value: "100%", tone: "success" },
      { id: "done", label: "巡检已完成", value: "2 / 3", tone: "accent" },
    ],
    sections: [
      {
        id: "summary",
        kind: "text",
        title: "摘要",
        body: "所有改动均已核对原型视觉参数与实机截图。",
      },
      {
        id: "highlights",
        kind: "list",
        title: "要点",
        items: ["单层 16px 圆角", "全部走语义令牌"],
      },
      {
        id: "checklist",
        kind: "checklist",
        title: "核验清单",
        items: [
          { id: "item-1", label: "核验视觉参数对照表", checked: true },
          { id: "item-2", label: "确认 bun run check 0 警告", checked: false },
        ],
      },
      {
        id: "meta",
        kind: "kv",
        title: "环境信息",
        entries: [
          { key: "分支", value: "feat/unified-ai-interaction" },
          { key: "门禁", value: "通过" },
        ],
      },
    ],
    actions: [
      {
        id: "generate-report",
        label: "一键生成周报",
        kind: "trigger",
        tone: "accent",
        payload: { format: "markdown" },
      },
      {
        id: "ask-blockers",
        label: "追问阻塞项",
        kind: "followup",
        followupText: "请列出当前阻塞 PR 的详细原因",
      },
      {
        id: "dismiss-card",
        label: "忽略",
        kind: "dismiss",
        tone: "ghost",
      },
    ],
    ...overrides,
  };
}

function makeBlock(
  overrides: Partial<InteractionBlockSpec> = {},
): InteractionBlockSpec {
  return {
    id: "blk-1",
    type: "learned.weekly-pr-check",
    schemaVersion: 1,
    family: "content",
    widthTier: "sub",
    surface: "bubble",
    lifecycle: "interactive",
    origin: "learned",
    templateId: "weekly-pr-check",
    payload: {},
    ...overrides,
  };
}

describe("统一交互协议与注册表", () => {
  beforeAll(() => GlobalRegistrator.register());

  afterEach(() => {
    cleanup();
    for (const type of listRegisteredInteractionTypes()) {
      unregisterInteractionRenderer(type);
    }
    for (const tpl of listLearnedTemplates()) {
      unregisterLearnedTemplate(tpl.templateId);
    }
  });

  afterAll(async () => {
    await settleReactWork();
    GlobalRegistrator.unregister();
  });

  test("shared 协议守卫：InteractionBlockSpec、LearnedCardTemplate 与直插分诊/并行任务类型", () => {
    const validBlock = makeBlock({
      replyToMessageId: "msg-user-42",
      replyToExcerpt: "顺便帮我查一下本周 PR 状态",
      originTaskId: "worker-9",
      originTaskTitle: "PR 巡检",
    });
    expect(isInteractionBlockSpec(validBlock)).toBe(true);
    expect(
      isInteractionBlockSpec({ ...validBlock, family: "unknown-family" }),
    ).toBe(false);
    expect(isInteractionBlockSpec({ ...validBlock, schemaVersion: 0 })).toBe(
      false,
    );

    const validTemplate = makeLearnedTemplate();
    expect(isLearnedCardTemplate(validTemplate)).toBe(true);
    expect(
      isLearnedCardTemplate({
        ...validTemplate,
        sections: [{ id: "bad", kind: "raw-html", body: "<script />" }],
      }),
    ).toBe(false);
    expect(
      isLearnedCardTemplate({
        ...validTemplate,
        metrics: [{ id: "nan", label: "bad", value: Number.NaN }],
      }),
    ).toBe(false);

    expect(isMidTurnTriageStatus("detecting")).toBe(true);
    expect(isMidTurnTriageStatus("revision")).toBe(true);
    expect(isMidTurnTriageStatus("parallel")).toBe(true);
    expect(isMidTurnTriageStatus("supplement")).toBe(true);
    expect(isMidTurnTriageStatus("cancelled")).toBe(true);
    expect(isMidTurnTriageStatus("queued")).toBe(false);

    expect(isTriageOverrideAction("switch_to_parallel")).toBe(true);
    expect(isTriageOverrideAction("switch_to_revision")).toBe(true);
    expect(isTriageOverrideAction("queue")).toBe(false);

    const summary: ParallelTaskSummary = {
      id: "worker-9",
      title: "PR 巡检",
      status: "running",
      step: "汇总门禁状态",
      originMessageId: "msg-user-42",
      originMessageExcerpt: "顺便帮我查一下本周 PR 状态",
      canStop: true,
    };
    expect(summary.originMessageId).toBe("msg-user-42");
    expect(typeof NOOP_INTERACTION_OBSERVATION_SINK.onBlockDisplayed).toBe(
      "function",
    );
  });

  test("内置渲染器注册、查找、列表与注销", async () => {
    const dispatched: InteractionActionEvent[] = [];
    const cleanupRenderer = registerInteractionRenderer<{ headline: string }>(
      "builtin.status-banner",
      ({ block, dispatchAction }) => (
        <div data-testid="custom-status-card">
          <span>{block.payload.headline}</span>
          <button
            data-testid="custom-trigger"
            onClick={() =>
              void dispatchAction({
                id: "retry",
                label: "重试",
                kind: "trigger",
              })
            }
            type="button"
          >
            重试
          </button>
        </div>
      ),
    );

    expect(getInteractionRenderer("builtin.status-banner")).toBeDefined();
    expect(listRegisteredInteractionTypes()).toContain("builtin.status-banner");

    const block = makeBlock({
      id: "blk-custom",
      type: "builtin.status-banner",
      family: "banner",
      widthTier: "full",
      origin: "builtin",
      templateId: undefined,
      payload: { headline: "构建已完成" },
    });

    const view = render(
      <InteractionRuntimeProvider
        onAction={(event) => {
          dispatched.push(event);
        }}
      >
        <InteractionBlockRenderer block={block} />
      </InteractionRuntimeProvider>,
    );

    expect(view.getByTestId("custom-status-card").textContent).toContain(
      "构建已完成",
    );
    fireEvent.click(view.getByTestId("custom-trigger"));
    await waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]?.actionId).toBe("retry");
    expect(dispatched[0]?.blockType).toBe("builtin.status-banner");

    act(() => {
      cleanupRenderer();
    });
    expect(getInteractionRenderer("builtin.status-banner")).toBeUndefined();
    expect(listRegisteredInteractionTypes()).not.toContain(
      "builtin.status-banner",
    );
    // 注销后同一渲染节点自动平滑降级至 FallbackInteractionCard
    expect(view.getByTestId("fallback-interaction-card")).toBeTruthy();
  });

  test("声明式 LearnedCardTemplate 注册、渲染、checklist 勾选与动作触发", async () => {
    const template = makeLearnedTemplate();
    registerLearnedTemplate(template);
    expect(getLearnedTemplate("weekly-pr-check")).toEqual(template);
    expect(listLearnedTemplates()).toHaveLength(1);

    expect(() =>
      registerLearnedTemplate({
        ...template,
        header: { title: "" },
      }),
    ).toThrow(TypeError);

    const actions: InteractionActionEvent[] = [];
    const displayed: InteractionBlockSpec[] = [];
    const followups: InteractionFollowupEvent[] = [];
    const dismissed: Array<{ id: string; reason?: string }> = [];

    const sink: InteractionObservationSink = {
      onBlockDisplayed: (b) => displayed.push(b),
      onActionTriggered: (e) => actions.push(e),
      onFollowupRequested: (e) => followups.push(e),
      onBlockDismissed: (b, reason) => dismissed.push({ id: b.id, reason }),
    };

    const block = makeBlock({
      id: "blk-learned-1",
      originTaskId: "worker-1",
      originTaskTitle: "周报巡检",
      replyToExcerpt: "帮我巡检一下本周 PR",
    });

    const view = render(
      <InteractionRuntimeProvider observationSink={sink}>
        <InteractionBlockRenderer block={block} />
      </InteractionRuntimeProvider>,
    );

    const card = view.getByTestId("declarative-template-card");
    expect(card.getAttribute("data-origin")).toBe("learned");
    expect(card.getAttribute("data-width-tier")).toBe("sub");
    expect(card.getAttribute("data-surface")).toBe("bubble");
    expect(card.textContent).toContain('origin: "learned"');
    expect(card.textContent).toContain("来自后台任务「周报巡检」");
    expect(card.textContent).toContain("对应「帮我巡检一下本周 PR」");
    expect(card.textContent).toContain("100%");
    expect(card.textContent).toContain("feat/unified-ai-interaction");

    // 校验零硬编码颜色（无 #hex 或 rgb/rgba 写死在组件内联样式中）
    const styleTexts = [card, ...card.querySelectorAll("[style]")]
      .map((el) => el.getAttribute("style") ?? "")
      .join(" ");
    expect(styleTexts).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);

    // 勾选未完成清单项
    const secondItem = card.querySelector(
      '[data-checklist-item-id="item-2"]',
    ) as HTMLButtonElement;
    expect(secondItem.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(secondItem);
    expect(secondItem.getAttribute("aria-pressed")).toBe("true");
    expect(secondItem.getAttribute("data-checked")).toBe("true");

    // 触发主动作：应携带勾选后的 checklist 状态
    const triggerBtn = card.querySelector(
      '[data-action-id="generate-report"]',
    ) as HTMLButtonElement;
    fireEvent.click(triggerBtn);
    await waitFor(() => expect(actions).toHaveLength(1));
    expect(actions[0]?.formData).toEqual({
      checklist: { "item-1": true, "item-2": true },
      checkedIds: ["item-1", "item-2"],
    });
    expect(actions[0]?.templateId).toBe("weekly-pr-check");
    expect(actions[0]?.originTaskId).toBe("worker-1");

    // 触发追问动作：应同时通知 onActionTriggered 与 onFollowupRequested
    const followupBtn = card.querySelector(
      '[data-action-id="ask-blockers"]',
    ) as HTMLButtonElement;
    fireEvent.click(followupBtn);
    await waitFor(() => expect(followups).toHaveLength(1));
    expect(followups[0]?.prompt).toBe("请列出当前阻塞 PR 的详细原因");

    // 触发忽略动作：应同时通知 onBlockDismissed
    const dismissBtn = card.querySelector(
      '[data-action-id="dismiss-card"]',
    ) as HTMLButtonElement;
    fireEvent.click(dismissBtn);
    await waitFor(() => expect(dismissed).toHaveLength(1));
    expect(dismissed[0]).toEqual({ id: "blk-learned-1", reason: "action" });

    // onBlockDisplayed 仅在展示时触发一次
    expect(displayed).toHaveLength(1);
    expect(displayed[0]?.id).toBe("blk-learned-1");
  });

  test("未知未注册卡片降级至 FallbackInteractionCard 且保留动作可用", async () => {
    const triggered: InteractionActionEvent[] = [];
    const block = makeBlock({
      id: "blk-future-99",
      type: "mcp.future-calendar-poll",
      family: "decision",
      widthTier: "full",
      surface: "bubble",
      origin: "mcp",
      templateId: undefined,
      payload: {
        title: "会议时间投票",
        summary: "请选择下周评审会的合适时段",
        organizer: "星灵日程插件",
        candidates: ["周二 10:00", "周三 15:00"],
      },
      actions: [
        {
          id: "pick-slot",
          label: "确认首选时段",
          kind: "confirm",
          tone: "accent",
        },
      ],
    });

    const view = render(
      <InteractionRuntimeProvider
        onAction={(event) => {
          triggered.push(event);
        }}
      >
        <InteractionBlockRenderer block={block} />
      </InteractionRuntimeProvider>,
    );

    const fallback = view.getByTestId("fallback-interaction-card");
    expect(fallback.getAttribute("data-fallback")).toBe("true");
    expect(fallback.getAttribute("data-family")).toBe("decision");
    expect(fallback.getAttribute("data-width-tier")).toBe("full");
    expect(fallback.textContent).toContain("会议时间投票");
    expect(fallback.textContent).toContain("mcp.future-calendar-poll");
    expect(fallback.textContent).toContain("星灵日程插件");
    expect(fallback.textContent).toContain("2 项");

    const confirmBtn = fallback.querySelector(
      '[data-action-id="pick-slot"]',
    ) as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(triggered).toHaveLength(1));
    expect(triggered[0]?.actionKind).toBe("confirm");
  });

  test("动作防连点保护、异常观测槽隔离与无 Provider 默认 no-op 兼容", async () => {
    let resolvePending: (() => void) | undefined;
    let callCount = 0;

    const template = makeLearnedTemplate({
      sections: [],
      metrics: [],
      actions: [{ id: "slow-submit", label: "提交", kind: "submit" }],
    });
    const block = makeBlock({
      id: "blk-race",
      actions: template.actions,
    });

    const throwingSink: InteractionObservationSink = {
      onBlockDisplayed: () => {
        throw new Error("observer failure must not break rendering");
      },
      onActionTriggered: () => {
        throw new Error("observer failure must not break dispatch");
      },
    };

    const view = render(
      <InteractionRuntimeProvider
        observationSink={throwingSink}
        onAction={async () => {
          callCount += 1;
          await new Promise<void>((resolve) => {
            resolvePending = resolve;
          });
        }}
      >
        <DeclarativeTemplateCard block={block} template={template} />
      </InteractionRuntimeProvider>,
    );

    const submitBtn = view
      .getByTestId("declarative-template-card")
      .querySelector('[data-action-id="slow-submit"]') as HTMLButtonElement;

    // 连续点击两次，异步处理中应被防连点锁拦截
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(callCount).toBe(1);

    resolvePending?.();
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    // 无 Provider 独立渲染走 NOOP_INTERACTION_OBSERVATION_SINK 不报错
    cleanup();
    const standalone = render(
      <DeclarativeTemplateCard block={block} template={template} />,
    );
    const standaloneBtn = standalone
      .getByTestId("declarative-template-card")
      .querySelector('[data-action-id="slow-submit"]') as HTMLButtonElement;
    fireEvent.click(standaloneBtn);
    expect(standaloneBtn.textContent).toBe("提交");
  });

  test("BotBubbles 生产入口：```interaction 围栏与 interactionBlocks 元数据直达声明式模板、未知版本降级与观测回调", async () => {
    const template = makeLearnedTemplate({
      templateId: "prod-release-check",
      type: "learned.prod-release",
      header: {
        title: "生产发布核对卡",
        subtitle: "由 BotBubbles 生产入口渲染",
      },
      actions: [
        {
          id: "ask-details",
          label: "追问细节",
          kind: "followup",
          followupText: "请列出发布核对未通过项",
        },
      ],
    });
    const dispose = registerLearnedTemplate(template);
    try {
      const displayedIds: string[] = [];
      const followups: InteractionFollowupEvent[] = [];

      const learnedEnvelope = makeBlock({
        id: "prod-blk-learned",
        type: "learned.prod-release",
        templateId: "prod-release-check",
        origin: "learned",
        payload: {},
      });
      const unknownFutureEnvelope = makeBlock({
        id: "prod-blk-future-v99",
        type: "mcp.future-workflow-v99",
        schemaVersion: 99,
        family: "decision",
        widthTier: "full",
        origin: "mcp",
        templateId: undefined,
        payload: {
          title: "未来协议审批卡",
          summary: "客户端尚未内置的 v99 版本交互块",
        },
      });

      const markdownWithFence = [
        "以下是生产流中的结构化交互输出：",
        "",
        "```interaction",
        JSON.stringify(learnedEnvelope),
        "```",
      ].join("\n");

      const view = render(
        <InteractionRuntimeProvider
          observationSink={{
            onBlockDisplayed: (block) => displayedIds.push(block.id),
            onFollowupRequested: (event) => followups.push(event),
          }}
        >
          <BotBubbles
            interactionBlocks={[unknownFutureEnvelope, { invalid: true }]}
            text={markdownWithFence}
          />
        </InteractionRuntimeProvider>,
      );

      // 1. ```interaction 围栏经 isInteractionBlockSpec 校验后命中注册的 LearnedCardTemplate
      const learnedCard = view.getByTestId("declarative-template-card");
      expect(learnedCard.textContent).toContain("生产发布核对卡");

      // 2. metadata.interactionBlocks 中的未知 v99 信封命中 FallbackInteractionCard，非法项被静默忽略
      const fallbackCard = view.getByTestId("fallback-interaction-card");
      expect(fallbackCard.textContent).toContain("未来协议审批卡");
      expect(fallbackCard.textContent).toContain("mcp.future-workflow-v99");

      // 3. 展示观测回调覆盖两个合法块
      await waitFor(() => {
        expect(displayedIds).toContain("prod-blk-learned");
        expect(displayedIds).toContain("prod-blk-future-v99");
      });

      // 4. 追问动作经统一 InteractionRuntimeProvider 派发至观测槽
      const followupBtn = learnedCard.querySelector(
        '[data-action-id="ask-details"]',
      ) as HTMLButtonElement;
      fireEvent.click(followupBtn);
      await waitFor(() => expect(followups).toHaveLength(1));
      expect(followups[0]?.prompt).toBe("请列出发布核对未通过项");
    } finally {
      dispose();
    }
  });
});
