/**
 * Combined input+output overflow detection for provider 400 errors.
 *
 * The upstream `isContextWindowExceededError` classifier only matches phrasing that
 * explicitly names the context window. Gateway-proxied providers increasingly reject
 * oversized requests with combined input+output wording instead ("Input tokens plus
 * max_tokens exceed the combined input and output tokens limit of 128000"), which never
 * mentions "context" — those rejections were classified INVALID_REQUEST, so the model
 * router burned fallbacks on identically oversized histories and the compaction
 * overflow-recovery listener never fired. This module closes that dead zone for every
 * provider routed through ChisaBot, while refusing to upgrade standalone output-parameter
 * configuration errors or rate/quota rejections.
 */

// Rate, quota, and time-period limits are never per-request context overflows.
const RATE_OR_QUOTA = new RegExp(
  [
    String.raw`\b(?:rate[\s_-]*limit|tpm|rpm|tpd|rpd|quota|usage\s+limit)\b`,
    String.raw`\btokens?\s+per\s+(?:\d+\s+)?(?:sec(?:ond)?s?|min(?:ute)?s?|hours?|days?)\b`,
    String.raw`\btokens?\s*\/\s*(?:s|m|h)\b`,
  ].join("|"),
  "i",
);

const INPUT_SIDE = String.raw`(?:input|prompt|message)s?(?:\s+(?:length|tokens?|count))?`;
const OUTPUT_SIDE = String.raw`(?:max(?:imum)?[_\s-]?(?:output[_\s-]?|completion[_\s-]?)?tokens|output\s+tokens?|completion\s+tokens?)`;
const PAIR_JOINER = String.raw`(?:,?\s*(?:and|plus|\+|&|combined\s+with|together\s+with)\s*)`;
const COMBINED_PAIR = String.raw`(?:${INPUT_SIDE}${PAIR_JOINER}[\x60'"]?${OUTPUT_SIDE}[\x60'"]?|[\x60'"]?${OUTPUT_SIDE}[\x60'"]?${PAIR_JOINER}${INPUT_SIDE})`;
const EXCEED_VERB = String.raw`(?:exceed(?:s|ed)?|overflow(?:s|ed)?|surpass(?:es|ed)?|is\s+larger\s+than)`;

// "input length and max_tokens exceed ..." / "max_tokens plus input tokens overflow ..."
const PAIRED_SUBJECT_OVERFLOW = new RegExp(
  String.raw`\b${COMBINED_PAIR}\b[^.\n;]{0,40}\b${EXCEED_VERB}\b`,
  "i",
);

// "combined/total input and output tokens (limit|cap|maximum) ... exceeded / of N"
const COMBINED_TOTAL_PHRASE =
  /\b(?:combined|total)\s+(?:input\s+(?:and|\+|&)\s+output|output\s+(?:and|\+|&)\s+input|prompt\s+(?:and|\+|&)\s+completion|completion\s+(?:and|\+|&)\s+prompt)\s+tokens?\b/i;
const COMBINED_TOTAL_OVERFLOW = new RegExp(
  String.raw`(?:${COMBINED_TOTAL_PHRASE.source}[^.\n;]{0,60}\b(?:${EXCEED_VERB}|limit|maximum|max|cap|at\s+most|up\s+to)\b|\b(?:limit|maximum|max|cap)\s*(?:is|of|:|=)\s*[\d,]+\s+${COMBINED_TOTAL_PHRASE.source.slice(2)})`,
  "i",
);

// "accepts at most 1048576 combined input and output tokens"
const COMBINED_CAPACITY_STATEMENT =
  /\b(?:accepts?|allows?|supports?)\s+(?:at\s+most|up\s+to)\s+[\d,]+\s+(?:combined|total)\s+(?:input\s+(?:and|\+|&)\s+output|output\s+(?:and|\+|&)\s+input)\s+tokens?\b/i;

// Standalone output-parameter configuration errors are operator mistakes, not context
// overflow: compaction cannot fix a max_tokens value above the model's output ceiling.
const OUTPUT_PARAM_INVALID =
  /[\x60'"]?\bmax[_\s-]?(?:output[_\s-]?|completion[_\s-]?)?tokens\b[\x60'"]?[^.\n;]{0,60}\b(?:must\s+be\s+(?:at\s+most|less\b|<=)|invalid|out\s+of\s+range|unsupported)|\b(?:invalid|unsupported)\s+(?:value\s+for\s+)?[\x60'"]?max[_\s-]?(?:output[_\s-]?|completion[_\s-]?)?tokens[\x60'"]?/i;

/**
 * True when provider error text reports that input plus reserved output together
 * crossed the model's real token ceiling — a genuine context overflow that compaction
 * recovery can repair — regardless of whether the wording names the "context window".
 * @param {unknown} detail - provider error code/type/message text joined into one string.
 */
export function isCombinedInputOutputOverflow(detail) {
  const text = String(detail ?? "");
  if (text === "" || RATE_OR_QUOTA.test(text)) return false;
  if (OUTPUT_PARAM_INVALID.test(text) && !COMBINED_TOTAL_OVERFLOW.test(text))
    return false;
  return (
    PAIRED_SUBJECT_OVERFLOW.test(text) ||
    COMBINED_TOTAL_OVERFLOW.test(text) ||
    COMBINED_CAPACITY_STATEMENT.test(text)
  );
}
