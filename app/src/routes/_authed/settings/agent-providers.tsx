import { pageHead } from "@/lib/page-title";
import { createFileRoute } from "@tanstack/react-router";
import { AgentProvidersPage } from "@/components/agent-providers/agent-providers-page";

export const Route = createFileRoute("/_authed/settings/agent-providers")({
  head: () => pageHead("智能体提供方"),
  component: AgentProvidersPage,
});
