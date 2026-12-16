import {
  IconAdjustments,
  IconExternalLink,
  IconKey,
  IconPlus,
  IconSearch,
  IconTrash,
  IconWorld,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { useAsyncAction, useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { modelCatalogQueryOptions } from "@/lib/model-selection/queries";
import {
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  DEFAULT_WEB_SEARCH_TIMEOUT_MS,
  MAX_WEB_SEARCH_TIMEOUT_MS,
  MIN_WEB_SEARCH_TIMEOUT_MS,
  saveWebSearchSettingsMutationOptions,
  testWebSearch,
  WEB_SEARCH_EXTERNAL_PROVIDERS,
  WEB_SEARCH_PROVIDER_KINDS,
  WEB_SEARCH_PROVIDER_PRESETS,
  type WebSearchExternalProviderKind,
  type WebSearchModelOverride,
  type WebSearchOverrideMode,
  type WebSearchProviderKind,
  type WebSearchSettingsView,
  type WebSearchTestResult,
  webSearchSettingsQueryOptions,
} from "@/lib/web-search";
import {
  ModelIdCombobox,
  SecretInput,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "./settings-primitives";

function isValidHttpEndpoint(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      !trimmed.includes("?") &&
      !trimmed.includes("#")
    );
  } catch {
    return false;
  }
}

function SearchTestResultBox({
  result,
  testId = "web-search-test-result",
}: {
  result: WebSearchTestResult | null;
  testId?: string;
}) {
  if (!result) return null;
  return (
    <div
      className="space-y-2 rounded-lg bg-muted/40 p-3 text-sm"
      data-testid={testId}
      role="status"
    >
      <div
        className={
          result.ok ? "font-medium text-foreground" : "font-medium text-destructive"
        }
      >
        {`${result.message}（${Math.round(result.latencyMs)} ms${result.usedFallback ? " · 已触发内建回退" : ""}）`}
      </div>
      {result.hits.length > 0 ? (
        <ul className="space-y-2">
          {result.hits.map((hit) => (
            <li
              className="rounded-md bg-background/70 px-2.5 py-2 text-xs"
              key={hit.url}
            >
              <a
                className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                href={hit.url}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span>{hit.title}</span>
                <IconExternalLink className="size-3 shrink-0" />
              </a>
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                {hit.url}
              </div>
              {hit.snippet ? (
                <p className="mt-1 line-clamp-2 text-muted-foreground">
                  {hit.snippet}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function SearchProviderDialog({
  open,
  onOpenChange,
  kind,
  current,
  baseUrl,
  setBaseUrl,
  apiKey,
  setApiKey,
  clearApiKey,
  setClearApiKey,
  testQuery,
  setTestQuery,
  testResult,
  setTestResult,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: WebSearchExternalProviderKind;
  current: WebSearchSettingsView;
  baseUrl: string;
  setBaseUrl: (next: string) => void;
  apiKey: string;
  setApiKey: (next: string) => void;
  clearApiKey: boolean;
  setClearApiKey: (next: boolean) => void;
  testQuery: string;
  setTestQuery: (next: string) => void;
  testResult: WebSearchTestResult | null;
  setTestResult: (next: WebSearchTestResult | null) => void;
}) {
  const queryClient = useQueryClient();
  const preset = WEB_SEARCH_PROVIDER_PRESETS[kind];
  const savedSlot = current.providers[kind];

  const dirty = baseUrl !== savedSlot.baseUrl || apiKey !== "" || clearApiKey;
  const endpointValid =
    kind === "custom"
      ? isValidHttpEndpoint(baseUrl)
      : !baseUrl.trim() || isValidHttpEndpoint(baseUrl);

  const saveMutation = useMutation(
    saveWebSearchSettingsMutationOptions(queryClient),
  );
  const saveState = useMutationFeedback(saveMutation);

  const testAction = useAsyncAction(
    async () => {
      try {
        const result = await testWebSearch({
          query: testQuery.trim() || "ChisaBot",
          count: current.maxResults || DEFAULT_WEB_SEARCH_MAX_RESULTS,
          provider: kind,
          baseUrl: baseUrl.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          fallbackToBuiltin: current.fallbackToBuiltin,
          timeoutMs: current.timeoutMs || DEFAULT_WEB_SEARCH_TIMEOUT_MS,
        });
        setTestResult(result);
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "联网试搜失败，请检查接口地址与密钥。";
        setTestResult({
          ok: false,
          provider: kind,
          usedFallback: false,
          latencyMs: 0,
          message,
          hits: [],
        });
        throw error;
      }
    },
    { errorToast: false },
  );

  const resetSave = saveMutation.reset;
  const resetTest = testAction.reset;
  useEffect(() => {
    if (!open) {
      resetSave();
      resetTest();
    }
  }, [open, resetSave, resetTest]);

  async function submit() {
    if (!endpointValid || saveMutation.isPending) return;
    try {
      await saveMutation.mutateAsync({
        defaultProvider: current.defaultProvider,
        fallbackToBuiltin: current.fallbackToBuiltin,
        timeoutMs: current.timeoutMs,
        maxResults: current.maxResults,
        providers: {
          [kind]: {
            baseUrl: baseUrl.trim(),
            ...(clearApiKey
              ? { clearApiKey: true }
              : apiKey.trim()
                ? { apiKey: apiKey.trim() }
                : {}),
          },
        },
        modelOverrides: current.modelOverrides,
      });
      setApiKey("");
      setClearApiKey(false);
      toast.success(`已保存 ${preset.label} 凭据配置。`);
      resetSave();
      onOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  return (
    <SettingsDialog
      className="sm:max-w-xl"
      description={preset.note}
      dirty={dirty}
      error={saveMutation.error?.message ?? null}
      footer={
        <>
          <Button
            data-testid={`web-search-provider-test-${kind}`}
            disabled={!endpointValid || !testQuery.trim()}
            feedback="test"
            onClick={() => void testAction.run()}
            state={testAction.state}
            type="button"
            variant="outline"
          >
            <IconSearch className="size-4" />
            {"测试此供应商"}
          </Button>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid={`web-search-provider-save-${kind}`}
              disabled={!endpointValid || saveMutation.isPending}
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存"}
            </Button>
          </div>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      open={open}
      testId={`web-search-provider-dialog-${kind}`}
      title={preset.label}
    >
      <div className="space-y-4">
        <Field data-invalid={!endpointValid}>
          <FieldLabel htmlFor={`ws-base-${kind}`}>{"接口地址"}</FieldLabel>
          <Input
            aria-invalid={!endpointValid}
            className="font-mono"
            data-testid="web-search-provider-base"
            id={`ws-base-${kind}`}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              setTestResult(null);
            }}
            placeholder={
              preset.defaultBaseUrl || "https://search.example.com/api"
            }
            spellCheck={false}
            value={baseUrl}
          />
          {!endpointValid ? (
            <FieldError>
              {kind === "custom"
                ? "自定义搜索源须填写合法的 http:// 或 https:// 地址，且不含查询参数或凭据。"
                : "须为合法的 http:// 或 https:// 地址，且不含查询参数或凭据。"}
            </FieldError>
          ) : null}
        </Field>

        <Field>
          <FieldLabel htmlFor={`ws-key-${kind}`}>{"API Key"}</FieldLabel>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SecretInput
                className="font-mono"
                data-testid="web-search-provider-key"
                disabled={clearApiKey}
                id={`ws-key-${kind}`}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  setClearApiKey(false);
                  setTestResult(null);
                }}
                placeholder={
                  savedSlot.keySource === "saved"
                    ? "留空保留当前加密密钥"
                    : "粘贴 API Key"
                }
                value={apiKey}
              />
            </div>
            {savedSlot.keySource === "saved" ? (
              <Button
                onClick={() => {
                  setApiKey("");
                  setClearApiKey(!clearApiKey);
                  setTestResult(null);
                }}
                size="sm"
                type="button"
                variant={clearApiKey ? "destructive" : "outline"}
              >
                {clearApiKey ? "撤销清空" : "清空密钥"}
              </Button>
            ) : null}
          </div>
          <FieldDescription data-private="">
            {clearApiKey
              ? "保存后将清除该供应商已存密钥。"
              : apiKey.trim()
                ? "保存后将加密覆盖该供应商密钥。"
                : savedSlot.keySource === "saved"
                  ? `已加密保存${savedSlot.keyHint ? `（末四位 ${savedSlot.keyHint}）` : ""}；跨源修改端点地址时会自动失效以防外泄。`
                  : "尚未保存密钥；密钥仅发往当前供应商的同源地址。"}
          </FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor={`ws-test-q-${kind}`}>
            {"在线试搜关键词"}
          </FieldLabel>
          <Input
            data-testid="web-search-provider-test-query"
            id={`ws-test-q-${kind}`}
            onChange={(event) => setTestQuery(event.target.value)}
            placeholder="输入关键词，直接测试当前供应商草稿"
            value={testQuery}
          />
        </Field>

        <SearchTestResultBox
          result={testResult}
          testId="web-search-provider-test-result"
        />
      </div>
    </SettingsDialog>
  );
}

function SearchLimitsTestDialog({
  open,
  onOpenChange,
  current,
  timeoutRaw,
  setTimeoutRaw,
  maxResultsRaw,
  setMaxResultsRaw,
  testQuery,
  setTestQuery,
  testResult,
  setTestResult,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: WebSearchSettingsView;
  timeoutRaw: string;
  setTimeoutRaw: (next: string) => void;
  maxResultsRaw: string;
  setMaxResultsRaw: (next: string) => void;
  testQuery: string;
  setTestQuery: (next: string) => void;
  testResult: WebSearchTestResult | null;
  setTestResult: (next: WebSearchTestResult | null) => void;
}) {
  const queryClient = useQueryClient();

  const parsedTimeout = Number(timeoutRaw.trim());
  const timeoutValid =
    Number.isFinite(parsedTimeout) &&
    parsedTimeout >= MIN_WEB_SEARCH_TIMEOUT_MS &&
    parsedTimeout <= MAX_WEB_SEARCH_TIMEOUT_MS;
  const parsedMaxResults = Number(maxResultsRaw.trim());
  const maxResultsValid =
    Number.isInteger(parsedMaxResults) &&
    parsedMaxResults >= 1 &&
    parsedMaxResults <= 10;

  const dirty =
    timeoutRaw !== String(current.timeoutMs || DEFAULT_WEB_SEARCH_TIMEOUT_MS) ||
    maxResultsRaw !== String(current.maxResults || DEFAULT_WEB_SEARCH_MAX_RESULTS);

  const saveMutation = useMutation(
    saveWebSearchSettingsMutationOptions(queryClient),
  );
  const saveState = useMutationFeedback(saveMutation);

  const testAction = useAsyncAction(
    async () => {
      const targetProvider = current.defaultProvider;
      const targetSlot =
        targetProvider === "builtin"
          ? null
          : current.providers[targetProvider];
      try {
        const result = await testWebSearch({
          query: testQuery.trim() || "ChisaBot",
          count: maxResultsValid
            ? Math.round(parsedMaxResults)
            : DEFAULT_WEB_SEARCH_MAX_RESULTS,
          provider: targetProvider,
          ...(targetSlot ? { baseUrl: targetSlot.baseUrl } : {}),
          fallbackToBuiltin: current.fallbackToBuiltin,
          ...(timeoutValid ? { timeoutMs: Math.round(parsedTimeout) } : {}),
        });
        setTestResult(result);
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "联网试搜失败，请检查接口地址与密钥。";
        setTestResult({
          ok: false,
          provider: targetProvider,
          usedFallback: false,
          latencyMs: 0,
          message,
          hits: [],
        });
        throw error;
      }
    },
    { errorToast: false },
  );

  const resetLimitsSave = saveMutation.reset;
  const resetLimitsTest = testAction.reset;
  useEffect(() => {
    if (!open) {
      resetLimitsSave();
      resetLimitsTest();
    }
  }, [open, resetLimitsSave, resetLimitsTest]);

  async function submit() {
    if (!timeoutValid || !maxResultsValid || saveMutation.isPending) return;
    try {
      await saveMutation.mutateAsync({
        defaultProvider: current.defaultProvider,
        fallbackToBuiltin: current.fallbackToBuiltin,
        timeoutMs: Math.round(parsedTimeout),
        maxResults: Math.round(parsedMaxResults),
        modelOverrides: current.modelOverrides,
      });
      toast.success("已更新检索参数。");
      resetLimitsSave();
      onOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  return (
    <SettingsDialog
      description={`当前默认搜索源：${WEB_SEARCH_PROVIDER_PRESETS[current.defaultProvider].label}`}
      dirty={dirty}
      error={saveMutation.error?.message ?? null}
      footer={
        <>
          <Button
            data-testid="web-search-test-btn"
            disabled={!testQuery.trim()}
            feedback="test"
            onClick={() => void testAction.run()}
            state={testAction.state}
            type="button"
            variant="outline"
          >
            <IconSearch className="size-4" />
            {"用默认源试搜"}
          </Button>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="web-search-save-btn"
              disabled={
                !timeoutValid || !maxResultsValid || saveMutation.isPending
              }
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存"}
            </Button>
          </div>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      open={open}
      title="检索参数与默认源试搜"
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={!timeoutValid}>
            <FieldLabel htmlFor="web-search-timeout">
              {"单次超时（ms）"}
            </FieldLabel>
            <Input
              aria-invalid={!timeoutValid}
              className="font-mono"
              id="web-search-timeout"
              inputMode="numeric"
              onChange={(event) => setTimeoutRaw(event.target.value)}
              value={timeoutRaw}
            />
            {!timeoutValid ? (
              <FieldError>
                {`须在 ${MIN_WEB_SEARCH_TIMEOUT_MS} 到 ${MAX_WEB_SEARCH_TIMEOUT_MS} ms 之间`}
              </FieldError>
            ) : null}
          </Field>

          <Field data-invalid={!maxResultsValid}>
            <FieldLabel htmlFor="web-search-max-results">
              {"默认返回条数（1–10）"}
            </FieldLabel>
            <Input
              aria-invalid={!maxResultsValid}
              className="font-mono"
              id="web-search-max-results"
              inputMode="numeric"
              onChange={(event) => setMaxResultsRaw(event.target.value)}
              value={maxResultsRaw}
            />
            {!maxResultsValid ? (
              <FieldError>{"请输入 1 到 10 的整数"}</FieldError>
            ) : null}
          </Field>
        </div>

        <Field>
          <FieldLabel htmlFor="web-search-test-query">
            {"在线试搜关键词"}
          </FieldLabel>
          <Input
            data-testid="web-search-test-query"
            id="web-search-test-query"
            onChange={(event) => setTestQuery(event.target.value)}
            placeholder="输入试搜关键词，例如：今日人工智能新闻"
            value={testQuery}
          />
        </Field>

        <SearchTestResultBox result={testResult} />
      </div>
    </SettingsDialog>
  );
}

function SearchOverrideDialog({
  open,
  onOpenChange,
  editing,
  current,
  catalogModels,
  modelId,
  setModelId,
  mode,
  setMode,
  provider,
  setProvider,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: WebSearchModelOverride | null;
  current: WebSearchSettingsView;
  catalogModels: readonly { id: string; label?: string }[];
  modelId: string;
  setModelId: (next: string) => void;
  mode: WebSearchOverrideMode;
  setMode: (next: WebSearchOverrideMode) => void;
  provider: WebSearchProviderKind;
  setProvider: (next: WebSearchProviderKind) => void;
}) {
  const queryClient = useQueryClient();

  const trimmed = modelId.trim();
  const duplicate =
    !editing &&
    trimmed !== "" &&
    current.modelOverrides.some(
      (item) => item.modelId.toLowerCase() === trimmed.toLowerCase(),
    );
  const valid =
    Boolean(trimmed) && !/\s/u.test(trimmed) && !duplicate;
  const dirty =
    modelId !== (editing?.modelId ?? "") ||
    mode !== (editing?.mode ?? "provider") ||
    (mode === "provider" && provider !== (editing?.provider ?? "tavily"));

  const saveMutation = useMutation(
    saveWebSearchSettingsMutationOptions(queryClient),
  );
  const saveState = useMutationFeedback(saveMutation);

  const resetOverrideSave = saveMutation.reset;
  useEffect(() => {
    if (!open) {
      resetOverrideSave();
    }
  }, [open, resetOverrideSave]);

  async function submit() {
    if (!valid || saveMutation.isPending) return;
    const nextEntry: WebSearchModelOverride =
      mode === "native"
        ? { modelId: trimmed, mode: "native" }
        : { modelId: trimmed, mode: "provider", provider };
    const nextOverrides = editing
      ? current.modelOverrides.map((item) =>
          item.modelId === editing.modelId ? nextEntry : item,
        )
      : [...current.modelOverrides, nextEntry];

    try {
      await saveMutation.mutateAsync({
        defaultProvider: current.defaultProvider,
        fallbackToBuiltin: current.fallbackToBuiltin,
        timeoutMs: current.timeoutMs,
        maxResults: current.maxResults,
        modelOverrides: nextOverrides,
      });
      toast.success("已保存模型联网覆写策略。");
      resetOverrideSave();
      onOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  async function remove() {
    if (!editing) return;
    const ok = await confirmDialog({
      title: `移除模型「${editing.modelId}」的联网覆写？`,
      description: "移除后该模型将恢复使用默认搜索供应商。",
      confirmLabel: "移除",
      destructive: true,
    });
    if (!ok) return;
    try {
      await saveMutation.mutateAsync({
        defaultProvider: current.defaultProvider,
        fallbackToBuiltin: current.fallbackToBuiltin,
        timeoutMs: current.timeoutMs,
        maxResults: current.maxResults,
        modelOverrides: current.modelOverrides.filter(
          (item) => item.modelId !== editing.modelId,
        ),
      });
      toast.success(`已移除「${editing.modelId}」的联网覆写。`);
      resetOverrideSave();
      onOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  return (
    <SettingsDialog
      description="可为特定模型指定独立搜索引擎，或设为「模型原生搜索」以关闭内置 web_search 工具。"
      dirty={dirty}
      error={saveMutation.error?.message ?? null}
      footer={
        <>
          {editing ? (
            <Button
              className="text-destructive"
              disabled={saveMutation.isPending}
              onClick={() => void remove()}
              type="button"
              variant="ghost"
            >
              <IconTrash className="size-4" />
              {"移除覆写"}
            </Button>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={!valid || saveMutation.isPending}
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存"}
            </Button>
          </div>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      open={open}
      title={editing ? "编辑按模型联网覆写" : "添加按模型联网覆写"}
    >
      <div className="space-y-4">
        <Field data-invalid={duplicate}>
          <FieldLabel htmlFor="ws-override-model">{"模型 ID"}</FieldLabel>
          <ModelIdCombobox
            disabled={Boolean(editing)}
            id="ws-override-model"
            onChange={setModelId}
            options={catalogModels}
            testId="web-search-override-model"
            value={modelId}
          />
          {duplicate ? (
            <FieldError>{`模型「${trimmed}」已在覆写列表中。`}</FieldError>
          ) : (
            <FieldDescription>
              {"支持完整模型 ID 或从网关目录中选择。"}
            </FieldDescription>
          )}
        </Field>

        <Field>
          <FieldLabel htmlFor="ws-override-mode">{"覆写策略"}</FieldLabel>
          <Select
            onValueChange={(value) => {
              if (value === "provider" || value === "native") {
                setMode(value);
              }
            }}
            value={mode}
          >
            <SelectTrigger className="w-full" id="ws-override-mode">
              <SelectValue>
                {mode === "native"
                  ? "模型原生搜索（关闭内置 web_search）"
                  : "指定搜索供应商"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="provider">{"指定搜索供应商"}</SelectItem>
              <SelectItem value="native">
                {"模型原生搜索（关闭内置 web_search）"}
              </SelectItem>
            </SelectContent>
          </Select>
        </Field>

        {mode === "provider" ? (
          <Field>
            <FieldLabel htmlFor="ws-override-provider">
              {"目标供应商"}
            </FieldLabel>
            <Select
              onValueChange={(value) => {
                if (
                  typeof value === "string" &&
                  (WEB_SEARCH_PROVIDER_KINDS as readonly string[]).includes(value)
                ) {
                  setProvider(value as WebSearchProviderKind);
                }
              }}
              value={provider}
            >
              <SelectTrigger className="w-full" id="ws-override-provider">
                <SelectValue>
                  {WEB_SEARCH_PROVIDER_PRESETS[provider].label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {WEB_SEARCH_PROVIDER_KINDS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {WEB_SEARCH_PROVIDER_PRESETS[kind].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}
      </div>
    </SettingsDialog>
  );
}

/** 挂载于 `/admin/models` 联网搜索 Tab 的管理区。 */
export function WebSearchSettingsSection() {
  const queryClient = useQueryClient();
  const settings = useQuery(webSearchSettingsQueryOptions());
  const catalog = useQuery(modelCatalogQueryOptions());
  const saveMutation = useMutation(
    saveWebSearchSettingsMutationOptions(queryClient),
  );

  const [providerOpen, setProviderOpen] = useState(false);
  const [editingProvider, setEditingProvider] =
    useState<WebSearchExternalProviderKind>("tavily");
  const [providerBaseUrl, setProviderBaseUrl] = useState("");
  const [providerApiKey, setProviderApiKey] = useState("");
  const [providerClearKey, setProviderClearKey] = useState(false);
  const [providerTestQuery, setProviderTestQuery] = useState("ChisaBot");
  const [providerTestResult, setProviderTestResult] =
    useState<WebSearchTestResult | null>(null);

  const [limitsOpen, setLimitsOpen] = useState(false);
  const [timeoutRaw, setTimeoutRaw] = useState(
    String(DEFAULT_WEB_SEARCH_TIMEOUT_MS),
  );
  const [maxResultsRaw, setMaxResultsRaw] = useState(
    String(DEFAULT_WEB_SEARCH_MAX_RESULTS),
  );
  const [limitsTestQuery, setLimitsTestQuery] = useState("ChisaBot");
  const [limitsTestResult, setLimitsTestResult] =
    useState<WebSearchTestResult | null>(null);

  const [overrideOpen, setOverrideOpen] = useState(false);
  const [editingOverride, setEditingOverride] =
    useState<WebSearchModelOverride | null>(null);
  const [overrideModelId, setOverrideModelId] = useState("");
  const [overrideMode, setOverrideMode] =
    useState<WebSearchOverrideMode>("provider");
  const [overrideProvider, setOverrideProvider] =
    useState<WebSearchProviderKind>("tavily");

  const data = settings.data;
  const catalogModels = catalog.data?.models ?? [];

  function openProviderModal(kind: WebSearchExternalProviderKind) {
    if (!data) return;
    setEditingProvider(kind);
    setProviderBaseUrl(data.providers[kind].baseUrl);
    setProviderApiKey("");
    setProviderClearKey(false);
    setProviderTestQuery("ChisaBot");
    setProviderTestResult(null);
    setProviderOpen(true);
  }

  function openLimitsModal() {
    if (!data) return;
    setTimeoutRaw(String(data.timeoutMs || DEFAULT_WEB_SEARCH_TIMEOUT_MS));
    setMaxResultsRaw(
      String(data.maxResults || DEFAULT_WEB_SEARCH_MAX_RESULTS),
    );
    setLimitsTestQuery("ChisaBot");
    setLimitsTestResult(null);
    setLimitsOpen(true);
  }

  function openOverrideModal(entry: WebSearchModelOverride | null) {
    setEditingOverride(entry);
    setOverrideModelId(entry?.modelId ?? "");
    setOverrideMode(entry?.mode ?? "provider");
    setOverrideProvider(entry?.provider ?? "tavily");
    setOverrideOpen(true);
  }

  async function saveDefaultProvider(next: WebSearchProviderKind) {
    if (!data || next === data.defaultProvider) return;
    if (
      next === "custom" &&
      !isValidHttpEndpoint(data.providers.custom.baseUrl)
    ) {
      openProviderModal("custom");
      toast.info("请先配置并保存自定义搜索接口地址");
      return;
    }
    try {
      await saveMutation.mutateAsync({
        defaultProvider: next,
        fallbackToBuiltin: data.fallbackToBuiltin,
        timeoutMs: data.timeoutMs,
        maxResults: data.maxResults,
        modelOverrides: data.modelOverrides,
      });
      toast.success(
        `默认搜索供应商已切换为 ${WEB_SEARCH_PROVIDER_PRESETS[next].label}`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "切换搜索源失败");
    }
  }

  async function toggleFallback(next: boolean) {
    if (!data) return;
    try {
      await saveMutation.mutateAsync({
        defaultProvider: data.defaultProvider,
        fallbackToBuiltin: next,
        timeoutMs: data.timeoutMs,
        maxResults: data.maxResults,
        modelOverrides: data.modelOverrides,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "更新回退开关失败");
    }
  }

  return (
    <div className="media-anchor space-y-6" id="web-search">
      <PageSection
        description="为内置 web_search 配置默认搜索引擎、自动回退策略及各厂商独立隔离凭据。"
        settingItem="models.web-search"
        title="联网搜索"
      >
        {settings.isPending ? (
          <PageSkeleton rows={4} />
        ) : settings.error || !data ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void settings.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            title={settings.error?.message ?? "无法加载联网搜索配置"}
          />
        ) : (
          <div data-testid="web-search-settings-card">
            <PageRows>
              <SettingsRow
                actions={
                  <Select
                    disabled={saveMutation.isPending}
                    onValueChange={(value) => {
                      if (
                        typeof value === "string" &&
                        (WEB_SEARCH_PROVIDER_KINDS as readonly string[]).includes(
                          value,
                        )
                      ) {
                        void saveDefaultProvider(value as WebSearchProviderKind);
                      }
                    }}
                    value={data.defaultProvider}
                  >
                    <SelectTrigger
                      aria-label="默认搜索供应商"
                      className="min-w-48"
                      data-testid="web-search-default-provider"
                    >
                      <SelectValue>
                        {WEB_SEARCH_PROVIDER_PRESETS[data.defaultProvider].label}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {WEB_SEARCH_PROVIDER_KINDS.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {WEB_SEARCH_PROVIDER_PRESETS[kind].label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                }
                description={WEB_SEARCH_PROVIDER_PRESETS[data.defaultProvider].note}
                icon={IconWorld}
                kind="control"
                title="默认搜索供应商"
              />

              <SettingsRow
                checked={data.fallbackToBuiltin}
                description="外部搜索接口超时、限流或出错时，自动优雅回退到内建 DuckDuckGo / Bing 搜索源。"
                disabled={saveMutation.isPending}
                icon={IconWorld}
                kind="toggle"
                onCheckedChange={(checked) => void toggleFallback(checked)}
                switchLabel="外部源失败时自动回退内建源"
                testId="web-search-fallback-switch"
                title="外部源失败时自动回退内建源"
              />

              <SettingsRow
                description="调整单次检索超时时间与默认返回条数，或立即用默认源试搜。"
                icon={IconAdjustments}
                kind="action"
                onClick={openLimitsModal}
                title="检索参数与默认源试搜"
                value={`${data.timeoutMs} ms · 最多 ${data.maxResults} 条`}
              />
            </PageRows>
          </div>
        )}
      </PageSection>

      {data ? (
        <>
          <PageSection
            description="各外部搜索引擎的端点与密钥按同源策略独立加密保存，点击任一项可单独配置与在线试搜。"
            title="搜索引擎凭据（独立隔离）"
          >
            <PageRows>
              {WEB_SEARCH_EXTERNAL_PROVIDERS.map((kind) => {
                const preset = WEB_SEARCH_PROVIDER_PRESETS[kind];
                const slot = data.providers[kind];
                const hasKey = slot.keySource === "saved";
                const isDefault = data.defaultProvider === kind;
                return (
                  <SettingsRow
                    badge={
                      <>
                        {isDefault ? (
                          <StatusPill tone="accent">{"当前默认"}</StatusPill>
                        ) : null}
                        <StatusPill dot={hasKey} tone={hasKey ? "ok" : "neutral"}>
                          {hasKey
                            ? slot.keyHint
                              ? `已配 · ${slot.keyHint}`
                              : "已配密钥"
                            : "未配密钥"}
                        </StatusPill>
                      </>
                    }
                    description={
                      <span className="font-mono text-xs">
                        {slot.baseUrl || preset.defaultBaseUrl || "未设置接口地址"}
                      </span>
                    }
                    icon={IconKey}
                    key={kind}
                    kind="action"
                    onClick={() => openProviderModal(kind)}
                    testId={`web-search-provider-row-${kind}`}
                    title={preset.label}
                    value="配置"
                  />
                );
              })}
            </PageRows>
          </PageSection>

          <PageSection
            action={
              <Button
                data-testid="web-search-override-add"
                onClick={() => openOverrideModal(null)}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconPlus />
                {"添加覆写"}
              </Button>
            }
            description="可为特定模型指定独立搜索引擎，或设为模型原生联网搜索（关闭内置 web_search 工具）。"
            title="按模型覆写联网策略"
          >
            {data.modelOverrides.length === 0 ? (
              <PageEmpty>
                {"暂无按模型覆写规则，所有模型均使用默认搜索供应商。"}
              </PageEmpty>
            ) : (
              <PageRows data-testid="web-search-override-list">
                {data.modelOverrides.map((entry) => (
                  <SettingsRow
                    badge={
                      <StatusPill>
                        {entry.mode === "native"
                          ? "模型原生搜索"
                          : WEB_SEARCH_PROVIDER_PRESETS[
                              entry.provider ?? "builtin"
                            ].label.replace(/（.*）/, "")}
                      </StatusPill>
                    }
                    description={
                      entry.mode === "native"
                        ? "已关闭内置 web_search 工具，走模型原生联网能力。"
                        : `强制路由至 ${WEB_SEARCH_PROVIDER_PRESETS[entry.provider ?? "builtin"].label}`
                    }
                    icon={IconSearch}
                    key={entry.modelId}
                    kind="action"
                    onClick={() => openOverrideModal(entry)}
                    title={<span className="font-mono">{entry.modelId}</span>}
                    value="编辑"
                  />
                ))}
              </PageRows>
            )}
          </PageSection>

          <SearchProviderDialog
            apiKey={providerApiKey}
            baseUrl={providerBaseUrl}
            clearApiKey={providerClearKey}
            current={data}
            kind={editingProvider}
            onOpenChange={setProviderOpen}
            open={providerOpen}
            setApiKey={setProviderApiKey}
            setBaseUrl={setProviderBaseUrl}
            setClearApiKey={setProviderClearKey}
            setTestQuery={setProviderTestQuery}
            setTestResult={setProviderTestResult}
            testQuery={providerTestQuery}
            testResult={providerTestResult}
          />

          <SearchLimitsTestDialog
            current={data}
            maxResultsRaw={maxResultsRaw}
            onOpenChange={setLimitsOpen}
            open={limitsOpen}
            setMaxResultsRaw={setMaxResultsRaw}
            setTestQuery={setLimitsTestQuery}
            setTestResult={setLimitsTestResult}
            setTimeoutRaw={setTimeoutRaw}
            testQuery={limitsTestQuery}
            testResult={limitsTestResult}
            timeoutRaw={timeoutRaw}
          />

          <SearchOverrideDialog
            catalogModels={catalogModels}
            current={data}
            editing={editingOverride}
            mode={overrideMode}
            modelId={overrideModelId}
            onOpenChange={setOverrideOpen}
            open={overrideOpen}
            provider={overrideProvider}
            setMode={setOverrideMode}
            setModelId={setOverrideModelId}
            setProvider={setOverrideProvider}
          />
        </>
      ) : null}
    </div>
  );
}
