import {
  MAX_COMPANION_ATTACHED_TABS,
  MAX_COMPANION_CONTROLLED_TABS,
} from "../../../shared/browser-companion";
import type {
  ChromeApi,
  ChromeTab,
  ChromeTabGroupColor,
  ChromeWebNavigationTargetDetails,
} from "../types/chrome";
import type { TabContextSummary } from "../types/protocol";

/**
 * Bot 彩色标签组与上下文隔离管理器。
 *
 * 原则：
 * - 打开侧栏默认追踪当前激活标签页上下文（带 attached 开关）；
 * - Bot 首次操控页面或新开链接时，自动创建/复用以当前 Bot 名命名的蓝色标签组（如「鲸鱼娘」）；
 * - 监听 webNavigation.onCreatedNavigationTarget（以及 tabs.onCreated.openerTabId 兜底），
 *   将受控标签页弹出的子标签自动收进同一标签组（上限 8 个），绝不触碰组外任何标签页；
 * - 支持 focusTab(tabId) 响应对话卡片上的「打开标签页」按钮。
 */

export const MAX_CONTROLLED_TABS = MAX_COMPANION_CONTROLLED_TABS;
export const MAX_ATTACHED_TABS = MAX_COMPANION_ATTACHED_TABS;
const DEFAULT_GROUP_COLOR: ChromeTabGroupColor = "blue";

export interface TabGroupSnapshot {
  attached: boolean;
  activeTab: TabContextSummary | null;
  attachedTabIds: number[];
  attachedTabs: TabContextSummary[];
  controlledTabIds: number[];
  tabGroupId: number | null;
  tabGroupBotName: string | null;
}

export interface TabGroupManagerOptions {
  chromeApi?: ChromeApi;
  maxTabs?: number;
  initialAttached?: boolean;
  canAdoptTab?: (tab: ChromeTab, candidateUrl?: string) => boolean;
  onChange?: (snapshot: TabGroupSnapshot) => void;
  onControlledTabRemoved?: (tabId: number) => void;
}

export function createTabGroupManager(options: TabGroupManagerOptions = {}) {
  const api = options.chromeApi ?? chrome;
  const maxTabs = options.maxTabs ?? MAX_CONTROLLED_TABS;
  let attached = options.initialAttached ?? true;
  let activeTab: TabContextSummary | null = null;
  let tabGroupId: number | null = null;
  let tabGroupWindowId: number | null = null;
  let tabGroupBotName: string | null = null;
  const controlledTabs = new Set<number>();
  const adoptingTabs = new Set<number>();
  const attachedTabsMap = new Map<number, TabContextSummary>();

  function toSummary(tab: ChromeTab): TabContextSummary | null {
    if (typeof tab.id !== "number") return null;
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url ?? tab.pendingUrl ?? "",
      title: tab.title ?? "",
      ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}),
      inBotGroup: controlledTabs.has(tab.id),
    };
  }

  function snapshot(): TabGroupSnapshot {
    return {
      attached,
      activeTab: activeTab
        ? { ...activeTab, inBotGroup: controlledTabs.has(activeTab.tabId) }
        : null,
      attachedTabIds: [...attachedTabsMap.keys()],
      attachedTabs: [...attachedTabsMap.values()].map((tab) => ({
        ...tab,
        inBotGroup: controlledTabs.has(tab.tabId),
      })),
      controlledTabIds: [...controlledTabs],
      tabGroupId,
      tabGroupBotName,
    };
  }

  function emitChange() {
    options.onChange?.(snapshot());
  }

  async function refreshActiveTab(): Promise<TabContextSummary | null> {
    try {
      const [tab] = await api.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      if (tab) {
        activeTab = toSummary(tab);
      } else {
        const [fallback] = await api.tabs.query({
          active: true,
          currentWindow: true,
        });
        activeTab = fallback ? toSummary(fallback) : null;
      }
    } catch {
      // 无可用窗口时保持空
    }
    emitChange();
    return activeTab;
  }

  function setAttached(next: boolean): void {
    if (attached === next) return;
    attached = next;
    emitChange();
  }

  function isControlledTab(tabId: number): boolean {
    return controlledTabs.has(tabId);
  }

  function isAttachedTab(tabId: number): boolean {
    return attachedTabsMap.has(tabId);
  }

  /**
   * 更新本轮显式附着的用户标签页集合（最多 MAX_ATTACHED_TABS 个）；
   * 严格仅做作用域追踪，绝不移动用户标签进入 Bot 彩色标签组。
   */
  function setAttachedTabs(tabs: readonly TabContextSummary[]): void {
    const nextMap = new Map<number, TabContextSummary>();
    for (const tab of tabs) {
      if (nextMap.size >= MAX_ATTACHED_TABS) break;
      if (
        typeof tab.tabId !== "number" ||
        !Number.isInteger(tab.tabId) ||
        tab.tabId < 0
      ) {
        continue;
      }
      if (nextMap.has(tab.tabId)) continue;
      nextMap.set(tab.tabId, {
        ...tab,
        inBotGroup: controlledTabs.has(tab.tabId),
      });
    }
    const prevIds = [...attachedTabsMap.keys()];
    const nextIds = [...nextMap.keys()];
    const sameOrder =
      prevIds.length === nextIds.length &&
      prevIds.every((id, i) => {
        if (id !== nextIds[i]) return false;
        const prevItem = attachedTabsMap.get(id);
        const nextItem = nextMap.get(id);
        return (
          prevItem?.url === nextItem?.url &&
          prevItem?.title === nextItem?.title &&
          prevItem?.favIconUrl === nextItem?.favIconUrl
        );
      });
    attachedTabsMap.clear();
    for (const [id, summary] of nextMap) {
      attachedTabsMap.set(id, summary);
    }
    if (!sameOrder) emitChange();
  }

  function removeAttachedTab(tabId: number): boolean {
    if (!attachedTabsMap.delete(tabId)) return false;
    emitChange();
    return true;
  }

  function clearAttachedTabs(): void {
    if (attachedTabsMap.size === 0) return;
    attachedTabsMap.clear();
    emitChange();
  }

  async function verifyGroupAlive(windowId: number): Promise<boolean> {
    if (tabGroupId === null || tabGroupWindowId !== windowId) return false;
    if (!api.tabGroups) return true;
    try {
      const group = await api.tabGroups.get(tabGroupId);
      return Boolean(group && group.windowId === windowId);
    } catch {
      tabGroupId = null;
      tabGroupWindowId = null;
      return false;
    }
  }

  /**
   * 将指定标签页归入当前 Bot 的彩色标签组（组内最多 maxTabs 个；绝不触碰组外标签页）。
   */
  async function ensureTabInBotGroup(
    tabId: number,
    botName: string,
    color: ChromeTabGroupColor = DEFAULT_GROUP_COLOR,
  ): Promise<{ groupId: number | null; tab: ChromeTab }> {
    const tab = await api.tabs.get(tabId);
    const reservedOthers = adoptingTabs.has(tabId)
      ? Math.max(0, adoptingTabs.size - 1)
      : adoptingTabs.size;
    if (
      !controlledTabs.has(tabId) &&
      controlledTabs.size + reservedOthers >= maxTabs
    ) {
      throw new Error(
        `当前 Bot 标签组已达上限（最多 ${maxTabs} 个受控标签页），请关闭不需要的标签页后再继续。`,
      );
    }

    const cleanName = botName.trim() || "ChisaBot";
    const reuseGroup = await verifyGroupAlive(tab.windowId);

    let nextGroupId = tabGroupId;
    if (reuseGroup && tabGroupId !== null) {
      if (tab.groupId !== tabGroupId) {
        nextGroupId = await api.tabs.group({
          groupId: tabGroupId,
          tabIds: [tabId],
        });
      }
      tabGroupWindowId = tab.windowId;
    } else {
      nextGroupId = await api.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId: tab.windowId },
      });
      tabGroupWindowId = tab.windowId;
    }

    tabGroupId = nextGroupId;
    tabGroupBotName = cleanName;
    controlledTabs.add(tabId);

    if (api.tabGroups && nextGroupId !== null) {
      try {
        await api.tabGroups.update(nextGroupId, {
          title: cleanName,
          color,
        });
      } catch {
        // 标签组更新失败不应中断页面操作
      }
    }

    if (activeTab?.tabId === tabId) {
      activeTab = toSummary({ ...tab, groupId: nextGroupId ?? tab.groupId });
    }
    emitChange();
    return { groupId: nextGroupId, tab };
  }

  async function openTabInBotGroup(
    url: string,
    botName: string,
    opts: { active?: boolean } = {},
  ): Promise<ChromeTab> {
    if (controlledTabs.size + adoptingTabs.size >= maxTabs) {
      throw new Error(
        `当前 Bot 标签组已达上限（最多 ${maxTabs} 个受控标签页），无法继续打开新标签页。`,
      );
    }
    let targetWindowId = tabGroupWindowId;
    if (targetWindowId !== null && tabGroupId !== null && api.tabGroups) {
      try {
        const group = await api.tabGroups.get(tabGroupId);
        if (group && typeof group.windowId === "number") {
          targetWindowId = group.windowId;
          tabGroupWindowId = group.windowId;
        } else {
          tabGroupId = null;
          tabGroupWindowId = null;
          targetWindowId = null;
        }
      } catch {
        tabGroupId = null;
        tabGroupWindowId = null;
        targetWindowId = null;
      }
    }
    let created: ChromeTab;
    try {
      created = await api.tabs.create({
        url,
        active: opts.active ?? false,
        ...(targetWindowId !== null ? { windowId: targetWindowId } : {}),
      });
    } catch (error) {
      if (targetWindowId === null) throw error;
      tabGroupId = null;
      tabGroupWindowId = null;
      created = await api.tabs.create({
        url,
        active: opts.active ?? false,
      });
    }
    if (typeof created.id === "number") {
      await ensureTabInBotGroup(created.id, botName);
    }
    return created;
  }

  async function listControlledTabs(): Promise<
    Array<{
      tabId: number;
      url: string;
      title: string;
      active: boolean;
      inBotGroup: boolean;
    }>
  > {
    const ids = [...controlledTabs];
    const results: Array<{
      tabId: number;
      url: string;
      title: string;
      active: boolean;
      inBotGroup: boolean;
    }> = [];

    for (const id of ids) {
      try {
        const tab = await api.tabs.get(id);
        results.push({
          tabId: id,
          url: tab.url ?? tab.pendingUrl ?? "",
          title: tab.title ?? "",
          active: tab.active,
          inBotGroup: true,
        });
      } catch {
        controlledTabs.delete(id);
      }
    }

    // 若尚未建立受控标签，且当前已附着，列出当前附着页上下文（不自动改动组外标签）
    if (results.length === 0 && attached && activeTab) {
      try {
        const tab = await api.tabs.get(activeTab.tabId);
        results.push({
          tabId: activeTab.tabId,
          url: tab.url ?? tab.pendingUrl ?? "",
          title: tab.title ?? "",
          active: tab.active,
          inBotGroup: false,
        });
      } catch {
        // 忽略已关闭标签
      }
    }
    return results;
  }

  async function focusTab(tabId: number): Promise<boolean> {
    try {
      const tab = await api.tabs.update(tabId, { active: true });
      if (api.windows && typeof tab.windowId === "number") {
        await api.windows.update(tab.windowId, { focused: true });
      }
      activeTab = toSummary(tab);
      emitChange();
      return true;
    } catch {
      return false;
    }
  }

  async function adoptChildTab(
    sourceTabId: number,
    childTabId: number,
    candidateUrl?: string,
  ): Promise<boolean> {
    // 严格隔离：仅当来源标签属于当前受控标签集合时才吸纳，绝不触碰组外标签
    if (!controlledTabs.has(sourceTabId)) return false;
    if (controlledTabs.has(childTabId)) return true;
    if (adoptingTabs.has(childTabId)) return false;
    if (controlledTabs.size + adoptingTabs.size >= maxTabs) return false;
    adoptingTabs.add(childTabId);
    try {
      const tab = await api.tabs.get(childTabId);
      if (options.canAdoptTab && !options.canAdoptTab(tab, candidateUrl)) {
        return false;
      }
      await ensureTabInBotGroup(childTabId, tabGroupBotName ?? "ChisaBot");
      return true;
    } catch {
      return false;
    } finally {
      adoptingTabs.delete(childTabId);
    }
  }

  function removeControlledTab(tabId: number): boolean {
    const removedControlled = controlledTabs.delete(tabId);
    const removedAttached = attachedTabsMap.delete(tabId);
    if (removedControlled && controlledTabs.size === 0) {
      tabGroupId = null;
      tabGroupWindowId = null;
    }
    if (removedControlled && typeof api.tabs.ungroup === "function") {
      void Promise.resolve(api.tabs.ungroup(tabId)).catch(() => {});
    }
    if (removedControlled || removedAttached) {
      emitChange();
    }
    return removedControlled;
  }

  function clearSessionGroupState(): void {
    controlledTabs.clear();
    adoptingTabs.clear();
    tabGroupId = null;
    tabGroupWindowId = null;
    tabGroupBotName = null;
    emitChange();
  }

  const onActivated = (info: { tabId: number; windowId: number }) => {
    void api.tabs
      .get(info.tabId)
      .then((tab) => {
        activeTab = toSummary(tab);
        emitChange();
      })
      .catch(() => {});
  };

  const onUpdated = (
    tabId: number,
    changeInfo: { status?: string; url?: string; title?: string },
    tab: ChromeTab,
  ) => {
    const metadataChanged =
      changeInfo.url !== undefined ||
      changeInfo.title !== undefined ||
      changeInfo.status === "complete";
    if (!metadataChanged) return;
    let changed = false;
    if (activeTab?.tabId === tabId) {
      activeTab = toSummary(tab);
      changed = true;
    }
    if (attachedTabsMap.has(tabId)) {
      const updated = toSummary(tab);
      if (updated) {
        attachedTabsMap.set(tabId, updated);
        changed = true;
      }
    }
    if (changed) emitChange();
  };

  const onCreatedNavigationTarget = (
    details: ChromeWebNavigationTargetDetails,
  ) => {
    void adoptChildTab(details.sourceTabId, details.tabId, details.url);
  };

  const onTabCreated = (tab: ChromeTab) => {
    if (
      typeof tab.id === "number" &&
      typeof tab.openerTabId === "number" &&
      controlledTabs.has(tab.openerTabId)
    ) {
      void adoptChildTab(tab.openerTabId, tab.id, tab.url ?? tab.pendingUrl);
    }
  };

  const onTabRemoved = (tabId: number) => {
    let changed = false;
    if (controlledTabs.delete(tabId)) {
      changed = true;
      options.onControlledTabRemoved?.(tabId);
      if (controlledTabs.size === 0) {
        tabGroupId = null;
        tabGroupWindowId = null;
      }
    }
    if (attachedTabsMap.delete(tabId)) {
      changed = true;
    }
    if (activeTab?.tabId === tabId) {
      activeTab = null;
      changed = true;
    }
    if (changed) emitChange();
  };

  const onGroupRemoved = (group: { id: number }) => {
    if (tabGroupId !== null && group.id === tabGroupId) {
      tabGroupId = null;
      tabGroupWindowId = null;
      emitChange();
    }
  };

  api.tabs.onActivated.addListener(onActivated);
  api.tabs.onUpdated.addListener(onUpdated);
  api.tabs.onCreated.addListener(onTabCreated);
  api.tabs.onRemoved.addListener(onTabRemoved);
  api.webNavigation?.onCreatedNavigationTarget.addListener(
    onCreatedNavigationTarget,
  );
  api.tabGroups?.onRemoved?.addListener(onGroupRemoved);

  function dispose(): void {
    api.tabs.onActivated.removeListener(onActivated);
    api.tabs.onUpdated.removeListener(onUpdated);
    api.tabs.onCreated.removeListener(onTabCreated);
    api.tabs.onRemoved.removeListener(onTabRemoved);
    api.webNavigation?.onCreatedNavigationTarget.removeListener(
      onCreatedNavigationTarget,
    );
    api.tabGroups?.onRemoved?.removeListener(onGroupRemoved);
  }

  return {
    snapshot,
    refreshActiveTab,
    setAttached,
    isControlledTab,
    isAttachedTab,
    setAttachedTabs,
    removeAttachedTab,
    clearAttachedTabs,
    ensureTabInBotGroup,
    openTabInBotGroup,
    listControlledTabs,
    focusTab,
    adoptChildTab,
    removeControlledTab,
    clearSessionGroupState,
    dispose,
  };
}

export type TabGroupManager = ReturnType<typeof createTabGroupManager>;
