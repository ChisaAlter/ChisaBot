import { IconChevronDown, IconClock } from "@tabler/icons-react";
import { motion } from "motion/react";
import { useMemo, useRef } from "react";
import { readWakeUpTurn } from "@/lib/channels/follow-up-turn";
import { readResponsibilityTurn } from "@/lib/channels/responsibility-turn";
import { t, useT } from "@/lib/i18n";
import {
  EASE_OUT,
  ENTRANCE_SECONDS,
  useSharedReducedMotion,
} from "@/lib/motion";

/**
 * A turn arriving in the transcript.
 *
 * WHY IT ANIMATES AT ALL: a message currently pops into existence at full opacity, and the eye has
 * nothing to follow from the composer to the transcript. This bridges that, and nothing more — it
 * is not decoration on something the reader is trying to read.
 *
 * IT RUNS ONCE, ON MOUNT. `initial`/`animate` fire when the element mounts, and the memoised parents
 * mean a streaming answer re-renders without remounting — so the fade plays when the message first
 * appears and never again while its text is still arriving. Animating per chunk would strobe.
 *
 * TRANSFORM AND OPACITY ONLY, so the scroller can still measure. `MessageScroller` sizes items and
 * places its anchor and spacer from layout; a transform is composited and changes no layout box, so
 * a message can fade in without moving the thing the scroller just measured.
 *
 * The full transform string rather than motion's `y` shorthand: the shorthand is not hardware
 * accelerated and drops frames exactly when the main thread is busy, which here is while a reply is
 * streaming.
 *
 * STAGGERED ONLY ON THE FIRST PAINT OF A CHANNEL. A turn sent mid-conversation arrives alone and
 * must not wait behind anything, so `delay` is zero for it. Opening a channel is the one moment the
 * whole history mounts at once, and cascading the last few reads as the conversation settling
 * rather than as a page appearing all at once. `createFirstPaintDelays` decides which is which.
 */
export const ARRIVING_ANIMATE = { opacity: 1, y: 0 } as const;
export const ARRIVING_INITIAL_PLAIN = { opacity: 0, y: 0 } as const;
export const ARRIVING_INITIAL_SLIDE = { opacity: 0, y: 8 } as const;
export const ARRIVING_ZERO_TRANSITION = {
  delay: 0,
  duration: ENTRANCE_SECONDS,
  ease: EASE_OUT,
} as const;
export function ArrivingMotion({
  children,
  delay,
}: {
  children: React.ReactNode;
  delay: number;
}) {
  const shouldReduceMotion = useSharedReducedMotion();
  const transition = useMemo(
    () =>
      shouldReduceMotion || delay === 0
        ? ARRIVING_ZERO_TRANSITION
        : {
            delay,
            duration: ENTRANCE_SECONDS,
            ease: EASE_OUT,
          },
    [shouldReduceMotion, delay],
  );
  return (
    <motion.div
      animate={ARRIVING_ANIMATE}
      data-slot="message-arriving"
      className="flex w-full flex-col"
      initial={
        shouldReduceMotion ? ARRIVING_INITIAL_PLAIN : ARRIVING_INITIAL_SLIDE
      }
      transition={transition}
    >
      {children}
    </motion.div>
  );
}

export function Arriving({
  animate = false,
  children,
  delay = 0,
}: {
  animate?: boolean | undefined;
  children: React.ReactNode;
  delay?: number;
}) {
  // 锁定首次挂载时的入场动画开关（同 bot-bubbles.tsx SegmentRow）：
  // 历史消息直接渲染普通 div（保留 data-slot="message-arriving" 维持右对齐选择器），
  // 消除数百条历史行的常驻 motion.div 实例、matchMedia 订阅与永久 translateY(0px) 合成层；
  // 实时新到消息走数值 y: 0 入场动画（动画结束后自动还原 transform: none），且不因后续 animate 变化重挂载正文。
  const useMotionRef = useRef(animate);
  if (!useMotionRef.current) {
    return (
      <div className="flex w-full flex-col" data-slot="message-arriving">
        {children}
      </div>
    );
  }
  return <ArrivingMotion delay={delay}>{children}</ArrivingMotion>;
}

/**
 * A turn a schedule asked for, drawn as the event it is.
 *
 * The frame around a firing is addressed to the model — see `shared/routine-firing.ts` — and it
 * reached the transcript wearing `role: "user"`, which drew it as a muted bubble on the right, in
 * the exact style of something the person typed. Somebody reading back through a channel found
 * three sentences of instructions to a model in their own voice, telling their Bot what it may not
 * do. For a product whose whole claim is that a Bot is a coworker you can hold to account, a record
 * that misattributes who said what is the one thing it cannot afford.
 *
 * So: start-aligned and muted, because this is not the person speaking; the clock, because that is
 * what a routine already is everywhere else in the app; and the instruction ALONE, because that is
 * the part a person wrote and the only part addressed to them.
 *
 * Two of the instructions a firing can carry are themselves model-facing envelopes — a
 * responsibility's turn (`shared/responsibility-turn.ts`) and a follow-up's wake message
 * (`shared/follow-up-turn.ts`). Those get their own folded rows: the part a person reads on the
 * line, the scaffolding behind "详情".
 */
export function RoutineFiring({ instruction }: { instruction: string }) {
  useT();
  const responsibility = readResponsibilityTurn(instruction);
  if (responsibility) {
    return <ResponsibilityFiring raw={instruction} turn={responsibility} />;
  }
  const followUp = readWakeUpTurn(instruction);
  if (followUp) {
    return <FollowUpFiring raw={instruction} turn={followUp} />;
  }
  return (
    <div className="flex min-w-0 items-baseline gap-2 text-muted-foreground text-sm">
      <IconClock aria-hidden className="size-4 shrink-0 translate-y-0.5" />
      <span className="min-w-0">
        <span className="font-medium">{t("arriving.scheduleRan")}</span>{" "}
        <span className="whitespace-pre-wrap">{instruction}</span>
      </span>
    </div>
  );
}

/** `manual/requested` reads as "manual"; anything else keeps its event type beside the source. */
export function describeTrigger(trigger: string): string {
  const [source, type] = trigger.split("/", 2);
  if (!type || type === "requested") return source ?? trigger;
  return `${source} · ${type}`;
}

/**
 * A responsibility's turn, drawn as the event it is.
 *
 * The message a responsibility sends its Bot carries the success criteria, the progress so far, the
 * trigger, the event payload in its untrusted envelope and a reminder naming the report tool — all
 * of it addressed to the model. Drawn inline, a person scrolling their conversation read a page of
 * scaffolding every time the responsibility ran. So the line says what happened and what the person
 * asked for, and the whole message sits behind "Details" for anyone checking what the Bot was told.
 */
export function ResponsibilityFiring({
  raw,
  turn,
}: {
  raw: string;
  turn: { instruction: string; trigger: string };
}) {
  useT();
  return (
    <div className="flex min-w-0 items-baseline gap-2 text-muted-foreground text-sm">
      <IconClock aria-hidden className="size-4 shrink-0 translate-y-0.5" />
      <div className="min-w-0">
        <p>
          <span className="font-medium">{t("arriving.longTaskRan")}</span>{" "}
          {t("arriving.trigger")} {describeTrigger(turn.trigger)}
        </p>
        <p className="whitespace-pre-wrap">{turn.instruction}</p>
        <details className="group mt-1">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-xs outline-none [&::-webkit-details-marker]:hidden">
            {t("arriving.details")}
            <IconChevronDown
              aria-hidden
              className="size-3 transition-transform group-open:rotate-180 motion-reduce:transition-none"
            />
          </summary>
          <p className="mt-1 whitespace-pre-wrap break-words text-xs">{raw}</p>
        </details>
      </div>
    </div>
  );
}

/**
 * A follow-up the Bot scheduled for itself, fired — same folded shape as a responsibility's turn.
 *
 * The wake message is written to the model ("You scheduled this follow-up for yourself on
 * 2026-11-04T06:42Z. Your reason: … Pick it up now…"), so drawn inline a person read a page of
 * English scaffolding every time a reminder went off. The line keeps the two parts a person can
 * use — why the Bot wanted to come back and what it meant to do — and the whole message sits
 * behind "详情".
 */
export function FollowUpFiring({
  raw,
  turn,
}: {
  raw: string;
  turn: { scheduledAt: string; reason: string; instruction: string };
}) {
  useT();
  return (
    <div className="flex min-w-0 items-baseline gap-2 text-muted-foreground text-sm">
      <IconClock aria-hidden className="size-4 shrink-0 translate-y-0.5" />
      <div className="min-w-0">
        <p>
          <span className="font-medium">{t("arriving.scheduleRanPeriod")}</span>{" "}
          {turn.reason}
        </p>
        {turn.instruction ? (
          <p className="whitespace-pre-wrap">{turn.instruction}</p>
        ) : null}
        <details className="group mt-1">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-xs outline-none [&::-webkit-details-marker]:hidden">
            {t("arriving.details")}
            <IconChevronDown
              aria-hidden
              className="size-3 transition-transform group-open:rotate-180 motion-reduce:transition-none"
            />
          </summary>
          <p className="mt-1 whitespace-pre-wrap break-words text-xs">{raw}</p>
        </details>
      </div>
    </div>
  );
}
