import { lazyPart } from "@/components/ui/lazy-part";
import type { ExportShareDialogProps } from "./export-share-dialog";

const LazyInner = lazyPart(() =>
  import("./export-share-dialog").then((m) => m.ExportShareDialog),
);

/** 仅在用户点击「导出与分享…」后按需加载弹窗 chunk，不进入单聊首屏闭包。 */
export function LazyExportShareDialog(props: ExportShareDialogProps) {
  if (!props.open) return null;
  return <LazyInner {...props} />;
}
