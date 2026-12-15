import { useReducedMotion } from "motion/react";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  IDLE_MODEL_PICKER_OPEN_REQUEST,
  type ModelPickerOpenRequest,
} from "@/components/agents/model-picker";
import { useGlassSweep } from "@/components/ui/liquid-glass";
import { useTimeout, useWindowEvent } from "@/hooks";
import { DURATION_MS } from "@/lib/motion";
import {
  COMPOSER_EXPANDED_KEY,
  EXPAND_COMPOSER_EVENT,
  readComposerExpanded,
} from "./composer-helpers";

type UseComposerExpansionParams = {
  compact: boolean;
};

export function useComposerExpansion(params: UseComposerExpansionParams) {
  const { compact } = params;

  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitInFlight = useRef(false);
  /**
   * 日常收起的横条 ⇄ 完整工具栏（只对 compact 分支生效；hero 输入框没有收起态）。
   * 状态是全局偏好：一次展开对所有 compact 输入框生效、跨刷新保留。
   */
  const [expanded, setExpandedState] = useState(readComposerExpanded);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  /**
   * 收起横条 ⇄ 展开卡片共用同一棵 `<form>` 与 `<PromptArea>`，仅在形态切换期间短暂挂
   * `data-morphing` 暂停液态玻璃重算（`glass-hold`），不再卸载编辑器或触发闪暗补间。
   */
  const [morphing, setMorphing] = useState(false);
  const modelPickerSeqRef = useRef(0);
  const [modelPickerOpenRequestId, setModelPickerOpenRequestId] = useState(0);
  const consumeModelPickerOpenRequest = useCallback(
    () => setModelPickerOpenRequestId(0),
    [],
  );
  const modelPickerOpenRequest = useMemo<ModelPickerOpenRequest>(
    () =>
      modelPickerOpenRequestId > 0
        ? {
            requestId: modelPickerOpenRequestId,
            consume: consumeModelPickerOpenRequest,
          }
        : IDLE_MODEL_PICKER_OPEN_REQUEST,
    [modelPickerOpenRequestId, consumeModelPickerOpenRequest],
  );
  const reduceMotion = useReducedMotion();
  const { sweeping, triggerSweep } = useGlassSweep();
  useTimeout(() => setMorphing(false), morphing ? DURATION_MS.normal : null);
  const setExpanded = useCallback(
    (next: boolean) => {
      if (!next) setModelPickerOpenRequestId(0);
      if (next === expandedRef.current) return;
      if (!reduceMotion) setMorphing(true);
      setExpandedState(next);
      try {
        window.localStorage.setItem(COMPOSER_EXPANDED_KEY, next ? "1" : "0");
      } catch {
        /* 存储不可用时只影响本次挂载，不挡切换。 */
      }
    },
    [reduceMotion],
  );
  useWindowEvent(EXPAND_COMPOSER_EVENT, () => {
    if (compact) setExpanded(true);
  });

  return {
    expanded,
    isSubmitting,
    modelPickerOpenRequest,
    modelPickerSeqRef,
    morphing,
    setExpanded,
    setIsSubmitting,
    setModelPickerOpenRequestId,
    submitInFlight,
    sweeping,
    triggerSweep,
  };
}
