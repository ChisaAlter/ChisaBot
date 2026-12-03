import {
  IconAlertTriangle,
  IconCircleCheck,
  IconCircleDashed,
  IconCircleOff,
  IconCircleX,
  IconPlayerPause,
} from "@tabler/icons-react";
import type { ReactNode } from "react";

export type CardTone = "info" | "warning" | "success" | "danger" | "neutral";

/** 卡片状态语义：图标与色调成对，暂停与取消共用中性色但图标不同。 */
export type StatusKind =
  | "active"
  | "attention"
  | "paused"
  | "success"
  | "danger"
  | "cancelled";

export const STATUS_KIND_VISUAL: Record<
  StatusKind,
  { tone: CardTone; Icon: typeof IconCircleDashed }
> = {
  active: { tone: "info", Icon: IconCircleDashed },
  attention: { tone: "warning", Icon: IconAlertTriangle },
  paused: { tone: "neutral", Icon: IconPlayerPause },
  success: { tone: "success", Icon: IconCircleCheck },
  danger: { tone: "danger", Icon: IconCircleX },
  cancelled: { tone: "neutral", Icon: IconCircleOff },
};

export function CardStatus({
  kind,
  children,
}: {
  kind: StatusKind;
  children: ReactNode;
}) {
  const { tone, Icon } = STATUS_KIND_VISUAL[kind];
  return (
    <span className="task-rail-status" data-kind={kind} data-tone={tone}>
      <Icon
        aria-hidden
        className="size-3.5"
        data-testid={`task-rail-status-icon-${kind}`}
      />
      {children}
    </span>
  );
}
