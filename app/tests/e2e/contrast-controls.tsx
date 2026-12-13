import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { ConfirmCardView } from "@/components/chat/confirm-card";
import { Button } from "@/components/ui/button";
import { authKeys } from "@/lib/auth/keys";
import { markdownComponents } from "@/lib/markdown";

const client = new QueryClient();
client.setQueryData(authKeys.currentUser(), { id: "test-admin", role: "admin" });

function Controls() {
  return (
    <main className="glass-main">
      <div style={{ height: 320, display: "flex" }}>
        <ChatTranscript
          messages={[{ id: "question", role: "user", content: "你好啊" }]}
          stopped="model credential is not configured"
        />
      </div>
      <BotBubbles
        components={markdownComponents}
        streaming={false}
        text="详情请看[说明](https://example.invalid/help)。"
      />
      <ConfirmCardView
        model={{ category: "message", status: "pending", title: "确认发送" }}
      />
      <Button feedback="save" state="success">保存</Button>
      <Button feedback="save" state="error">保存</Button>
    </main>
  );
}

const router = createRouter({
  history: createMemoryHistory({ initialEntries: ["/"] }),
  routeTree: createRootRoute({ component: Controls }),
});
const root = document.getElementById("contrast-controls");
if (!root) throw new Error("Missing contrast controls container");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
