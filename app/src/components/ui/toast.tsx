import {
  IconAlertTriangle,
  IconCircleCheck,
  IconInfoCircle,
  IconX,
} from "@tabler/icons-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useDocumentEvent, useElementEvent } from "@/hooks/use-dom-events";
import { useT } from "@/lib/i18n";
import { presentUserError } from "@/lib/user-error";

/**
 * A small glass toast stack. Module-level so any handler can say "已保存" without threading a
 * context through; `<Toaster />` is mounted once at the root.
 */
type ToastKind = "success" | "error" | "info";
type ToastAction = { label: string; onClick: () => void };
type ToastItem = {
  id: number;
  kind: ToastKind;
  text: string;
  duration: number;
  leaving?: boolean;
  action?: ToastAction;
};

const EXIT_ANIMATION_MS = 180;

let items: ToastItem[] = [];
let nextId = 1;
const leavingTimers = new Map<number, number>();
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};

function clearLeavingTimer(id: number) {
  const timer = leavingTimers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    leavingTimers.delete(id);
  }
}

function dismiss(id: number) {
  const existing = items.find((item) => item.id === id);
  if (!existing || existing.leaving) return;
  items = items.map((item) =>
    item.id === id ? { ...item, leaving: true } : item,
  );
  emit();
  clearLeavingTimer(id);
  const timer = window.setTimeout(() => {
    leavingTimers.delete(id);
    items = items.filter((item) => item.id !== id);
    emit();
  }, EXIT_ANIMATION_MS);
  leavingTimers.set(id, timer);
}

function push(
  kind: ToastKind,
  text: string,
  duration = kind === "error" ? 5200 : 2600,
  action?: ToastAction,
) {
  const id = nextId++;
  // Same sentence twice in a row is one toast, not a stack of identical ones. 带按钮的提示（撤销等）
  // 每条各自对应一次操作，不参与文案去重，也不会被挤掉——否则还在倒计时的删除就没法撤销了。
  const kept = action
    ? items
    : items.filter((item) => {
        const keep = Boolean(item.action) || item.text !== text;
        if (!keep) clearLeavingTimer(item.id);
        return keep;
      });
  const next: ToastItem[] = [...kept, { id, kind, text, duration, action }];
  const plain = next.filter((item) => !item.action);
  const dropPlain = new Set(
    plain.slice(0, Math.max(0, plain.length - 4)).map((item) => item.id),
  );
  for (const dropId of dropPlain) clearLeavingTimer(dropId);
  items = next.filter((item) => !dropPlain.has(item.id));
  emit();
  return id;
}

/** 改一条还在的提示的文案（合并提示里的条数变化，CB-111）。 */
function update(id: number, text: string) {
  if (!items.some((item) => item.id === id)) return;
  items = items.map((item) => (item.id === id ? { ...item, text } : item));
  emit();
}

/** 这条提示还在屏幕上（没关、没在退场）。 */
function isOpen(id: number) {
  return items.some((item) => item.id === id && !item.leaving);
}

type ToastErrorOptions = {
  fallback?: string;
  prefix?: string;
  action?: ToastAction;
  duration?: number;
};

function pushError(text: string, action?: ToastAction, duration?: number) {
  let id = 0;
  id = push(
    "error",
    text,
    duration,
    action
      ? {
          label: action.label,
          onClick: () => {
            dismiss(id);
            action.onClick();
          },
        }
      : undefined,
  );
  return id;
}

export const toast = {
  success: (text: string) => push("success", text),
  error: (text: string, action?: ToastAction, duration?: number) =>
    pushError(text, action, duration),
  /** 将任意异常通过共享错误格式化器转为平实中文错误提示，避免暴露原始堆栈或协议细节。 */
  fromError: (
    error: unknown,
    fallbackOrOptions?: string | ToastErrorOptions,
  ) => {
    const opts: ToastErrorOptions =
      typeof fallbackOrOptions === "string"
        ? { fallback: fallbackOrOptions }
        : (fallbackOrOptions ?? {});
    const presented = presentUserError(
      error,
      opts.fallback ? { fallback: opts.fallback } : undefined,
    );
    const text =
      opts.prefix && !presented.summary.startsWith(opts.prefix)
        ? `${opts.prefix}：${presented.summary}`
        : presented.summary;
    return pushError(text, opts.action, opts.duration);
  },
  info: (text: string) => push("info", text),
  /**
   * 撤销型提示（DESIGN.md §34.6）：删除等操作先在界面上完成，再给一个带「撤销」的提示，默认 8 秒。
   * 不往列表里插一张「已删除」卡片——那会把下面的内容整体挤下去。
   */
  undo: (text: string, onUndo: () => void, duration = 8000) => {
    let id = 0;
    id = push("info", text, duration, {
      label: "撤销",
      onClick: () => {
        dismiss(id);
        onUndo();
      },
    });
    return id;
  },
  /** 带一个按钮的提示（定时任务结果的「查看」，DESIGN.md §55）。 */
  action: (
    text: string,
    label: string,
    onClick: () => void,
    duration = 8000,
  ) => {
    let id = 0;
    id = push("info", text, duration, {
      label,
      onClick: () => {
        dismiss(id);
        onClick();
      },
    });
    return id;
  },
  dismiss,
  update,
  isOpen,
};

/** 清空所有提示（只给测试用：模块级状态，同进程跑多个测试文件时不串）。 */
export function resetToastsForTest() {
  for (const timer of leavingTimers.values()) {
    window.clearTimeout(timer);
  }
  leavingTimers.clear();
  items = [];
  emit();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => items;

const ICONS = {
  success: IconCircleCheck,
  error: IconAlertTriangle,
  info: IconInfoCircle,
} as const;

function ToastEntry({ item }: { item: ToastItem }) {
  const t = useT();
  const Icon = ICONS[item.kind];
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pageHidden, setPageHidden] = useState(
    () =>
      typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const remainingRef = useRef(item.duration);

  useDocumentEvent("visibilitychange", () => {
    setPageHidden(document.visibilityState === "hidden");
  });

  useElementEvent(rowRef, "pointerenter", (event) => {
    if (event.pointerType === "touch") return;
    setHovered(true);
  });

  useElementEvent(rowRef, "pointerleave", (event) => {
    if (event.pointerType === "touch") return;
    setHovered(false);
  });

  useElementEvent(
    rowRef,
    "focus",
    () => {
      setFocused(true);
    },
    true,
  );

  useElementEvent(
    rowRef,
    "blur",
    (event) => {
      const next = event.relatedTarget as Node | null;
      if (next && rowRef.current?.contains(next)) return;
      setFocused(false);
    },
    true,
  );

  // duration 为 Infinity：不自动消失，由调用方 dismiss（合并的「全部撤销」提示，CB-111）。
  const timed = Number.isFinite(item.duration);
  const paused = hovered || focused || pageHidden;

  useLayoutEffect(() => {
    if (!timed || item.leaving || paused) return;
    const delay = Math.max(0, remainingRef.current);
    if (delay <= 0) {
      dismiss(item.id);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setTimeout(() => {
      remainingRef.current = 0;
      dismiss(item.id);
    }, delay);

    return () => {
      window.clearTimeout(timer);
      const elapsed = Math.max(0, Date.now() - startedAt);
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [item.id, item.leaving, paused, timed]);

  return (
    <div
      className="glass-toast"
      data-kind={item.kind}
      data-leaving={item.leaving ? "true" : undefined}
      data-paused={timed && !item.leaving && paused ? "true" : undefined}
      data-surface="elevated"
      ref={rowRef}
      role={item.kind === "error" ? "alert" : "status"}
    >
      <Icon className="glass-toast-icon size-4 shrink-0" />
      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
        {item.text}
      </span>
      {item.action ? (
        <button
          className="glass-toast-action shrink-0 whitespace-nowrap"
          onClick={item.action.onClick}
          type="button"
        >
          {item.action.label}
        </button>
      ) : null}
      <button
        aria-label={t("toast.closeAria")}
        className="glass-toast-close shrink-0"
        onClick={() => dismiss(item.id)}
        type="button"
      >
        <IconX className="size-[var(--icon-sm)]" />
      </button>
    </div>
  );
}

export function Toaster({ pathname }: { pathname?: string } = {}) {
  const t = useT();
  const list = useSyncExternalStore(subscribe, snapshot, snapshot);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const clear = () => {
      el.style.removeProperty("--toast-bottom");
      el.removeAttribute("data-chat");
    };
    if (pathname && /^\/(settings|admin)(\/|$)/.test(pathname)) {
      clear();
      return;
    }
    let box: HTMLElement | null = null;
    let target: HTMLElement | null = null;
    let ro: ResizeObserver | null = null;
    let visibilityObserver: MutationObserver | null = null;
    const findComposer = () => {
      const boxes = [
        ...document.querySelectorAll<HTMLElement>(
          ".chat-composer-box, .group-chat-composer-box",
        ),
      ];
      const next =
        boxes.find((item) => !item.closest('[data-visible="false"]')) ??
        boxes[0] ??
        null;
      if (!next) return null;
      const visible = next.matches(".group-chat-composer-box")
        ? (next.querySelector<HTMLElement>("form") ?? next)
        : (next.querySelector<HTMLElement>(".glass-composer") ?? next);
      return { box: next, target: visible };
    };
    const update = () => {
      if (!box?.isConnected || !target?.isConnected) {
        clear();
        return;
      }
      const rect = target.getBoundingClientRect();
      if (rect.height <= 0 || box.closest('[data-visible="false"]')) {
        clear();
        return;
      }
      const bottom = Math.max(
        0,
        Math.round(window.innerHeight - rect.top + 12),
      );
      el.style.setProperty("--toast-bottom", `${bottom}px`);
      el.dataset.chat = "true";
    };
    const bind = () => {
      const next = findComposer();
      if (next?.box === box) {
        if (next) {
          if (next.target !== target) {
            target = next.target;
            ro?.disconnect();
            if (typeof ResizeObserver !== "undefined") {
              ro = new ResizeObserver(update);
              ro.observe(next.box);
              ro.observe(next.target);
            }
          }
          update();
        }
        return;
      }
      ro?.disconnect();
      visibilityObserver?.disconnect();
      box = next?.box ?? null;
      target = next?.target ?? null;
      if (box && target) {
        if (typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(update);
          ro.observe(box);
          ro.observe(target);
        }
        const kept = box.closest(".kept-chat");
        if (kept && typeof MutationObserver !== "undefined") {
          visibilityObserver = new MutationObserver(update);
          visibilityObserver.observe(kept, {
            attributes: true,
            attributeFilter: ["data-visible"],
          });
        }
      }
      update();
    };
    bind();
    window.addEventListener("resize", update);
    window.addEventListener("chisabot-composer-change", bind);
    return () => {
      ro?.disconnect();
      visibilityObserver?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("chisabot-composer-change", bind);
      clear();
    };
  }, [pathname]);

  return (
    <div
      aria-label={t("toast.regionAria")}
      aria-live="polite"
      className="glass-toaster"
      ref={ref}
      role="region"
    >
      {list.map((item) => (
        <ToastEntry item={item} key={item.id} />
      ))}
    </div>
  );
}
