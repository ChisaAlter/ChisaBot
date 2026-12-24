import { IconX } from "@tabler/icons-react";

import { t, useT } from "@/lib/i18n";
import { Collapse } from "./collapse";

/**
 * One line per refusal, not one message for the batch: dropping two bad files onto the composer at
 * once must produce two reasons, because folding them into a single string ("2 files were
 * rejected") or overwriting one reason with the next reports one refusal for two problems, and the
 * person can no longer tell which file failed for which reason.
 */
/**
 * `id` exists because `name` cannot be the key: two files sharing a name is the ordinary case here
 * (drag one `screenshot.png` from two different folders), not a contrived one, and this component
 * exists so that two refusals produce two lines rather than one collapsing into the other. Minting
 * that identity is the caller's job — whatever builds this list owes it an `id` per entry.
 */
export type RejectedFile = { id: string; name: string; reason: string };

/**
 * Purely presentational: the composer decides which files to refuse and why (see
 * `shared/attachments.ts` for the limits behind those reasons); this only renders the list it is
 * handed. `role="alert"` matches every other error line in this app (standing instructions, channel
 * pin errors): a refusal is something the person needs to notice.
 */
export function RejectedFiles({
  onDismiss,
  rejected,
}: {
  /**
   * Required rather than optional, because a list with no way out is the defect this argument
   * closes. A refusal is the only thing on this composer with no natural end: an attachment leaves
   * when it is sent or removed, typed words leave when they are sent, and a reason for a file that
   * never made it in has neither. Sending clears these too (see `submitDraft`), but somebody who
   * drops an SVG and then walks away should not have to send a message to be rid of the sentence
   * about it.
   */
  onDismiss: () => void;
  rejected: readonly RejectedFile[];
}) {
  useT();
  return (
    /*
     * Collapsed rather than switched on and off, because this sits directly against the composer:
     * its arrival and its dismissal each move the box somebody is typing in, and it is the one
     * thing here that appears without being asked for — the worst kind of thing to have jump.
     *
     * The ALERT unmounts the moment it is dismissed rather than fading, because a `role="alert"`
     * left in the tree is still an alert: invisible to the eye, still there to a screen reader, and
     * still there to a test asking whether the refusal is gone. `Collapse` is built for exactly
     * that — it keeps the height it measured while open, so the empty box still closes over it.
     */
    /*
     * THE GAP IS `pb-2` ON THE MEASURED BOX, AND IT USED TO BE `mb-2` ON THE ALERT, WHICH IS NOT
     * THE SAME THING HERE.
     *
     * `Collapse` animates to `content.offsetHeight`, and `offsetHeight` is the border-box height:
     * padding counts, margins do not. The content wrapper has no border and no padding of its own,
     * so the alert's bottom margin collapsed straight out of the number being measured — the box
     * settled 8px short and the gap between the refusals and the composer directly under them was
     * never drawn. `AttachmentStrip` spends `pb-3` inside its own `Collapse` for exactly this
     * reason, and this is the same bargain.
     *
     * On the wrapper rather than on the alert, unlike the strip's: the alert has a dashed border,
     * so padding spent inside it would land within that border instead of under it — a taller
     * dashed box rather than a gap below one.
     */
    <Collapse className="pb-2" open={rejected.length > 0}>
      {rejected.length > 0 ? (
        <div
          className="flex min-w-0 flex-col gap-2 rounded-xl border border-[color-mix(in_srgb,var(--sem-danger)_45%,transparent)] border-dashed bg-[color-mix(in_srgb,var(--sem-danger-soft)_82%,var(--surface-solid-elevated))] p-2.5 text-[var(--sem-danger)] shadow-xs"
          data-surface="control"
          role="alert"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--sem-danger)] text-sm font-medium">
              {t("rejected.count", { count: rejected.length })}
            </span>
            <button
              aria-label={
                rejected.length === 1
                  ? t("rejected.dismissOne")
                  : t("rejected.dismissMany", { count: rejected.length })
              }
              className="touch-target relative -m-1 shrink-0 rounded-full p-1 text-[var(--sem-danger)] opacity-75 transition-opacity hover:opacity-100 outline-none"
              onClick={onDismiss}
              type="button"
            >
              <IconX className="size-4" />
            </button>
          </div>
          {/* Keep the editor and the dismiss action reachable even after a large rejected drop. */}
          <section
            aria-label={t("rejected.listAria")}
            className="flex max-h-[min(20svh,8rem)] min-w-0 flex-col gap-1 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: This bounded scroll region needs keyboard focus so all refusal reasons can be read without a pointer.
            tabIndex={0}
          >
            {rejected.map((file) => (
              <p className="text-[var(--sem-danger)] text-sm" key={file.id}>
                <span className="font-medium">{file.name}</span>: {file.reason}
              </p>
            ))}
          </section>
        </div>
      ) : null}
    </Collapse>
  );
}
