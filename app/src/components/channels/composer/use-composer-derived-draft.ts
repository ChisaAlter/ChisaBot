import type { Segment } from "prompt-area/helpers";
import type * as React from "react";
import { useMemo, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { mayBeTruncatedForModel } from "@/lib/channels/attachments";
import type { Attachment } from "@/lib/chat/attachment-state";
import { objectConnectionKey } from "@/lib/connection-key";
import type { ImageSizeTransition } from "@/lib/image-normalize";
import { chatFileRowId } from "./attachments";
import { overCap, stagedModality } from "./composer-helpers";
import { type CommandOption, toDraft } from "./draft";
import { type AgentOption, buildTriggers } from "./triggers";

type UseComposerDerivedDraftParams = {
  agents: readonly AgentOption[];
  commands: readonly CommandOption[];
  isSubmitting: boolean;
  localPreviewUrls: React.RefObject<Map<string, { file: File; url: string }>>;
  normalizedImageSizes: React.RefObject<Map<string, ImageSizeTransition>>;
  onAgentChange: ((agentId: string | undefined) => void) | undefined;
  pastedTexts: React.RefObject<Map<string, string>>;
  pending: boolean;
  staged: Attachment[];
  uploadIdentity: {
    assign(file: File): string;
    keyOfFile(file: File): string;
    forget(file: File): void;
    bind(
      attachments: readonly { id: string; filename?: string; size?: number }[],
    ): void;
    keyOf(attachment: { id: string; filename?: string; size?: number }): string;
    restore(file: File, id: string, attachmentId: string): void;
  };
  value: Segment[];
};

export function useComposerDerivedDraft(params: UseComposerDerivedDraftParams) {
  const {
    agents,
    commands,
    isSubmitting,
    localPreviewUrls,
    normalizedImageSizes,
    onAgentChange,
    pastedTexts,
    pending,
    staged,
    uploadIdentity,
    value,
  } = params;

  /**
   * PromptArea already draws an attachment strip, so these map onto its props rather than adding a
   * second one. An upload in flight has no preview to show — its placeholder source is an empty
   * string until `onUpload` answers — which is what `loading` covers.
   *
   * SPLIT ON WHAT THE FILE IS, NOT ON WHAT THE BROWSER CALLED IT — the same correction the send
   * path (`toAttachmentPart` in `channel-chat.tsx`) and the parked tiles (`parkedTiles` in
   * `chat-transcript.tsx`) already made, through the same shared `attachmentModality`.
   *
   * `attachment.type` is the SDK's modality, and the SDK derives it from `file.type`: the
   * browser's guess from a file extension, made before anything read a byte. A screenshot dragged
   * out of an app that names it `application/octet-stream` was drawn here as a grey file card and
   * then turned into a thumbnail the instant it was parked or sent — the same file, three
   * surfaces, two answers, and the tile visibly changing shape at the moment of sending. The other
   * direction is worse: a text file the browser calls `image/png` was handed to an `<img>` that
   * can never render it, which is a broken-image icon where a filename should be.
   *
   * ONLY A `url` SOURCE'S `mimeType` IS EVIDENCE, which is why the narrowing below is not
   * defensive noise. A `data` source's `mimeType` is `file.type` — the very claim being refused,
   * wearing the name of an answer — and only a `url` source has been past the server, which sniffs
   * the bytes. `attachmentModality` falls back to the declared type when there is nothing
   * corroborated, so an attachment still uploading is drawn exactly as it used to be and settles
   * onto the truth when the server answers. That settle is the one visible cost: a mislabelled
   * screenshot spends its upload as a file card. The alternative is holding every tile back until
   * the answer, which would make every ordinary attachment feel slower to spare a rare one a
   * flicker.
   */
  const images = useMemo(
    () =>
      staged
        .filter((attachment) => stagedModality(attachment) === "image")
        .map((attachment) => {
          const progressKey = uploadIdentity.keyOf(attachment);
          const sizeTransition = normalizedImageSizes.current.get(progressKey);
          return {
            id: attachment.id,
            url: attachment.source.value,
            previewUrl: localPreviewUrls.current.get(progressKey)?.url,
            alt: attachment.filename,
            size: attachment.size,
            ...(sizeTransition
              ? {
                  originalSize: sizeTransition.originalBytes,
                  compressedSize: sizeTransition.compressedBytes,
                }
              : {}),
            loading: attachment.status === "uploading",
            progressKey,
          };
        }),
    [staged, uploadIdentity, localPreviewUrls, normalizedImageSizes],
  );

  /**
   * NO `type` HERE, BECAUSE NOTHING HAS EVER READ ONE. This carried
   * `type: attachment.source.mimeType`, `StagedFile` (`attachment-strip.tsx`) declares no such
   * field, and `AttachmentStrip` draws the same `IconFile` for every file whatever its type. It
   * survived because the array is a variable rather than a fresh object literal at the JSX site, so
   * TypeScript's excess-property check — the thing that would have caught it — never ran.
   *
   * Deleted rather than adopted. Adding `type` to `StagedFile` and drawing a per-format label off
   * it is a real improvement and a deliberately separate one: it is a design change to the tile,
   * not the removal of a line that pretends to feed something.
   *
   * The complement of `images` above, and it has to be read as one: whatever is not an image is a
   * card, so both halves must ask the same question of the same field or an attachment lands in
   * both strips or in neither.
   */
  const files = useMemo(
    () =>
      staged
        .filter((attachment) => stagedModality(attachment) !== "image")
        .map((attachment) => ({
          id: attachment.id,
          name: attachment.filename ?? "附件",
          size: attachment.size,
          mimeType: attachment.source.mimeType ?? attachment.type,
          loading: attachment.status === "uploading",
          preview: pastedTexts.current.get(uploadIdentity.keyOf(attachment)),
          url: attachment.source.type === "url" ? attachment.source.value : undefined,
          progressKey: uploadIdentity.keyOf(attachment),
          /*
           * Warned, never refused. The server accepts the whole file and the
           * model reads its first MAX_EXTRACTED_CHARACTERS; mayBeTruncatedForModel
           * is exact in the safe direction (N bytes decode to at most N chars),
           * so a file at or under the ceiling cannot be cut. Only text reaches
           * the extraction path: images are excluded by the filter above, and an
           * unnamed pick whose type is still unknown gets no warning until the
           * server has sniffed it (then the strip re-renders off the url source).
           *
           * THE FILTER IS THE ONLY IMAGE TEST, DELIBERATELY. `attachment.type` is
           * the browser's claim, fixed at pick time and never revised; the filter
           * runs `stagedModality`, which prefers what the server sniffed. Testing
           * both would not narrow this to text, it would only subtract: a file the
           * browser called a PNG and the server read as text lands in this strip,
           * goes down the extraction path, and is exactly the one that gets cut.
           */
          mayTruncate:
            attachment.status !== "uploading" &&
            chatFileRowId(attachment) === undefined &&
            attachment.size !== undefined &&
            mayBeTruncatedForModel(attachment.size),
        })),
    [staged, uploadIdentity, pastedTexts],
  );

  const isBusy = pending || isSubmitting;
  /*
   * STABLE EDITOR INPUTS (audit 01-chat-streaming #1).
   *
   * `prompt-area` re-runs its value-sync effect whenever `value`, `onChange` or anything its DOM
   * renderer closes over (`triggers`) changes identity, and that effect rewrites the editor's DOM
   * whenever the `value` it CLOSED OVER differs from the last thing the editor emitted. During a
   * stream every chunk re-rendered this component with a fresh `agents` array (the chat page builds
   * it inline), hence fresh `triggers` and a fresh `onChange`, so every chunk's commit left that
   * effect pending with the value of that moment. A keystroke arriving before the effect ran (a
   * busy main thread makes that the common case) made React flush it first: the stale value was
   * written back over the key just typed, the caret was clamped, and the next keys landed in the
   * wrong place — `abcdefghij` came out as `bcdefghija`, and backspaced characters reappeared and
   * went out with the next message.
   *
   * So the editor gets inputs whose identity never changes: the triggers are built once and read
   * the latest roster at search time, and `handleChange` (below) reads the latest commands from a
   * ref. Then the effect runs only when `value` itself changes, which is always in step with what
   * the editor emitted.
   */
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const triggers = useMemo(
    () =>
      buildTriggers({
        agents: () => agentsRef.current,
        commands: () => commandsRef.current,
      }),
    [],
  );
  const draft = useMemo(() => toDraft(value, staged), [staged, value]);
  useExternalConnection(
    onAgentChange
      ? `${draft.agentId ?? ""}\0${objectConnectionKey(onAgentChange)}`
      : false,
    () => {
      onAgentChange?.(draft.agentId ?? undefined);
    },
  );

  /**
   * MORE FILES ON THIS STRIP THAN ONE MESSAGE MAY CARRY — a state the screening is supposed to make
   * unreachable, and does not.
   *
   * HOW THE STRIP GETS HERE. `sending` hides an outgoing message's attachments from `staged`, and
   * `stagedCount` resyncs off `staged`, so while a send is out the client-side count reads zero and
   * a second full batch is accepted behind the first. That is deliberate and right for a send that
   * lands: those files belong to the message that went, not to the one being built now. It is only
   * wrong when the send FAILS, because the `finally` then hands the first batch back — onto a strip
   * that has since filled up — and one draft is holding two messages' worth of files.
   *
   * WHY THE CAP AND NOT `canSendDraft`. That function asks about upload status and emptiness, which
   * are facts about each attachment; this is a fact about the draft as a whole, and it belongs
   * beside the other thing the composer knows and the draft model does not — see `stageFiles`,
   * which screens against the same number.
   *
   * NOTHING IS DROPPED TO RESOLVE IT, and that is the whole reason this is a gate rather than a
   * slice. Trimming the strip back to the cap would delete files somebody picked, on a path they
   * did not ask for, with the rows behind them released behind their back — which is verbatim the
   * failure every other release in this file exists to avoid. So every chip stays, every one is
   * removable by hand, and Send says no with a sentence naming the limit until it is.
   */
  const tooManyStaged = overCap(draft);

  return {
    commandsRef,
    draft,
    files,
    images,
    isBusy,
    tooManyStaged,
    triggers,
  };
}
