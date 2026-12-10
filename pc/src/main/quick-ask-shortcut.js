"use strict";
/**
 * 全局随手问快捷键控制器：
 * - 负责 Electron globalShortcut 的校验、热更新注册与冲突检测；
 * - 发生系统或第三方启动器占用冲突时，自动回滚并保留先前的有效快捷键，同时上报清晰恢复提示。
 */
const {
  DEFAULT_QUICK_ASK_SHORTCUT,
  formatQuickAskShortcutLabel,
  normalizeQuickAskShortcut,
} = require("../desktop-prefs");

function createQuickAskShortcutController(ctx, { onTrigger } = {}) {
  const getGlobalShortcut = () => ctx.electron?.globalShortcut || null;
  const triggerHandler =
    typeof onTrigger === "function"
      ? onTrigger
      : () => ctx.windowManager?.toggleQuickAsk?.();

  let registeredShortcut = "";
  let status = "disabled";
  let conflict = false;
  let error = "";
  let attemptedShortcut = "";

  function readConfigured() {
    const cfg = ctx.config?.peek ? ctx.config.peek() : ctx.config?.get?.();
    const enabled = cfg?.quickAskEnabled !== false;
    const shortcut =
      normalizeQuickAskShortcut(cfg?.quickAskShortcut) ||
      DEFAULT_QUICK_ASK_SHORTCUT;
    return { enabled, shortcut };
  }

  function safeUnregister(accelerator) {
    if (!accelerator) return;
    const gs = getGlobalShortcut();
    try {
      gs?.unregister?.(accelerator);
    } catch {}
  }

  function tryRegister(accelerator) {
    const gs = getGlobalShortcut();
    if (!gs || typeof gs.register !== "function") {
      return { ok: false, unavailable: true };
    }
    try {
      const ok = Boolean(gs.register(accelerator, triggerHandler));
      return { ok, unavailable: false };
    } catch {
      return { ok: false, unavailable: false };
    }
  }

  function getStatus() {
    const { enabled, shortcut } = readConfigured();
    return {
      enabled,
      shortcut,
      shortcutLabel: formatQuickAskShortcutLabel(shortcut),
      registeredShortcut,
      status,
      conflict,
      error,
      ...(attemptedShortcut ? { attemptedShortcut } : {}),
    };
  }

  /** 启动时根据持久化配置注册全局快捷键。 */
  function syncFromConfig() {
    const { enabled, shortcut } = readConfigured();
    if (registeredShortcut && registeredShortcut !== shortcut) {
      safeUnregister(registeredShortcut);
      registeredShortcut = "";
    }
    attemptedShortcut = "";
    if (!enabled) {
      if (registeredShortcut) {
        safeUnregister(registeredShortcut);
        registeredShortcut = "";
      }
      status = "disabled";
      conflict = false;
      error = "";
      return { ok: true, state: getStatus() };
    }

    const res = tryRegister(shortcut);
    if (res.unavailable) {
      registeredShortcut = "";
      status = "unavailable";
      conflict = false;
      error = "当前运行环境不支持全局快捷键。";
      return { ok: false, state: getStatus() };
    }
    if (res.ok) {
      registeredShortcut = shortcut;
      status = "registered";
      conflict = false;
      error = "";
      return { ok: true, state: getStatus() };
    }

    registeredShortcut = "";
    status = "conflict";
    conflict = true;
    attemptedShortcut = shortcut;
    const label = formatQuickAskShortcutLabel(shortcut);
    error = `快捷键 ${label} 已被系统或其他应用占用，请在设置中更换组合键。`;
    return { ok: false, state: getStatus() };
  }

  /**
   * 实时应用用户的快捷键启用开关或新组合键，无需重启客户端。
   * 若新组合键已被系统/启动器占用，则恢复先前有效快捷键并保留原配置。
   */
  function applyUpdate({ enabled, shortcut } = {}) {
    const prev = readConfigured();
    const nextEnabled = typeof enabled === "boolean" ? enabled : prev.enabled;
    const hasShortcutInput = typeof shortcut === "string";
    const normalizedShortcut = hasShortcutInput
      ? normalizeQuickAskShortcut(shortcut)
      : prev.shortcut;

    if (hasShortcutInput && !normalizedShortcut) {
      status = "invalid";
      conflict = false;
      attemptedShortcut = String(shortcut || "").trim();
      error = "快捷键格式无效：请至少包含一个修饰键（Ctrl/Cmd/Alt/Shift）和一个主键。";
      return { ok: false, state: getStatus() };
    }

    const targetShortcut = normalizedShortcut || DEFAULT_QUICK_ASK_SHORTCUT;

    // 禁用全局快捷键：立即反注册并持久化
    if (!nextEnabled) {
      if (registeredShortcut) {
        safeUnregister(registeredShortcut);
        registeredShortcut = "";
      }
      ctx.config?.set?.({
        quickAskEnabled: false,
        ...(hasShortcutInput ? { quickAskShortcut: targetShortcut } : {}),
      });
      status = "disabled";
      conflict = false;
      error = "";
      attemptedShortcut = "";
      return { ok: true, state: getStatus() };
    }

    const gs = getGlobalShortcut();
    if (!gs || typeof gs.register !== "function") {
      status = "unavailable";
      conflict = false;
      error = "当前运行环境不支持全局快捷键。";
      return { ok: false, state: getStatus() };
    }

    // 目标快捷键已处于注册状态
    if (
      registeredShortcut === targetShortcut &&
      (typeof gs.isRegistered !== "function" ||
        gs.isRegistered(targetShortcut))
    ) {
      ctx.config?.set?.({
        quickAskEnabled: true,
        quickAskShortcut: targetShortcut,
      });
      status = "registered";
      conflict = false;
      error = "";
      attemptedShortcut = "";
      return { ok: true, state: getStatus() };
    }

    const previousRegistered = registeredShortcut;
    if (previousRegistered) {
      safeUnregister(previousRegistered);
      registeredShortcut = "";
    }

    const attempt = tryRegister(targetShortcut);
    if (attempt.ok) {
      registeredShortcut = targetShortcut;
      ctx.config?.set?.({
        quickAskEnabled: true,
        quickAskShortcut: targetShortcut,
      });
      status = "registered";
      conflict = false;
      error = "";
      attemptedShortcut = "";
      return { ok: true, state: getStatus() };
    }

    // 冲突回滚：尝试恢复先前有效的快捷键，且不覆盖 config 中的有效快捷键值
    let restored = false;
    if (previousRegistered && previousRegistered !== targetShortcut) {
      const rollback = tryRegister(previousRegistered);
      if (rollback.ok) {
        registeredShortcut = previousRegistered;
        restored = true;
      }
    }

    status = "conflict";
    conflict = true;
    attemptedShortcut = targetShortcut;
    const attemptedLabel = formatQuickAskShortcutLabel(targetShortcut);
    const prevLabel = formatQuickAskShortcutLabel(
      previousRegistered || prev.shortcut,
    );
    error = restored
      ? `快捷键 ${attemptedLabel} 已被系统或其他应用占用，已保留原快捷键 ${prevLabel}。请改用其他组合键。`
      : `快捷键 ${attemptedLabel} 已被系统或其他应用占用，请改用其他组合键或暂时关闭全局快捷键。`;
    return { ok: false, state: getStatus() };
  }

  function dispose() {
    if (registeredShortcut) {
      safeUnregister(registeredShortcut);
      registeredShortcut = "";
    }
  }

  return {
    syncFromConfig,
    applyUpdate,
    getStatus,
    dispose,
  };
}

module.exports = {
  createQuickAskShortcutController,
};
