import { createContext, useContext } from "react";

/** 桌面窗口（Windows/Linux）把右栏标题区的操作按钮挂到中央舞台上边缘，让出窗控位置。 */
export const StageActionsSlotContext = createContext<HTMLElement | null>(null);

export function useStageActionsSlot() {
  return useContext(StageActionsSlotContext);
}
