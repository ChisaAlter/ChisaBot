import { IconLink, IconRocket, IconUsers } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PageRows, PageSection, PageShell } from "@/components/layout/page-shell";
import { StatusPill } from "@/components/settings/settings-primitives";
import { SharingWorkbench } from "@/components/settings/sharing-workbench";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/share")({
  head: () => pageHead("分享给朋友"),
  component: ShareWithFriendsPage,
});

/**
 * 设置 → 分享给朋友（Track D / PRD-P2-04）：两条路径用同一套 ChisaBot 卡片语言说明——
 * 邀请进你的实例，或让朋友自己一键 compose 装一份。
 */
function ShareWithFriendsPage() {
  const { data: currentUser } = useQuery(currentUserQueryOptions());
  const isAdmin = currentUser?.role === "admin";
  const caps = useQuery(deploymentCapabilitiesQueryOptions());
  const accountsUi = caps.data?.accountsUi !== false;
  const install = "sh deploy/friend-up.sh";

  return (
    <PageShell
      description={
        isAdmin
          ? "邀请朋友用你的实例，或让他自己装一份可分享的自托管助手。安全默认：应用只听本机、公网走 HTTPS 网关、单用户不直连公网。"
          : "导出 Bot 配方与多文件技能包，或一键 compose 自托管可分享的独立助手。安全默认：应用只听本机、公网走 HTTPS 网关、单用户不直连公网。"
      }
      title="分享给朋友"
    >
      {isAdmin ? (
        <PageSection
          description="每个账号的机器人、对话、记忆、密钥和设备都是分开的。"
          settingItem="share.share-invite"
          title="路径一 · 邀请进你的实例"
        >
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconUsers className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{"发一个一次性邀请链接"}</ItemTitle>
                <ItemDescription>
                  {"设置 → 账号 → 邀请朋友（需打开多账号）"}
                </ItemDescription>
              </ItemContent>
              <ItemActions className="shrink-0">
                {accountsUi ? (
                  <Button
                    nativeButton={false}
                    render={<Link to="/admin/accounts" />}
                    size="sm"
                  >
                    {"打开账号"}
                  </Button>
                ) : (
                  <StatusPill tone="neutral">
                    {"账号页已由部署配置关闭（CHISABOT_ACCOUNTS_UI=0）"}
                  </StatusPill>
                )}
              </ItemActions>
            </Item>
          </PageRows>
        </PageSection>
      ) : null}

      <PageSection
        description={<>在朋友的服务器上运行，默认仅允许本机访问。<a className="underline" href="https://github.com/ChisaAlter/ChisaBot/blob/main/docs/deploy.md" target="_blank" rel="noreferrer">查看部署与公网配置</a></>}
        settingItem="share.share-pack"
        title="路径二 · 一键 compose 自托管"
      >
        <PageRows>
          <Item size="sm">
            <ItemMedia variant="icon">
              <IconRocket className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{"好友可装包"}</ItemTitle>
              <ItemDescription className="font-mono text-xs">
                {install}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="shrink-0">
              <CopyButton size="sm" value={install} variant="outline">
                {"复制命令"}
              </CopyButton>
            </ItemActions>
          </Item>
          <Separator />
          <Item size="sm">
            <ItemMedia variant="icon">
              <IconLink className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{"安全默认已写进脚本"}</ItemTitle>
              <ItemDescription>
                {"公网请走 deploy/public，禁止把 :3001 绑到 0.0.0.0"}
              </ItemDescription>
            </ItemContent>
          </Item>
        </PageRows>
      </PageSection>

      <SharingWorkbench />
    </PageShell>
  );
}
