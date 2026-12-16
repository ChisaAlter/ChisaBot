import {
  IconAdjustmentsHorizontal,
  IconArrowBackUp,
  IconKey,
  IconNetwork,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { sanitizeModelSetupReturnTo } from "@/components/agents/model-setup-hint";
import {
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { ChatModelSection } from "@/components/settings/chat-model-section";
import { ContextPolicyPanel } from "@/components/settings/context-policy-panel";
import { FallbackModelsCard } from "@/components/settings/fallback-models";
import { HistorySummaryModelCard } from "@/components/settings/history-summary-model";
import {
  ImageDefaultCard,
  VisionDefaultCard,
} from "@/components/settings/media-models";
import { MediaPoolSettingsSection } from "@/components/settings/media-pool-settings";
import { SpeechSettingsSection } from "@/components/settings/speech-settings";
import { WebSearchSettingsSection } from "@/components/settings/web-search-settings";
import { Button } from "@/components/ui/button";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { ErrorCard } from "@/components/ui/skyglass";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { mediaAdminQueryOptions } from "@/lib/media-models";
import { canLoadModelCatalog } from "@/lib/model-settings/form";
import { MODEL_PROVIDER_PRESETS } from "@/lib/model-settings/presets";
import { modelSettingsQueryOptions } from "@/lib/model-settings/queries";
import { pageHead } from "@/lib/page-title";
import { useRouteTab } from "@/lib/settings/tab-hash";

export type ModelsSearchParams = {
  open?: "1";
  preset?: string;
  returnTo?: string;
};

export function validateModelsSearch(
  search: Record<string, unknown>,
): ModelsSearchParams {
  const out: ModelsSearchParams = {};
  if (search.open === "1" || search.open === true) {
    out.open = "1";
  }
  if (typeof search.preset === "string") {
    const trimmed = search.preset.trim();
    const matched = MODEL_PROVIDER_PRESETS.find(
      (preset) => preset.id === trimmed,
    );
    if (matched) {
      out.preset = matched.id;
    }
  }
  const safeReturnTo = sanitizeModelSetupReturnTo(search.returnTo);
  if (safeReturnTo) {
    out.returnTo = safeReturnTo;
  }
  return out;
}

export const Route = createFileRoute("/_authed/admin/models")({
  head: () => pageHead("模型管理"),
  validateSearch: validateModelsSearch,
  component: ModelSettingsPage,
});

type ModelTab = "chat" | "multimodal" | "speech" | "search";

const MODEL_TAB_ANCHORS: Record<string, ModelTab> = {
  "models.chat-model": "chat",
  "models.fallback-models": "chat",
  "fallback-models": "chat",
  "models.history-summary": "chat",
  "models.context-policy": "chat",
  "context-policy": "chat",
  "models.image-model": "multimodal",
  "image-model": "multimodal",
  "models.vision-model": "multimodal",
  "vision-model": "multimodal",
  "models.media-pool": "multimodal",
  "media-pool": "multimodal",
  "models.speech-service": "speech",
  "speech-service": "speech",
  "models.web-search": "search",
  "web-search": "search",
};

function ModelSettingsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const settings = useQuery(modelSettingsQueryOptions());
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const desktopLocal =
    capabilities.data?.deploymentMode === "desktop-local";
  const catalogReady = settings.data
    ? canLoadModelCatalog(settings.data)
    : false;
  const chatModelReady = Boolean(settings.data?.model.trim() && catalogReady);
  const [retainedReturnTo, setRetainedReturnTo] = useState<string | undefined>(
    () => sanitizeModelSetupReturnTo(search.returnTo),
  );
  useEffect(() => {
    const valid = sanitizeModelSetupReturnTo(search.returnTo);
    if (valid) {
      setRetainedReturnTo(valid);
    }
  }, [search.returnTo]);
  const returnTo =
    sanitizeModelSetupReturnTo(search.returnTo) ?? retainedReturnTo;
  const [activeTab, setActiveTab] = useRouteTab(MODEL_TAB_ANCHORS, "chat");
  const handleSearchConsumed = useCallback(() => {
    if (search.open !== undefined || search.preset !== undefined) {
      const preservedReturnTo = sanitizeModelSetupReturnTo(search.returnTo);
      void navigate({
        search: preservedReturnTo ? { returnTo: preservedReturnTo } : {},
        replace: true,
      });
    }
  }, [navigate, search.open, search.preset, search.returnTo]);

  return (
    <PageShell
      action={
        <div className="flex flex-wrap gap-2">
          <Button
            nativeButton={false}
            render={<Link to="/admin/credentials" />}
            size="sm"
            variant="outline"
          >
            <IconKey />
            {"模型密钥"}
          </Button>
          {desktopLocal ? null : (
            <Button
              nativeButton={false}
              render={<Link to="/admin/magpie" />}
              size="sm"
              variant="outline"
            >
              <IconNetwork />
              {"Magpie 网关"}
            </Button>
          )}
          <Button
            nativeButton={false}
            render={<Link to="/admin/enterprise" />}
            size="sm"
            variant="outline"
          >
            <IconAdjustmentsHorizontal />
            {"白盒工作台"}
          </Button>
        </div>
      }
      description="配置聊天、多模态、语音与联网搜索模型；保存后从下一轮对话生效，无需重启。"
      title="模型"
    >
      {returnTo && chatModelReady ? (
        <section
          aria-label="模型已就绪，返回对话"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_srgb,var(--sem-success)_35%,var(--line-strong))] bg-[var(--control-bg)] px-4 py-3"
          data-return-to={returnTo}
          data-surface="control"
          data-testid="models-return-to-chat-banner"
          role="status"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium text-[var(--ink-1)] text-sm">
              {"聊天模型已就绪"}
            </p>
            <p className="text-[var(--ink-3)] text-xs leading-5">
              {"现在可以返回刚才的对话，继续发送已保存的草稿。"}
            </p>
          </div>
          <Button
            data-testid="models-return-to-chat-action"
            onClick={() => router.history.push(returnTo)}
            size="sm"
            type="button"
            variant="default"
          >
            <IconArrowBackUp className="size-4" />
            {"返回刚才的对话"}
          </Button>
        </section>
      ) : null}

      <div className="mt-4">
        <GlassTabs<ModelTab>
          ariaLabel="模型设置分类"
          items={[
            { value: "chat", label: "对话与上下文", testId: "models-tab-chat" },
            {
              value: "multimodal",
              label: "生图与多模态",
              testId: "models-tab-multimodal",
            },
            { value: "speech", label: "语音服务", testId: "models-tab-speech" },
            { value: "search", label: "联网搜索", testId: "models-tab-search" },
          ]}
          onValueChange={setActiveTab}
          value={activeTab}
        />
      </div>

      {activeTab === "chat" ? (
        <>
          {settings.isPending ? (
            <PageSection title="聊天模型">
              <PageSkeleton rows={3} />
            </PageSection>
          ) : settings.error || !settings.data ? (
            <PageSection title="聊天模型">
              <ErrorCard
                action={
                  <Button
                    onClick={() => void settings.refetch()}
                    size="sm"
                    variant="outline"
                  >
                    {"重试"}
                  </Button>
                }
                title={settings.error?.message ?? "无法加载模型设置。"}
              />
            </PageSection>
          ) : (
            <ChatModelSection
              config={settings.data}
              initialOpen={search.open === "1"}
              initialPresetId={search.preset}
              onSearchConsumed={handleSearchConsumed}
            />
          )}

          <PageSection
            description="主模型额度耗尽或异常时依次切换；未指定时自动挑选同一平台的可用模型。"
            id="fallback-models"
            settingItem="models.fallback-models"
            title="备用模型"
          >
            <FallbackModelsCard
              catalogReady={catalogReady}
              mainModel={settings.data?.model ?? ""}
            />
          </PageSection>

          <PageSection
            description="长对话压缩前文时使用的摘要模型，未指定时跟随主模型。"
            title="历史摘要"
          >
            <HistorySummaryModelCard catalogReady={catalogReady} />
          </PageSection>

          <ContextPolicyPanel catalogReady={catalogReady} />
        </>
      ) : null}

      {activeTab === "multimodal" ? (
        <>
          <MediaDefaults />
          <MediaPoolSettingsSection />
        </>
      ) : null}

      {activeTab === "speech" ? <SpeechSettingsSection /> : null}

      {activeTab === "search" ? <WebSearchSettingsSection /> : null}
    </PageShell>
  );
}

/**
 * 生图模型 / 识图模型（DESIGN.md §59）：所有人的默认。
 */
function MediaDefaults() {
  const media = useQuery(mediaAdminQueryOptions());
  const personal = (
    <Link className="media-personal-link" to="/settings/media">
      {"只给自己换？去 生图与识图"}
    </Link>
  );

  return (
    <>
      <div className="media-anchor" id="image-model">
        <PageSection
          action={personal}
          description="机器人画图、改图（image_generate / image_edit）用的模型，所有人的默认。"
          settingItem="models.image-model"
          title="生图模型"
        >
          {media.isPending ? (
            <PageSkeleton rows={2} />
          ) : media.error || !media.data ? (
            <ErrorCard
              action={
                <Button
                  onClick={() => void media.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              title={media.error?.message ?? "无法加载生图设置"}
            />
          ) : (
            <ImageDefaultCard current={media.data.image} />
          )}
        </PageSection>
      </div>

      <div className="media-anchor" id="vision-model">
        <PageSection
          description="聊天里上传的图片如何让机器人理解，所有人的默认。"
          settingItem="models.vision-model"
          title="识图模型"
        >
          {media.isPending ? (
            <PageSkeleton rows={1} />
          ) : media.error || !media.data ? (
            <ErrorCard
              action={
                <Button
                  onClick={() => void media.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              title={media.error?.message ?? "无法加载识图设置"}
            />
          ) : (
            <VisionDefaultCard current={media.data.vision} />
          )}
        </PageSection>
      </div>
    </>
  );
}
