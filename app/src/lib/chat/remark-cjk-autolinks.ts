/**
 * 中文句内 GFM 裸链接（`https://...` / `http://...` / `www....`）尾标点安全截断插件。
 *
 * GFM `micromark-extension-gfm-autolink-literal` 在 URL 路径段只识别 ASCII 空白与少量半角尾标点，
 * 导致中文句内的 `访问 https://chisabot.com/docs，然后查看（https://example.com/a）` 会把全角逗号、
 * 句号、闭合括号及后续汉字一并吞入 `href` 造成点击 404。
 *
 * 本插件仅在原生 GFM 已确认接受的裸链接包含中文全角标点时介入，在首个尾随中文标点（含紧邻其前的
 * 未配对半角尾标点）处截断 `literalAutolink` token，将标点还原为普通正文文本，且绝不改变显式
 * `[文本](url)` 链接目标。
 */

type Code = number | null;
type State = (code: Code) => State | undefined;

type MicromarkToken = {
  type: string;
  start: { offset: number };
  end: { offset: number };
};

type MicromarkEvent = ["enter" | "exit", MicromarkToken, unknown];

type MicromarkEffects = {
  enter: (type: string) => MicromarkToken;
  exit: (type: string) => MicromarkToken;
  consume: (code: Code) => void;
  check: (
    construct: MicromarkConstruct,
    ok: State,
    nok: State,
  ) => (code: Code) => State | undefined;
};

type MicromarkContext = {
  events: MicromarkEvent[];
  previous: Code;
  sliceSerialize: (token: MicromarkToken) => string;
};

type MicromarkTokenizer = (
  this: MicromarkContext,
  effects: MicromarkEffects,
  ok: State,
  nok: State,
) => State;

type MicromarkConstruct = {
  name?: string;
  partial?: boolean;
  previous?: (this: MicromarkContext, code: Code) => boolean;
  tokenize: MicromarkTokenizer;
  [key: string]: unknown;
};

type MicromarkExtension = {
  text?: Record<number, MicromarkConstruct | MicromarkConstruct[] | undefined>;
  [key: string]: unknown;
};

type ProcessorWithMicromarkData = {
  data: () => {
    micromarkExtensions?: MicromarkExtension[];
    [key: string]: unknown;
  };
};

const CJK_PUNCTUATION =
  /[，。！？；：、（）《》〈〉【】〖〗〔〕［］｛｝「」『』“”‘’—…～·]/u;
const ASCII_TRAILING_MARKERS = /[?!.,:;*_~'"]/u;

const OPEN_PAREN = 40; // (
const CLOSE_PAREN = 41; // )
const OPEN_BRACKET = 91; // [
const CLOSE_BRACKET = 93; // ]

function isCjkPunctuation(code: Code): boolean {
  return (
    code !== null &&
    code >= 0 &&
    CJK_PUNCTUATION.test(String.fromCodePoint(code))
  );
}

function isAsciiTrailingMarker(
  code: Code,
  openParens: number,
  closeParens: number,
  openBrackets: number,
  closeBrackets: number,
): boolean {
  if (code === null || code < 0) return false;
  if (code === CLOSE_PAREN) return closeParens >= openParens;
  if (code === CLOSE_BRACKET) return closeBrackets >= openBrackets;
  return ASCII_TRAILING_MARKERS.test(String.fromCodePoint(code));
}

function createCjkTrailConstruct(
  getCounts: () => {
    openParens: number;
    closeParens: number;
    openBrackets: number;
    closeBrackets: number;
  },
): MicromarkConstruct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      let extraCloseParens = 0;
      let extraCloseBrackets = 0;

      const canStripAscii = (code: Code): boolean => {
        const counts = getCounts();
        return isAsciiTrailingMarker(
          code,
          counts.openParens,
          counts.closeParens + extraCloseParens,
          counts.openBrackets,
          counts.closeBrackets + extraCloseBrackets,
        );
      };

      const recordAscii = (code: Code): void => {
        if (code === CLOSE_PAREN) extraCloseParens++;
        else if (code === CLOSE_BRACKET) extraCloseBrackets++;
      };

      const start: State = (code) => {
        if (isCjkPunctuation(code)) return ok(code);
        if (!canStripAscii(code)) return nok(code);
        recordAscii(code);
        effects.enter("data");
        effects.consume(code);
        return scan;
      };

      const scan: State = (code) => {
        if (isCjkPunctuation(code)) {
          effects.exit("data");
          return ok(code);
        }
        if (canStripAscii(code)) {
          recordAscii(code);
          effects.consume(code);
          return scan;
        }
        return nok(code);
      };

      return start;
    },
  };
}

function boundCjkAutolink(construct: MicromarkConstruct): MicromarkConstruct {
  if (
    construct.name !== "protocolAutolink" &&
    construct.name !== "wwwAutolink"
  ) {
    return construct;
  }

  const tokenType =
    construct.name === "wwwAutolink"
      ? "literalAutolinkWww"
      : "literalAutolinkHttp";

  const cjkAutolinkProbe: MicromarkConstruct = {
    ...construct,
    tokenize(effects, ok, nok) {
      return construct.tokenize.call(
        this,
        effects,
        (code) => {
          const lastEvent = this.events[this.events.length - 1];
          const token = lastEvent?.[1];
          const serialized = token ? this.sliceSerialize(token) : "";
          return CJK_PUNCTUATION.test(serialized) ? ok(code) : nok(code);
        },
        nok,
      );
    },
  };

  const tokenize: MicromarkTokenizer = function (effects, ok, nok) {
    let openParens = 0;
    let closeParens = 0;
    let openBrackets = 0;
    let closeBrackets = 0;

    const cjkTrail = createCjkTrailConstruct(() => ({
      openParens,
      closeParens,
      openBrackets,
      closeBrackets,
    }));

    const start: State = (code) => {
      effects.enter("literalAutolink");
      effects.enter(tokenType);
      return scan(code);
    };

    const consume: State = (code) => {
      if (code === OPEN_PAREN) openParens++;
      else if (code === CLOSE_PAREN) closeParens++;
      else if (code === OPEN_BRACKET) openBrackets++;
      else if (code === CLOSE_BRACKET) closeBrackets++;
      effects.consume(code);
      return scan;
    };

    const end: State = (code) => {
      effects.exit(tokenType);
      effects.exit("literalAutolink");
      return ok(code);
    };

    const scan: State = (code) => effects.check(cjkTrail, end, consume)(code);

    return effects.check(cjkAutolinkProbe, start, (code) =>
      construct.tokenize.call(this, effects, ok, nok)(code),
    );
  };

  return { ...construct, tokenize };
}

/** 截断 GFM 裸链接末尾紧贴的中文全角标点与闭合括号，保持显式 Markdown 链接不变。 */
export function remarkCjkAutolinks(this: ProcessorWithMicromarkData): void {
  const data = this.data();
  if (!Array.isArray(data.micromarkExtensions)) return;
  data.micromarkExtensions = data.micromarkExtensions.map(
    (extension): MicromarkExtension => {
      if (!extension.text) return extension;
      const text = { ...extension.text };
      // 72='H', 104='h', 87='W', 119='w'
      for (const code of [72, 104, 87, 119]) {
        const constructs = text[code];
        if (constructs) {
          text[code] = Array.isArray(constructs)
            ? constructs.map(boundCjkAutolink)
            : boundCjkAutolink(constructs);
        }
      }
      return { ...extension, text };
    },
  );
}
