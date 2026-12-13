/** 私聊和群聊共用的滚动接口，具体实现由 TranscriptFindControls 选择。 */
export type TranscriptScrollOptions = {
  align?: "start" | "center" | "end" | "nearest";
  behavior?: ScrollBehavior;
};

export interface TranscriptDataLayer<Row extends { id: string }> {
  /** 完整消息数组，旧 → 新。渲染层自己决定挂哪些（尾窗 / 虚拟窗口）。 */
  readonly items: readonly Row[];
  /** 渲染层滚到顶附近时调：让更早的行可用。tail-first 下是扩窗；位置由 overflow-anchor 保。 */
  prependHistory(): void;
  /** 钉到最底（打开对话、流式跟随、点「到底部」）。返回是否真的滚了。 */
  scrollToBottom(options?: TranscriptScrollOptions): boolean;
  /** 跳到某条（应用内搜索、`?message=`）。还没挂上的返回 false，调用方按现有方式重试。 */
  scrollToMessage(id: string, options?: TranscriptScrollOptions): boolean;
}
