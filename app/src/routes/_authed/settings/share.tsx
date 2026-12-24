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
 * 设置 → 分享给朋友（Track D / PRD-P2-04）：用日常语言说明三条路径——
 * 邀请朋友加入、让朋友自己部署一份，或分享机器人配置与技能包。
 * 命令、端口和文件格式等开发者细节收进折叠区，需要时再展开。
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
          ? "邀请朋友加入，或把机器人配置分享给朋友。"
          : "把机器人配置、技能包分享给朋友，或让朋友自己部署一份。"
      }
      title="分享给朋友"
    >
      {isAdmin ? (
        <PageSection
          description="每个账号的机器人、对话、记忆、密钥和设备都是分开的。"
          settingItem="share.share-invite"
          title="路径一 · 邀请朋友加入你的实例"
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
        description={<>在朋友自己的服务器上运行，默认只有本机能访问。<a className="underline" href="https://github.com/ChisaAlter/ChisaBot/blob/main/docs/deploy.md" target="_blank" rel="noreferrer">查看部署与公网配置</a></>}
        settingItem="share.share-pack"
        title="路径二 · 让朋友自己部署一份"
      >
        <PageRows>
          <Item size="sm">
            <ItemMedia variant="icon">
              <IconRocket className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{"一键安装脚本"}</ItemTitle>
              <ItemDescription>
                {"在朋友的服务器上运行一条命令即可安装。"}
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
              <ItemTitle>{"默认只允许本机访问"}</ItemTitle>
              <ItemDescription>
                {"需要让公网访问时，请按部署文档配置反向代理和访问控制。"}
              </ItemDescription>
            </ItemContent>
          </Item>
          <details
            className="px-4 pb-3 text-muted-foreground text-xs"
            data-testid="share-deploy-details"
          >
            <summary className="cursor-pointer select-none font-medium">
              {"技术细节"}
            </summary>
            <div className="mt-2 flex flex-col gap-1.5">
              <p className="font-mono text-[11px]">{install}</p>
              <p>
                {"公网请走 deploy/public，禁止把 :3001 绑到 0.0.0.0"}
              </p>
            </div>
          </details>
        </PageRows>
      </PageSection>

      <SharingWorkbench />
    </PageShell>
  );
}
