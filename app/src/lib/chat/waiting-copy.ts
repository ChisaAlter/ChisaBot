import { getLocale, t } from "@/lib/i18n";

/**
 * AI 等待首字 / 纯思考隐藏期（`showThinking=false`）默认趣味提示文案池。
 *
 * 约定：
 * - 简短、温暖、有意思，且绝不包含「思考中」「已思考」字样；
 * - 结尾不加省略号（右侧紧跟三个跳动圆点）。
 */
export const WAITING_COPY_POOL = [
  "翻翻小本本找灵感",
  "正在把想法拧成句子",
  "泡杯热茶顺顺思路",
  "翻找记忆抽屉中",
  "灵感快马加鞭赶来",
  "先把关键词排个队",
  "正在给回复润色",
  "打个腹稿马上就好",
  "脑内电波轻微运转",
  "挑一句最顺耳的回你",
  "整理桌面准备作答",
  "在词海里捞好句子",
  "给灵感充点电",
  "把零碎点子串成线",
  "翻两页笔记就回来",
  "正在酝酿一句好回复",
] as const;

export function waitingCopyPool(
  locale: string = getLocale(),
): readonly string[] {
  if (locale !== "en") return WAITING_COPY_POOL;
  return WAITING_COPY_POOL.map((_, index) =>
    t(`waiting.copy.${index}` as never),
  );
}

/** 长等待时默认轮换文案的间隔（毫秒）。 */
export const WAITING_COPY_ROTATE_MS = 5500;

function hashSeed(seed: string | number): number {
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return Math.abs(Math.trunc(seed));
  }
  const text = String(seed);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * 为当前等待回合挑选起始文案索引；若命中上一轮索引则顺延一位，避免连续重复。
 */
export function pickWaitingCopyIndex(
  seed?: string | number,
  excludeIndex?: number,
): number {
  const count = WAITING_COPY_POOL.length;
  let index =
    seed === undefined || seed === ""
      ? Math.floor(Math.random() * count)
      : hashSeed(seed) % count;
  if (excludeIndex !== undefined && index === excludeIndex) {
    index = (index + 1) % count;
  }
  return index;
}

/**
 * 推进到下一条等待文案索引（跳过当前索引）。
 */
export function nextWaitingCopyIndex(currentIndex: number): number {
  const count = WAITING_COPY_POOL.length;
  const safe = Number.isFinite(currentIndex) ? Math.trunc(currentIndex) : 0;
  return ((safe % count) + count + 1) % count;
}
