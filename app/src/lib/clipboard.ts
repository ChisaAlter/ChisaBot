export function canWriteClipboard(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function"
  );
}

export function canReadClipboard(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.readText === "function"
  );
}

export async function writeClipboard(text: string): Promise<void> {
  if (!canWriteClipboard()) {
    throw new Error("浏览器不允许访问剪贴板");
  }
  await navigator.clipboard.writeText(text);
}

export async function readClipboard(): Promise<string> {
  if (!canReadClipboard()) {
    throw new Error("浏览器不允许读取剪贴板");
  }
  return navigator.clipboard.readText();
}
