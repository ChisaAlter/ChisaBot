import { useMemo, useSyncExternalStore } from "react";
import { readStoredPreference } from "@/lib/preference-storage";

export type PersonalPanel = {
  id: string;
  kind: "list" | "note" | "files" | "workspace";
  title: string;
  text: string;
  checked: number[];
};

function readPanels(raw: string | null): PersonalPanel[] {
  if (!raw) return [];
  const rows: unknown = JSON.parse(raw);
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (row) =>
        typeof row?.id === "string" &&
        row.id.startsWith("local:") &&
        ["list", "note", "files", "workspace"].includes(row.kind) &&
        typeof row.title === "string" &&
        typeof row.text === "string" &&
        Array.isArray(row.checked) &&
        row.checked.every(Number.isSafeInteger),
    )
  )
    throw new Error("无效的本机面板记录");
  return rows;
}

const changed = "chisabot:personal-panels";
function subscribe(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener(changed, notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(changed, notify);
  };
}

/** 便签和清单属于用户内容，单独保存，避免界面偏好过期时一并被清理。 */
export function usePersonalPanels(account: string | null, botId?: string) {
  const key =
    account && botId
      ? `chisabot-personal-panels:v1:${JSON.stringify([account, botId])}`
      : null;
  const raw = useSyncExternalStore(
    subscribe,
    () => (key ? readStoredPreference(key) : null),
    () => null,
  );
  const items = useMemo(() => {
    try {
      return readPanels(raw);
    } catch {
      return [];
    }
  }, [raw]);
  const update = (change: (current: PersonalPanel[]) => PersonalPanel[]) => {
    if (!key) return false;
    let current: PersonalPanel[] = [];
    try {
      current = readPanels(window.localStorage.getItem(key));
    } catch {
      // Recover from corrupted or incompatible stored data instead of permanently blocking saves.
      current = [];
    }
    try {
      const next = change(current);
      window.localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new Event(changed));
      return true;
    } catch {
      return false;
    }
  };
  return { key, items, update };
}

export type PersonalPanelStore = ReturnType<typeof usePersonalPanels>;
