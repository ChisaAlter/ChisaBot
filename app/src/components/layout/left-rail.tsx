import { memo } from "react";
import { AppSidebar } from "@/components/app-sidebar/app-sidebar";
import { InLeftRail, RailParked } from "@/components/layout/rail-sidebar";
import { Sidebar, useOptionalSidebar } from "@/components/ui/sidebar";

/**
 * 登录后的左栏：只有机器人列表（CB-099 删掉了「机器人｜Claude Code」切换，不留空切换器）。
 *
 * `parked`：在设置 / 管理里，这条左栏不卸载，只藏起来（#403）。以前换到设置时它整个卸掉、关设置时重新挂上，
 * 重挂一次要重画整份名单、重新订阅、重新拉列表（4× 降速约 30ms，落在「关闭设置」那一下）。现在外面套一层
 * `hidden`（`display:none`，不占位、不可点、不进无障碍树），`Sidebar` 自己不接返回键、不拨收起开关、手机抽屉不打开；
 * 名单、滚动位置、搜索词都原样留着。`memo`：外壳每换一次地址都重画，藏着的左栏不跟着画。
 */
export const LeftRail = memo(function LeftRail({
  className,
  parked = false,
}: {
  className?: string;
  parked?: boolean;
}) {
  const sidebar = useOptionalSidebar();
  const collapsed = sidebar?.state === "collapsed" && !sidebar.isMobile;
  return (
    <div
      aria-hidden={collapsed || parked || undefined}
      className={parked ? "hidden" : "contents"}
      data-left-rail-parked={parked ? "true" : undefined}
      inert={collapsed || parked}
    >
      <RailParked value={parked || collapsed}>
        <Sidebar
          className={className}
          collapsible="offcanvas"
          parked={parked}
          variant="sidebar"
        >
          <div
            className="left-rail-shell"
            data-surface={sidebar?.isMobile ? undefined : "panel"}
          >
            <InLeftRail value={true}>
              <div className="left-rail-stack" data-testid="left-rail">
                <div
                  className="left-rail-pane"
                  data-active="true"
                  data-pane="bots"
                >
                  <AppSidebar />
                </div>
              </div>
            </InLeftRail>
          </div>
        </Sidebar>
      </RailParked>
    </div>
  );
});
