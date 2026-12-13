import { useCallback, useId, useRef, useState } from "react";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { useWindowEvent } from "@/hooks";
import { JUMP_TO_ACTIVITY, pendingActivityJump } from "@/lib/computers/activity-jump";
import { markComputerEngaged } from "@/lib/computers/auto-watch";
import { useComputerControl } from "@/lib/computers/use-control";
import { useComputerStatus } from "@/lib/computers/use-status";
import { lastComputerStatusFor } from "@/lib/conversations/computer-activity";
import { ActivityLog } from "./activity-log";
import { ComputerView } from "./computer-view";
import { WorkspaceFilesPanel } from "./workspace-files-panel";

type ComputerPanelTab = "screen" | "activity" | "files";

/**
 * The current live computer, separate from screenshots kept in historical tool results.
 *
 * `variant="rail"`：放在右栏「计算机」标签里（DESIGN.md §23），没有自己的外边距，标题交给标签。
 * 在这里点过、按过键，就算用户接手了：机器人停手后不再自动切回「面板」。
 */
/** CB-103：「画面正在大屏直播」只在真在直播、且不是你接管着的时候说（?watch=true 打开也一样）。 */
export function showCastingNotice(
  casting: boolean,
  state: string | null,
): boolean {
  return casting && state !== "user_control";
}

export function ComputerViewPanel({
  agentId,
  name,
  variant = "pane",
}: {
  agentId: string;
  name?: string;
  variant?: "pane" | "rail";
}) {
  const engaged = () => markComputerEngaged(agentId);
  const liveStatus = useComputerStatus(agentId);
  const status = liveStatus ?? lastComputerStatusFor(agentId);
  // CB-101：预览给大屏直播让路时，状态行直接说明，免得以为电脑坏了。
  const [castingRaw, setCasting] = useState(false);
  // CB-103：接管中（含 ?watch=true 打开）不说「画面正在大屏直播」——此刻是你在控制。
  const casting = showCastingNotice(
    castingRaw,
    useComputerControl(agentId).state,
  );
  /*
   * 「画面 | 活动 | 文件」分段切换（桌面右栏与窄屏通用）。只是组件里的状态，不碰路由和 history（#315 那类返回栈问题）。
   * 默认「画面」；停在非「活动」标签时来了新活动，「活动」上亮未读点，切过去清掉。
   */
  const [tab, setTab] = useState<ComputerPanelTab>(() =>
    pendingActivityJump() ? "activity" : "screen",
  );
  const [fileScope, setFileScope] = useState("");
  const tabIdPrefix = useId();
  const [unread, setUnread] = useState(false);
  const seen = useRef<string | undefined>(undefined);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const onNewest = useCallback((id: string | undefined) => {
    if (!id) return;
    if (seen.current === undefined || tabRef.current === "activity") {
      seen.current = id;
      return;
    }
    if (id !== seen.current) setUnread(true);
  }, []);
  const showTab = useCallback((next: ComputerPanelTab) => {
    setTab(next);
    if (next === "activity") setUnread(false);
  }, []);
  if (tab === "activity" && unread) setUnread(false);
  // 聊天里点「在活动里看」：先切到「活动」。
  useWindowEvent(JUMP_TO_ACTIVITY, () => showTab("activity"));
  return (
    <section
      aria-label={"计算机"}
      className={
        variant === "rail" ? "computer-rail flex flex-col gap-3 pb-1" : "p-4"
      }
      data-mobile-tab={tab}
      onKeyDownCapture={engaged}
      onPointerDownCapture={engaged}
    >
      {/* 状态行：只在机器人有动作，或切到非「画面」标签看不见下方大屏直播占位卡时显示，避免与下方画面卡重复叠两层提示。 */}
      {status || (casting && tab !== "screen") ? (
        <div
          aria-live="polite"
          className="computer-status ch-content-enter"
          data-pending={status?.pending || undefined}
          data-casting={casting || undefined}
          data-visible={true}
          role="status"
        >
          {casting && !status?.pending ? (
            <>
              <span aria-hidden className="computer-status-dot is-cast" />
              <span className="computer-status-text">
                {"画面正在大屏直播，这里暂停预览；活动记录照常更新"}
              </span>
            </>
          ) : status ? (
            <>
              <span aria-hidden className="computer-status-dot" />
              <span className="computer-status-text">
                {status.pending
                  ? `${status.label}…`
                  : status.label.replace(/^正在/, "刚刚")}
              </span>
            </>
          ) : null}
        </div>
      ) : null}
      <div className="computer-panel-subbar">
        <GlassTabs<ComputerPanelTab>
          ariaLabel={"画面、活动或文件"}
          className="computer-mobile-tabs"
          idPrefix={tabIdPrefix}
          items={[
            {
              value: "screen",
              label: "画面",
              testId: "computer-mobile-tab-screen",
            },
            {
              value: "activity",
              testId: "computer-mobile-tab-activity",
              label: (
                <>
                  <span>{"活动"}</span>
                  {unread ? (
                    <>
                      <span aria-hidden className="computer-mobile-unread" />
                      <span className="sr-only">{"（有新活动）"}</span>
                    </>
                  ) : null}
                </>
              ),
            },
            {
              value: "files",
              label: "文件",
              testId: "computer-mobile-tab-files",
            },
          ]}
          onValueChange={showTab}
          tabClassName="computer-mobile-tab"
          value={tab}
        />
        {tab === "files" ? (
          <span className="computer-panel-workspace-path">
            {fileScope ? `/workspace/${fileScope}` : "/workspace"}
          </span>
        ) : null}
      </div>
      <div
        aria-labelledby={`${tabIdPrefix}-tab-screen`}
        className="computer-mobile-screen"
        id={`${tabIdPrefix}-panel-screen`}
        role="tabpanel"
      >
        <ComputerView
          active={tab === "screen"}
          browserChrome
          computerId={agentId}
          name={name}
          minWidth={0}
          minHeight={0}
          onLiveCastChange={setCasting}
        />
      </div>
      <div
        aria-labelledby={`${tabIdPrefix}-tab-activity`}
        className={`computer-mobile-activity computer-activity-card lg-card lg-surface ${variant === "rail" ? "computer-rail-activity" : "mt-8"}`}
        data-surface="panel"
        id={`${tabIdPrefix}-panel-activity`}
        role="tabpanel"
      >
        <h3 className="activity-heading">{"活动"}</h3>
        <ActivityLog computerId={agentId} onNewest={onNewest} />
      </div>
      <div
        aria-labelledby={`${tabIdPrefix}-tab-files`}
        className="computer-mobile-files"
        id={`${tabIdPrefix}-panel-files`}
        role="tabpanel"
      >
        <WorkspaceFilesPanel
          active={tab === "files"}
          agentId={agentId}
          onScopeChange={setFileScope}
        />
      </div>
    </section>
  );
}
