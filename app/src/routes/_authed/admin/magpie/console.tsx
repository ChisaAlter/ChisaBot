import { pageHead } from "@/lib/page-title";
import { IconExternalLink, IconRefresh } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  PageHeader,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorCard } from "@/components/ui/skyglass";
import { useElementEvent, useExternalConnection, useTimeout } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { MAGPIE_CONSOLE_PATH, magpieOverviewQueryOptions } from "@/lib/magpie";
import { bindEmbeddedIframeLogoutHider } from "./iframe-chrome";

export const MAGPIE_CONSOLE_LOAD_TIMEOUT_MS = 15_000;

export const Route = createFileRoute("/_authed/admin/magpie/console")({
  head: () => pageHead("Magpie 管理控制台"),
  component: MagpieConsolePage,
});

type ConsoleFrameStatus = "loading" | "loaded" | "timeout" | "error";

/**
 * The Magpie console embedded in 管理后台.
 */
function MagpieConsolePage() {
  const overview = useQuery(magpieOverviewQueryOptions());
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [frameStatus, setFrameStatus] =
    useState<ConsoleFrameStatus>("loading");
  const [nonce, setNonce] = useState(0);

  const ready =
    !overview.isPending && !overview.isError && Boolean(overview.data);
  const available = ready && overview.data?.managementAvailable !== false;
  const loaded = frameStatus === "loaded";
  const frameFailed = frameStatus === "timeout" || frameStatus === "error";

  function reloadFrame() {
    setFrameStatus("loading");
    setNonce((value) => value + 1);
  }

  useTimeout(
    () => {
      setFrameStatus((current) =>
        current === "loading" ? "timeout" : current,
      );
    },
    available && frameStatus === "loading"
      ? MAGPIE_CONSOLE_LOAD_TIMEOUT_MS
      : null,
    nonce,
  );

  useExternalConnection(
    available && frame ? objectConnectionKey(frame) : null,
    () => (frame ? bindEmbeddedIframeLogoutHider(frame) : undefined),
  );

  useElementEvent(
    frame,
    "error",
    available ? () => setFrameStatus("error") : null,
    undefined,
    nonce,
  );

  return (
    <div
      className="magpie-console flex min-h-0 flex-1 flex-col"
      data-slot="page-shell"
    >
      <div className="magpie-console-head">
        <PageHeader
          action={
            <div className="flex items-center gap-1">
              <Button
                aria-label="重新载入"
                disabled={!available}
                onClick={reloadFrame}
                size="sm"
                title="重新载入 Magpie 控制台"
                type="button"
                variant="ghost"
              >
                <IconRefresh />
                {"重新载入"}
              </Button>
              {available ? (
                <Button
                  nativeButton={false}
                  render={
                    <a
                      href={MAGPIE_CONSOLE_PATH}
                      rel="noopener noreferrer"
                      target="_blank"
                    />
                  }
                  size="sm"
                  variant="ghost"
                >
                  <IconExternalLink />
                  {"新窗口打开"}
                </Button>
              ) : null}
            </div>
          }
          description={
            overview.data?.version
              ? `Magpie ${overview.data.version} · 仅管理员可见 · 沿用 ChisaBot 登录`
              : "仅管理员可见 · 沿用 ChisaBot 登录"
          }
          eyebrow={
            <>
              <Link to="/admin/models">{"模型"}</Link>
              <span aria-hidden className="ph-crumb-sep">
                {"/"}
              </span>
              <Link className="ph-crumb-back" to="/admin/magpie">
                {"模型平台 Magpie"}
              </Link>
            </>
          }
          title="Magpie 管理"
        />
      </div>

      {overview.isPending ? (
        <div className="px-6 py-4">
          <PageSkeleton rows={3} tall />
        </div>
      ) : overview.isError ? (
        <div className="px-6">
          <ErrorCard
            error={overview.error}
            fallbackDescription="无法读取 Magpie 状态，请检查网络或服务连接后重试。"
            onRetry={() => void overview.refetch()}
            title="Magpie 状态暂时无法读取"
          />
        </div>
      ) : available ? (
        <div className="magpie-frame-wrap sg-card" data-surface="control">
          {frameStatus === "loading" ? (
            <div
              aria-label="正在载入 Magpie 控制台"
              className="magpie-frame-skeleton"
              role="status"
            >
              <span className="model-pill-shimmer" />
              <span>{"正在载入 Magpie 控制台…"}</span>
            </div>
          ) : null}
          {frameFailed ? (
            <div className="magpie-frame-fallback">
              <ErrorCard
                action={
                  <Button
                    nativeButton={false}
                    render={
                      <a
                        href={MAGPIE_CONSOLE_PATH}
                        rel="noopener noreferrer"
                        target="_blank"
                      />
                    }
                    size="sm"
                    variant="ghost"
                  >
                    <IconExternalLink />
                    {"新窗口打开"}
                  </Button>
                }
                description={
                  frameStatus === "timeout"
                    ? "等待超过 15 秒仍未完成载入，可能是 Magpie 服务正在启动或网络连接较慢。"
                    : "无法在内嵌窗口中载入 Magpie 控制台，请尝试重新载入或在新窗口打开。"
                }
                onRetry={reloadFrame}
                retryLabel="重新载入"
                title={
                  frameStatus === "timeout"
                    ? "Magpie 控制台载入超时"
                    : "Magpie 控制台载入失败"
                }
              />
            </div>
          ) : null}
          <iframe
            className="magpie-frame"
            data-loaded={loaded || undefined}
            key={nonce}
            onError={() => setFrameStatus("error")}
            onLoad={() => setFrameStatus("loaded")}
            ref={setFrame}
            referrerPolicy="same-origin"
            src={MAGPIE_CONSOLE_PATH}
            title="Magpie 管理控制台"
          />
        </div>
      ) : (
        <div className="px-6">
          <EmptyState
            action={
              <Button
                nativeButton={false}
                render={<Link to="/admin/magpie" />}
                size="sm"
                variant="outline"
              >
                {"返回模型平台"}
              </Button>
            }
            description="此部署没有为 ChisaBot 配置 Magpie 管理密钥，暂时无法内嵌控制台。"
            title="Magpie 管理未配置"
          />
        </div>
      )}
    </div>
  );
}
