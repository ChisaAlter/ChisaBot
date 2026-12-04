/** Bounded-concurrency async runners used across runtime tool loading and startup DDL waves. */

/** Execute async `worker` over `items` with at most `limit` in-flight promises, preserving order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  if (cap >= items.length) {
    return Promise.all(items.map(worker));
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      const item = items[current];
      if (item === undefined) continue;
      results[current] = await worker(item, current);
    }
  };
  await Promise.all(Array.from({ length: cap }, runWorker));
  return results;
}

/** Run independent thunk tasks with bounded concurrency `<= limit` and return results in task order. */
export function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  return mapWithConcurrency(tasks, limit, (task) => task());
}
