import { QueryClientContext } from "@tanstack/react-query";
import { memo, useContext, useMemo } from "react";
import { PendingApprovals } from "@/components/approvals/inline-approval";
import { ToolCallConfirmCards } from "@/components/chat/confirm-card";
import {
  BrowserLiveCard,
  type BrowserLiveCardPayload,
  type BrowserLiveCardSource,
  type BrowserLiveStepItem,
  type BrowserOpenTabTarget,
  hostLabelOf,
  safeBrowserHref,
} from "@/components/computer/browser-live-card";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import { useLiveToolCallArgsMap } from "@/lib/chat/session-client";
import {
  buildToolCallBindings,
  ToolCallBindingsProvider,
  useToolCallBindings,
} from "@/lib/chat/tool-call-binding";
import { getLocale, type MessageKey, t } from "@/lib/i18n";
import {
  type BrowserCompanionState,
  isBrowserCompanionOperation,
  isBrowserCompanionState,
} from "../../../../shared/browser-companion";
import { friendlySiteName } from "../../../../shared/tool-action-label";
import type { VisibleChatItem } from "./chat-messages";

type BrowserStep = Extract<VisibleChatItem, { kind: "tool" }>;
export type BrowserGroup = {
  kind: "browser";
  id: string;
  steps: BrowserStep[];
};
export type TranscriptItem = VisibleChatItem | BrowserGroup;

/** 双源浏览器工具集合（兼容云端 computer_* 与本机 Chrome 扩展 browser_*）。 */
const BROWSER_TOOL_LABELS: Record<string, MessageKey> = {
  // 云端 agent-computer 浏览器工具
  computer_navigate: "browser.tool.computer_navigate",
  computer_read: "browser.tool.computer_read",
  computer_snapshot: "browser.tool.computer_snapshot",
  computer_click: "browser.tool.computer_click",
  computer_type: "browser.tool.computer_type",
  computer_key: "browser.tool.computer_key",
  computer_scroll: "browser.tool.computer_scroll",
  computer_screenshot: "browser.tool.computer_screenshot",
  computer_tabs: "browser.tool.computer_tabs",
  // 本机 Chrome / Edge 浏览器伴侣扩展工具
  browser_navigate: "browser.tool.browser_navigate",
  browser_read: "browser.tool.browser_read",
  browser_snapshot: "browser.tool.browser_snapshot",
  browser_click: "browser.tool.browser_click",
  browser_hover: "browser.tool.browser_hover",
  browser_type: "browser.tool.browser_type",
  browser_key: "browser.tool.browser_key",
  browser_scroll: "browser.tool.browser_scroll",
  browser_screenshot: "browser.tool.browser_screenshot",
  browser_tabs: "browser.tool.browser_tabs",
  browser_control: "browser.tool.browser_control",
};

const ACTIVE_STEP_LABELS: Record<string, MessageKey> = {
  computer_navigate: "browser.active.computer_navigate",
  computer_read: "browser.active.computer_read",
  computer_snapshot: "browser.active.computer_snapshot",
  computer_click: "browser.active.computer_click",
  computer_type: "browser.active.computer_type",
  computer_key: "browser.active.computer_key",
  computer_scroll: "browser.active.computer_scroll",
  computer_screenshot: "browser.active.computer_screenshot",
  computer_tabs: "browser.active.computer_tabs",
  browser_navigate: "browser.active.browser_navigate",
  browser_read: "browser.active.browser_read",
  browser_snapshot: "browser.active.browser_snapshot",
  browser_click: "browser.active.browser_click",
  browser_hover: "browser.active.browser_hover",
  browser_type: "browser.active.browser_type",
  browser_key: "browser.active.browser_key",
  browser_scroll: "browser.active.browser_scroll",
  browser_screenshot: "browser.active.browser_screenshot",
  browser_tabs: "browser.active.browser_tabs",
  browser_control: "browser.active.browser_control",
};

export function isBrowserToolName(name: string | undefined): boolean {
  return (
    typeof name === "string" &&
    (Object.hasOwn(BROWSER_TOOL_LABELS, name) ||
      isBrowserCompanionOperation(name))
  );
}

/** Group adjacent browsing steps without moving messages or hiding requests for human help. */
export function groupBrowserSteps(
  items: readonly VisibleChatItem[],
): TranscriptItem[] {
  const grouped: TranscriptItem[] = [];
  for (const item of items) {
    if (
      item.kind !== "tool" ||
      !isBrowserToolName(item.toolCall.function.name)
    ) {
      grouped.push(item);
      continue;
    }
    const last = grouped.at(-1);
    if (last?.kind === "browser") last.steps.push(item);
    else grouped.push({ kind: "browser", id: item.id, steps: [item] });
  }
  return grouped;
}

function objectOf(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "string") {
      const inner: unknown = JSON.parse(parsed);
      return inner && typeof inner === "object" && !Array.isArray(inner)
        ? (inner as Record<string, unknown>)
        : {};
    }
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 内部文件路径（如 api/chat-files/...）不是用户关心的页面标题或动作目标，展示时一律过滤。 */
export function isInternalPathLabel(value: string | undefined): boolean {
  if (!value) return false;
  let trimmed = value.trim();
  if (!trimmed) return false;
  const fromUrl = /^https?:\/\//i.test(trimmed);
  if (fromUrl) {
    try {
      trimmed = new URL(trimmed).pathname;
    } catch {
      return false;
    }
  }
  if (trimmed.startsWith("工作区 · ")) trimmed = trimmed.slice(6).trim();
  else if (trimmed.startsWith("工作区的 ")) trimmed = trimmed.slice(4).trim();
  return (
    /^\/?api\//i.test(trimmed) ||
    trimmed.includes("api/chat-files/") ||
    (!fromUrl && trimmed.startsWith("/") && !trimmed.startsWith("/workspace/"))
  );
}

function safePageTitle(value: string | undefined): string | undefined {
  return value && !isInternalPathLabel(value) ? value : undefined;
}

function numericTabId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function inferStepActionText(
  name: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  pending: boolean,
  href?: string,
): string {
  const explicitRaw =
    nonEmptyString(result.stepLabel) ??
    nonEmptyString(args.stepLabel) ??
    nonEmptyString(args.reason) ??
    nonEmptyString(args.description);
  const explicit =
    explicitRaw && !isInternalPathLabel(explicitRaw) ? explicitRaw : undefined;
  if (explicit) return explicit;

  const host = hostLabelOf(href);
  const elementObj =
    result.element && typeof result.element === "object"
      ? (result.element as { name?: unknown })
      : null;
  const elementName = nonEmptyString(elementObj?.name);

  if (name === "computer_navigate" || name === "browser_navigate") {
    const target =
      (href && !isInternalPathLabel(href)
        ? friendlySiteName(href, getLocale())
        : undefined) ?? t("browser.page");
    return pending
      ? t("browser.step.openPending", { target })
      : t("browser.step.openDone", { target });
  }
  if (name === "computer_scroll" || name === "browser_scroll") {
    const deltaY = typeof args.deltaY === "number" ? args.deltaY : 600;
    if (deltaY < 0)
      return pending
        ? t("browser.step.scrollUpPending")
        : t("browser.step.scrollUpDone");
    return pending
      ? t("browser.step.scrollDownPending")
      : t("browser.step.scrollDownDone");
  }
  if (name === "browser_hover") {
    return elementName
      ? pending
        ? t("browser.step.hoverPending", { name: elementName })
        : t("browser.step.hoverDone", { name: elementName })
      : pending
        ? t("browser.step.hoverGenericPending")
        : t("browser.step.hoverGenericDone");
  }
  if (name === "computer_click" || name === "browser_click") {
    return elementName
      ? pending
        ? t("browser.step.clickPending", { name: elementName })
        : t("browser.step.clickDone", { name: elementName })
      : pending
        ? t("browser.step.clickGenericPending")
        : t("browser.step.clickGenericDone");
  }
  if (name === "computer_type" || name === "browser_type") {
    return elementName
      ? pending
        ? t("browser.step.typePending", { name: elementName })
        : t("browser.step.typeDone", { name: elementName })
      : pending
        ? t("browser.step.typeGenericPending")
        : t("browser.step.typeGenericDone");
  }
  if (name === "computer_key" || name === "browser_key") {
    const keyName = nonEmptyString(args.key);
    return keyName
      ? pending
        ? t("browser.step.keyPending", { key: keyName })
        : t("browser.step.keyDone", { key: keyName })
      : pending
        ? t("browser.step.keyGenericPending")
        : t("browser.step.keyGenericDone");
  }
  if (name === "computer_tabs" || name === "browser_tabs") {
    const action = nonEmptyString(args.action);
    if (action === "new") {
      return host
        ? pending
          ? t("browser.step.newTabPending", { host })
          : t("browser.step.newTabDone", { host })
        : pending
          ? t("browser.step.newTabGenericPending")
          : t("browser.step.newTabGenericDone");
    }
    if (action === "switch" || action === "activate") {
      return pending
        ? t("browser.step.switchTabPending")
        : t("browser.step.switchTabDone");
    }
    if (action === "close") {
      return pending
        ? t("browser.step.closeTabPending")
        : t("browser.step.closeTabDone");
    }
    return pending
      ? t("browser.step.listTabsPending")
      : t("browser.step.listTabsDone");
  }

  return pending
    ? t(ACTIVE_STEP_LABELS[name] ?? "browser.step.acting")
    : t(BROWSER_TOOL_LABELS[name] ?? "browser.activity");
}

export function browserStepDetails(step: BrowserStep) {
  const name = step.toolCall.function.name;
  const result = objectOf(step.result);
  const args = objectOf(step.toolCall.function.arguments);
  const pageObj =
    result.page && typeof result.page === "object"
      ? (result.page as { url?: unknown; title?: unknown })
      : null;
  const navigation =
    name === "computer_navigate" ||
    name === "browser_navigate" ||
    ((name === "computer_tabs" || name === "browser_tabs") &&
      args.action === "new");
  const rawUrl =
    nonEmptyString(result.url) ??
    nonEmptyString(result.tabUrl) ??
    nonEmptyString(pageObj?.url) ??
    (navigation ? nonEmptyString(args.url) : undefined);
  const safeHref = safeBrowserHref(rawUrl);
  let url: URL | undefined;
  if (safeHref) {
    try {
      url = new URL(safeHref);
    } catch {
      url = undefined;
    }
  }
  const rawTitle = safePageTitle(
    nonEmptyString(result.title) ??
      nonEmptyString(result.tabTitle) ??
      nonEmptyString(pageObj?.title),
  );
  const failed =
    result.ok === false ||
    result.refused === true ||
    step.result?.startsWith("Error:") === true;
  const pending = step.result === undefined;
  const source: BrowserLiveCardSource =
    name.startsWith("browser_") || result.source === "extension"
      ? "extension"
      : "cloud";
  const shotPersisted =
    nonEmptyString(result.shotUrl) !== undefined ||
    nonEmptyString(result.screenshotUrl) !== undefined ||
    nonEmptyString(result.dataUrl) !== undefined ||
    result.shown === true;
  const shotId =
    nonEmptyString(result.shotId) ??
    ((name === "computer_screenshot" || name === "browser_screenshot") &&
    !pending &&
    !failed &&
    result.shown !== false
      ? step.toolCall.id
      : undefined);
  const explicitShotUrl =
    nonEmptyString(result.shotUrl) ??
    nonEmptyString(result.screenshotUrl) ??
    nonEmptyString(result.dataUrl) ??
    (shotId && shotPersisted
      ? `/api/chat-shots/${encodeURIComponent(shotId)}`
      : undefined);
  const tabId = numericTabId(result.tabId) ?? numericTabId(args.tabId);
  const companionState: BrowserCompanionState | undefined =
    isBrowserCompanionState(result.state)
      ? result.state
      : result.yielded === true
        ? "yielded_to_human"
        : result.awaitingApproval === true
          ? "awaiting_approval"
          : undefined;
  const label = t(BROWSER_TOOL_LABELS[name] ?? "browser.activity");
  const stepText = inferStepActionText(
    name,
    args,
    result,
    pending,
    navigation ? url?.href : safeHref,
  );
  return {
    label,
    stepText,
    source,
    href: navigation ? url?.href : undefined,
    pageUrl: url?.href,
    title: navigation
      ? (rawTitle ?? url?.hostname)
      : (rawTitle ?? url?.hostname),
    pageTitle: rawTitle,
    tabId,
    shotId,
    shotUrl: explicitShotUrl,
    companionState,
    failed,
    reason: nonEmptyString(result.reason),
    visited: navigation && result.ok === true,
    pending,
  };
}

export type ProjectedBrowserGroup = {
  payload: BrowserLiveCardPayload;
  steps: BrowserLiveStepItem[];
  shotId?: string;
  issues: number;
  visitedPages: number;
  toolCallIds: string[];
};

/** 将连续浏览器工具组投影为全端共用的 BrowserLiveCard 数据模型。 */
export function projectBrowserGroup(
  group: BrowserGroup,
  options: {
    active: boolean;
    botId?: string;
    botName?: string;
    phaseBadge?: string;
  },
): ProjectedBrowserGroup {
  const detailed = group.steps.map((step) => ({
    id: step.id,
    toolCall: step.toolCall,
    ...browserStepDetails(step),
  }));

  const visitedPages = detailed.filter((step) => step.visited).length;
  const issues = detailed.filter((step) => step.failed).length;
  const running = options.active && detailed.some((step) => step.pending);

  let source: BrowserLiveCardSource = "cloud";
  let latestUrl: string | undefined;
  let latestTitle: string | undefined;
  let latestTabId: number | undefined;
  let latestShotUrl: string | undefined;
  let latestShotId: string | undefined;
  let latestNavCallId: string | undefined;
  let firstCompletedCallId: string | undefined;
  let latestState: BrowserCompanionState | undefined;

  for (const step of detailed) {
    if (step.source === "extension") source = "extension";
    if (step.pageUrl) latestUrl = step.pageUrl;
    if (step.pageTitle) latestTitle = step.pageTitle;
    if (step.tabId !== undefined) latestTabId = step.tabId;
    if (step.shotUrl) latestShotUrl = step.shotUrl;
    if (step.shotId) latestShotId = step.shotId;
    if (step.companionState) latestState = step.companionState;
    if (!step.pending && !step.failed) {
      firstCompletedCallId ??= step.toolCall.id;
      if (
        step.toolCall.function.name === "computer_navigate" ||
        step.toolCall.function.name === "browser_navigate"
      ) {
        latestNavCallId = step.toolCall.id;
      }
    }
  }

  const activeStep =
    [...detailed].reverse().find((step) => step.pending) ?? detailed.at(-1);
  const stepLabel =
    activeStep?.stepText ||
    (running
      ? t("browser.actingEllipsis")
      : visitedPages > 0
        ? t("browser.visitedPages", { count: visitedPages })
        : t("browser.activity"));

  const host = hostLabelOf(latestUrl);
  const phaseBadge =
    options.phaseBadge?.trim() ||
    (latestTitle
      ? latestTitle.slice(0, 18)
      : host
        ? t("browser.viewHost", { host })
        : source === "extension"
          ? t("browser.localBrowser")
          : t("browser.task"));

  const steps: BrowserLiveStepItem[] = detailed.map((step) => ({
    id: step.id,
    toolName: step.toolCall.function.name,
    toolCallId: step.toolCall.id,
    label: step.label,
    ...(step.href ? { href: step.href } : {}),
    ...(step.title ? { title: step.title } : {}),
    failed: step.failed,
    ...(step.reason ? { reason: step.reason } : {}),
    pending: step.pending,
  }));

  return {
    payload: {
      runKey: group.id,
      source,
      botId: options.botId ?? "",
      botName: options.botName ?? "",
      phaseBadge,
      stepLabel,
      tabTitle: latestTitle ?? "",
      tabUrl: latestUrl ?? "",
      ...(latestTabId !== undefined ? { tabId: latestTabId } : {}),
      ...(latestShotUrl ? { shotUrl: latestShotUrl } : {}),
      ...(latestState ? { state: latestState } : {}),
      running,
    },
    steps,
    shotId: latestShotId ?? latestNavCallId ?? firstCompletedCallId,
    issues,
    visitedPages,
    toolCallIds: group.steps.map((step) => step.toolCall.id),
  };
}

/** 仅在存在 QueryClient 和 ConversationScope 时渲染工具确认卡，保证独立单测零崩溃。 */
function BrowserApprovalCluster({
  steps,
  recent,
}: {
  steps: readonly BrowserStep[];
  recent: boolean;
}) {
  const queryClient = useContext(QueryClientContext);
  const scope = useConversationScope();
  if (!queryClient) return null;
  return (
    <>
      <PendingApprovals
        toolCalls={steps.map((step) => ({
          callKey: step.id,
          toolCallId: step.toolCall.id,
        }))}
      />
      {scope?.threadId
        ? steps.map((step) => (
            <ToolCallConfirmCards
              answered={step.result !== undefined}
              callKey={step.id}
              key={step.id}
              recent={recent}
              toolCallId={step.toolCall.id}
              toolName={step.toolCall.function.name}
            />
          ))
        : null}
    </>
  );
}

function BrowserActivityImpl({
  group,
  active,
  agentId,
  botName,
  phaseBadge,
  onOpenTab,
  recent = true,
  embeddedInTimeline = false,
}: {
  group: BrowserGroup;
  active: boolean;
  agentId?: string;
  botName?: string;
  phaseBadge?: string;
  onOpenTab?: (target: BrowserOpenTabTarget) => void | Promise<void>;
  recent?: boolean;
  embeddedInTimeline?: boolean;
}) {
  const scope = useConversationScope();
  const threadId = scope?.threadId;
  const activeStepIds = useMemo(() => {
    if (!active || !threadId) return undefined;
    const ids: string[] = [];
    for (const step of group.steps) {
      if (step.result === undefined && step.toolCall.id) {
        ids.push(step.toolCall.id);
      }
    }
    return ids.length > 0 ? ids : undefined;
  }, [active, group.steps, threadId]);
  const liveArgsMap = useLiveToolCallArgsMap(
    active ? threadId : undefined,
    activeStepIds,
  );
  const effectiveGroup = useMemo(() => {
    if (liveArgsMap.size === 0) return group;
    let changed = false;
    const steps = group.steps.map((step) => {
      const liveArgs = liveArgsMap.get(step.toolCall.id);
      if (
        liveArgs === undefined ||
        liveArgs === step.toolCall.function.arguments
      ) {
        return step;
      }
      changed = true;
      return {
        ...step,
        toolCall: {
          ...step.toolCall,
          function: {
            ...step.toolCall.function,
            arguments: liveArgs,
          },
        },
      };
    });
    return changed ? { ...group, steps } : group;
  }, [group, liveArgsMap]);

  const projected = useMemo(
    () =>
      projectBrowserGroup(effectiveGroup, {
        active,
        botId: agentId,
        botName,
        phaseBadge,
      }),
    [active, agentId, botName, effectiveGroup, phaseBadge],
  );

  const parentBindings = useToolCallBindings();
  const localBindings = useMemo(
    () => parentBindings ?? buildToolCallBindings(group.steps),
    [parentBindings, group.steps],
  );
  const approvalSlot = useMemo(
    () => (
      <ToolCallBindingsProvider value={localBindings}>
        <BrowserApprovalCluster recent={recent} steps={group.steps} />
      </ToolCallBindingsProvider>
    ),
    [group.steps, localBindings, recent],
  );

  return (
    <BrowserLiveCard
      {...projected.payload}
      approvalSlot={approvalSlot}
      embeddedInTimeline={embeddedInTimeline}
      issues={projected.issues}
      onOpenTab={onOpenTab}
      shotId={projected.shotId}
      steps={projected.steps}
    />
  );
}

BrowserActivityImpl.displayName = "BrowserActivity";
export const BrowserActivity = memo(BrowserActivityImpl);
