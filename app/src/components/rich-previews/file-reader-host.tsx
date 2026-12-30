import { useState, useSyncExternalStore } from "react";
import { lazyPart } from "@/components/ui/lazy-part";
import {
  type FilePreviewStore,
  filePreviewStore,
} from "@/lib/file-preview-store";

const LazyTextReaderDialog = lazyPart(() =>
  import("./text-reader-dialog").then((m) => m.TextReaderDialog),
);

/**
 * 全站唯一独立文本阅读器宿主：订阅全局预览 store 的阅读会话，仅在打开时按需加载阅读器代码。
 */
export function FileReaderDialogHost({
  store = filePreviewStore,
}: {
  store?: FilePreviewStore;
}) {
  const activeItem = useSyncExternalStore(
    store.subscribe,
    store.getReader,
    store.getReader,
  );
  const [retainedItem, setRetainedItem] = useState(activeItem);
  if (activeItem !== null && retainedItem !== activeItem) {
    setRetainedItem(activeItem);
  }
  const displayItem = activeItem ?? retainedItem;
  if (!displayItem) return null;

  return (
    <LazyTextReaderDialog
      item={displayItem}
      onClose={store.closeReader}
      open={activeItem !== null}
    />
  );
}
