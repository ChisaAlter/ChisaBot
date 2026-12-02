import type { Spec } from "@json-render/core";

type SpecElement = {
  type?: string;
  props?: Record<string, unknown>;
  children?: unknown[];
  repeat?: { statePath?: unknown } | null;
};

const CONTAINER_TYPES = new Set([
  "Stack",
  "Grid",
  "Card",
  "Carousel",
  "Accordion",
  "Tabs",
]);

/** 各自独立分页/滑动的容器：不同页之间不跨页去重，只去重单页内部及祖先已出现的块。 */
const SCOPED_BRANCH_CONTAINERS = new Set(["Tabs", "Carousel"]);

/** 数据承载型区块：相同规范化签名在同一视图分支内只保留首次出现的一份。 */
const DATA_BLOCK_TYPES = new Set([
  "Table",
  "List",
  "KeyValue",
  "Metric",
  "Hero",
  "Chart",
  "Timeline",
  "Products",
  "Ring",
  "Gauge",
  "Sparkline",
  "HeatStrip",
]);

function normaliseScalar(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  return JSON.stringify(canonicalizeValue(value));
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) out[key] = canonicalizeValue(v);
  }
  return out;
}

function tableSignature(props: Record<string, unknown>): string {
  const columns = Array.isArray(props.columns)
    ? (props.columns as { key?: unknown; label?: unknown }[])
    : [];
  const headers = columns.map((col) =>
    normaliseScalar(col?.label ?? col?.key).toLowerCase(),
  );
  const rawRows = props.rows;
  const rowsData = Array.isArray(rawRows)
    ? rawRows.map((row) =>
        columns.map((col) =>
          typeof col?.key === "string"
            ? normaliseScalar((row as Record<string, unknown>)?.[col.key])
            : "",
        ),
      )
    : canonicalizeValue(rawRows);
  return JSON.stringify({ headers, rows: rowsData });
}

function blockSignature(element: SpecElement): string | null {
  const type = element.type;
  if (!type || !DATA_BLOCK_TYPES.has(type)) return null;
  const props = element.props ?? {};
  const repeat = element.repeat?.statePath
    ? canonicalizeValue(element.repeat)
    : null;

  let payload: unknown;
  switch (type) {
    case "Table":
      payload = tableSignature(props);
      break;
    case "List":
      payload = Array.isArray(props.items)
        ? (props.items as Record<string, unknown>[]).map((item) => ({
            title: normaliseScalar(item?.title),
            description: normaliseScalar(item?.description),
            meta: normaliseScalar(item?.meta),
            href: normaliseScalar(item?.href),
            time: normaliseScalar(item?.time),
          }))
        : canonicalizeValue(props.items);
      break;
    case "KeyValue":
      payload = Array.isArray(props.items)
        ? (props.items as Record<string, unknown>[]).map((item) => ({
            label: normaliseScalar(item?.label),
            value: normaliseScalar(item?.value),
          }))
        : canonicalizeValue(props.items);
      break;
    case "Metric":
      payload = {
        label: normaliseScalar(props.label),
        value: normaliseScalar(props.value),
        delta: normaliseScalar(props.delta),
      };
      break;
    case "Hero":
      payload = {
        title: normaliseScalar(props.title),
        value: normaliseScalar(props.value),
        subtitle: normaliseScalar(props.subtitle),
      };
      break;
    default:
      payload = canonicalizeValue(props);
      break;
  }
  return JSON.stringify({ type, repeat, payload });
}

function labelOf(key: string, element: SpecElement | undefined): string {
  const props = element?.props ?? {};
  const raw = props.caption ?? props.label ?? props.title ?? props.text;
  if (typeof raw === "string" && raw.trim()) {
    return `${element?.type ?? "区块"}「${raw.trim().slice(0, 16)}」`;
  }
  return `${element?.type ?? "区块"}（${key}）`;
}

export type DedupeRenderUiResult<T extends Spec | null> = {
  spec: T;
  changed: boolean;
  labels: string[];
};

/**
 * 面板与富组件规范去重（单源共享）：
 * 1. 同一视图分支内重复引用的元素 key（children 重复 / 菱形共享节点）只保留首次挂载；
 * 2. 相同数据语义的 Table / List / KeyValue / Metric / Chart 等区块只保留首次出现的一份；
 * 3. 被去重清空的孤立 Heading 与空包装容器同步剪除，避免只剩空标题。
 */
export function dedupeRenderUiSpec<T extends Spec | null>(
  spec: T,
): DedupeRenderUiResult<T> {
  if (!spec?.root || !spec.elements?.[spec.root]) {
    return { spec, changed: false, labels: [] };
  }
  const elements = spec.elements as Record<string, SpecElement>;
  const nextChildrenMap = new Map<string, string[]>();
  const droppedKeys = new Set<string>();
  const labels: string[] = [];
  let changed = false;

  const walk = (
    key: string,
    seenKeys: Set<string>,
    seenSignatures: Set<string>,
    heading?: string,
  ): boolean => {
    const element = elements[key];
    if (!element) return false;
    if (seenKeys.has(key)) {
      changed = true;
      labels.push(heading ?? labelOf(key, element));
      return false;
    }
    const signature = blockSignature(element);
    if (signature && seenSignatures.has(signature)) {
      changed = true;
      droppedKeys.add(key);
      labels.push(heading ?? labelOf(key, element));
      return false;
    }
    seenKeys.add(key);
    if (signature) seenSignatures.add(signature);

    const origChildren = Array.isArray(element.children)
      ? element.children.filter((c): c is string => typeof c === "string")
      : [];
    if (origChildren.length === 0) return true;

    const scoped = SCOPED_BRANCH_CONTAINERS.has(element.type ?? "");
    const keptChildren: string[] = [];
    const droppedAt = new Set<number>();
    let currentHeading: string | undefined;

    for (let i = 0; i < origChildren.length; i++) {
      const childKey = origChildren[i];
      if (!childKey) continue;
      const childEl = elements[childKey];
      if (childEl?.type === "Heading") {
        currentHeading =
          typeof childEl.props?.text === "string"
            ? childEl.props.text.trim()
            : undefined;
      }
      const childSeenKeys = scoped ? new Set(seenKeys) : seenKeys;
      const childSeenSigs = scoped ? new Set(seenSignatures) : seenSignatures;
      const keep = walk(childKey, childSeenKeys, childSeenSigs, currentHeading);
      if (keep) {
        keptChildren.push(childKey);
      } else {
        droppedAt.add(i);
      }
    }

    // 若某个小节的实质内容全部因重复被删，紧挨在它前面的孤立 Heading 一并剪掉。
    let finalChildren = keptChildren;
    if (droppedAt.size > 0) {
      const orphanHeadings = new Set<string>();
      for (const idx of droppedAt) {
        for (let back = idx - 1; back >= 0; back--) {
          const prevKey = origChildren[back];
          if (!prevKey) continue;
          const prevEl = elements[prevKey];
          if (prevEl?.type === "Heading") {
            const tail = origChildren.slice(back + 1);
            const nextH = tail.findIndex(
              (k) => elements[k]?.type === "Heading",
            );
            const section = nextH === -1 ? tail : tail.slice(0, nextH);
            const hasRemaining = section.some((k) => keptChildren.includes(k));
            if (section.length > 0 && !hasRemaining) {
              orphanHeadings.add(prevKey);
            }
            break;
          }
          if (keptChildren.includes(prevKey)) break;
        }
      }
      if (orphanHeadings.size > 0) {
        finalChildren = keptChildren.filter((k) => !orphanHeadings.has(k));
        for (const h of orphanHeadings) droppedKeys.add(h);
      }
    }

    if (
      CONTAINER_TYPES.has(element.type ?? "") &&
      origChildren.length > 0 &&
      finalChildren.length === 0 &&
      key !== spec.root
    ) {
      droppedKeys.add(key);
      changed = true;
      return false;
    }

    if (
      finalChildren.length !== origChildren.length ||
      finalChildren.some((k, idx) => k !== origChildren[idx])
    ) {
      nextChildrenMap.set(key, finalChildren);
      changed = true;
    }
    return true;
  };

  walk(spec.root, new Set<string>(), new Set<string>());

  if (!changed) return { spec, changed: false, labels: [] };

  const nextElements: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(elements)) {
    if (droppedKeys.has(key)) continue;
    const updatedChildren = nextChildrenMap.get(key);
    nextElements[key] = updatedChildren
      ? { ...raw, children: updatedChildren }
      : raw;
  }

  return {
    spec: { ...spec, elements: nextElements } as T,
    changed: true,
    labels: [...new Set(labels)],
  };
}

export function duplicateSections(spec: Spec | null | undefined): string[] {
  return spec ? dedupeRenderUiSpec(spec).labels : [];
}
