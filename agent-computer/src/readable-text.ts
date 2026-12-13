import type { Page } from "playwright";
import type { BrowserChallenge } from "../../shared/computer-control";
import { cutAtCodeUnits } from "./aria-snapshot";
import { type ChallengeSignal, handoffChallenge } from "./challenge";
import type { Control } from "./control";
import { classifySiteBlock, type SiteBlock, showBanner } from "./site-block";

/**
 * 页面上「人看得见的字」（DESIGN.md §101.8）。
 *
 * 以前在 body 的克隆上取 innerText：克隆不在文档里、没有布局，innerText 就退化成 textContent，
 * 藏起来的字全进来了。2026-10-18 实测：Hark 登录页正常显示（截图里壁纸、按钮都在），读出来的第一句却是
 * 藏着的备用提示「This wallpaper needs WebGL, which isn’t available in your browser」，机器人以为页面坏了。
 * 现在直接取活页面的 innerText（按布局，display:none / visibility:hidden 的不算，script / style 本来就不算）；
 * 取不到（页面还没有 body、或者 innerText 是空的）才退回原来的克隆做法。
 *
 * 这个函数在页面里执行（page.evaluate），不能引用外面的任何东西。
 */
export function visiblePageText(): string {
  const body = document.body;
  if (!body) return "";
  // biome-ignore lint/performance/useDomNodeTextContent: 读的是渲染后的可见正文
  const live = body.innerText ?? "";
  if (live.trim()) return live;
  const clone = body.cloneNode(true) as HTMLElement;
  for (const node of clone.querySelectorAll("script, style, noscript, svg"))
    node.remove();
  // biome-ignore lint/performance/useDomNodeTextContent: 同上——克隆件也只为拿可见文本
  return clone.innerText ?? "";
}

export type RawPageInspection = {
  url: string;
  title: string;
  rawText: string;
  challengeSignal: ChallengeSignal | null;
};

/**
 * 单次 `page.evaluate` 同时读取 url、title、可见正文（仅一次 `body.innerText`）与 challenge DOM 信号。
 * 传递给 `page.evaluate` 时完全自包含，不引用任何外部作用域变量。
 */
export function collectPageInspection(options: {
  skipChallenge: boolean;
}): RawPageInspection {
  const url = location.href;
  const title = document.title ?? "";
  const body = document.body;
  let rawText = "";
  if (body) {
    // biome-ignore lint/performance/useDomNodeTextContent: 读的是渲染后的可见正文
    const live = body.innerText ?? "";
    if (live.trim()) {
      rawText = live;
    } else {
      const clone = body.cloneNode(true) as HTMLElement;
      for (const node of clone.querySelectorAll("script, style, noscript, svg"))
        node.remove();
      // biome-ignore lint/performance/useDomNodeTextContent: 同上——克隆件也只为拿可见文本
      rawText = clone.innerText ?? "";
    }
  }
  if (options.skipChallenge) {
    return { url, title, rawText, challengeSignal: null };
  }
  const rectCache = new WeakMap<Element, DOMRect>();
  const rectOf = (element: Element): DOMRect => {
    let cached = rectCache.get(element);
    if (!cached) {
      cached = element.getBoundingClientRect();
      rectCache.set(element, cached);
    }
    return cached;
  };
  const visible = (element: Element) => {
    const style = getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
    const bounds = rectOf(element);
    return (
      bounds.width > 0 &&
      bounds.height > 0 &&
      bounds.bottom > 0 &&
      bounds.right > 0 &&
      bounds.top < innerHeight &&
      bounds.left < innerWidth
    );
  };
  const frames = Array.from(document.querySelectorAll("iframe[src]"));
  let hasChallengeFrame = false;
  let hasCnFrame = false;
  for (const frame of frames) {
    if (hasChallengeFrame && hasCnFrame) break;
    const src = frame.getAttribute("src") ?? "";
    if (
      !hasChallengeFrame &&
      /(?:google\.com\/recaptcha|recaptcha\.net\/recaptcha|hcaptcha\.com\/|challenges\.cloudflare\.com\/)/i.test(
        src,
      ) &&
      visible(frame)
    ) {
      hasChallengeFrame = true;
    }
    if (
      !hasCnFrame &&
      (/geetest|tcaptcha|captcha\.qq\.com/i.test(src) ||
        (/alicdn/i.test(src) && /captcha|punish/i.test(src))) &&
      visible(frame)
    ) {
      hasCnFrame = true;
    }
  }
  const cnWidgets = hasCnFrame
    ? []
    : Array.from(
        document.querySelectorAll(
          [
            ".geetest_holder",
            ".geetest_panel_box",
            "#tcaptcha_iframe",
            "#tcaptcha_transform_dy",
            "#nc_1_wrapper",
            ".nc-container",
            ".secsdk-captcha-drag-wrapper",
            ".captcha-verify-container",
          ].join(", "),
        ),
      );
  const hasCnCaptchaWidget = hasCnFrame || cnWidgets.some(visible);
  const cnChallengePromptRe =
    /拖动滑块|请按住滑块|向右滑动完成拼图|完成安全验证|请完成人机验证|请使用手机扫码|扫码登录/;
  const cnQrPromptRe = /请使用手机扫码|扫码登录/;
  const overlays = Array.from(
    document.querySelectorAll(
      '[role="dialog"], [aria-modal="true"], [class*="captcha" i], [class*="verify" i], [class*="qrcode" i], [class*="login" i], [class*="modal" i], [class*="mask" i], [class*="popup" i]',
    ),
  );
  let hasBlockingOverlay = false;
  let hasBlockingQrOverlay = false;
  for (const overlay of overlays) {
    if (hasBlockingOverlay && hasBlockingQrOverlay) break;
    const overlayText = overlay.textContent ?? "";
    if (!cnChallengePromptRe.test(overlayText)) continue;
    if (!visible(overlay)) continue;
    const bounds = rectOf(overlay);
    if (bounds.width < 180 || bounds.height < 120) continue;
    hasBlockingOverlay = true;
    if (cnQrPromptRe.test(overlayText)) hasBlockingQrOverlay = true;
  }
  const visibleChallengeControl =
    hasChallengeFrame ||
    Array.from(
      document.querySelectorAll(
        'input[type="checkbox"], [role="checkbox"], button',
      ),
    ).some((control) => {
      const label =
        control.getAttribute("aria-label") ??
        control.closest("label")?.textContent ??
        control.textContent ??
        "";
      if (!/human|not a robot|verify|captcha/i.test(label)) return false;
      return visible(control);
    });
  const text = rawText.slice(0, 20_000);
  const shouldCheckQrElement =
    !hasBlockingQrOverlay &&
    text.trim().length <= 600 &&
    cnQrPromptRe.test(text);
  const hasVisibleQrElement = shouldCheckQrElement
    ? Array.from(
        document.querySelectorAll(
          '[class*="qr" i], [class*="scan" i], img[alt*="扫码"], img[alt*="二维码"], img[src*="qr" i], canvas',
        ),
      ).some((element) => {
        if (!visible(element)) return false;
        const bounds = rectOf(element);
        return bounds.width >= 60 && bounds.height >= 60;
      })
    : false;
  const hasQrLogin = hasBlockingQrOverlay || hasVisibleQrElement;
  return {
    url,
    title,
    rawText,
    challengeSignal: {
      text,
      visibleChallengeControl,
      hasCnCaptchaWidget,
      hasQrLogin,
      hasBlockingOverlay,
    },
  };
}

export type PageInspectionResult = {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  siteBlock?: SiteBlock;
  challenge?: BrowserChallenge;
};

/**
 * 合并 `/navigate` 与 `/read` 的 4 次串行 Playwright 往返（readablePageText + detectSiteBlock + title + detectChallenge）
 * 为 1 次 `page.evaluate`，再在 Bun 侧运行纯分类逻辑，仅命中硬拦截时才注入提示条。
 */
export async function inspectPage(
  page: Page,
  control: Control,
  options: {
    textLimit: number;
    cfMitigated?: string | null;
    toolCallId?: string;
  },
): Promise<PageInspectionResult> {
  const skipChallenge =
    options.cfMitigated?.trim().toLowerCase() === "challenge";
  const inspected = await page.evaluate(collectPageInspection, {
    skipChallenge,
  });
  const collapsed = inspected.rawText.replace(/\n{3,}/g, "\n\n").trim();
  const text = cutAtCodeUnits(collapsed, options.textLimit);
  const truncated = collapsed.length > options.textLimit;
  const url = page.url() || inspected.url;
  const siteBlock = classifySiteBlock({
    title: inspected.title,
    text: inspected.rawText.slice(0, 20_000),
    url: inspected.url || url,
  });
  if (siteBlock) {
    await showBanner(page, siteBlock);
  }
  const challengeSignal: ChallengeSignal = skipChallenge
    ? {
        text: "",
        visibleChallengeControl: false,
        cfMitigated: options.cfMitigated,
      }
    : (inspected.challengeSignal ?? {
        text: inspected.rawText.slice(0, 20_000),
        visibleChallengeControl: false,
      });
  const challenge = handoffChallenge(control, challengeSignal, {
    toolCallId: options.toolCallId,
  });
  return {
    url,
    title: inspected.title,
    text,
    truncated,
    ...(siteBlock ? { siteBlock } : {}),
    ...(challenge ? { challenge } : {}),
  };
}
