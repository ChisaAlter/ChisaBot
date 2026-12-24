import { IconAlertTriangle } from "@tabler/icons-react";
import { Component, type ReactNode } from "react";
import { t } from "@/lib/i18n";

/**
 * A component that throws must not take the conversation with it.
 *
 * Browser-authored components render in the transcript from model-supplied arguments, sometimes
 * while a tool call is still streaming. A render failure is isolated to the component card and shown
 * as a user-readable failure line; stacks stay in the developer console.
 */
export class ToolRenderBoundary extends Component<
  { name: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    // Keep stack details out of the conversation while preserving them for component authors.
    console.error(
      "[gallery] a component failed to render",
      this.props.name,
      error,
    );
  }

  render() {
    if (this.state.failed) {
      return (
        <div
          className="my-2 flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--sem-danger)_34%,transparent)] bg-[var(--sem-danger-soft)] px-3.5 py-2.5 text-[13px] leading-5 text-[var(--sem-danger)]"
          data-surface="inset"
          data-tone="danger"
          role="alert"
        >
          <IconAlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          />
          <p className="min-w-0 break-words [overflow-wrap:anywhere]">
            <span className="font-medium">{this.props.name}</span>{" "}
            {t("toolBoundary.renderFailed")}
          </p>
        </div>
      );
    }
    return this.props.children;
  }
}
