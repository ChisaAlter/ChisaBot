import {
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
import {
  type InteractionActionEvent,
  type InteractionActionKind,
  type InteractionActionSpec,
  type InteractionBlockSpec,
  type InteractionFollowupEvent,
  type InteractionObservationSink,
  NOOP_INTERACTION_OBSERVATION_SINK,
} from "../../../../shared/interaction-protocol";

/**
 * ChisaBot 统一交互区块注册表与运行时派发上下文：
 * - 内置/技能/MCP 卡片通过 {@link registerInteractionRenderer} 统一挂载；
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

export type InteractionBlockRendererProps = {
  block: InteractionBlockSpec;
};

/**
 * 统一交互区块分发入口：命中已注册代码级渲染器（`registerInteractionRenderer`），
 * 并通过 `useExternalConnection` 触发 `InteractionObservationSink.onBlockDisplayed`。
 */
export function InteractionBlockRenderer({
  block,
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
  if (!customRenderer) return null;

  return customRenderer({
    block,
    dispatchAction,
    dismissBlock,
    requestFollowup,
  });
}
