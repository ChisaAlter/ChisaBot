import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { cn } from "@/lib/utils";
import {
  type InteractionActionEvent,
  type InteractionActionKind,
  type InteractionActionSpec,
  type InteractionActionTone,
  type InteractionBlockSpec,
  type InteractionFamily,
  type InteractionFollowupEvent,
  type InteractionObservationSink,
  isLearnedCardTemplate,
  type LearnedCardMetric,
  type LearnedCardSection,
  type LearnedCardTemplate,
  type LearnedMetricTone,
  NOOP_INTERACTION_OBSERVATION_SINK,
} from "../../../../shared/interaction-protocol";

/**
 * ChisaBot 统一交互区块注册表、声明式沉淀卡片引擎与运行时派发上下文（铁律 B）。
 *
 * - 内置/技能/MCP 卡片通过 {@link registerInteractionRenderer} 统一挂载；
 * - 未来 Bot 沉淀卡片通过 {@link registerLearnedTemplate} 零 TSX 声明式接入，由
 *   {@link DeclarativeTemplateCard} 自动继承单层 16px 圆角与语义令牌；
 * - 未知或未注册未来区块由 {@link FallbackInteractionCard} 按 `family + widthTier` 安全降级，绝不白屏破版；
 * - 全部交互动作经 {@link InteractionRuntimeProvider} 统一防连点派发并向可选只读
 *   {@link InteractionObservationSink} 上报（默认 no-op）。
 */

export type DispatchInteractionActionOptions = {
  formData?: Record<string, unknown>;
  followupText?: string;
};

export type InteractionRendererProps<TPayload = Record<string, unknown>> = {
  block: InteractionBlockSpec<TPayload>;
  dispatchAction: (
    action: InteractionActionSpec,
    options?: DispatchInteractionActionOptions,
  ) => Promise<void>;
  dismissBlock: (reason?: string) => Promise<void>;
  requestFollowup: (prompt: string, actionId?: string) => Promise<void>;
};

export type InteractionRenderer<TPayload = Record<string, unknown>> = (
  props: InteractionRendererProps<TPayload>,
) => ReactNode;

type AnyInteractionRenderer = (
  props: InteractionRendererProps<Record<string, unknown>>,
) => ReactNode;

const rendererRegistry = new Map<string, AnyInteractionRenderer>();
const templateRegistry = new Map<string, LearnedCardTemplate>();
const templateTypeIndex = new Map<string, string>();
const registryListeners = new Set<() => void>();
let registryVersion = 0;

function emitRegistryChange(): void {
  registryVersion += 1;
  for (const listener of registryListeners) {
    listener();
  }
}

export function subscribeInteractionRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

function getRegistryVersion(): number {
  return registryVersion;
}

/** 注册指定 `block.type` 的代码级渲染器，返回注销函数。 */
export function registerInteractionRenderer<TPayload = Record<string, unknown>>(
  type: string,
  renderer: InteractionRenderer<TPayload>,
): () => void {
  const normalized = type.trim();
  if (!normalized) {
    throw new TypeError("registerInteractionRenderer: type must be non-empty");
  }
  rendererRegistry.set(normalized, renderer as AnyInteractionRenderer);
  emitRegistryChange();
  return () => {
    if (rendererRegistry.get(normalized) === renderer) {
      rendererRegistry.delete(normalized);
      emitRegistryChange();
    }
  };
}

/** 按 `block.type` 注销已注册渲染器。 */
export function unregisterInteractionRenderer(type: string): boolean {
  const normalized = type.trim();
  const removed = rendererRegistry.delete(normalized);
  if (removed) emitRegistryChange();
  return removed;
}

/** 查找已注册的代码级渲染器。 */
export function getInteractionRenderer(
  type: string,
): InteractionRenderer | undefined {
  return rendererRegistry.get(type.trim());
}

/** 列出全部已注册的 `block.type` 名称。 */
export function listRegisteredInteractionTypes(): string[] {
  return Array.from(rendererRegistry.keys());
}

/** 注册经校验的声明式 `LearnedCardTemplate`，返回注销函数。 */
export function registerLearnedTemplate(
  template: LearnedCardTemplate,
): () => void {
  if (!isLearnedCardTemplate(template)) {
    throw new TypeError(
      "registerLearnedTemplate: invalid LearnedCardTemplate schema",
    );
  }
  const previous = templateRegistry.get(template.templateId);
  if (previous?.type) {
    const bound = templateTypeIndex.get(previous.type);
    if (bound === template.templateId) {
      templateTypeIndex.delete(previous.type);
    }
  }
  templateRegistry.set(template.templateId, template);
  if (template.type?.trim()) {
    templateTypeIndex.set(template.type.trim(), template.templateId);
  }
  emitRegistryChange();
  return () => {
    if (templateRegistry.get(template.templateId) === template) {
      unregisterLearnedTemplate(template.templateId);
    }
  };
}

/** 按 `templateId` 注销已注册的声明式模板。 */
export function unregisterLearnedTemplate(templateId: string): boolean {
  const existing = templateRegistry.get(templateId);
  if (!existing) return false;
  templateRegistry.delete(templateId);
  if (existing.type && templateTypeIndex.get(existing.type) === templateId) {
    templateTypeIndex.delete(existing.type);
  }
  emitRegistryChange();
  return true;
}

/** 按 `templateId`（或已绑定的 `template.type`）查找声明式模板。 */
export function getLearnedTemplate(
  templateIdOrType: string,
): LearnedCardTemplate | undefined {
  const direct = templateRegistry.get(templateIdOrType);
  if (direct) return direct;
  const mappedId = templateTypeIndex.get(templateIdOrType);
  return mappedId ? templateRegistry.get(mappedId) : undefined;
}

/** 列出全部已注册的声明式沉淀模板。 */
export function listLearnedTemplates(): LearnedCardTemplate[] {
  return Array.from(templateRegistry.values());
}

export type InteractionRuntimeContextValue = {
  dispatchInteractionAction: (
    event: InteractionActionEvent,
    sourceBlock?: InteractionBlockSpec,
  ) => Promise<void>;
  dismissBlock: (block: InteractionBlockSpec, reason?: string) => Promise<void>;
  requestFollowup: (
    block: InteractionBlockSpec,
    prompt: string,
    actionId?: string,
  ) => Promise<void>;
  notifyBlockDisplayed: (block: InteractionBlockSpec) => void;
  isActionPending: (blockId: string, actionId: string) => boolean;
  observationSink: InteractionObservationSink;
};

function safeObserve(fn: (() => void) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {
    // 被动观测槽永不阻断用户交互主链路
  }
}

const DEFAULT_RUNTIME: InteractionRuntimeContextValue = {
  dispatchInteractionAction: async (event, sourceBlock) => {
    safeObserve(() =>
      NOOP_INTERACTION_OBSERVATION_SINK.onActionTriggered(event),
    );
    if (event.actionKind === "followup" && event.followupText) {
      safeObserve(() =>
        NOOP_INTERACTION_OBSERVATION_SINK.onFollowupRequested({
          blockId: event.blockId,
          blockType: event.blockType,
          origin: event.origin,
          templateId: event.templateId,
          actionId: event.actionId,
          prompt: event.followupText ?? "",
          timestamp: event.timestamp,
        }),
      );
    }
    if (event.actionKind === "dismiss" && sourceBlock) {
      safeObserve(() =>
        NOOP_INTERACTION_OBSERVATION_SINK.onBlockDismissed(
          sourceBlock,
          "action",
        ),
      );
    }
  },
  dismissBlock: async (block, reason) => {
    safeObserve(() =>
      NOOP_INTERACTION_OBSERVATION_SINK.onBlockDismissed(block, reason),
    );
  },
  requestFollowup: async (block, prompt, actionId) => {
    safeObserve(() =>
      NOOP_INTERACTION_OBSERVATION_SINK.onFollowupRequested({
        blockId: block.id,
        blockType: block.type,
        origin: block.origin,
        templateId: block.templateId,
        actionId,
        prompt,
        timestamp: Date.now(),
      }),
    );
  },
  notifyBlockDisplayed: (block) => {
    safeObserve(() =>
      NOOP_INTERACTION_OBSERVATION_SINK.onBlockDisplayed(block),
    );
  },
  isActionPending: () => false,
  observationSink: NOOP_INTERACTION_OBSERVATION_SINK,
};

const InteractionRuntimeContext =
  createContext<InteractionRuntimeContextValue>(DEFAULT_RUNTIME);

export type InteractionRuntimeProviderProps = {
  children: ReactNode;
  onAction?: (event: InteractionActionEvent) => Promise<void> | void;
  onFollowup?: (event: InteractionFollowupEvent) => Promise<void> | void;
  onDismiss?: (
    block: InteractionBlockSpec,
    reason?: string,
  ) => Promise<void> | void;
  observationSink?: InteractionObservationSink;
  /** 动作处理器抛出异常时是否静默跳过错误 Toast（默认 false，走统一错误 Toast）。 */
  silentErrors?: boolean;
};

/** 统一交互运行时上下文：负责防连点动作派发、错误 Toast 兜底与可选被动观测槽注入。 */
export function InteractionRuntimeProvider({
  children,
  onAction,
  onFollowup,
  onDismiss,
  observationSink = NOOP_INTERACTION_OBSERVATION_SINK,
  silentErrors = false,
}: InteractionRuntimeProviderProps) {
  const inFlightRef = useRef<Set<string>>(new Set());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const handlersRef = useRef({
    onAction,
    onFollowup,
    onDismiss,
    observationSink,
    silentErrors,
  });
  handlersRef.current = {
    onAction,
    onFollowup,
    onDismiss,
    observationSink,
    silentErrors,
  };

  const setPendingFlag = useCallback((key: string, pending: boolean) => {
    setPendingKeys((prev) => {
      const has = prev.has(key);
      if (has === pending) return prev;
      const next = new Set(prev);
      if (pending) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const dispatchInteractionAction = useCallback(
    async (
      event: InteractionActionEvent,
      sourceBlock?: InteractionBlockSpec,
    ) => {
      const lockKey = `${event.blockId}:${event.actionId}`;
      if (inFlightRef.current.has(lockKey)) return;
      inFlightRef.current.add(lockKey);
      setPendingFlag(lockKey, true);
      try {
        const {
          onAction: actionHandler,
          onFollowup: followupHandler,
          onDismiss: dismissHandler,
          observationSink: sink,
        } = handlersRef.current;

        await actionHandler?.(event);
        safeObserve(() => sink.onActionTriggered?.(event));

        if (event.actionKind === "followup") {
          const prompt = event.followupText?.trim() || event.actionId;
          const followupEvent: InteractionFollowupEvent = {
            blockId: event.blockId,
            blockType: event.blockType,
            origin: event.origin,
            templateId: event.templateId,
            actionId: event.actionId,
            prompt,
            timestamp: event.timestamp,
          };
          await followupHandler?.(followupEvent);
          safeObserve(() => sink.onFollowupRequested?.(followupEvent));
        }

        if (event.actionKind === "dismiss" && sourceBlock) {
          await dismissHandler?.(sourceBlock, "action");
          safeObserve(() => sink.onBlockDismissed?.(sourceBlock, "action"));
        }
      } catch (thrown) {
        if (!handlersRef.current.silentErrors) {
          const message =
            thrown instanceof Error ? thrown.message : String(thrown);
          toast.error(`操作失败：${message}`);
        }
      } finally {
        inFlightRef.current.delete(lockKey);
        setPendingFlag(lockKey, false);
      }
    },
    [setPendingFlag],
  );

  const dismissBlock = useCallback(
    async (block: InteractionBlockSpec, reason?: string) => {
      const {
        onDismiss: dismissHandler,
        observationSink: sink,
        silentErrors: silent,
      } = handlersRef.current;
      try {
        await dismissHandler?.(block, reason);
        safeObserve(() => sink.onBlockDismissed?.(block, reason));
      } catch (thrown) {
        if (!silent) {
          const message =
            thrown instanceof Error ? thrown.message : String(thrown);
          toast.error(`忽略失败：${message}`);
        }
      }
    },
    [],
  );

  const requestFollowup = useCallback(
    async (block: InteractionBlockSpec, prompt: string, actionId?: string) => {
      const {
        onFollowup: followupHandler,
        observationSink: sink,
        silentErrors: silent,
      } = handlersRef.current;
      const followupEvent: InteractionFollowupEvent = {
        blockId: block.id,
        blockType: block.type,
        origin: block.origin,
        templateId: block.templateId,
        actionId,
        prompt,
        timestamp: Date.now(),
      };
      try {
        await followupHandler?.(followupEvent);
        safeObserve(() => sink.onFollowupRequested?.(followupEvent));
      } catch (thrown) {
        if (!silent) {
          const message =
            thrown instanceof Error ? thrown.message : String(thrown);
          toast.error(`发起追问失败：${message}`);
        }
      }
    },
    [],
  );

  const notifyBlockDisplayed = useCallback((block: InteractionBlockSpec) => {
    const sink = handlersRef.current.observationSink;
    safeObserve(() => sink.onBlockDisplayed?.(block));
  }, []);

  const isActionPending = useCallback(
    (blockId: string, actionId: string) =>
      pendingKeys.has(`${blockId}:${actionId}`),
    [pendingKeys],
  );

  const value = useMemo<InteractionRuntimeContextValue>(
    () => ({
      dispatchInteractionAction,
      dismissBlock,
      requestFollowup,
      notifyBlockDisplayed,
      isActionPending,
      observationSink,
    }),
    [
      dispatchInteractionAction,
      dismissBlock,
      requestFollowup,
      notifyBlockDisplayed,
      isActionPending,
      observationSink,
    ],
  );

  return (
    <InteractionRuntimeContext.Provider value={value}>
      {children}
    </InteractionRuntimeContext.Provider>
  );
}

/** 读取当前统一交互运行时上下文（未包裹 Provider 时自动回落至 no-op 观测槽）。 */
export function useInteractionRuntime(): InteractionRuntimeContextValue {
  return useContext(InteractionRuntimeContext);
}

function buildActionEvent(
  block: InteractionBlockSpec,
  action: InteractionActionSpec,
  options?: DispatchInteractionActionOptions,
): InteractionActionEvent {
  const actionKind: InteractionActionKind = action.kind ?? "trigger";
  return {
    blockId: block.id,
    blockType: block.type,
    actionId: action.id,
    actionKind,
    origin: block.origin,
    family: block.family,
    templateId: block.templateId,
    originTaskId: block.originTaskId,
    payload: action.payload,
    followupText:
      options?.followupText ??
      action.followupText ??
      (actionKind === "followup" ? action.label : undefined),
    formData: options?.formData,
    timestamp: Date.now(),
  };
}

const FAMILY_LABELS: Record<InteractionFamily, string> = {
  prose: "正文区块",
  "timeline-node": "过程节点",
  decision: "决策卡片",
  content: "内容卡片",
  media: "富媒体区块",
  pill: "交互胶囊",
  banner: "系统横幅",
};

const METRIC_TONE_COLOR: Record<LearnedMetricTone, string> = {
  default: "var(--ink-1)",
  accent: "var(--accent-ink)",
  success: "var(--sem-success)",
  warn: "var(--sem-warn)",
  danger: "var(--sem-danger)",
};

function actionToneStyle(
  tone: InteractionActionTone = "default",
): CSSProperties {
  switch (tone) {
    case "accent":
      return {
        background: "var(--accent)",
        color: "var(--ink-on-accent)",
        border: "1px solid transparent",
      };
    case "danger":
      return {
        background: "var(--sem-danger-soft)",
        color: "var(--sem-danger)",
        border: "1px solid var(--sem-danger-soft)",
      };
    case "ghost":
      return {
        background: "transparent",
        color: "var(--ink-3)",
        border: "1px solid transparent",
      };
    default:
      return {
        background: "var(--control-bg, var(--surface-solid-control))",
        color: "var(--ink-1)",
        border: "1px solid var(--line-strong)",
      };
  }
}

function widthTierStyle(
  widthTier: InteractionBlockSpec["widthTier"],
): CSSProperties {
  return {
    width: "100%",
    maxWidth:
      widthTier === "full"
        ? "100%"
        : "min(100%, var(--chat-card-sub-w, 560px))",
  };
}

function cardContainerStyle(
  widthTier: InteractionBlockSpec["widthTier"],
): CSSProperties {
  return {
    ...widthTierStyle(widthTier),
    borderRadius: "var(--r-card, var(--r-bubble, 16px))",
    padding: "14px 16px",
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    border: "1px solid var(--card-border, var(--line))",
    background: "var(--card-bg, var(--surface-solid-bubble))",
    color: "var(--ink-1)",
  };
}

function OriginAttributionRow({ block }: { block: InteractionBlockSpec }) {
  if (!block.originTaskTitle && !block.replyToExcerpt) return null;
  return (
    <div
      className="decision-origin-row"
      data-slot="origin-attribution"
      style={{
        display: "flex",
        alignItems: "center",
        gap: "6px",
        paddingBottom: "8px",
        borderBottom: "1px solid var(--line)",
        fontSize: "11.5px",
        color: "var(--ink-4)",
        minWidth: 0,
      }}
    >
      <svg
        aria-hidden="true"
        fill="none"
        height="14"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.6"
        style={{ flexShrink: 0, color: "var(--ink-4)" }}
        viewBox="0 0 16 16"
        width="14"
      >
        <path d="M4 3v5a3 3 0 0 0 3 3h5" />
        <path d="M9.5 8.5 12 11l-2.5 2.5" />
      </svg>
      <span
        style={{
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {block.originTaskTitle
          ? `来自后台任务「${block.originTaskTitle}」`
          : ""}
        {block.originTaskTitle && block.replyToExcerpt ? " · " : ""}
        {block.replyToExcerpt ? `对应「${block.replyToExcerpt}」` : ""}
      </span>
    </div>
  );
}

function ActionButtonRow({
  block,
  actions,
  getFormData,
}: {
  block: InteractionBlockSpec;
  actions: readonly InteractionActionSpec[];
  getFormData?: () => Record<string, unknown>;
}) {
  const runtime = useInteractionRuntime();
  if (actions.length === 0) return null;

  return (
    <div
      className="btn-row"
      data-slot="interaction-actions"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "8px",
      }}
    >
      {actions.map((action) => {
        const pending = runtime.isActionPending(block.id, action.id);
        const kind = action.kind ?? "trigger";
        const expiredDisabled =
          block.lifecycle === "expired" &&
          kind !== "followup" &&
          kind !== "navigate";
        const disabled = Boolean(action.disabled || pending || expiredDisabled);

        return (
          <button
            data-action-id={action.id}
            data-action-kind={kind}
            data-pending={pending ? "true" : undefined}
            data-tone={action.tone ?? "default"}
            disabled={disabled}
            key={action.id}
            onClick={() => {
              const event = buildActionEvent(block, action, {
                formData: getFormData?.(),
              });
              void runtime.dispatchInteractionAction(event, block);
            }}
            style={{
              ...actionToneStyle(action.tone),
              height: "30px",
              padding: "0 12px",
              borderRadius: "var(--r-sm, 10px)",
              fontSize: "12.5px",
              fontWeight: 500,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "6px",
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.55 : 1,
              outlineColor: "var(--focus-line)",
            }}
            type="button"
          >
            {action.label}
          </button>
        );
      })}
    </div>
  );
}

function extractChecklistDefaults(
  sections: readonly LearnedCardSection[],
): Record<string, boolean> {
  const defaults: Record<string, boolean> = {};
  for (const section of sections) {
    if (section.kind !== "checklist") continue;
    for (const item of section.items) {
      defaults[item.id] = Boolean(item.checked);
    }
  }
  return defaults;
}

function renderListItemsWithStableKeys(
  sectionId: string,
  items: readonly string[],
): Array<{ key: string; text: string }> {
  const counts = new Map<string, number>();
  return items.map((text) => {
    const seen = (counts.get(text) ?? 0) + 1;
    counts.set(text, seen);
    return { key: `${sectionId}:${text}:${seen}`, text };
  });
}

function renderKvEntriesWithStableKeys(
  sectionId: string,
  entries: ReadonlyArray<{ key: string; value: string }>,
): Array<{ reactKey: string; label: string; value: string }> {
  const counts = new Map<string, number>();
  return entries.map((entry) => {
    const seen = (counts.get(entry.key) ?? 0) + 1;
    counts.set(entry.key, seen);
    return {
      reactKey: `${sectionId}:${entry.key}:${seen}`,
      label: entry.key,
      value: entry.value,
    };
  });
}

export type DeclarativeTemplateCardProps = {
  block: InteractionBlockSpec;
  template: LearnedCardTemplate;
  className?: string;
  /** 内部使用：由 InteractionBlockRenderer 托管展示观测时传 false，避免重复触发 onBlockDisplayed。 */
  notifyDisplayed?: boolean;
};

/**
 * 声明式沉淀卡片渲染器（严格对齐 `visual_spec.md` `LearnedCardTemplate` 规格）：
 * `header`（含 `origin: "learned"` 轻胶囊）+ `metrics`（3 列 `12px` inset）+
 * `sections`（text / list / 可交互 checklist / kv）+ `actions`（走统一动作派发）。
 */
export function DeclarativeTemplateCard({
  block,
  template,
  className,
  notifyDisplayed = true,
}: DeclarativeTemplateCardProps) {
  const runtime = useInteractionRuntime();
  const blockRef = useRef(block);
  blockRef.current = block;

  useExternalConnection(notifyDisplayed ? block.id : null, () => {
    runtime.notifyBlockDisplayed(blockRef.current);
  });

  const checklistDefaults = useMemo(
    () => extractChecklistDefaults(template.sections),
    [template.sections],
  );

  const [overrideState, setOverrideState] = useState<{
    blockId: string;
    values: Record<string, boolean>;
  }>(() => ({ blockId: block.id, values: {} }));

  const checkedMap = useMemo(() => {
    const activeOverrides =
      overrideState.blockId === block.id ? overrideState.values : {};
    return { ...checklistDefaults, ...activeOverrides };
  }, [block.id, checklistDefaults, overrideState]);

  const toggleChecklistItem = useCallback(
    (itemId: string) => {
      setOverrideState((prev) => {
        const base = prev.blockId === block.id ? prev.values : {};
        const current = base[itemId] ?? checklistDefaults[itemId] ?? false;
        return {
          blockId: block.id,
          values: { ...base, [itemId]: !current },
        };
      });
    },
    [block.id, checklistDefaults],
  );

  const getFormData = useCallback((): Record<string, unknown> => {
    const checkedIds = Object.entries(checkedMap)
      .filter(([, checked]) => checked)
      .map(([id]) => id);
    return {
      checklist: checkedMap,
      checkedIds,
    };
  }, [checkedMap]);

  const resolvedOrigin = block.origin ?? template.origin ?? "learned";
  const resolvedSurface =
    template.surface ?? (block.surface === "bare" ? "bubble" : block.surface);
  const resolvedWidthTier = block.widthTier ?? template.widthTier;
  const resolvedActions = block.actions ?? template.actions ?? [];
  const badgeText =
    template.header.badge ??
    (resolvedOrigin === "learned"
      ? 'origin: "learned"'
      : `origin: "${resolvedOrigin}"`);

  return (
    <section
      className={cn("u-card learned-card", className)}
      data-block-id={block.id}
      data-block-type={block.type}
      data-family={template.family}
      data-lifecycle={block.lifecycle}
      data-origin={resolvedOrigin}
      data-surface={resolvedSurface}
      data-template-id={template.templateId}
      data-testid="declarative-template-card"
      data-width-tier={resolvedWidthTier}
      style={cardContainerStyle(resolvedWidthTier)}
    >
      <OriginAttributionRow block={block} />

      {/* Header 槽位（含 origin 轻胶囊） */}
      <div
        className="u-card-head"
        data-slot="learned-header"
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: "10px",
        }}
      >
        <div
          className="u-card-title-row"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "9px",
            minWidth: 0,
            flex: 1,
          }}
        >
          <span
            aria-hidden="true"
            className="u-card-icon"
            style={{
              width: "26px",
              height: "26px",
              borderRadius: "var(--r-8, 8px)",
              background: "var(--accent-soft)",
              color: "var(--accent-ink)",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <svg
              aria-hidden="true"
              fill="none"
              height="14"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              viewBox="0 0 24 24"
              width="14"
            >
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
            </svg>
          </span>
          <div style={{ minWidth: 0 }}>
            <div
              className="u-card-title"
              style={{
                fontSize: "14px",
                fontWeight: 600,
                lineHeight: 1.35,
                color: "var(--ink-1)",
              }}
            >
              {template.header.title}
            </div>
            {template.header.subtitle ? (
              <div
                className="u-card-sub"
                style={{
                  fontSize: "12px",
                  lineHeight: 1.45,
                  color: "var(--ink-4)",
                  marginTop: "2px",
                }}
              >
                {template.header.subtitle}
              </div>
            ) : null}
          </div>
        </div>
        <span
          className="origin-badge"
          data-slot="origin-badge"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            padding: "2px 8px",
            borderRadius: "var(--r-pill, 999px)",
            background: "var(--accent-soft)",
            color: "var(--accent-ink)",
            fontFamily: "var(--font-code)",
            fontSize: "11px",
            fontWeight: 600,
            flexShrink: 0,
          }}
        >
          {badgeText}
        </span>
      </div>

      {/* Metrics 槽位（3 列 12px inset） */}
      {template.metrics && template.metrics.length > 0 ? (
        <div
          className="learned-metrics"
          data-slot="learned-metrics"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
            gap: "8px",
          }}
        >
          {template.metrics.map((metric: LearnedCardMetric) => (
            <div
              className="learned-metric-cell"
              data-metric-id={metric.id}
              data-surface="inset"
              key={metric.id}
              style={{
                padding: "8px 10px",
                borderRadius: "var(--r-12, 12px)",
                background:
                  "var(--inset-bg, var(--inset-soft, var(--surface-solid-inset)))",
                border: "1px solid var(--inset-border, var(--line))",
              }}
            >
              <div
                className="learned-metric-val"
                style={{
                  fontSize: "16px",
                  fontWeight: 700,
                  lineHeight: 1.3,
                  color: METRIC_TONE_COLOR[metric.tone ?? "default"],
                }}
              >
                {metric.value}
              </div>
              <div
                className="learned-metric-lbl"
                style={{
                  fontSize: "11px",
                  lineHeight: 1.4,
                  color: "var(--ink-4)",
                  marginTop: "2px",
                }}
              >
                {metric.label}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* Sections 槽位（text / list / checklist / kv） */}
      {template.sections.length > 0 ? (
        <div
          data-slot="learned-sections"
          style={{ display: "flex", flexDirection: "column", gap: "8px" }}
        >
          {template.sections.map((section) => (
            <div
              data-section-id={section.id}
              data-section-kind={section.kind}
              key={section.id}
              style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            >
              {section.title ? (
                <div
                  style={{
                    fontSize: "12px",
                    fontWeight: 600,
                    color: "var(--ink-3)",
                  }}
                >
                  {section.title}
                </div>
              ) : null}

              {section.kind === "text" ? (
                <p
                  style={{
                    margin: 0,
                    fontSize: "13px",
                    lineHeight: 1.55,
                    color: "var(--ink-2)",
                  }}
                >
                  {section.body}
                </p>
              ) : null}

              {section.kind === "list" ? (
                <ul
                  style={{
                    margin: 0,
                    paddingLeft: "18px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                    fontSize: "13px",
                    lineHeight: 1.5,
                    color: "var(--ink-2)",
                  }}
                >
                  {renderListItemsWithStableKeys(section.id, section.items).map(
                    (entry) => (
                      <li key={entry.key}>{entry.text}</li>
                    ),
                  )}
                </ul>
              ) : null}

              {section.kind === "checklist" ? (
                <div
                  className="learned-checklist"
                  data-slot="learned-checklist"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "5px",
                  }}
                >
                  {section.items.map((item) => {
                    const checked = Boolean(checkedMap[item.id]);
                    return (
                      <button
                        aria-pressed={checked}
                        className="learned-check-item"
                        data-checked={checked ? "true" : "false"}
                        data-checklist-item-id={item.id}
                        key={item.id}
                        onClick={() => toggleChecklistItem(item.id)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "8px",
                          padding: "7px 10px",
                          borderRadius: "var(--r-sm, 10px)",
                          border: "1px solid var(--line)",
                          background: "transparent",
                          textAlign: "left",
                          cursor: "pointer",
                          fontSize: "13px",
                          color: checked ? "var(--ink-4)" : "var(--ink-1)",
                          textDecoration: checked ? "line-through" : "none",
                          outlineColor: "var(--focus-line)",
                        }}
                        type="button"
                      >
                        <span
                          aria-hidden="true"
                          className="learned-box"
                          style={{
                            width: "16px",
                            height: "16px",
                            borderRadius: "5px",
                            border: checked
                              ? "1.5px solid var(--sem-success)"
                              : "1.5px solid var(--line-strong)",
                            background: checked
                              ? "var(--sem-success)"
                              : "transparent",
                            color: "var(--ink-on-accent)",
                            display: "grid",
                            placeItems: "center",
                            flexShrink: 0,
                            fontSize: "10px",
                            lineHeight: 1,
                          }}
                        >
                          {checked ? "✓" : ""}
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          {item.label}
                          {item.detail ? (
                            <span
                              style={{
                                display: "block",
                                fontSize: "11.5px",
                                color: "var(--ink-4)",
                                textDecoration: "none",
                              }}
                            >
                              {item.detail}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}

              {section.kind === "kv" ? (
                <dl
                  data-surface="inset"
                  style={{
                    margin: 0,
                    padding: "8px 10px",
                    borderRadius: "var(--r-12, 12px)",
                    background:
                      "var(--inset-bg, var(--inset-soft, var(--surface-solid-inset)))",
                    border: "1px solid var(--inset-border, var(--line))",
                    display: "grid",
                    gridTemplateColumns: "minmax(88px, auto) minmax(0, 1fr)",
                    gap: "6px 12px",
                    fontSize: "12.5px",
                  }}
                >
                  {renderKvEntriesWithStableKeys(
                    section.id,
                    section.entries,
                  ).map((entry) => (
                    <div key={entry.reactKey} style={{ display: "contents" }}>
                      <dt style={{ color: "var(--ink-4)", margin: 0 }}>
                        {entry.label}
                      </dt>
                      <dd
                        style={{
                          color: "var(--ink-1)",
                          margin: 0,
                          fontWeight: 500,
                          wordBreak: "break-word",
                        }}
                      >
                        {entry.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {/* Actions 槽位（统一动作派发） */}
      <ActionButtonRow
        actions={resolvedActions}
        block={block}
        getFormData={getFormData}
      />
    </section>
  );
}

function summarizePayloadValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") {
    return value.length > 160 ? `${value.slice(0, 159)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `${value.length} 项`;
  }
  if (typeof value === "object") {
    try {
      const encoded = JSON.stringify(value);
      if (!encoded) return "[对象]";
      return encoded.length > 120 ? `${encoded.slice(0, 119)}…` : encoded;
    } catch {
      return "[对象]";
    }
  }
  return String(value);
}

function extractFallbackSummary(payload: unknown): {
  title?: string;
  summary?: string;
  entries: Array<{ key: string; value: string }>;
} {
  if (typeof payload === "string") {
    return { summary: summarizePayloadValue(payload), entries: [] };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      summary:
        payload === undefined ? undefined : summarizePayloadValue(payload),
      entries: [],
    };
  }
  const record = payload as Record<string, unknown>;
  const title =
    typeof record.title === "string" && record.title.trim()
      ? record.title.trim()
      : undefined;
  const rawSummary =
    typeof record.summary === "string"
      ? record.summary
      : typeof record.description === "string"
        ? record.description
        : typeof record.text === "string"
          ? record.text
          : undefined;
  const summary = rawSummary?.trim()
    ? summarizePayloadValue(rawSummary.trim())
    : undefined;

  const skipKeys = new Set(["title", "summary", "description", "text"]);
  const entries = Object.entries(record)
    .filter(([key, val]) => !skipKeys.has(key) && val !== undefined)
    .slice(0, 6)
    .map(([key, val]) => ({
      key,
      value: summarizePayloadValue(val),
    }));

  return { title, summary, entries };
}

export type FallbackInteractionCardProps = {
  block: InteractionBlockSpec;
  className?: string;
  notifyDisplayed?: boolean;
};

/**
 * 未知/未注册未来交互卡片的安全降级渲染器（铁律 B）。
 * 严格按 `family` + `widthTier` 渲染结构化摘要与可用动作，绝不白屏或破版。
 */
export function FallbackInteractionCard({
  block,
  className,
  notifyDisplayed = true,
}: FallbackInteractionCardProps) {
  const runtime = useInteractionRuntime();
  const blockRef = useRef(block);
  blockRef.current = block;

  useExternalConnection(notifyDisplayed ? block.id : null, () => {
    runtime.notifyBlockDisplayed(blockRef.current);
  });

  const { title, summary, entries } = useMemo(
    () => extractFallbackSummary(block.payload),
    [block.payload],
  );
  const surface = block.surface === "bare" ? "inset" : block.surface;
  const familyLabel = FAMILY_LABELS[block.family];

  return (
    <section
      className={cn("u-card fallback-interaction-card", className)}
      data-block-id={block.id}
      data-block-type={block.type}
      data-fallback="true"
      data-family={block.family}
      data-lifecycle={block.lifecycle}
      data-origin={block.origin}
      data-surface={surface}
      data-testid="fallback-interaction-card"
      data-width-tier={block.widthTier}
      style={cardContainerStyle(block.widthTier)}
    >
      <OriginAttributionRow block={block} />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            minWidth: 0,
          }}
        >
          <span
            style={{
              fontSize: "13.5px",
              fontWeight: 600,
              color: "var(--ink-1)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {title ?? familyLabel}
          </span>
          <span
            style={{
              padding: "1px 7px",
              borderRadius: "var(--r-pill, 999px)",
              background:
                "var(--inset-bg, var(--inset-soft, var(--surface-solid-inset)))",
              border: "1px solid var(--inset-border, var(--line))",
              color: "var(--ink-4)",
              fontSize: "11px",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {familyLabel}
          </span>
        </div>
        <code
          style={{
            fontFamily: "var(--font-code)",
            fontSize: "11px",
            padding: "2px 7px",
            borderRadius: "var(--r-pill, 999px)",
            background: "var(--accent-soft)",
            color: "var(--accent-ink)",
            flexShrink: 0,
          }}
        >
          {block.type}
        </code>
      </div>

      {summary ? (
        <p
          style={{
            margin: 0,
            fontSize: "13px",
            lineHeight: 1.55,
            color: "var(--ink-2)",
          }}
        >
          {summary}
        </p>
      ) : null}

      {entries.length > 0 ? (
        <dl
          data-surface="inset"
          style={{
            margin: 0,
            padding: "8px 10px",
            borderRadius: "var(--r-12, 12px)",
            background:
              "var(--inset-bg, var(--inset-soft, var(--surface-solid-inset)))",
            border: "1px solid var(--inset-border, var(--line))",
            display: "grid",
            gridTemplateColumns: "minmax(84px, auto) minmax(0, 1fr)",
            gap: "5px 10px",
            fontSize: "12px",
          }}
        >
          {entries.map((entry) => (
            <div key={entry.key} style={{ display: "contents" }}>
              <dt
                style={{
                  margin: 0,
                  color: "var(--ink-4)",
                  fontFamily: "var(--font-code)",
                }}
              >
                {entry.key}
              </dt>
              <dd
                style={{
                  margin: 0,
                  color: "var(--ink-2)",
                  wordBreak: "break-word",
                }}
              >
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {!summary && entries.length === 0 ? (
        <div style={{ fontSize: "12px", color: "var(--ink-4)" }}>
          未注册交互类型（schema v{block.schemaVersion}
          ），已安全降级为摘要视图。
        </div>
      ) : null}

      {block.actions && block.actions.length > 0 ? (
        <ActionButtonRow actions={block.actions} block={block} />
      ) : null}
    </section>
  );
}

function resolveInlineTemplate(
  payload: unknown,
): LearnedCardTemplate | undefined {
  if (isLearnedCardTemplate(payload)) return payload;
  if (
    payload &&
    typeof payload === "object" &&
    "template" in payload &&
    isLearnedCardTemplate((payload as { template?: unknown }).template)
  ) {
    return (payload as { template: LearnedCardTemplate }).template;
  }
  return undefined;
}

export type InteractionBlockRendererProps = {
  block: InteractionBlockSpec;
  className?: string;
};

/**
 * 统一交互区块分发入口：
 * 1. 优先命中已注册代码级渲染器（`registerInteractionRenderer`）；
 * 2. 其次命中已注册或内联的声明式模板（`registerLearnedTemplate` -> `DeclarativeTemplateCard`）；
 * 3. 未注册未来卡片自动降级至 `FallbackInteractionCard`；
 * 同时通过 `useExternalConnection` 触发 `InteractionObservationSink.onBlockDisplayed`。
 */
export function InteractionBlockRenderer({
  block,
  className,
}: InteractionBlockRendererProps) {
  useSyncExternalStore(
    subscribeInteractionRegistry,
    getRegistryVersion,
    getRegistryVersion,
  );
  const runtime = useInteractionRuntime();
  const blockRef = useRef(block);
  blockRef.current = block;

  useExternalConnection(block.id, () => {
    runtime.notifyBlockDisplayed(blockRef.current);
  });

  const dispatchAction = useCallback(
    (
      action: InteractionActionSpec,
      options?: DispatchInteractionActionOptions,
    ) =>
      runtime.dispatchInteractionAction(
        buildActionEvent(blockRef.current, action, options),
        blockRef.current,
      ),
    [runtime],
  );

  const dismissBlock = useCallback(
    (reason?: string) => runtime.dismissBlock(blockRef.current, reason),
    [runtime],
  );

  const requestFollowup = useCallback(
    (prompt: string, actionId?: string) =>
      runtime.requestFollowup(blockRef.current, prompt, actionId),
    [runtime],
  );

  const customRenderer = getInteractionRenderer(block.type);
  if (customRenderer) {
    return customRenderer({
      block,
      dispatchAction,
      dismissBlock,
      requestFollowup,
    });
  }

  const template =
    (block.templateId ? getLearnedTemplate(block.templateId) : undefined) ??
    getLearnedTemplate(block.type) ??
    resolveInlineTemplate(block.payload);

  if (template) {
    return (
      <DeclarativeTemplateCard
        block={block}
        className={className}
        notifyDisplayed={false}
        template={template}
      />
    );
  }

  return (
    <FallbackInteractionCard
      block={block}
      className={className}
      notifyDisplayed={false}
    />
  );
}
