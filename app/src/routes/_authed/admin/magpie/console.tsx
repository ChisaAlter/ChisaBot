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
import { EmptyState } from "@/components/ui/skyglass";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { MAGPIE_CONSOLE_PATH, magpieOverviewQueryOptions } from "@/lib/magpie";
import { bindEmbeddedIframeLogoutHider } from "./iframe-chrome";

export const Route = createFileRoute("/_authed/admin/magpie/console")({
  head: () => pageHead("Magpie 管理控制台"),
  component: MagpieConsolePage,
});

/**
 * The Magpie console embedded in 管理后台.
 */
function MagpieConsolePage() {
  const overview = useQuery(magpieOverviewQueryOptions());
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [nonce, setNonce] = useState(0);

  const ready = !overview.isPending && !overview.isError;
  const available = ready && overview.data?.managementAvailable !== false;

  useExternalConnection(
    available && frame ? objectConnectionKey(frame) : null,
    () => (frame ? bindEmbeddedIframeLogoutHider(frame) : undefined),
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
                onClick={() => {
                  setLoaded(false);
                  setNonce((value) => value + 1);
                }}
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
      ) : available ? (
        <div className="magpie-frame-wrap sg-card" data-surface="control">
          {!loaded ? (
            <div
              aria-label="正在载入 Magpie 控制台"
              className="magpie-frame-skeleton"
              role="status"
            >
              <span className="model-pill-shimmer" />
              <span>{"正在载入 Magpie 控制台…"}</span>
            </div>
          ) : null}
          <iframe
            className="magpie-frame"
            data-loaded={loaded || undefined}
            key={nonce}
            onLoad={() => setLoaded(true)}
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
