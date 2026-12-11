import type { QueryClient } from "@tanstack/react-query";

const resetHooks = new Set<() => void>();

/**
 * 注册各模块在切换运行环境（本地 ↔ 云端）时需要清空的内存缓存或活跃连接。
 * 采用被动注册避免设置页静态引入聊天大依赖包（@ag-ui/client 等）。
 */
export function registerEnvironmentResetHook(hook: () => void): () => void {
  resetHooks.add(hook);
  return () => {
    resetHooks.delete(hook);
  };
}

/**
 * 切换运行环境时彻底清理前端内存缓存、活跃会话连接与 React Query 缓存，
 * 防止旧环境的对话、Bot、核心引擎、模型或 capabilities 配置残留到新环境。
 */
export function resetEnvironmentClientState(queryClient: QueryClient): void {
  for (const hook of resetHooks) {
    try {
      hook();
    } catch {
      // 单个模块清理失败不阻断其余状态回收。
    }
  }
  queryClient.clear();
}
