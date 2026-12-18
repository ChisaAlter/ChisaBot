import { IconChevronDown } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { agentListQueryOptions } from "@/lib/agents/queries";

export function TopicTitle({
  agentId,
  title,
  open,
}: {
  agentId: string;
  title: string;
  open: () => void;
}) {
  const agents = useQuery(agentListQueryOptions());
  const name = agents.data?.find((agent) => agent.id === agentId)?.name;
  return (
    <div className="chat-topic-bar">
      <button
        aria-label="历史对话"
        className="chat-topic-picker"
        data-private=""
        onClick={open}
        title="历史对话"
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
