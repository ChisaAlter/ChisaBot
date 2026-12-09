import {
  IconAlertCircle,
  IconCheck,
  IconClipboardText,
  IconInfoCircle,
  IconLoader2,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, type useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import {
  SecretInput,
  SettingsDialog,
  SettingsTabs,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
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
import {
  type CustomHeaderDraft,
  MAX_CUSTOM_HEADERS,
  normalizeMcpServerId,
  type ParsedMcpServerEntry,
  parseMcpServersJson,
  validateCustomHeaderKey,
  validateCustomHeaderValue,
} from "@/lib/plugins/mcp-json-import";
import {
  addCustomServerMutationOptions,
  type CustomServerTestResult,
  testCustomServerMutationOptions,
} from "@/lib/plugins/mutations";

type DialogTab = "form" | "json";

type HeaderRowState = CustomHeaderDraft & {
  rowId: string;
};

const TRANSPORT_SHORT_LABELS: Record<McpTransportMode, string> = {
  auto: "自动 / SSE",
  "streamable-http": "Streamable HTTP",
  sse: "仅 SSE",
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

export function CustomMcpDialog({
  open,
  onOpenChange,
  queryClient,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  queryClient: ReturnType<typeof useQueryClient>;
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
  const [selectedJsonIndex, setSelectedJsonIndex] = React.useState("0");
  const [testResult, setTestResult] =
    React.useState<CustomServerTestResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const jsonInputRef = React.useRef<HTMLTextAreaElement | null>(null);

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
    setSelectedJsonIndex("0");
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

  const parsedJson = React.useMemo(
    () => (jsonText.trim() ? parseMcpServersJson(jsonText) : null),
    [jsonText],
  );

  React.useEffect(() => {
    if (parsedJson?.ok) {
      const idx = Number.parseInt(selectedJsonIndex, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= parsedJson.entries.length) {
        setSelectedJsonIndex("0");
      }
    }
  }, [parsedJson, selectedJsonIndex]);

  const selectedEntry: ParsedMcpServerEntry | null = React.useMemo(() => {
    if (!parsedJson?.ok) return null;
    const idx = Number.parseInt(selectedJsonIndex, 10);
    return parsedJson.entries[idx] ?? parsedJson.entries[0] ?? null;
  }, [parsedJson, selectedJsonIndex]);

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
      setHeaderError(`自定义加密 Header 数量不能超过 ${MAX_CUSTOM_HEADERS} 个。`);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setHeaderError(null);

    if (tab === "json") {
      if (selectedEntry) {
        applyParsedEntry(selectedEntry);
      } else if (parsedJson && !parsedJson.ok) {
        setError(parsedJson.error);
      } else {
        setError("请先粘贴有效的 mcpServers JSON 并导入到表单。");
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

  const isBusy = addCustom.isPending || testConnection.isPending;

  return (
    <SettingsDialog
      className="max-w-[620px]"
      description={
        "支持直接粘贴标准 mcpServers JSON，配置自定义加密 Header 并在保存前测试连通性。"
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
            <Button
              data-testid="apply-mcp-json-btn"
              disabled={!selectedEntry}
              onClick={() => {
                if (selectedEntry) applyParsedEntry(selectedEntry);
              }}
              type="button"
            >
              {"导入到表单"}
            </Button>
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
                {"粘贴 mcpServers JSON 或单服务器配置"}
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

            {parsedJson && !parsedJson.ok ? (
              <div
                className={
                  parsedJson.kind === "stdio"
                    ? "flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200"
                    : "flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 p-3 text-xs text-destructive"
                }
                data-testid={
                  parsedJson.kind === "stdio"
                    ? "custom-mcp-stdio-notice"
                    : "custom-mcp-json-error"
                }
                role="alert"
              >
                {parsedJson.kind === "stdio" ? (
                  <IconInfoCircle className="mt-0.5 size-4 shrink-0" />
                ) : (
                  <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
                )}
                <span>{parsedJson.error}</span>
              </div>
            ) : null}

            {parsedJson?.ok ? (
              <div className="space-y-3">
                {parsedJson.warnings.map((warning) => (
                  <div
                    className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200"
                    key={warning}
                    role="status"
                  >
                    <IconInfoCircle className="mt-0.5 size-4 shrink-0" />
                    <span>{warning}</span>
                  </div>
                ))}

                {parsedJson.entries.length > 1 ? (
                  <Field>
                    <FieldLabel>
                      {`检测到 ${parsedJson.entries.length} 个远程 MCP 服务器，请选择要导入的一项`}
                    </FieldLabel>
                    <Select
                      onValueChange={(value) => {
                        if (value !== null) setSelectedJsonIndex(value);
                      }}
                      value={selectedJsonIndex}
                    >
                      <SelectTrigger data-testid="custom-mcp-json-server-select">
                        <SelectValue>
                          {selectedEntry
                            ? `${selectedEntry.title} (${selectedEntry.id})`
                            : "选择服务器"}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {parsedJson.entries.map((entry, index) => (
                          <SelectItem
                            data-testid={`custom-mcp-json-option-${entry.id}`}
                            key={entry.sourceKey}
                            value={String(index)}
                          >
                            {`${entry.title} (${entry.id})`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                ) : null}

                {selectedEntry ? (
                  <div
                    className="space-y-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs"
                    data-testid="custom-mcp-json-preview"
                  >
                    <div className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                      <IconCheck className="size-4 shrink-0" />
                      {`已识别远程服务器：${selectedEntry.title}（${selectedEntry.id}）`}
                    </div>
                    <div className="font-mono text-muted-foreground break-all">
                      {selectedEntry.url}
                    </div>
                    <div className="flex flex-wrap gap-2 text-muted-foreground">
                      <span>{`协议：${TRANSPORT_SHORT_LABELS[selectedEntry.transport]}`}</span>
                      {selectedEntry.token ? (
                        <span>{"· 已提取 Bearer 令牌"}</span>
                      ) : null}
                      {selectedEntry.customHeaders.length > 0 ? (
                        <span>{`· ${selectedEntry.customHeaders.length} 项自定义 Header`}</span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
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
                  {"保存后将使用 KMS 加密存储"}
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
                  className="text-xs text-destructive"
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
                  <div className="space-y-0.5">
                    <div className="font-medium">
                      {`连接测试失败${testResult.latencyMs > 0 ? ` · ${testResult.latencyMs} ms` : ""}`}
                    </div>
                    <div className="break-words">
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
