import { IconChevronRight, IconPlayerPlay } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useParams } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { PluginQueryState } from "@/components/plugins/plugin-query-state";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { Card } from "@/components/ui/skyglass";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useExternalConnection } from "@/hooks";
import { toolEffectLabel } from "@/lib/admin-copy";
import { grantRoster } from "@/lib/agents/grant-roster";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { pageHead } from "@/lib/page-title";
import {
  type AdminToolTestResult,
  invalidatePlugins,
  setPluginGrantMutationOptions,
  testPluginToolMutationOptions,
} from "@/lib/plugins/mutations";
import { pluginsPageQueryOptions } from "@/lib/plugins/queries";
import { cn } from "@/lib/utils";

type SchemaParamRow = {
  name: string;
  type: string;
  required: boolean;
  description: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatSchemaType(prop: Record<string, unknown>): string {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const literals = prop.enum
      .slice(0, 5)
      .map((item) => JSON.stringify(item))
      .join(" | ");
    return prop.enum.length > 5 ? `${literals} | …` : literals;
  }
  const rawType = prop.type;
  if (Array.isArray(rawType)) {
    return rawType.map(String).join(" | ");
  }
  if (rawType === "array" && isRecord(prop.items)) {
    return `array<${formatSchemaType(prop.items)}>`;
  }
  if (typeof rawType === "string" && rawType.trim()) {
    return rawType;
  }
  if (Array.isArray(prop.anyOf) && prop.anyOf.length > 0) {
    return prop.anyOf
      .filter(isRecord)
      .map((branch) => formatSchemaType(branch))
      .join(" | ");
  }
  if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
    return prop.oneOf
      .filter(isRecord)
      .map((branch) => formatSchemaType(branch))
      .join(" | ");
  }
  return "any";
}

function parseInputSchemaParams(
  schema: Record<string, unknown> | undefined,
): SchemaParamRow[] {
  if (!schema || !isRecord(schema.properties)) return [];
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  return Object.entries(schema.properties).map(([name, rawProp]) => {
    const prop = isRecord(rawProp) ? rawProp : {};
    const description =
      typeof prop.description === "string" && prop.description.trim()
        ? prop.description.trim()
        : "";
    return {
      name,
      type: formatSchemaType(prop),
      required: requiredSet.has(name),
      description,
    };
  });
}

function buildInitialArgsJson(
  schema: Record<string, unknown> | undefined,
): string {
  if (!schema || !isRecord(schema.properties)) return "{}";
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const starter: Record<string, unknown> = {};
  for (const [name, rawProp] of Object.entries(schema.properties)) {
    if (!requiredSet.has(name)) continue;
    const prop = isRecord(rawProp) ? rawProp : {};
    if (prop.default !== undefined) {
      starter[name] = prop.default;
      continue;
    }
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      starter[name] = prop.enum[0];
      continue;
    }
    const primaryType = Array.isArray(prop.type) ? prop.type[0] : prop.type;
    switch (primaryType) {
      case "number":
      case "integer":
        starter[name] = 0;
        break;
      case "boolean":
        starter[name] = false;
        break;
      case "array":
        starter[name] = [];
        break;
      case "object":
        starter[name] = {};
        break;
      default:
        starter[name] = "";
    }
  }
  return JSON.stringify(starter, null, 2);
}

/**
 * One tool, and which Bots hold it.
 *
 * Its own screen because a grant is a per-Bot decision and there is no upper bound on Bots. The
 * connector page used to draw a chip for every Bot inside every tool row: at three Bots and eight
 * tools that is twenty-four controls stacked in a list, wrapping onto second and third lines, where
 * the thing being decided — does THIS Bot get THIS tool — was the least legible part of it. Here each
 * Bot is one row with one switch, which is the same decision with nothing competing for it.
 *
 * `$key_` opts this route out of nesting under `$key.tsx`, so the connector page stays a page rather
 * than becoming a layout with an outlet.
 */
export const Route = createFileRoute(
  "/_authed/admin/plugins/$key_/tools/$tool",
)({
  head: ({ params }) => pageHead(`${params.tool} · 插件工具`),
  component: RouteComponent,
});

function RouteComponent() {
  const { key, tool: toolName } = useParams({
    from: "/_authed/admin/plugins/$key_/tools/$tool",
  });
  const queryClient = useQueryClient();
  const plugins = useQuery(pluginsPageQueryOptions());
  const { data: agents } = useQuery(agentListQueryOptions());
  /* The ones this person has hidden, so a grant one of them holds still has its switch here. */
  const { data: hiddenAgents } = useQuery(agentListQueryOptions(true));
  /*
   * Whether a call from this Bot could be authenticated at all.
   *
   * Its own issued credential, or the deployment's shared one. Separate from the grant: the switch
   * decides whether the tool is offered to the model, this decides whether the call it makes gets
   * past the front door. A Bot with the grant and neither credential produced "May call this tool"
   * beside a tool that refused every call, with no audit row, because the call never arrived.
   */
  const sharedCallback = plugins.data?.botsMayCallBack === true;
  const canCallBack = (bot: { id: string }) =>
    sharedCallback ||
    [...(agents ?? []), ...(hiddenAgents ?? [])].find(
      (one) => one.id === bot.id,
    )?.hasCallbackToken === true;
  const [error, setError] = useState<string | null>(null);
  const [rawSchemaOpen, setRawSchemaOpen] = useState(false);
  const [argsDraft, setArgsDraft] = useState<string | null>(null);
  const [argsError, setArgsError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AdminToolTestResult | null>(
    null,
  );
  const [pendingGrantKeys, setPendingGrantKeys] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const toolKey = `${key}/${toolName}`;
  const currentToolKeyRef = useRef(toolKey);
  currentToolKeyRef.current = toolKey;
  const [prevToolKey, setPrevToolKey] = useState(toolKey);
  if (prevToolKey !== toolKey) {
    setPrevToolKey(toolKey);
    setError(null);
    setRawSchemaOpen(false);
    setArgsDraft(null);
    setArgsError(null);
    setTestResult(null);
  }

  const server = plugins.data?.servers.find((row) => row.id === key);
  const tool = server?.tools.find((row) => row.name === toolName);
  const currentToolRefRef = useRef(tool?.ref ?? toolKey);
  currentToolRefRef.current = tool?.ref ?? toolKey;

  const setGrant = useMutation({
    ...setPluginGrantMutationOptions(queryClient),
    onMutate: (variables) => {
      const rowKey = `${variables.ref}:${variables.agentId}`;
      setPendingGrantKeys((held) => new Set(held).add(rowKey));
    },
    onError: (thrown: Error, variables) => {
      if (currentToolRefRef.current !== variables.ref) return;
      setError(thrown.message);
    },
    onSettled: (_data, _error, variables) => {
      const rowKey = `${variables.ref}:${variables.agentId}`;
      setPendingGrantKeys((held) => {
        if (!held.has(rowKey)) return held;
        const next = new Set(held);
        next.delete(rowKey);
        return next;
      });
      return invalidatePlugins(queryClient);
    },
  });

  const testTool = useMutation({
    ...testPluginToolMutationOptions(),
    onSuccess: (result, variables) => {
      if (
        currentToolKeyRef.current !==
        `${variables.serverId}/${variables.toolName}`
      ) {
        return;
      }
      setArgsError(null);
      setTestResult(result);
    },
    onError: (thrown: Error, variables) => {
      if (
        currentToolKeyRef.current !==
        `${variables.serverId}/${variables.toolName}`
      ) {
        return;
      }
      setTestResult(null);
      setArgsError(thrown.message);
    },
  });

  const lastToolKeyRef = useRef(toolKey);
  useExternalConnection(`tool:${toolKey}`, () => {
    if (lastToolKeyRef.current === toolKey) return;
    lastToolKeyRef.current = toolKey;
    testTool.reset();
  });

  const isTestingCurrentTool =
    testTool.isPending &&
    testTool.variables?.serverId === key &&
    testTool.variables?.toolName === toolName;
  const schemaParams = useMemo(
    () => parseInputSchemaParams(tool?.inputSchema),
    [tool?.inputSchema],
  );
  const defaultArgsJson = useMemo(
    () => buildInitialArgsJson(tool?.inputSchema),
    [tool?.inputSchema],
  );
  const effectiveArgsJson = argsDraft ?? defaultArgsJson;

  const back = {
    label: server?.title ?? "插件",
    linkProps: {
      params: { key },
      to: "/admin/plugins/$key" as const,
    },
  };

  if (plugins.isPending || !plugins.data) {
    return (
      <PageShell
        backButton={back}
        title={plugins.isPending ? "工具" : toolName}
      >
        <PluginQueryState
          className="mt-12"
          error={plugins.error}
          fallbackDescription="插件无法加载。"
          hasData={Boolean(plugins.data)}
          isFetching={plugins.isFetching}
          isPending={plugins.isPending}
          onRetry={() => void plugins.refetch()}
          title="插件读取失败"
        />
      </PageShell>
    );
  }

  if (!tool) {
    return (
      <PageShell
        backButton={back}
        description={"此连接器未以该名称公布工具。"}
        title={toolName}
      >
        {/*
         * Says which of the two it is. A tool disappears from this list when the vendor stops
         * offering it, and that reads very differently from a mistyped address.
         */}
        <PageEmpty>
          {server
            ? "它可能在此工具列表上次刷新后已被撤回。"
            : "此部署未启用该连接器。"}
        </PageEmpty>
      </PageShell>
    );
  }

  /*
   * Everybody on the roster, and anybody hidden from it who holds this tool: see `grantRoster`.
   * Named from the roster rows themselves, because the id-to-name lookup other admin screens use is
   * built from the visible roster alone.
   */
  const bots = grantRoster({
    roster: agents ?? [],
    hidden: hiddenAgents ?? [],
    holders: tool.grantedTo,
  }).map((agent) => ({
    id: agent.id,
    name: agent.name,
    hidden: agent.hidden,
  }));

  return (
    <PageShell
      backButton={back}
      description={tool.description || "此工具没有描述。"}
      title={toolName}
    >
      {error ? (
        <p
          className="break-words [overflow-wrap:anywhere] text-destructive text-sm"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      <PageSection
        description={
          tool.effect === "write"
            ? "此工具在供应商处更改某些内容。关于写入的权限规则适用于它，当匹配时被拒绝。"
            : "此工具仅读取。关于写入的权限规则不适用于它。"
        }
        title={"它做什么"}
      >
        <PageRows>
          {/*
           * Read-only, and the layout skill's third row kind is right here: there is one of it, it is
           * the fact the section exists to state, and nothing about it is switchable. The effect
           * comes from the vendor's own classification, not from the tool's name.
           */}
          <Item size="sm">
            <ItemContent>
              <ItemTitle>{"效果"}</ItemTitle>
              <ItemDescription>
                {"由连接器决定，而非工具名称。任何未识别的内容都算作写入。"}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <span
                className={
                  tool.effect === "write"
                    ? "text-warning text-[13px]"
                    : "text-muted-foreground text-xs"
                }
              >
                {toolEffectLabel(tool.effect)}
              </span>
            </ItemActions>
          </Item>
        </PageRows>
      </PageSection>

      <PageSection
        description={
          "工具声明的输入参数与 JSON Schema，方便在授予机器人前核对字段类型与必填项。"
        }
        title={"输入参数"}
      >
        <div className="space-y-3">
          {schemaParams.length === 0 ? (
            <PageEmpty>{"此工具未声明输入参数。"}</PageEmpty>
          ) : (
            <Card className="overflow-x-auto" variant="table">
              <Table
                className="w-full min-w-[560px] text-left text-sm"
                data-testid="tool-schema-table"
              >
                <TableCaption>{`${toolName} 工具参数列表`}</TableCaption>
                <TableHeader className="text-muted-foreground text-xs">
                  <TableRow className="border-border border-b">
                    <TableHead className="whitespace-nowrap px-4 py-2.5 text-left font-medium">
                      {"参数名"}
                    </TableHead>
                    <TableHead className="whitespace-nowrap px-4 py-2.5 text-left font-medium">
                      {"类型"}
                    </TableHead>
                    <TableHead className="whitespace-nowrap px-4 py-2.5 text-left font-medium">
                      {"必填"}
                    </TableHead>
                    <TableHead className="px-4 py-2.5 text-left font-medium">
                      {"说明"}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {schemaParams.map((param) => (
                    <TableRow
                      className="border-border border-t align-top"
                      key={param.name}
                    >
                      <TableCell className="whitespace-nowrap px-4 py-2.5 font-mono text-xs">
                        {param.name}
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-4 py-2.5 font-mono text-xs text-muted-foreground">
                        {param.type}
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-4 py-2.5">
                        <StatusBadge
                          size="xs"
                          tone={param.required ? "accent" : "neutral"}
                        >
                          {param.required ? "必填" : "可选"}
                        </StatusBadge>
                      </TableCell>
                      <TableCell className="min-w-[200px] break-words px-4 py-2.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                        {param.description || "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}
          <div>
            <button
              aria-expanded={rawSchemaOpen}
              className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
              data-testid="tool-raw-schema-toggle"
              onClick={() => setRawSchemaOpen((prev) => !prev)}
              type="button"
            >
              <IconChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none",
                  rawSchemaOpen && "rotate-90",
                )}
              />
              {rawSchemaOpen ? "收起原始 JSON Schema" : "查看原始 JSON Schema"}
            </button>
            {rawSchemaOpen ? (
              <pre
                className="mt-2 max-h-80 overflow-auto rounded-lg border border-border/70 bg-muted/40 p-3 font-mono text-xs text-foreground"
                data-testid="tool-raw-schema"
              >
                {JSON.stringify(tool.inputSchema ?? {}, null, 2)}
              </pre>
            ) : null}
          </div>
        </div>
      </PageSection>

      <PageSection
        description={
          "由管理员直接向连接器发起一次受控测试调用（无需先授权给机器人，每次测试均记入审计日志）。"
        }
        title={"直接测试调用"}
      >
        {server?.provenance === "device" ? (
          <PageEmpty>
            {"本地配对电脑的 MCP 工具需通过设备通道执行，暂不支持从云端直接测试。"}
          </PageEmpty>
        ) : (
          <Card className="space-y-3 p-4">
            {tool.effect === "write" || tool.destructive ? (
              <div
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
                data-testid="tool-test-write-warning"
                role="status"
              >
                {tool.destructive
                  ? "此工具标记为破坏性写入操作，测试调用会在真实远端执行，点击运行前将弹出二次确认。"
                  : "此工具具有写入效果，测试调用会在真实远端执行，点击运行前将弹出二次确认。"}
              </div>
            ) : null}

            <Field>
              <FieldLabel>{"测试参数（JSON 对象）"}</FieldLabel>
              <Textarea
                aria-label="测试参数 JSON"
                className="min-h-28 font-mono text-xs"
                data-testid="tool-test-args"
                onChange={(event) => {
                  setArgsDraft(event.target.value);
                  setArgsError(null);
                }}
                value={effectiveArgsJson}
              />
              <FieldDescription>
                {"请填写符合上述参数定义的 JSON 对象；无参数可保留 {}。"}
              </FieldDescription>
            </Field>

            {argsError ? (
              <p
                className="break-words [overflow-wrap:anywhere] text-destructive text-xs"
                data-testid="tool-test-error"
                role="alert"
              >
                {argsError}
              </p>
            ) : null}

            <div className="flex justify-end">
              <Button
                data-testid="tool-test-run"
                disabled={isTestingCurrentTool}
                onClick={() => {
                  let parsed: unknown;
                  try {
                    parsed = JSON.parse(effectiveArgsJson || "{}");
                  } catch {
                    setArgsError("参数不是有效的 JSON，请修正后再试。");
                    return;
                  }
                  if (
                    !parsed ||
                    typeof parsed !== "object" ||
                    Array.isArray(parsed)
                  ) {
                    setArgsError("测试参数必须是 JSON 对象（例如 {}）。");
                    return;
                  }
                  const runTest = () => {
                    setArgsError(null);
                    testTool.mutate({
                      serverId: key,
                      toolName,
                      args: parsed as Record<string, unknown>,
                    });
                  };
                  if (tool.effect === "write" || tool.destructive) {
                    void confirmDialog({
                      title: `确认测试调用写入工具「${toolName}」？`,
                      description: tool.destructive
                        ? "此工具声明具有破坏性影响，直接测试会在真实连接器上执行并记录审计日志。"
                        : "此工具具有写入效果，直接测试会在真实连接器上执行并记录审计日志。",
                      confirmLabel: "确认运行测试",
                      destructive: tool.destructive,
                    }).then((confirmed) => {
                      if (confirmed) runTest();
                    });
                    return;
                  }
                  runTest();
                }}
                size="sm"
                type="button"
              >
                <IconPlayerPlay aria-hidden="true" className="size-3.5" />
                {isTestingCurrentTool ? "执行中…" : "运行测试"}
              </Button>
            </div>

            {testResult ? (
              <div
                className="space-y-2 rounded-lg border border-border/70 bg-muted/30 p-3"
                data-testid="tool-test-result"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <StatusBadge
                    size="xs"
                    tone={testResult.ok ? "ok" : "danger"}
                  >
                    {testResult.ok ? "执行成功" : "执行失败"}
                  </StatusBadge>
                  <span
                    className="font-mono text-muted-foreground"
                    data-testid="tool-test-latency"
                  >
                    {`${testResult.latencyMs} ms`}
                  </span>
                </div>
                {testResult.error ? (
                  <p
                    className="break-words [overflow-wrap:anywhere] text-destructive text-xs"
                    role="alert"
                  >
                    {testResult.error}
                  </p>
                ) : null}
                {testResult.text ? (
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background/80 p-2.5 font-mono text-xs text-foreground">
                    {testResult.text}
                  </pre>
                ) : !testResult.error && testResult.images.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    {"工具执行完成，未返回文本内容。"}
                  </p>
                ) : null}
                {testResult.images.length > 0 ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {testResult.images.map((img, idx) => (
                      <img
                        alt={`测试返回图像 ${idx + 1}`}
                        className="max-h-64 rounded-md border border-border/60 object-contain"
                        key={`${img.mediaType}-${img.data.slice(0, 32)}-${img.data.length}`}
                        src={`data:${img.mediaType};base64,${img.data}`}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </Card>
        )}
      </PageSection>

      <PageSection
        description={
          "机器人仅在其开关打开时可以调用此工具。关闭一个在下一次调用时生效，没有中间缓存。"
        }
        title={"机器人"}
      >
        {bots.length === 0 ? (
          <PageEmpty>
            {"此部署还没有机器人，因此没有人可以授予此操作。"}
          </PageEmpty>
        ) : (
          <PageRows>
            {bots.map((bot, index) => {
              const held = tool.grantedTo.includes(bot.id);
              return (
                <div key={bot.id}>
                  <Item size="sm">
                    <ItemContent>
                      <ItemTitle>{bot.name}</ItemTitle>
                      <ItemDescription>
                        {bot.hidden ? "从你的名册隐藏" : ""}
                        {held
                          ? canCallBack(bot)
                            ? "可以调用此工具。每次调用仍需检查权限规则并记录到审计。"
                            : "已授权，但此机器人尚未配置调用工具的凭据，因此每次调用都会在进入权限规则前被拒绝。请在该机器人的详情页签发工具凭据，或为当前部署配置共享工具凭据。"
                          : "无法调用此工具。它根本不提供给模型，所以没有拒绝选项。"}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      {/*
                       * Binary and immediate, which is what a Switch is for: it takes effect when
                       * switched and there is no save. Disabled only while its own write is in
                       * flight, so switching one Bot does not freeze the rest of the list.
                       */}
                      <Switch
                        aria-label={`让 ${bot.name} 调用 ${toolName}`}
                        checked={held}
                        disabled={pendingGrantKeys.has(
                          `${tool.ref}:${bot.id}`,
                        )}
                        onCheckedChange={(next) => {
                          setError(null);
                          setGrant.mutate({
                            agentId: bot.id,
                            granted: next,
                            kind: "mcp",
                            ref: tool.ref,
                          });
                        }}
                      />
                    </ItemActions>
                  </Item>
                  {index !== bots.length - 1 && <Separator />}
                </div>
              );
            })}
          </PageRows>
        )}
      </PageSection>
    </PageShell>
  );
}
