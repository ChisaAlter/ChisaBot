import { pageHead } from "@/lib/page-title";
import {
  IconAdjustmentsHorizontal,
  IconBrain,
  IconCheck,
  IconKey,
  IconNetwork,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { ChatModelFormFields } from "@/components/settings/chat-model-form";
import { ContextPolicyPanel } from "@/components/settings/context-policy-panel";
import { FallbackModelsCard } from "@/components/settings/fallback-models";
import { HistorySummaryModelCard } from "@/components/settings/history-summary-model";
import {
  ImageDefaultCard,
  VisionDefaultCard,
} from "@/components/settings/media-models";
import { MediaPoolSettingsSection } from "@/components/settings/media-pool-settings";
import { PooledApiKeysDialog } from "@/components/settings/pooled-api-keys";
import {
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { SpeechSettingsSection } from "@/components/settings/speech-settings";
import { WebSearchSettingsSection } from "@/components/settings/web-search-settings";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { ErrorCard } from "@/components/ui/skyglass";
import { mediaAdminQueryOptions } from "@/lib/media-models";
import {
  type ModelSettingsCurrent,
  modelSettingsInput,
  modelSettingsValidation,
  type PooledKeyDraft,
  pooledKeyDraftKey,
  pooledKeyDraftsFromCurrent,
} from "@/lib/model-settings/form";
import { modelSettingsQueryOptions } from "@/lib/model-settings/queries";
import {
  draftFromModelConfig,
  useChatModelForm,
} from "@/lib/model-settings/use-chat-model-form";
import { useRouteTab } from "@/lib/settings/tab-hash";

export const Route = createFileRoute("/_authed/admin/models")({
  head: () => pageHead("模型管理"),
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
  const settings = useQuery(modelSettingsQueryOptions());
  const [activeTab, setActiveTab] = useRouteTab(MODEL_TAB_ANCHORS, "chat");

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
          <Button
            nativeButton={false}
            render={<Link to="/admin/magpie" />}
            size="sm"
            variant="outline"
          >
            <IconNetwork />
            {"Magpie 网关"}
          </Button>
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
            <ChatModelSection config={settings.data} />
          )}

          <PageSection
            description="主模型额度用完或连接异常时按顺位依次切换。"
            id="fallback-models"
            settingItem="models.fallback-models"
            title="备用模型"
          >
            <FallbackModelsCard mainModel={settings.data?.model ?? ""} />
          </PageSection>

          <PageSection
            description="长对话压缩前文时使用的摘要模型，未指定时跟随主模型。"
            title="历史摘要"
          >
            <HistorySummaryModelCard />
          </PageSection>

          <ContextPolicyPanel />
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

function ChatModelSection({ config }: { config: ModelSettingsCurrent }) {
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [chatDialogOpen, setChatDialogOpen] = useState(false);
  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const nextPooledKeyRef = useRef(0);

  const form = useChatModelForm({
    savedConfig: config,
    onUserChange: () => setSavedNotice(null),
  });
  const {
    current,
    setCurrent,
    draft,
    setDraft,
    errors,
    setErrors,
    feedback,
    setFeedback,
    busy,
    saveModel: save,
    testModel: testConnection,
    syncToConfig,
    updateField: change,
  } = form;

  function syncDraftToCurrent() {
    syncToConfig(current);
  }

  function addPooledKey() {
    nextPooledKeyRef.current += 1;
    const clientKey = `new-${nextPooledKeyRef.current}`;
    change("pooledKeys", [
      ...(draft.pooledKeys ?? []),
      { kind: "new", clientKey, label: "", apiKey: "" },
    ]);
  }

  function updatePooledKey(
    entryKey: string,
    updater: (entry: PooledKeyDraft) => PooledKeyDraft,
  ) {
    change(
      "pooledKeys",
      (draft.pooledKeys ?? []).map((entry) =>
        pooledKeyDraftKey(entry) === entryKey ? updater(entry) : entry,
      ),
    );
  }

  function removeNewPooledKey(clientKey: string) {
    change(
      "pooledKeys",
      (draft.pooledKeys ?? []).filter(
        (entry) => !(entry.kind === "new" && entry.clientKey === clientKey),
      ),
    );
  }

  const saveAction = useAsyncAction(() => submit("save"), {
    errorToast: false,
  });
  const testAction = useAsyncAction(() => submit("test"), {
    errorToast: false,
  });

  async function submit(action: "save" | "test"): Promise<boolean> {
    if (busy) return false;
    const validation = modelSettingsValidation(draft, current);
    setErrors(validation);
    setFeedback(null);
    if (Object.keys(validation).length) {
      throw new Error("请先修正标出的字段");
    }
    const input = modelSettingsInput(draft);
    try {
      if (action === "test") {
        const result = await testConnection.mutateAsync(input);
        setFeedback({
          ok: result.ok,
          message: `${result.message}${result.ok ? `（${Math.round(result.latencyMs)} 毫秒）` : ""}`,
        });
        if (!result.ok) throw new Error(result.message);
        return true;
      }
      const saved = await save.mutateAsync(input);
      setCurrent(saved);
      setDraft(draftFromModelConfig(saved));
      setFeedback(null);
      setSavedNotice("已保存，下一轮对话将使用新的模型设置。");
      return true;
    } catch (error) {
      setFeedback({
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : action === "save"
              ? "无法保存模型设置。"
              : "无法测试模型连接。",
      });
      throw error;
    } finally {
      save.reset();
      testConnection.reset();
    }
  }

  const projections = config.pooledKeys ?? current.pooledKeys ?? [];
  const healthyPoolCount = projections.filter((k) => k.healthy).length;
  const pooledCount = projections.length;

  const chatDirty =
    draft.provider !== current.provider ||
    draft.model !== current.model ||
    draft.baseUrl !== current.baseUrl ||
    draft.useApiKey !== current.useApiKey ||
    draft.apiKey !== "";

  const poolDirty =
    JSON.stringify(draft.pooledKeys ?? []) !==
    JSON.stringify(pooledKeyDraftsFromCurrent(current.pooledKeys));

  return (
    <PageSection
      action={
        <Button
          data-testid="chat-model-edit"
          onClick={() => {
            syncDraftToCurrent();
            setChatDialogOpen(true);
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          {"编辑主模型"}
        </Button>
      }
      settingItem="models.chat-model"
      title="聊天模型"
    >
      <div className="space-y-4">
        <PageRows>
        <SettingsRow
          badge={
            <StatusPill
              tone={current.source === "saved" ? "accent" : "neutral"}
            >
              {current.source === "saved" ? "网页配置" : "部署配置"}
            </StatusPill>
          }
          description={`${current.provider === "openai" ? "OpenAI 兼容" : "Anthropic"} · ${current.baseUrl || "未填写接口地址"}`}
          icon={IconBrain}
          kind="action"
          onClick={() => {
            syncDraftToCurrent();
            setChatDialogOpen(true);
          }}
          testId="chat-model-row"
          title={current.model || "未设置默认模型"}
          value="编辑"
        />

        <SettingsRow
          badge={
            <StatusPill
              dot={current.useApiKey && current.hasApiKey}
              tone={
                !current.useApiKey
                  ? "neutral"
                  : current.hasApiKey
                    ? "ok"
                    : "warn"
              }
            >
              {!current.useApiKey ? (
                "无需密钥"
              ) : current.hasApiKey ? (
                <>
                  <IconCheck className="size-3" />
                  {"API Key 已配置"}
                </>
              ) : (
                "API Key 未配置"
              )}
            </StatusPill>
          }
          description={
            pooledCount > 0
              ? `已配 ${pooledCount} 个备选 Key，其中 ${healthyPoolCount} 个当前健康（限流或异常时自动轮换）`
              : "配置多个备选 API Key 实现粘性故障转移，触发限流或异常时自动切换。"
          }
          icon={IconKey}
          kind="action"
          onClick={() => {
            syncDraftToCurrent();
            setPoolDialogOpen(true);
          }}
          testId="pooled-keys-row"
          title="主鉴权与备选 API Key 池"
          value={pooledCount > 0 ? `${pooledCount} 个备选` : "管理密钥池"}
        />
      </PageRows>

      {savedNotice ? (
        <p className="mt-3 text-muted-foreground text-sm" role="status">
          {savedNotice}
        </p>
      ) : null}

      <SettingsDialog
        className="sm:max-w-xl"
        description="测试当前填写的配置不会自动保存；测试会向模型发送一条简短验证请求。"
        dirty={chatDirty}
        error={
          feedback && !feedback.ok ? feedback.message : null
        }
        footer={
          <>
            <Button
              className="mr-auto"
              disabled={busy || saveAction.state === "pending"}
              feedback="test"
              onClick={() => void testAction.run()}
              state={testAction.state}
              type="button"
              variant="outline"
            >
              {"测试连接"}
            </Button>
            <Button
              disabled={busy}
              onClick={() => setChatDialogOpen(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="chat-model-save"
              disabled={busy || testAction.state === "pending"}
              feedback="save"
              state={saveAction.state}
              type="submit"
            >
              {"保存设置"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          setChatDialogOpen(open);
          if (!open) syncDraftToCurrent();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void saveAction.run().then((ok) => {
            if (ok) setChatDialogOpen(false);
          });
        }}
        open={chatDialogOpen}
        testId="chat-model-dialog"
        title="聊天模型配置"
      >
        <div className="space-y-4">
          <ChatModelFormFields
            form={form}
            idPrefix="model"
            modelLabel="模型名称"
            modelPlaceholderFallback="例如 MiniMax-M3.1-Flash-Preview"
            presetTestIdPrefix="admin-model-preset"
            showDescriptions
            showInlinePresets
            testIdPrefix="admin-model"
          />

          {feedback?.ok ? (
            <p className="img-probe is-ok" role="status">
              {feedback.message}
            </p>
          ) : null}
        </div>
      </SettingsDialog>

      <PooledApiKeysDialog
        dirty={poolDirty}
        disabled={busy}
        entries={draft.pooledKeys ?? []}
        error={
          feedback && !feedback.ok ? feedback.message : null
        }
        errors={errors.pooledKeys}
        onAdd={addPooledKey}
        onChangeLabel={(key, label) =>
          updatePooledKey(key, (entry) => ({ ...entry, label }))
        }
        onChangeSecret={(key, value) =>
          updatePooledKey(key, (entry) =>
            entry.kind === "existing"
              ? { ...entry, newApiKey: value }
              : { ...entry, apiKey: value },
          )
        }
        onOpenChange={(open) => {
          setPoolDialogOpen(open);
          if (!open) syncDraftToCurrent();
        }}
        onRemoveNew={removeNewPooledKey}
        onSave={async () => {
          const ok = await saveAction.run();
          if (ok) setPoolDialogOpen(false);
        }}
        onToggleRemove={(id, removed) =>
          updatePooledKey(id, (entry) =>
            entry.kind === "existing" ? { ...entry, removed } : entry,
          )
        }
        open={poolDialogOpen}
        projections={projections}
        saving={save.isPending}
      />
      </div>
    </PageSection>
  );
}
