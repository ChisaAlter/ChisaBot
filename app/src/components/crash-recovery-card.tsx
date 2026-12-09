import {
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDownload,
  IconRefresh,
  IconWifiOff,
} from "@tabler/icons-react";
import {
  Component,
  type ErrorInfo,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
  buildCrashSummary,
  type CrashErrorKind,
  type CrashScope,
  copyTextToClipboard,
  exportDiagnosticsBundle,
  formatCrashClipboardText,
  recordCrashDiagnostic,
} from "@/lib/diagnostics/crash-recovery";
import { isStaleChunkError, reloadForStaleChunk } from "@/lib/stale-chunk";
import { cn } from "@/lib/utils";

type CrashCopy = {
  title: string;
  description: string;
};

function getCrashCopy(kind: CrashErrorKind, scope: CrashScope): CrashCopy {
  if (kind === "stale-chunk") {
    return {
      title: "应用已更新，需要重新加载",
      description:
        "当前页面引用的旧版本资源已失效，请重新加载页面以切换到最新版本。",
    };
  }
  if (kind === "network") {
    if (scope === "channel") {
      return {
        title: "当前对话暂时无法连接",
        description:
          "当前网络不可用或服务暂时无法访问，请检查网络连接后重试，你的草稿仍然保留。",
      };
    }
    return {
      title: "网络连接异常",
      description: "当前网络不可用或服务暂时无法访问，请检查网络连接后重试。",
    };
  }
  if (scope === "channel") {
    return {
      title: "当前对话暂时无法显示",
      description: "渲染消息时遇到应用异常，你的其他对话和未发送草稿仍然保留。",
    };
  }
  if (scope === "route") {
    return {
      title: "当前页面暂时无法显示",
      description:
        "页面渲染时遇到应用异常，你可以重试、回到聊天或导出脱敏诊断日志。",
    };
  }
  return {
    title: "应用遇到了意外错误",
    description:
      "页面运行出现异常，你可以重试、复制或导出脱敏诊断日志，或重新加载页面。",
  };
}

function CrashKindIcon({ kind }: { kind: CrashErrorKind }) {
  if (kind === "network") {
    return <IconWifiOff aria-hidden="true" className="size-5" />;
  }
  if (kind === "stale-chunk") {
    return <IconRefresh aria-hidden="true" className="size-5" />;
  }
  return <IconAlertCircle aria-hidden="true" className="size-5" />;
}

export type CrashRecoveryCardProps = {
  error?: unknown;
  scope?: CrashScope;
  routePath?: string;
  channelId?: string;
  componentStack?: string;
  onRetry?: () => void;
  onGoHome?: () => void;
  /** 若调用方（如 ScopedErrorBoundary.componentDidCatch）已写入诊断缓冲，则跳过重复写入。 */
  skipRecord?: boolean;
  className?: string;
};

/**
 * 结构化异常恢复卡片（对应锁定原型 444e84ffad5c433885ca098fbf53229a）。
 * 仅依赖轻量 UI 原语与纯诊断工具，避免重型业务分包崩溃连带拖垮兜底界面。
 */
export function CrashRecoveryCard({
  error,
  scope = "route",
  routePath,
  channelId,
  componentStack,
  onRetry,
  onGoHome,
  skipRecord = false,
  className,
}: CrashRecoveryCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [exportState, setExportState] = useState<
    "idle" | "exporting" | "exported" | "failed"
  >("idle");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const summary = useMemo(
    () =>
      buildCrashSummary({
        error,
        routePath,
        componentStack,
      }),
    [error, routePath, componentStack],
  );

  const copy = getCrashCopy(summary.kind, scope);

  useEffect(() => {
    if (skipRecord) return;
    recordCrashDiagnostic({
      error,
      scope,
      routePath,
      componentStack,
      channelId,
    });
  }, [error, scope, routePath, componentStack, channelId, skipRecord]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (exportTimerRef.current !== null) {
        clearTimeout(exportTimerRef.current);
        exportTimerRef.current = null;
      }
    };
  }, []);

  async function handleCopy() {
    const text = formatCrashClipboardText(summary, { scope, channelId });
    const ok = await copyTextToClipboard(text);
    if (!mountedRef.current) return;
    setCopyState(ok ? "copied" : "failed");
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      if (!mountedRef.current) return;
      setCopyState("idle");
      copyTimerRef.current = null;
    }, 1800);
  }

  async function handleExport() {
    if (exportState === "exporting") return;
    setExportState("exporting");
    try {
      await exportDiagnosticsBundle();
      if (!mountedRef.current) return;
      setExportState("exported");
    } catch {
      if (!mountedRef.current) return;
      setExportState("failed");
    }
    if (exportTimerRef.current !== null) {
      clearTimeout(exportTimerRef.current);
    }
    exportTimerRef.current = setTimeout(() => {
      if (!mountedRef.current) return;
      setExportState("idle");
      exportTimerRef.current = null;
    }, 2000);
  }

  function handleHomeClick(event: MouseEvent<HTMLAnchorElement>) {
    if (!onGoHome) return;
    event.preventDefault();
    onGoHome();
  }

  function handleReload() {
    window.location.reload();
  }

  const singleLineSummary = `${summary.name}: ${summary.message} · ${summary.routePath}`;

  return (
    <section
      aria-labelledby="crash-recovery-heading"
      className={cn(
        "glass-card w-full max-w-[540px] rounded-3xl border border-border/70 bg-card/80 p-6 text-left text-card-foreground shadow-lg backdrop-blur-xl sm:p-7",
        className,
      )}
      data-crash-kind={summary.kind}
      data-crash-scope={scope}
      data-testid="crash-recovery-card"
      role="alert"
    >
      <div className="flex flex-col items-start">
        <div className="mb-4 flex size-10 items-center justify-center rounded-2xl border border-border/70 bg-muted/70 text-foreground">
          <CrashKindIcon kind={summary.kind} />
        </div>
        <h2
          className="font-heading text-lg font-semibold tracking-tight text-foreground"
          id="crash-recovery-heading"
        >
          {copy.title}
        </h2>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          {copy.description}
        </p>
      </div>

      <div className="mt-5 rounded-2xl border border-border/60 bg-background/60 px-3.5 py-2.5">
        <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
          <span className="font-medium text-foreground/85">{"技术详情"}</span>
          <button
            aria-expanded={detailsOpen}
            className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
            data-testid="crash-details-toggle"
            onClick={() => setDetailsOpen((open) => !open)}
            type="button"
          >
            <span>{detailsOpen ? "收起" : "展开"}</span>
            <IconChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform duration-150",
                detailsOpen && "rotate-180",
              )}
            />
          </button>
        </div>
        {!detailsOpen ? (
          <p
            className="truncate font-mono text-xs text-foreground/80"
            data-testid="crash-summary-line"
          >
            {singleLineSummary}
          </p>
        ) : (
          <dl
            className="mt-2 space-y-1.5 font-mono text-xs text-foreground/85"
            data-testid="crash-details-panel"
          >
            <div className="flex flex-wrap gap-x-2">
              <dt className="shrink-0 text-muted-foreground">{"错误类型:"}</dt>
              <dd className="min-w-0 break-all" data-testid="crash-detail-name">
                {summary.name}
              </dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="shrink-0 text-muted-foreground">{"错误信息:"}</dt>
              <dd
                className="min-w-0 break-all"
                data-testid="crash-detail-message"
              >
                {summary.message}
              </dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="shrink-0 text-muted-foreground">{"路由路径:"}</dt>
              <dd
                className="min-w-0 break-all"
                data-testid="crash-detail-route"
              >
                {summary.routePath}
              </dd>
            </div>
            {summary.componentStack ? (
              <div className="pt-1">
                <dt className="mb-1 text-muted-foreground">{"组件调用栈:"}</dt>
                <dd>
                  <pre
                    className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-muted/60 p-2.5 text-[11px] leading-relaxed text-foreground/80"
                    data-testid="crash-detail-stack"
                  >
                    {summary.componentStack}
                  </pre>
                </dd>
              </div>
            ) : null}
          </dl>
        )}
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-2.5">
        {onRetry ? (
          <Button
            data-testid="crash-retry-btn"
            onClick={onRetry}
            size="sm"
            type="button"
            variant="default"
          >
            <IconRefresh aria-hidden="true" className="size-3.5" />
            {"重试"}
          </Button>
        ) : null}
        <Button
          data-testid="crash-copy-btn"
          onClick={() => void handleCopy()}
          size="sm"
          type="button"
          variant="outline"
        >
          {copyState === "copied" ? (
            <IconCheck aria-hidden="true" className="size-3.5" />
          ) : (
            <IconCopy aria-hidden="true" className="size-3.5" />
          )}
          {copyState === "copied"
            ? "已复制"
            : copyState === "failed"
              ? "复制失败"
              : "复制错误详情"}
        </Button>
        <Button
          data-testid="crash-export-btn"
          disabled={exportState === "exporting"}
          onClick={() => void handleExport()}
          size="sm"
          type="button"
          variant="outline"
        >
          {exportState === "exported" ? (
            <IconCheck aria-hidden="true" className="size-3.5" />
          ) : (
            <IconDownload aria-hidden="true" className="size-3.5" />
          )}
          {exportState === "exporting"
            ? "导出中…"
            : exportState === "exported"
              ? "已导出日志"
              : exportState === "failed"
                ? "导出失败"
                : "导出诊断日志"}
        </Button>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-5 border-t border-border/60 pt-4 text-xs text-muted-foreground">
        <a
          className="transition-colors hover:text-foreground"
          data-testid="crash-home-link"
          href="/"
          onClick={handleHomeClick}
        >
          {"回到聊天"}
        </a>
        <button
          className="transition-colors hover:text-foreground"
          data-testid="crash-reload-btn"
          onClick={handleReload}
          type="button"
        >
          {"重新加载"}
        </button>
      </div>
    </section>
  );
}

type ScopedErrorBoundaryProps = {
  children: ReactNode;
  scope: "channel" | "route";
  resetKey?: string;
  channelId?: string;
  routePath?: string;
  onGoHome?: () => void;
  loadingFallback?: ReactNode;
};

type ScopedErrorBoundaryState = {
  hasError: boolean;
  error: unknown;
  componentStack: string;
  reloading: boolean;
};

const INITIAL_BOUNDARY_STATE: ScopedErrorBoundaryState = {
  hasError: false,
  error: null,
  componentStack: "",
  reloading: false,
};

/**
 * 局部 React ErrorBoundary（参照 PanelRailErrorBoundary 模式）：
 * 将单个对话频道或子路由渲染异常隔离在中央舞台内，保持顶栏、左栏及其他保活频道可用。
 */
export class ScopedErrorBoundary extends Component<
  ScopedErrorBoundaryProps,
  ScopedErrorBoundaryState
> {
  override state: ScopedErrorBoundaryState = INITIAL_BOUNDARY_STATE;

  static getDerivedStateFromError(error: unknown): ScopedErrorBoundaryState {
    return {
      hasError: true,
      error,
      componentStack: "",
      reloading: false,
    };
  }

  override componentDidUpdate(prevProps: ScopedErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState(INITIAL_BOUNDARY_STATE);
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    const componentStack = info.componentStack ?? "";
    recordCrashDiagnostic({
      error,
      scope: this.props.scope,
      routePath: this.props.routePath,
      componentStack,
      channelId: this.props.channelId,
    });
    if (isStaleChunkError(error) && reloadForStaleChunk()) {
      this.setState({ componentStack, reloading: true });
      return;
    }
    this.setState({ componentStack });
  }

  private handleRetry = () => {
    this.setState(INITIAL_BOUNDARY_STATE);
  };

  private handleGoHome = () => {
    this.setState(INITIAL_BOUNDARY_STATE);
    this.props.onGoHome?.();
  };

  override render() {
    if (this.state.hasError) {
      if (this.state.reloading) {
        return this.props.loadingFallback ?? null;
      }
      return (
        <div
          className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4 sm:p-6"
          data-testid="scoped-error-stage"
        >
          <CrashRecoveryCard
            channelId={this.props.channelId}
            componentStack={this.state.componentStack}
            error={this.state.error}
            onGoHome={this.props.onGoHome ? this.handleGoHome : undefined}
            onRetry={this.handleRetry}
            routePath={this.props.routePath}
            scope={this.props.scope}
            skipRecord
          />
        </div>
      );
    }
    return this.props.children;
  }
}
