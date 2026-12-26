/**
 * What one forward hop asked, remembered per pod so the desk can tell a forward from a fresh ask.
 *
 * WHY THIS EXISTS. The request-lifecycle refusal in `handoff.ts` answers one question: is the task
 * this relaying run is handing on the same task it exists to answer? The desk cannot know that from
 * the hop itself — the relay payload carries the answered task's text but nothing about which hop
 * it answers — and reading the queue row would turn a best-effort heuristic into a database query
 * on every hop. The runner already holds the answer: it is the thing that delivers the forward hop
 * and then queues the relay. Remembering what it delivered, keyed by the hop's queue key, is the
 * whole implementation.
 *
 * BOUNDED AND BEST-EFFORT, both on purpose. Bounded because hops are minutes of work and the index
 * only has to outlive the relay they produce: a few thousand entries is weeks of a deployment's
 * handoffs, and the oldest are dropped past it. Best-effort because a hop delivered on another pod,
 * or before this process restarted, is simply absent — the refusal degrades to the chain cap, which
 * still bounds the loop this exists to catch. The index is the early, precise version of a rule the
 * cap already enforces bluntly.
 */

export type RelayedTask = { fromBotId: string; toBotId: string; task: string };

/** How many hops one pod remembers. */
const DEFAULT_CAPACITY = 4_096;

export type HandoffIndex = {
  /** Record what a forward hop asked, keyed by its queue key. */
  remember: (key: string, entry: RelayedTask) => void;
  /** What a forward hop asked, when this pod delivered it. */
  relayedTaskOf: (key: string) => RelayedTask | undefined;
};

export function createHandoffIndex(capacity: number = DEFAULT_CAPACITY): HandoffIndex {
  // A Map iterates in insertion order, which is what makes dropping the oldest entry cheap.
  const entries = new Map<string, RelayedTask>();
  return {
    remember(key, entry) {
      // Re-inserting refreshes the position, so a hop re-remembered is not dropped early.
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > capacity) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    relayedTaskOf(key) {
      return entries.get(key);
    },
  };
}
