import { IconChevronDown } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { t, useT } from "@/lib/i18n";

export function TopicTitle({
  agentId,
  title,
  open,
}: {
  agentId: string;
  title: string;
  open: () => void;
}) {
  useT();
  const agents = useQuery(agentListQueryOptions());
  const name = agents.data?.find((agent) => agent.id === agentId)?.name;
  return (
    <div className="chat-topic-bar">
      <button
        aria-label={t("botChat.history")}
        className="chat-topic-picker"
        data-private=""
        onClick={open}
        title={t("botChat.history")}
        type="button"
      >
        <strong className="truncate">{name ?? title}</strong>
        {name && title !== name ? (
          <span className="truncate">{title}</span>
        ) : null}
        <IconChevronDown aria-hidden className="size-3.5 shrink-0" />
      </button>
    </div>
  );
}
