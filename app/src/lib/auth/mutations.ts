import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { mdCache } from "@/lib/chat/md-cache";
import { clearComposerInputs } from "@/lib/chat/quote-event";
import { setDraftFileAccount } from "@/lib/chat/ui-memory";
import { client } from "@/lib/client";
import { clearRememberedShots } from "@/lib/computers/screenshot-cache";
import { setControlAccount } from "@/lib/computers/use-control";
import { resetEnvironmentClientState } from "@/lib/deployment/reset-environment-state";
import { resetScheduleFiredState } from "@/lib/schedule-fired";

async function signOut() {
  await client("/api/auth/sign-out", {
    method: "POST",
    fallback: "无法登出",
  });
}

export function signOutMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: signOut,
    onSuccess: async () => {
      // CB-107：退出后关掉这个账号的 control 轮询频道和锁。
      setControlAccount(null);
      setDraftFileAccount(null);
      clearRememberedShots();
      resetScheduleFiredState();
      // 解析缓存里是消息原文，换账号前清掉。
      mdCache.clear();
      clearComposerInputs();
      // 先取消在途查询，再清空完整 React Query 缓存与环境内存态，避免上一账号数据残留在 SPA 导航后。
      await queryClient.cancelQueries();
      resetEnvironmentClientState(queryClient);
    },
  });
}
