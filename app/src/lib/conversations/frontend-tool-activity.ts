import { tryClient } from "@/lib/client";

/**
 * 把刚跑完的前端工具结果回存到对话（`POST .../frontend-finished`）：前端工具是浏览器同步执行的，
 * 结果不经过 AG-UI 流，靠这次上报让服务器把结果并进这一轮的记录。失败静默——这一轮照常收尾，
 * 服务器那侧对没等到的结果有自己的处理。
 */
export async function reportFrontendResultsFinished(
  threadId: string,
  results: readonly unknown[],
): Promise<void> {
  await tryClient(
    `/api/conversations/threads/${encodeURIComponent(threadId)}/frontend-finished`,
    { method: "POST", body: { results } },
  ).catch(() => null);
}
