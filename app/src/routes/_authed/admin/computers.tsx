import { IconCloudUpload, IconDeviceDesktop } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { StaggerItem } from "@/components/layout/stagger";
import { ExecutionNodePanel } from "@/components/settings/execution-node-panel";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { useBotNames } from "@/lib/agents/bot-names";
import { executionNodesQueryOptions } from "@/lib/app-packages";
import {
  forgetOrphanComputerMutationOptions,
  setComputerStateMutationOptions,
} from "@/lib/computers/mutations";
import {
  type ComputerProfile,
  computerFleetQueryOptions,
  sortComputers,
} from "@/lib/computers/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/admin/computers")({
  head: () => pageHead("云端浏览器"),
  component: ComputersPage,
});

function ComputersPage() {
  /** Bot id currently running a stop/reset request. */
  const [busy, setBusy] = useState<string | null>(null);
  /** Reset deletes the browser profile, so it requires confirmation. */
  const [confirming, setConfirming] = useState<string | null>(null);
  /** Updating restarts a running computer mid-task, so it is confirmed too. */
  const [confirmingUpdate, setConfirmingUpdate] = useState<string | null>(null);
  /** Deleting a left-over browser removes its sign-ins for good, so it is confirmed too. */
  const [confirmingForget, setConfirmingForget] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const nameFor = useBotNames();

  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const isDesktopLocal = capabilities.data?.deploymentMode === "desktop-local";

  const fleet = useQuery({
    ...computerFleetQueryOptions(),
    enabled: !capabilities.isPending && !isDesktopLocal,
  });
  const nodesQuery = useQuery({
    ...executionNodesQueryOptions(),
    enabled: !capabilities.isPending && !isDesktopLocal,
  });
  const setState = useMutation(setComputerStateMutationOptions(queryClient));
  const forget = useMutation(forgetOrphanComputerMutationOptions(queryClient));

  if (capabilities.isPending) {
    return (
      <PageShell
        description="每个机器人的浏览器和它保存的配置文件。"
        title="云端浏览器"
      >
        <PageSkeleton rows={3} />
      </PageShell>
    );
  }

  if (isDesktopLocal) {
    return (
      <PageShell
        description="本地模式通过已连接的电脑操作浏览器。云端浏览器可在 VPS 部署中使用。"
        title="云端浏览器"
      >
        <PageSection title="桌面本地模式说明">
          <PageRows>
            <Item data-testid="computers-local-notice" size="sm">
              <ItemMedia variant="icon">
                <IconDeviceDesktop className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>
                  <span>{"此功能仅适用于云端 VPS 部署"}</span>
                  <StatusPill dot tone="ok">
                    {"本地模式"}
                  </StatusPill>
                </ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {
                    "在本地模式下，助手会直接通过本机 PC 设备节点受控访问你的本地浏览器、文件与终端，无需额外云端容器。如需 7×24 小时云端托管与独立云端浏览器，可一键部署自己的 VPS。"
                  }
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  nativeButton={false}
                  render={<Link to="/settings/devices" />}
                  size="sm"
                  variant="outline"
                >
                  {"本机设备"}
                </Button>
                <Button
                  nativeButton={false}
                  render={<Link to="/settings/connection" />}
                  size="sm"
                >
                  <IconCloudUpload />
                  {"部署到 VPS"}
                </Button>
              </ItemActions>
            </Item>
          </PageRows>
        </PageSection>
      </PageShell>
    );
  }

  const computers = fleet.data?.computers
    ? sortComputers(fleet.data.computers)
    : null;
  /** 名字：机器人的名字；默认浏览器；已删除的机器人。服务器没说的时候退回旧的按 id 查名字。 */
  const titleOf = (computer: ComputerProfile) =>
    computer.owner === "deleted"
      ? "已删除的机器人"
      : computer.owner === "default"
        ? "默认浏览器"
        : (computer.botName ?? nameFor(computer.botId));
  const titleFor = (botId: string | null) => {
    const found = computers?.find((computer) => computer.botId === botId);
    return found ? titleOf(found) : botId ? nameFor(botId) : "";
  };
  // 激活的远程节点使用共享进程，即使静态回退节点是独立沙箱。
  const isolation = nodesQuery.data?.activeNodeId ? "shared" : fleet.data?.isolation;
  const hasConfiguredComputerBackend = Boolean(
    nodesQuery.data?.activeNodeId ||
      nodesQuery.data?.staticFallbackConfigured ||
      (computers && computers.length > 0),
  );
  /*
   * A list that could not be read. A refused stop, reset or update is said beside the buttons
   * instead, because the top of this page is a long scroll away from them.
   */
  const problem = fleet.error ? "暂时无法列出云端浏览器。" : null;

  const runForget = (botId: string) => {
    setBusy(botId);
    forget.mutate(
      { botId },
      {
        onSettled: () => setBusy(null),
        onSuccess: () => setConfirmingForget(null),
      },
    );
  };

  const run = (botId: string, action: "stop" | "reset" | "update") => {
    setBusy(botId);
    setConfirming(null);
    setConfirmingUpdate(null);
    setState.mutate({ action, botId }, { onSettled: () => setBusy(null) });
  };

  return (
    <PageShell
      description="管理执行节点和各个机器人的浏览器登录状态。"
      title={"云端浏览器"}
    >
      {problem ? (
        <ErrorCard
          className="mt-4"
          description={problem}
          onRetry={() => void fleet.refetch()}
          title="云端浏览器状态读取失败"
        />
      ) : null}

      {hasConfiguredComputerBackend && isolation === "shared" ? (
        <p className="mt-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-muted-foreground text-sm">
          {
            "机器人共用执行进程、工作区文件和出口 IP。每个机器人的浏览器配置、登录状态和标签页各自独立。"
          }
        </p>
      ) : hasConfiguredComputerBackend && isolation === "per-bot" ? (
        <p className="mt-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-muted-foreground text-sm">
          {
            "每个机器人使用独立沙箱，工作区文件和浏览器配置各自隔离。"
          }
        </p>
      ) : null}

      <ExecutionNodePanel settingItem="computers.execution-nodes" />

      <PageSection title="浏览器实例">
        {setState.error || (forget.error && confirmingForget === null) ? (
          <ErrorCard
            className="mb-3"
            description={(setState.error ?? forget.error)?.message}
            onRetry={() => {
              setState.reset();
              forget.reset();
              void fleet.refetch();
            }}
            title="操作失败"
          />
        ) : null}
        {computers === null && problem ? (
          <PageEmpty>{"列表无法加载。"}</PageEmpty>
        ) : computers === null ? null : computers.length === 0 ? (
          <PageEmpty>
            {hasConfiguredComputerBackend
              ? "机器人首次访问网页后，浏览器会出现在这里。"
              : "尚未配置云端浏览器。"}
          </PageEmpty>
        ) : (
          <PageRows>
            {computers.map((computer, index) => (
              <StaggerItem index={index} key={computer.botId}>
                <Item size="sm">
                  <ItemContent>
                    <ItemTitle title={computer.botId}>
                      {titleOf(computer)}
                    </ItemTitle>
                    {computer.owner === "deleted" ? (
                      <ItemDescription>
                        <span className="font-mono text-xs">
                          {computer.botId}
                        </span>
                        {
                          " · 机器人已经删除，这个浏览器还留着它的配置文件和登录状态。"
                        }
                      </ItemDescription>
                    ) : null}
                    <ItemDescription>
                      {computer.running
                        ? `浏览器运行于 ${new Date(computer.startedAt ?? "").toLocaleTimeString("zh-CN")}`
                        : "没有正在运行的浏览器。下次机器人需要时它会启动。"}
                      {" · "}
                      {computer.egress === undefined
                        ? "出口未报告"
                        : computer.egress === null
                          ? "直接离开"
                          : `通过 ${computer.egress} 离开`}
                      {computer.updateAvailable ? "· 有更新可用" : ""}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    {computer.owner === "deleted" ? (
                      <Button
                        disabled={busy === computer.botId}
                        onClick={() => {
                          forget.reset();
                          setConfirmingForget(computer.botId);
                        }}
                        size="sm"
                        variant="outline"
                      >
                        {"删除"}
                      </Button>
                    ) : (
                      <>
                        {computer.updateAvailable ? (
                          <Button
                            disabled={busy === computer.botId}
                            onClick={() => setConfirmingUpdate(computer.botId)}
                            size="sm"
                            variant="outline"
                          >
                            {"更新计算机"}
                          </Button>
                        ) : null}
                        <Button
                          disabled={
                            busy === computer.botId || !computer.running
                          }
                          onClick={() => void run(computer.botId, "stop")}
                          size="sm"
                          variant="outline"
                        >
                          {busy === computer.botId
                            ? "正在处理中…"
                            : "停止浏览器"}
                        </Button>
                        <Button
                          disabled={busy === computer.botId}
                          onClick={() => setConfirming(computer.botId)}
                          size="sm"
                          variant="outline"
                        >
                          {"重置"}
                        </Button>
                      </>
                    )}
                  </ItemActions>
                </Item>
                {index !== computers.length - 1 && <Separator />}
              </StaggerItem>
            ))}
          </PageRows>
        )}
      </PageSection>

      {/*
       * A DIALOG RATHER THAN AN INLINE CONFIRM. Resetting signs a Bot out of everything it has ever
       * logged into and cannot be undone, and the row it was confirmed on was one of several
       * identical-looking rows. The dialog names the Bot, so the sentence somebody agrees to says
       * which computer it destroys.
       */}
      <Dialog
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        open={confirming !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {`重置「${titleFor(confirming)}」的浏览器？`}
            </DialogTitle>
            <DialogDescription>
              {
                "它的配置文件被删除，因此机器人已从它登录的每个服务中注销并开始干净。这不能被撤销。"
              }
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              onClick={() => setConfirming(null)}
              size="sm"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={busy === confirming}
              onClick={() => {
                if (confirming) void run(confirming, "reset");
              }}
              size="sm"
              variant="destructive"
            >
              {busy === confirming ? "正在重置…" : "重置它"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (!open) setConfirmingUpdate(null);
        }}
        open={confirmingUpdate !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {`更新「${titleFor(confirmingUpdate)}」的计算机？`}
            </DialogTitle>
            <DialogDescription>
              {
                "它移动到此部署现在运行的计算机镜像上。它的文件和登录被保留。如果它正在运行，它会重新启动，这会中断它当前正在做的任何事情。"
              }
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              onClick={() => setConfirmingUpdate(null)}
              size="sm"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={busy === confirmingUpdate}
              onClick={() => {
                if (confirmingUpdate) void run(confirmingUpdate, "update");
              }}
              size="sm"
            >
              {busy === confirmingUpdate ? "更新中…" : "更新它"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (!open && busy !== confirmingForget) setConfirmingForget(null);
        }}
        open={confirmingForget !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{"删除这个浏览器？"}</DialogTitle>
            <DialogDescription>
              {
                "它属于一个已经删除的机器人。浏览器的配置文件、登录状态（cookies）和接管记录会一起删除，不能撤销。"
              }
            </DialogDescription>
          </DialogHeader>
          {confirmingForget ? (
            <p className="font-mono text-muted-foreground text-xs">
              {confirmingForget}
            </p>
          ) : null}
          {forget.error && confirmingForget !== null ? (
            <ErrorCard
              description={forget.error.message}
              onRetry={() => {
                if (confirmingForget) runForget(confirmingForget);
              }}
              title="删除失败"
            />
          ) : null}
          <DialogFooter>
            <Button
              disabled={busy === confirmingForget}
              onClick={() => setConfirmingForget(null)}
              size="sm"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={busy === confirmingForget}
              onClick={() => {
                if (confirmingForget) runForget(confirmingForget);
              }}
              size="sm"
              variant="destructive"
            >
              {busy === confirmingForget ? "正在删除…" : "删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <p className="mt-4 text-muted-foreground text-sm">
        <strong>{"停止"}</strong>{" "}
        {
          "关闭浏览器并保留其登录信息：机器人接下来要做的第一件事是在它离开的地方重新启动它。"
        }{" "}
        <strong>{"重置"}</strong>{" "}
        {"删除配置文件，这样机器人退出所有内容并干净开始。"}
        <strong>{"删除"}</strong>{" "}
        {
          "只出现在已删除的机器人留下的浏览器上：连同它的登录状态一起删掉。删除机器人时它的浏览器会自动删除。"
        }
        <strong>{"更新计算机"}</strong>{" "}
        {
          "当计算机运行比此部署更旧的镜像时出现，并将其移动到新版本，保留其文件和登录记录。三者都记录在"
        }{" "}
        <Link className="underline" to="/admin/audit">
          {"审计"}
        </Link>
        .
      </p>
    </PageShell>
  );
}
