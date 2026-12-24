export type AuditFilters = {
  eventType: string;
  initiatorKind: string;
  actorUserId: string;
  targetType: string;
  targetId: string;
  from: string;
  to: string;
};

export const EMPTY_AUDIT_FILTERS: AuditFilters = {
  eventType: "",
  initiatorKind: "",
  actorUserId: "",
  targetType: "",
  targetId: "",
  from: "",
  to: "",
};

function toIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** 把筛选条件拼成 `/api/admin/audit-events` 的查询串（含前导 `?`，空条件返回空串）。 */
export function auditFiltersToSearch(filters: AuditFilters): string {
  const params = new URLSearchParams();
  const set = (key: string, value: string) => {
    const trimmed = value.trim();
    if (trimmed) params.set(key, trimmed);
  };
  set("eventType", filters.eventType);
  set("initiatorKind", filters.initiatorKind);
  set("actorUserId", filters.actorUserId);
  set("targetType", filters.targetType);
  set("targetId", filters.targetId);
  const from = toIso(filters.from);
  if (from) params.set("from", from);
  const to = toIso(filters.to);
  if (to) params.set("to", to);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** 预设筛选（如「已阻止」）只设置事件类型/发起者类型，保留其他已填条件。 */
export function applyAuditPreset(
  filters: AuditFilters,
  presetSearch: string,
): AuditFilters {
  const params = new URLSearchParams(
    presetSearch.startsWith("?") ? presetSearch.slice(1) : presetSearch,
  );
  return {
    ...filters,
    eventType: params.get("eventType") ?? "",
    initiatorKind: params.get("initiatorKind") ?? "",
  };
}

export function presetMatches(
  filters: AuditFilters,
  presetSearch: string,
): boolean {
  const params = new URLSearchParams(
    presetSearch.startsWith("?") ? presetSearch.slice(1) : presetSearch,
  );
  return (
    filters.eventType.trim() === (params.get("eventType") ?? "") &&
    filters.initiatorKind.trim() === (params.get("initiatorKind") ?? "")
  );
}

/** `datetime-local` 输入框需要 `YYYY-MM-DDTHH:mm`；把已保存的 ISO 值转回本地时间。 */
export function toDateTimeLocalValue(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
