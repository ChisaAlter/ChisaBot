import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconClipboardText,
  IconLoader2,
  IconRefresh,
  IconTrash,
} from "@tabler/icons-react";
import {
  useMutation,
  useQuery,
  type useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import {
  SecretInput,
  SettingsDialog,
  SettingsTabs,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  isMcpTransportMode,
  MCP_TRANSPORT_MODES,
  type McpTransportMode,
} from "@/lib/app-packages";
import { storeMcpToken } from "@/lib/credentials/mutations";
import { deviceListQueryOptions } from "@/lib/devices";
import {
  type CustomHeaderDraft,
  MAX_CUSTOM_HEADERS,
  normalizeMcpServerId,
  type ParsedMcpServerEntry,
  type ParsedStdioServerEntry,
  parseMcpServersJson,
  validateCustomHeaderKey,
  validateCustomHeaderValue,
} from "@/lib/plugins/mcp-json-import";
import {
  addCustomServerMutationOptions,
  addCustomServerRequest,
  type CustomServerTestResult,
  invalidatePlugins,
  registerDeviceMcpServerMutationOptions,
  testCustomServerMutationOptions,
} from "@/lib/plugins/mutations";

type DialogTab = "form" | "json";

type HeaderRowState = CustomHeaderDraft & {
  rowId: string;
};

type BatchItemState =
  | { status: "idle" }
  | { status: "importing" }
  | { status: "success" }
  | { status: "error"; message: string };

type StdioRegisterState =
  | { status: "idle" }
  | { status: "registering" }
  | { status: "registered" }
  | { status: "error"; message: string };

const TRANSPORT_SHORT_LABELS: Record<McpTransportMode, string> = {
  auto: "自动 / SSE",
  "streamable-http": "Streamable HTTP",
  sse: "仅 SSE",
};

const TRANSPORT_BADGE_LABELS: Record<McpTransportMode, string> = {
  auto: "自动 / SSE",
  "streamable-http": "Streamable HTTP",
  sse: "SSE",
};

const TRANSPORT_RESULT_LABELS: Record<McpTransportMode, string> = {
  auto: "自动协商",
  "streamable-http": "Streamable HTTP",
  sse: "SSE",
};

const JSON_PLACEHOLDER = `{
  "mcpServers": {
    "company-kb": {
      "url": "https://mcp.example.com/sse",
      "transport": "auto",
      "headers": {
        "Authorization": "Bearer sk-...",
        "X-Tenant-Id": "tenant-prod"
      }
    }
  }
}`;

export type CustomMcpInitialValues = {
  id?: string;
  title?: string;
  url?: string;
};

export function CustomMcpDialog({
  open,
  onOpenChange,
  queryClient,
  initialValues,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  queryClient: ReturnType<typeof useQueryClient>;
  initialValues?: CustomMcpInitialValues;
}) {
  const [tab, setTab] = React.useState<DialogTab>("form");
  const [id, setId] = React.useState("");
  const [idManuallyEdited, setIdManuallyEdited] = React.useState(false);
  const [title, setTitle] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [transport, setTransport] = React.useState<McpTransportMode>("auto");
  const [token, setToken] = React.useState("");
  const [headers, setHeaders] = React.useState<HeaderRowState[]>([]);
  const nextHeaderRowId = React.useRef(1);
  const allocateHeaderRowId = React.useCallback(() => {
    const idValue = `hdr-${nextHeaderRowId.current}`;
    nextHeaderRowId.current += 1;
    return idValue;
  }, []);
  const [draftHeaderKey, setDraftHeaderKey] = React.useState("");
  const [draftHeaderValue, setDraftHeaderValue] = React.useState("");
  const [headerError, setHeaderError] = React.useState<string | null>(null);
  const [jsonText, setJsonText] = React.useState("");
  const [selectedSourceKeys, setSelectedSourceKeys] = React.useState<
    ReadonlySet<string>
  >(new Set());
  const [batchStatusByKey, setBatchStatusByKey] = React.useState<
    Record<string, BatchItemState>
  >({});
  const [batchProgress, setBatchProgress] = React.useState<{
    done: number;
    total: number;
  } | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = React.useState("");
  const [stdioStatusByKey, setStdioStatusByKey] = React.useState<
    Record<string, StdioRegisterState>
  >({});
  const [testResult, setTestResult] =
    React.useState<CustomServerTestResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const jsonInputRef = React.useRef<HTMLTextAreaElement | null>(null);

  React.useEffect(() => {
    if (!open || !initialValues) return;
    setTab("form");
    if (initialValues.id) {
      const normalizedId = normalizeMcpServerId(initialValues.id);
      if (normalizedId) {
        setId(normalizedId);
        setIdManuallyEdited(true);
      }
    }
    if (initialValues.title) {
      setTitle(initialValues.title);
    }
    if (initialValues.url) {
      setUrl(initialValues.url);
    }
    setTestResult(null);
    setError(null);
  }, [open, initialValues]);

  const devicesQuery = useQuery({
    ...deviceListQueryOptions(false),
    enabled: open && tab === "json",
  });
  const pairedDevices = React.useMemo(
    () =>
      (devicesQuery.data?.devices ?? []).filter((device) => !device.revoked),
    [devicesQuery.data?.devices],
  );

  React.useEffect(() => {
    if (pairedDevices.length === 0) {
      setSelectedDeviceId("");
      return;
    }
    if (
      !selectedDeviceId ||
      !pairedDevices.some((device) => device.id === selectedDeviceId)
    ) {
      const online = pairedDevices.find((device) => device.online);
      setSelectedDeviceId((online ?? pairedDevices[0])?.id ?? "");
    }
  }, [pairedDevices, selectedDeviceId]);

  const resetAll = React.useCallback(() => {
    setTab("form");
    setId("");
    setIdManuallyEdited(false);
    setTitle("");
    setUrl("");
    setTransport("auto");
    setToken("");
    setHeaders([]);
    setDraftHeaderKey("");
    setDraftHeaderValue("");
    setHeaderError(null);
    setJsonText("");
    setSelectedSourceKeys(new Set());
    setBatchStatusByKey({});
    setBatchProgress(null);
    setStdioStatusByKey({});
    setTestResult(null);
    setError(null);
  }, []);

  const clearProbeState = React.useCallback(() => {
    setTestResult(null);
    setError(null);
  }, []);

  const addCustom = useMutation({
    ...addCustomServerMutationOptions(queryClient),
    onSuccess: () => {
      toast.success(`已添加自定义 MCP 服务器「${title.trim() || id.trim()}」`);
      onOpenChange(false);
      resetAll();
    },
    onError: (err: Error) => {
      setError(err.message);
    },
  });

  const testConnection = useMutation({
    ...testCustomServerMutationOptions(),
    onSuccess: (result) => {
      setTestResult(result);
    },
    onError: (err: Error) => {
      setTestResult({
        ok: false,
        latencyMs: 0,
        transport,
        toolCount: 0,
        toolNames: [],
        error: err.message,
      });
    },
  });

  const registerDeviceMcp = useMutation({
    ...registerDeviceMcpServerMutationOptions(queryClient),
  });

  const parsedJson = React.useMemo(
    () => (jsonText.trim() ? parseMcpServersJson(jsonText) : null),
    [jsonText],
  );

  const remoteEntries: ParsedMcpServerEntry[] = React.useMemo(
    () => (parsedJson?.ok ? parsedJson.entries : []),
    [parsedJson],
  );

  const stdioEntries: ParsedStdioServerEntry[] = React.useMemo(
    () => parsedJson?.stdioEntries ?? [],
    [parsedJson],
  );

  const remoteEntriesKey = React.useMemo(
    () => remoteEntries.map((entry) => entry.sourceKey).join("\0"),
    [remoteEntries],
  );

  React.useEffect(() => {
    if (!remoteEntriesKey) {
      setSelectedSourceKeys(new Set());
      setBatchStatusByKey({});
      return;
    }
    setSelectedSourceKeys(new Set(remoteEntriesKey.split("\0")));
    setBatchStatusByKey({});
  }, [remoteEntriesKey]);

  const stdioEntriesKey = React.useMemo(
    () => stdioEntries.map((entry) => entry.sourceKey).join("\0"),
    [stdioEntries],
  );

  React.useEffect(() => {
    if (!stdioEntriesKey) {
      setStdioStatusByKey({});
      return;
    }
    setStdioStatusByKey({});
  }, [stdioEntriesKey]);

  const selectedRemoteEntries = React.useMemo(
    () =>
      remoteEntries.filter((entry) => selectedSourceKeys.has(entry.sourceKey)),
    [remoteEntries, selectedSourceKeys],
  );

  const firstSelectedEntry: ParsedMcpServerEntry | null =
    selectedRemoteEntries[0] ?? remoteEntries[0] ?? null;

  const allRemoteSelected =
    remoteEntries.length > 0 &&
    selectedRemoteEntries.length === remoteEntries.length;

  const toggleSelectAllRemote = (checked: boolean) => {
    if (checked) {
      setSelectedSourceKeys(
        new Set(remoteEntries.map((entry) => entry.sourceKey)),
      );
    } else {
      setSelectedSourceKeys(new Set());
    }
  };

  const toggleRemoteEntry = (sourceKey: string) => {
    setSelectedSourceKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(sourceKey)) next.add(sourceKey);
      return next;
    });
  };

  const importSingleRemoteEntry = async (
    entry: ParsedMcpServerEntry,
  ): Promise<boolean> => {
    const cleanId = normalizeMcpServerId(entry.id || entry.sourceKey);
    const cleanTitle = entry.title.trim() || cleanId;
    if (!cleanId) {
      setBatchStatusByKey((prev) => ({
        ...prev,
        [entry.sourceKey]: {
          status: "error",
          message: `无法为「${entry.sourceKey}」生成合法的服务器 ID。`,
        },
      }));
      return false;
    }
    setBatchStatusByKey((prev) => ({
      ...prev,
      [entry.sourceKey]: { status: "importing" },
    }));
    try {
      const credentialId = entry.token
        ? await storeMcpToken(cleanId, entry.token)
        : undefined;
      const customHeaders: Record<string, string> = {};
      for (const header of entry.customHeaders) {
        if (header.key.trim() && header.value) {
          customHeaders[header.key.trim()] = header.value;
        }
      }
      await addCustomServerRequest({
        id: cleanId,
        title: cleanTitle,
        url: entry.url,
        transport: entry.transport,
        ...(credentialId ? { credentialId } : {}),
        ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
      });
      setBatchStatusByKey((prev) => ({
        ...prev,
        [entry.sourceKey]: { status: "success" },
      }));
      return true;
    } catch (thrown) {
      setBatchStatusByKey((prev) => ({
        ...prev,
        [entry.sourceKey]: {
          status: "error",
          message:
            thrown instanceof Error ? thrown.message : "导入失败，请重试。",
        },
      }));
      return false;
    }
  };

  const handleBatchImport = async () => {
    if (selectedRemoteEntries.length === 0 || batchProgress !== null) return;
    setError(null);
    const targets = selectedRemoteEntries.filter(
      (entry) => batchStatusByKey[entry.sourceKey]?.status !== "success",
    );
    const runList = targets.length > 0 ? targets : selectedRemoteEntries;
    setBatchProgress({ done: 0, total: runList.length });
    let succeeded = 0;
    let failed = 0;
    try {
      for (let idx = 0; idx < runList.length; idx += 1) {
        const entry = runList[idx];
        if (!entry) continue;
        const ok = await importSingleRemoteEntry(entry);
        if (ok) succeeded += 1;
        else failed += 1;
        setBatchProgress({ done: idx + 1, total: runList.length });
      }
    } finally {
      await invalidatePlugins(queryClient);
      setBatchProgress(null);
    }

    if (failed === 0 && succeeded > 0) {
      toast.success(`已批量导入 ${succeeded} 个远程 MCP 服务器`);
      if (stdioEntries.length === 0) {
        onOpenChange(false);
        resetAll();
      }
    } else if (failed > 0) {
      setError(
        `批量导入完成：${succeeded} 个成功，${failed} 个失败。请查看下方错误并重试失败项。`,
      );
    }
  };

  const handleRetrySingleRemote = async (entry: ParsedMcpServerEntry) => {
    if (batchProgress !== null) return;
    setError(null);
    const ok = await importSingleRemoteEntry(entry);
    await invalidatePlugins(queryClient);
    if (ok) {
      toast.success(`已成功导入「${entry.title || entry.id}」`);
    }
  };

  const activePairedDevice = React.useMemo(
    () =>
      pairedDevices.find((device) => device.id === selectedDeviceId) ?? null,
    [pairedDevices, selectedDeviceId],
  );

  const handleRegisterStdioEntry = async (entry: ParsedStdioServerEntry) => {
    if (!activePairedDevice) {
      setStdioStatusByKey((prev) => ({
        ...prev,
        [entry.sourceKey]: {
          status: "error",
          message: "请先在「设备」页面配对一台可用电脑，再登记本地 stdio MCP。",
        },
      }));
      return;
    }
    const deviceId = activePairedDevice.id;
    const cleanId = normalizeMcpServerId(entry.id || entry.sourceKey);
    const safeId = cleanId.length >= 2 ? cleanId : `pc-${cleanId || "mcp"}`;
    const source =
      [entry.command, ...entry.args].filter(Boolean).join(" ").slice(0, 160) ||
      "stdio";
    setStdioStatusByKey((prev) => ({
      ...prev,
      [entry.sourceKey]: { status: "registering" },
    }));
    try {
      await registerDeviceMcp.mutateAsync({
        id: safeId,
        title: entry.title || entry.sourceKey,
        deviceId,
        source,
      });
      setStdioStatusByKey((prev) => ({
        ...prev,
        [entry.sourceKey]: { status: "registered" },
      }));
      toast.success(
        `已将「${entry.title || entry.sourceKey}」登记到「${activePairedDevice.name}」`,
      );
    } catch (thrown) {
      setStdioStatusByKey((prev) => ({
        ...prev,
        [entry.sourceKey]: {
          status: "error",
          message:
            thrown instanceof Error ? thrown.message : "登记失败，请重试。",
        },
      }));
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetAll();
    }
    onOpenChange(nextOpen);
  };

  const handleAddHeaderRow = () => {
    setHeaderError(null);
    const cleanKey = draftHeaderKey.trim();
    const cleanVal = draftHeaderValue;
    const keyErr = validateCustomHeaderKey(cleanKey);
    if (keyErr) {
      setHeaderError(keyErr);
      return;
    }
    if (!cleanVal.trim()) {
      setHeaderError(`请输入 Header「${cleanKey}」的值。`);
      return;
    }
    const valErr = validateCustomHeaderValue(cleanKey, cleanVal);
    if (valErr) {
      setHeaderError(valErr);
      return;
    }
    const lower = cleanKey.toLowerCase();
    const existingIdx = headers.findIndex(
      (item) => item.key.toLowerCase() === lower,
    );
    if (existingIdx === -1 && headers.length >= MAX_CUSTOM_HEADERS) {
      setHeaderError(
        `自定义加密 Header 数量不能超过 ${MAX_CUSTOM_HEADERS} 个。`,
      );
      return;
    }
    setHeaders((prev) => {
      if (existingIdx !== -1) {
        return prev.map((item, index) =>
          index === existingIdx
            ? { ...item, key: cleanKey, value: cleanVal }
            : item,
        );
      }
      return [
        ...prev,
        { rowId: allocateHeaderRowId(), key: cleanKey, value: cleanVal },
      ];
    });
    setDraftHeaderKey("");
    setDraftHeaderValue("");
    clearProbeState();
  };

  const handleUpdateHeaderRow = (
    index: number,
    field: "key" | "value",
    value: string,
  ) => {
    setHeaderError(null);
    setHeaders((prev) =>
      prev.map((item, i) => (i === index ? { ...item, [field]: value } : item)),
    );
    clearProbeState();
  };

  const handleRemoveHeaderRow = (index: number) => {
    setHeaderError(null);
    setHeaders((prev) => prev.filter((_, i) => i !== index));
    clearProbeState();
  };

  /** 校验并汇总所有自定义 Header（自动包含尚未点「添加」但已填写完整的草稿行）。 */
  const collectCustomHeaders = ():
    | { ok: true; map: Record<string, string> }
    | { ok: false; message: string } => {
    const combined: CustomHeaderDraft[] = [...headers];
    const hasDraftKey = draftHeaderKey.trim().length > 0;
    const hasDraftVal = draftHeaderValue.trim().length > 0;
    if (hasDraftKey || hasDraftVal) {
      if (!hasDraftKey || !hasDraftVal) {
        return {
          ok: false,
          message: "自定义 Header 草稿行不完整，请补全名称和值，或清空该行。",
        };
      }
      combined.push({ key: draftHeaderKey.trim(), value: draftHeaderValue });
    }

    const out: Record<string, string> = {};
    for (const row of combined) {
      const cleanKey = row.key.trim();
      const keyErr = validateCustomHeaderKey(cleanKey);
      if (keyErr) return { ok: false, message: keyErr };
      if (!row.value.trim()) {
        return { ok: false, message: `Header「${cleanKey}」的值不能为空。` };
      }
      const valErr = validateCustomHeaderValue(cleanKey, row.value);
      if (valErr) return { ok: false, message: valErr };
      const lower = cleanKey.toLowerCase();
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === lower) {
          delete out[existingKey];
        }
      }
      out[cleanKey] = row.value;
    }

    if (Object.keys(out).length > MAX_CUSTOM_HEADERS) {
      return {
        ok: false,
        message: `自定义加密 Header 数量不能超过 ${MAX_CUSTOM_HEADERS} 个。`,
      };
    }
    return { ok: true, map: out };
  };

  const applyParsedEntry = (entry: ParsedMcpServerEntry) => {
    setTitle(entry.title);
    setId(entry.id);
    setIdManuallyEdited(Boolean(entry.id));
    setUrl(entry.url);
    setTransport(entry.transport);
    setToken(entry.token);
    setHeaders(
      entry.customHeaders.map((item) => ({
        rowId: allocateHeaderRowId(),
        key: item.key,
        value: item.value,
      })),
    );
    setDraftHeaderKey("");
    setDraftHeaderValue("");
    setHeaderError(null);
    clearProbeState();
    setTab("form");
    toast.success(`已导入「${entry.title || entry.id}」配置到表单`);
  };

  const handleTestConnection = () => {
    setError(null);
    setHeaderError(null);
    setTestResult(null);
    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setError("请先填写 MCP Endpoint URL (HTTPS)。");
      return;
    }
    const collected = collectCustomHeaders();
    if (!collected.ok) {
      setHeaderError(collected.message);
      return;
    }
    const cleanToken = token.trim();
    testConnection.mutate({
      url: cleanUrl,
      transport,
      ...(cleanToken ? { token: cleanToken } : {}),
      ...(Object.keys(collected.map).length > 0
        ? { customHeaders: collected.map }
        : {}),
    });
  };

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setHeaderError(null);

    if (tab === "json") {
      if (selectedRemoteEntries.length > 0) {
        await handleBatchImport();
      } else if (parsedJson && !parsedJson.ok && parsedJson.kind !== "stdio") {
        setError(parsedJson.error);
      } else {
        setError(
          "请先粘贴有效的 mcpServers JSON 或命令行，并勾选要导入的远程服务器。",
        );
      }
      return;
    }

    const cleanId = normalizeMcpServerId(id);
    const cleanTitle = title.trim() || cleanId;
    const cleanUrl = url.trim();
    if (!cleanId || !cleanUrl) {
      setError("请填写唯一标识（ID）和 MCP 服务器 HTTPS 地址。");
      return;
    }
    const collected = collectCustomHeaders();
    if (!collected.ok) {
      setHeaderError(collected.message);
      return;
    }

    try {
      const credentialId = await storeMcpToken(cleanId, token);
      addCustom.mutate({
        id: cleanId,
        title: cleanTitle,
        url: cleanUrl,
        transport,
        ...(credentialId ? { credentialId } : {}),
        ...(Object.keys(collected.map).length > 0
          ? { customHeaders: collected.map }
          : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存令牌失败");
    }
  };

  const isBusy =
    addCustom.isPending || testConnection.isPending || batchProgress !== null;

  return (
    <SettingsDialog
      className="max-w-[680px]"
      description={
        "支持粘贴 mcpServers JSON，或 claude mcp add / npx / uvx / docker run 命令；自动识别远程服务器与本地 stdio 配置。"
      }
      error={error}
      footer={
        <>
          <Button
            disabled={isBusy}
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          {tab === "form" ? (
            <>
              <Button
                data-testid="test-custom-mcp-btn"
                disabled={isBusy || !url.trim()}
                onClick={handleTestConnection}
                type="button"
                variant="outline"
              >
                {testConnection.isPending ? (
                  <>
                    <IconLoader2 className="size-3.5 animate-spin" />
                    {"测试中…"}
                  </>
                ) : (
                  "测试连接"
                )}
              </Button>
              <Button
                data-testid="submit-custom-mcp-btn"
                disabled={isBusy || !id.trim() || !url.trim()}
                type="submit"
              >
                {addCustom.isPending ? "连接并读取工具…" : "添加服务器"}
              </Button>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <Button
                data-testid="apply-mcp-json-btn"
                disabled={isBusy || !firstSelectedEntry}
                onClick={() => {
                  if (firstSelectedEntry) applyParsedEntry(firstSelectedEntry);
                }}
                type="button"
                variant="outline"
              >
                {"导入选中到表单"}
              </Button>
              <Button
                data-testid="batch-import-mcp-json-btn"
                disabled={isBusy || selectedRemoteEntries.length === 0}
                onClick={() => void handleBatchImport()}
                type="button"
              >
                {batchProgress ? (
                  <>
                    <IconLoader2 className="size-3.5 animate-spin" />
                    {`导入中 (${batchProgress.done}/${batchProgress.total})…`}
                  </>
                ) : (
                  `批量导入 ${selectedRemoteEntries.length} 个远程服务器`
                )}
              </Button>
            </div>
          )}
        </>
      }
      onOpenChange={handleOpenChange}
      onSubmit={(e) => void handleSubmit(e)}
      open={open}
      testId="custom-mcp-dialog"
      title={"添加自定义 HTTP MCP 服务器"}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SettingsTabs<DialogTab>
            ariaLabel="自定义 MCP 配置方式"
            items={[
              { id: "form", label: "表单配置", testId: "custom-mcp-tab-form" },
              { id: "json", label: "JSON 导入", testId: "custom-mcp-tab-json" },
            ]}
            onChange={(next) => {
              setTab(next);
              setError(null);
            }}
            value={tab}
          />
          {tab === "form" ? (
            <Button
              data-testid="quick-json-import-btn"
              onClick={() => {
                setTab("json");
                setError(null);
                requestAnimationFrame(() => jsonInputRef.current?.focus());
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconClipboardText className="size-3.5" />
              {"从 JSON 粘贴导入"}
            </Button>
          ) : null}
        </div>

        {tab === "json" ? (
          <div className="space-y-3" data-testid="custom-mcp-json-panel">
            <Field>
              <FieldLabel htmlFor="custom-mcp-json">
                {
                  "粘贴 mcpServers JSON、单服务器配置或命令行（claude mcp add / npx / uvx / docker run）"
                }
              </FieldLabel>
              <Textarea
                className="min-h-[140px] max-h-[200px] resize-y overflow-y-auto font-mono text-xs"
                data-testid="custom-mcp-json-input"
                id="custom-mcp-json"
                onChange={(e) => {
                  setJsonText(e.target.value);
                  setError(null);
                }}
                placeholder={JSON_PLACEHOLDER}
                ref={jsonInputRef}
                value={jsonText}
              />
            </Field>

            {parsedJson && !parsedJson.ok && parsedJson.kind !== "stdio" ? (
              <div
                className="flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 p-3 text-xs text-destructive"
                data-testid="custom-mcp-json-error"
                role="alert"
              >
                <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                  {parsedJson.error}
                </span>
              </div>
            ) : null}

            {parsedJson && (parsedJson.warnings?.length ?? 0) > 0 ? (
              <div
                className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200"
                data-testid="custom-mcp-json-warnings"
                role="status"
              >
                <IconAlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <ul className="min-w-0 flex-1 list-disc space-y-1 pl-4">
                  {(parsedJson.warnings ?? []).map((warning) => (
                    <li
                      className="break-words [overflow-wrap:anywhere]"
                      key={warning}
                    >
                      {warning}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {remoteEntries.length > 0 ? (
              <div
                className="space-y-2"
                data-testid="custom-mcp-remote-checklist"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {`已识别 ${remoteEntries.length} 个远程 MCP 服务器`}
                  </span>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      checked={allRemoteSelected}
                      data-testid="custom-mcp-select-all"
                      disabled={batchProgress !== null}
                      id="custom-mcp-select-all-cb"
                      onCheckedChange={(checked) =>
                        toggleSelectAllRemote(Boolean(checked))
                      }
                    />
                    <label
                      className="cursor-pointer select-none text-xs text-muted-foreground"
                      htmlFor="custom-mcp-select-all-cb"
                    >
                      {"全选"}
                    </label>
                  </div>
                </div>

                <div className="space-y-2">
                  {remoteEntries.map((entry) => {
                    const checked = selectedSourceKeys.has(entry.sourceKey);
                    const rowStatus = batchStatusByKey[entry.sourceKey] ?? {
                      status: "idle",
                    };
                    const rowToneClass =
                      rowStatus.status === "error"
                        ? "border-destructive/40 bg-destructive/5"
                        : checked || rowStatus.status === "success"
                          ? "border-emerald-500/35 bg-emerald-500/10"
                          : "border-border bg-muted/30";
                    const displayLabel =
                      entry.title && entry.title !== entry.id
                        ? `${entry.title} (${entry.id})`
                        : entry.id || entry.sourceKey;

                    return (
                      <div
                        className={`rounded-xl border p-3 transition-colors ${rowToneClass}`}
                        data-testid={`custom-mcp-remote-row-${entry.id}`}
                        key={entry.sourceKey}
                      >
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={checked}
                            className="mt-0.5"
                            data-testid={`custom-mcp-remote-cb-${entry.id}`}
                            disabled={batchProgress !== null}
                            id={`remote-cb-${entry.sourceKey}`}
                            onCheckedChange={() =>
                              toggleRemoteEntry(entry.sourceKey)
                            }
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label
                                className="cursor-pointer text-sm font-medium text-foreground"
                                htmlFor={`remote-cb-${entry.sourceKey}`}
                              >
                                {displayLabel}
                              </label>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="rounded border border-border/70 bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                                  {TRANSPORT_BADGE_LABELS[entry.transport]}
                                </span>
                                {entry.token ? (
                                  <span className="rounded border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                                    {"已提取 Bearer 令牌"}
                                  </span>
                                ) : null}
                                {entry.customHeaders.length > 0 ? (
                                  <span className="rounded border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                                    {`${entry.customHeaders.length} 项自定义 Header`}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <div className="truncate font-mono text-xs text-muted-foreground">
                              {entry.url}
                            </div>

                            {rowStatus.status === "importing" ? (
                              <div className="flex items-center gap-1.5 pt-1 text-xs text-muted-foreground">
                                <IconLoader2 className="size-3.5 animate-spin" />
                                <span>{"正在连接并导入…"}</span>
                              </div>
                            ) : null}

                            {rowStatus.status === "success" ? (
                              <div
                                className="flex items-center gap-1.5 pt-1 text-xs font-medium text-emerald-700 dark:text-emerald-300"
                                data-testid={`custom-mcp-remote-success-${entry.id}`}
                              >
                                <IconCheck className="size-3.5 shrink-0" />
                                <span>{"已导入并刷新工具"}</span>
                              </div>
                            ) : null}

                            {rowStatus.status === "error" ? (
                              <div
                                className="flex flex-wrap items-start justify-between gap-2 pt-1 text-xs text-destructive"
                                data-testid={`custom-mcp-remote-error-${entry.id}`}
                                role="alert"
                              >
                                <div className="flex min-w-0 flex-[1_1_10rem] items-start gap-1.5">
                                  <IconAlertCircle className="mt-0.5 size-3.5 shrink-0" />
                                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                                    {rowStatus.message}
                                  </span>
                                </div>
                                <Button
                                  className="h-6 shrink-0 px-2 text-xs"
                                  data-testid={`custom-mcp-remote-retry-${entry.id}`}
                                  disabled={batchProgress !== null}
                                  onClick={() =>
                                    void handleRetrySingleRemote(entry)
                                  }
                                  size="sm"
                                  type="button"
                                  variant="outline"
                                >
                                  <IconRefresh className="size-3" />
                                  {"重试"}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {stdioEntries.length > 0 ? (
              <div
                className="space-y-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200"
                data-testid="custom-mcp-stdio-notice"
                role="status"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium">
                    <IconAlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      {`检测到 ${stdioEntries.length} 个本地 stdio 配置（需配对电脑）`}
                    </span>
                  </div>
                  {devicesQuery.isPending ? (
                    <span
                      className="inline-flex items-center gap-1.5 text-[11px] text-amber-800/80 dark:text-amber-200/80"
                      data-testid="custom-mcp-stdio-devices-loading"
                    >
                      <IconLoader2
                        aria-hidden="true"
                        className="size-3.5 animate-spin"
                      />
                      {"正在读取已配对电脑…"}
                    </span>
                  ) : pairedDevices.length > 1 ? (
                    <Select
                      onValueChange={(value) => {
                        if (value !== null) setSelectedDeviceId(value);
                      }}
                      value={selectedDeviceId}
                    >
                      <SelectTrigger
                        className="h-7 w-full bg-background text-xs sm:w-[180px]"
                        data-testid="custom-mcp-stdio-device-select"
                      >
                        <SelectValue>
                          {pairedDevices.find(
                            (device) => device.id === selectedDeviceId,
                          )?.name ?? "选择配对电脑"}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {pairedDevices.map((device) => (
                          <SelectItem key={device.id} value={device.id}>
                            {`${device.name}${device.online ? " · 在线" : ""}`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : pairedDevices.length === 1 ? (
                    <span className="text-[11px] text-amber-800/80 dark:text-amber-200/80">
                      {`目标电脑：${pairedDevices[0]?.name}`}
                    </span>
                  ) : null}
                </div>

                {devicesQuery.isError ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-destructive"
                    data-testid="custom-mcp-stdio-devices-error"
                    role="alert"
                  >
                    <span>
                      {devicesQuery.error instanceof Error
                        ? `无法读取已配对电脑列表：${devicesQuery.error.message}`
                        : "无法读取已配对电脑列表，请重试后再登记本地 stdio MCP。"}
                    </span>
                    <Button
                      data-testid="custom-mcp-stdio-devices-retry"
                      onClick={() => void devicesQuery.refetch()}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <IconRefresh aria-hidden="true" className="size-3" />
                      {"重试"}
                    </Button>
                  </div>
                ) : !devicesQuery.isPending && pairedDevices.length === 0 ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-background/70 px-3 py-2 text-foreground"
                    data-testid="custom-mcp-stdio-no-devices"
                  >
                    <span>
                      {
                        "当前没有可用的已配对电脑。本地 stdio MCP 运行在你的个人电脑上，请先完成电脑配对。"
                      }
                    </span>
                    <Button
                      data-testid="custom-mcp-stdio-go-devices"
                      nativeButton={false}
                      render={<Link to="/settings/devices" />}
                      size="xs"
                      variant="outline"
                    >
                      {"前往配对电脑"}
                    </Button>
                  </div>
                ) : null}

                <div className="space-y-2">
                  {stdioEntries.map((entry) => {
                    const stdioState = stdioStatusByKey[entry.sourceKey] ?? {
                      status: "idle",
                    };
                    const commandLine = [entry.command, ...entry.args]
                      .filter(Boolean)
                      .join(" ");

                    return (
                      <div
                        className="flex flex-col gap-2 rounded-lg border border-amber-500/25 bg-background/60 p-2.5 sm:flex-row sm:items-center sm:justify-between"
                        data-testid={`custom-mcp-stdio-row-${entry.id}`}
                        key={entry.sourceKey}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">
                              {entry.sourceKey}
                            </span>
                            <code className="max-w-full break-all font-mono text-[11px] text-muted-foreground">
                              {commandLine}
                            </code>
                          </div>
                          {entry.envKeys.length > 0 ? (
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="text-[11px] text-muted-foreground">
                                  {"环境变量："}
                                </span>
                                {entry.envKeys.map((envKey) => (
                                  <span
                                    className="rounded border border-border/70 bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                                    key={envKey}
                                  >
                                    {envKey}
                                  </span>
                                ))}
                              </div>
                              <p
                                className="text-[11px] text-muted-foreground"
                                data-testid={`custom-mcp-stdio-env-note-${entry.id}`}
                              >
                                {
                                  "仅读取环境变量名称，密钥值保留在你的本地电脑，不会上传到服务器。"
                                }
                              </p>
                            </div>
                          ) : null}
                          {stdioState.status === "error" ? (
                            <p
                              className="break-words text-destructive text-[11px] [overflow-wrap:anywhere]"
                              role="alert"
                            >
                              {stdioState.message}
                            </p>
                          ) : null}
                        </div>
                        <div className="shrink-0">
                          {stdioState.status === "registered" ? (
                            <span
                              className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300"
                              data-testid={`custom-mcp-stdio-registered-${entry.id}`}
                            >
                              <IconCheck className="size-3.5" />
                              {"已登记到配对电脑"}
                            </span>
                          ) : (
                            <Button
                              data-testid={`register-stdio-${entry.id}`}
                              disabled={
                                stdioState.status === "registering" ||
                                devicesQuery.isPending ||
                                devicesQuery.isError ||
                                !activePairedDevice
                              }
                              onClick={() =>
                                void handleRegisterStdioEntry(entry)
                              }
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              {stdioState.status === "registering" ? (
                                <>
                                  <IconLoader2 className="size-3.5 animate-spin" />
                                  {"登记中…"}
                                </>
                              ) : stdioState.status === "error" ? (
                                "重试登记"
                              ) : (
                                "登记到已配对电脑"
                              )}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4" data-testid="custom-mcp-form-panel">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="custom-mcp-title">{"显示名称"}</FieldLabel>
                <Input
                  id="custom-mcp-title"
                  onChange={(e) => {
                    const nextTitle = e.target.value;
                    setTitle(nextTitle);
                    if (!idManuallyEdited) {
                      setId(normalizeMcpServerId(nextTitle));
                    }
                  }}
                  placeholder="例如：内部知识库 MCP"
                  value={title}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="custom-mcp-id">
                  {"唯一标识（ID）"}
                </FieldLabel>
                <Input
                  className="font-mono text-xs"
                  id="custom-mcp-id"
                  onChange={(e) => {
                    setId(e.target.value);
                    setIdManuallyEdited(true);
                  }}
                  placeholder="company-kb"
                  value={id}
                />
              </Field>
            </div>

            <Field>
              <FieldLabel htmlFor="custom-mcp-url">
                {"MCP Endpoint URL (HTTPS)"}
              </FieldLabel>
              <Input
                className="font-mono text-xs"
                id="custom-mcp-url"
                onChange={(e) => {
                  setUrl(e.target.value);
                  clearProbeState();
                }}
                placeholder="https://mcp.example.com/sse"
                type="url"
                value={url}
              />
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel>{"远端传输协议"}</FieldLabel>
                <Select
                  onValueChange={(value) => {
                    if (isMcpTransportMode(value)) {
                      setTransport(value);
                      clearProbeState();
                    }
                  }}
                  value={transport}
                >
                  <SelectTrigger data-testid="custom-mcp-transport-select">
                    <SelectValue>
                      {TRANSPORT_SHORT_LABELS[transport]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {MCP_TRANSPORT_MODES.map((mode) => (
                      <SelectItem
                        data-testid={`custom-mcp-transport-option-${mode}`}
                        key={mode}
                        value={mode}
                      >
                        {TRANSPORT_SHORT_LABELS[mode]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="custom-mcp-token">
                  {"Bearer 令牌"}
                </FieldLabel>
                <SecretInput
                  id="custom-mcp-token"
                  onChange={(e) => {
                    setToken(e.target.value);
                    clearProbeState();
                  }}
                  placeholder="sk-..."
                  value={token}
                />
              </Field>
            </div>

            <div className="space-y-2 pt-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {"自定义加密 Header"}
                </span>
                <span className="text-xs text-muted-foreground">
                  {"保存后将加密存储"}
                </span>
              </div>

              {headers.map((row, index) => (
                <div
                  className="flex items-center gap-2"
                  data-testid={`custom-mcp-header-row-${index}`}
                  key={row.rowId}
                >
                  <Input
                    aria-label={`Header 名称 ${index + 1}`}
                    className="w-[42%] font-mono text-xs"
                    onChange={(e) =>
                      handleUpdateHeaderRow(index, "key", e.target.value)
                    }
                    placeholder="X-Tenant-Id"
                    value={row.key}
                  />
                  <Input
                    aria-label={`Header 值 ${index + 1}`}
                    className="flex-1 font-mono text-xs"
                    onChange={(e) =>
                      handleUpdateHeaderRow(index, "value", e.target.value)
                    }
                    placeholder="加密值"
                    type="password"
                    value={row.value}
                  />
                  <Button
                    aria-label="删除 Header"
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                    onClick={() => handleRemoveHeaderRow(index)}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                  >
                    <IconTrash className="size-4" />
                  </Button>
                </div>
              ))}

              <div className="flex items-center gap-2">
                <Input
                  aria-label="新增 Header 名称"
                  className="w-[42%] font-mono text-xs"
                  data-testid="custom-mcp-new-header-key"
                  onChange={(e) => {
                    setDraftHeaderKey(e.target.value);
                    setHeaderError(null);
                  }}
                  placeholder="Header 名"
                  value={draftHeaderKey}
                />
                <Input
                  aria-label="新增 Header 值"
                  className="flex-1 font-mono text-xs"
                  data-testid="custom-mcp-new-header-value"
                  onChange={(e) => {
                    setDraftHeaderValue(e.target.value);
                    setHeaderError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddHeaderRow();
                    }
                  }}
                  placeholder="加密值"
                  type="password"
                  value={draftHeaderValue}
                />
                <Button
                  className="shrink-0"
                  data-testid="custom-mcp-add-header-btn"
                  disabled={!draftHeaderKey.trim() || !draftHeaderValue.trim()}
                  onClick={handleAddHeaderRow}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"添加"}
                </Button>
              </div>

              {headerError ? (
                <p
                  className="break-words text-xs text-destructive [overflow-wrap:anywhere]"
                  data-testid="custom-mcp-header-error"
                  role="alert"
                >
                  {headerError}
                </p>
              ) : null}
            </div>

            {testResult ? (
              testResult.ok ? (
                <div
                  className="space-y-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5"
                  data-testid="custom-mcp-test-success"
                  role="status"
                >
                  <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    <IconCheck className="size-4 shrink-0" />
                    <span>
                      {`连接成功 · 发现 ${testResult.toolCount} 个工具 · ${testResult.latencyMs} ms · ${TRANSPORT_RESULT_LABELS[testResult.transport]} 传输`}
                    </span>
                  </div>
                  {testResult.toolNames.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pl-6">
                      {testResult.toolNames.map((toolName) => (
                        <span
                          className="rounded-md border border-border/70 bg-background px-2 py-0.5 font-mono text-[11px] text-foreground"
                          key={toolName}
                        >
                          {toolName}
                        </span>
                      ))}
                      {testResult.toolCount > testResult.toolNames.length ? (
                        <span className="text-[11px] text-muted-foreground">
                          {`+${testResult.toolCount - testResult.toolNames.length} 个`}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div
                  className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3.5 text-xs text-destructive"
                  data-testid="custom-mcp-test-error"
                  role="alert"
                >
                  <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-medium">
                      {`连接测试失败${testResult.latencyMs > 0 ? ` · ${testResult.latencyMs} ms` : ""}`}
                    </div>
                    <div className="break-words [overflow-wrap:anywhere]">
                      {testResult.error || "无法连接到该 MCP 服务器。"}
                    </div>
                  </div>
                </div>
              )
            ) : null}
          </div>
        )}
      </div>
    </SettingsDialog>
  );
}
