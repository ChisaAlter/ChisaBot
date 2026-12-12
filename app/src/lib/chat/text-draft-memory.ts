import { DRAFT_TTL_MS } from "./draft-constants";
import type { ComposerQuotePayload } from "./quote-event";

export type TextDraft = {
  draft?: unknown[];
  quote?: ComposerQuotePayload;
  restoredSend?: {
    fullText: string;
    bodyText: string;
    quote: ComposerQuotePayload | null;
  };
  draftAt?: number;
  sent?: string;
  sentAt?: number;
};

type StoredDraft = TextDraft & { revision: number };
type Edit = { base: number; value: StoredDraft; editedText: boolean };

/** A clear is also a revision. Otherwise a hidden tab's delayed save can resurrect a sent draft. */
export class DraftMemory {
  private readonly prefix: string;
  private readonly saved = new Map<string, StoredDraft>();
  private readonly pending = new Map<string, Edit>();
  private readonly superseded = new Set<string>();

  constructor(
    private readonly storage: Storage | null,
    account: string | null,
    private readonly limit: number,
  ) {
    this.prefix = `chisabot-text-draft:v2:${JSON.stringify(account)}:`;
    if (!storage) return;
    try {
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (!key?.startsWith(this.prefix)) continue;
        const id = key.slice(this.prefix.length);
        const row = this.read(id);
        if (row && Date.now() - row.revision <= DRAFT_TTL_MS) this.saved.set(id, row);
        else storage.removeItem(key);
      }
      this.prune();
    } catch {
      // Browser storage may be disabled. Edits still work in this tab.
    }
  }

  private read(id: string): StoredDraft | undefined {
    const raw = this.storage?.getItem(this.prefix + id);
    if (!raw) return;
    try {
      const row = JSON.parse(raw);
      if (Number.isFinite(row?.revision)) return row;
    } catch {
      // A malformed entry does not invalidate any other conversation.
    }
  }

  private prune() {
    if (this.saved.size <= this.limit) return;
    const rows = [...this.saved].sort((a, b) => b[1].revision - a[1].revision);
    for (const [id, row] of rows.slice(this.limit)) {
      if (this.read(id)?.revision === row.revision) this.storage?.removeItem(this.prefix + id);
      this.saved.delete(id);
    }
  }

  migrate(id: string, draft: TextDraft, at: number) {
    if (!draft.draft && !draft.quote && !draft.restoredSend && !draft.sent) return;
    const revision = Math.max(draft.draftAt ?? 0, draft.sentAt ?? 0) || at;
    if (Date.now() - revision > DRAFT_TTL_MS || this.read(id)) return;
    const row = { ...draft, draftAt: draft.draftAt ?? at, revision };
    this.storage?.setItem(this.prefix + id, JSON.stringify(row));
    this.saved.set(id, row);
  }

  refresh(id: string) {
    if (this.pending.has(id) || !this.storage) return;
    try {
      const latest = this.read(id);
      this.superseded.delete(id);
      if (latest) this.saved.set(id, latest);
      else this.saved.delete(id);
    } catch {
      // Keep the current in-memory draft.
    }
  }

  get(id: string): StoredDraft | undefined {
    const row = this.pending.get(id)?.value ?? this.saved.get(id);
    if (row && Date.now() - (row.draftAt ?? row.revision) <= DRAFT_TTL_MS) return row;
  }

  transferable(id: string) {
    const current = this.get(id);
    if (!current?.draft || this.superseded.has(id)) return;
    if (this.storage && !this.pending.has(id)) {
      try {
        if (this.read(id)?.revision !== current.revision) return;
      } catch {
        // With storage disabled, this editor is the only source of the draft.
      }
    }
    return current.draft;
  }

  patch(id: string, patch: TextDraft) {
    const prev = this.get(id);
    if (Object.entries(patch).every(([key, value]) => prev?.[key as keyof TextDraft] === value)) return;
    const base = this.saved.get(id)?.revision ?? 0;
    const editedText = "draft" in patch ? Boolean(patch.draft?.length) : this.pending.get(id)?.editedText ?? false;
    if (this.superseded.has(id) && !editedText) return;
    // Timestamp the edit, not the later debounced write or pagehide.
    const revision = Math.max(Date.now(), (prev?.revision ?? 0) + 1);
    const value = { ...prev, ...patch, revision };
    if ("draft" in patch || "quote" in patch || "restoredSend" in patch) {
      value.draftAt = revision;
    }
    this.pending.set(id, { base, value, editedText });
  }

  flush() {
    if (!this.storage) return;
    for (const [id, { base, value, editedText }] of this.pending) {
      try {
        const disk = this.read(id);
        const newer = (disk?.revision ?? 0) !== base;
        // Only a fresh edit can supersede another editor. A stale receipt or empty composer
        // cannot delete that editor's text, even when its callback ran more recently.
        if (newer && (!editedText || value.restoredSend || (disk?.revision ?? 0) >= value.revision)) {
          this.pending.delete(id);
          // Reflect the winner in reads without handing this stale editor permission
          // to clear the winner on the next empty change or late receipt.
          this.superseded.add(id);
          if (disk) this.saved.set(id, disk);
          else this.saved.delete(id);
          continue;
        }
        this.storage.setItem(this.prefix + id, JSON.stringify(value));
        this.superseded.delete(id);
        this.saved.set(id, value);
        this.pending.delete(id);
      } catch {
        // Quota failure: retain the pending copy so subsequent edits and reads still work.
      }
    }
    this.prune();
  }
}
