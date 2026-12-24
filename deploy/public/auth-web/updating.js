// 部署 / 重启时网关返回 502/503/504 显示这一页：每 2 秒探一次 /health，通了就重新载入原地址。
(() => {
  var MESSAGES = {
    "zh-CN": {
      title: "ChisaBot 正在更新",
      body: "服务器正在换上新版本，通常不到一分钟。好了会自动回到刚才的页面，不用刷新。",
      retry: "现在重试",
      slow: "比平时久了一点。服务器可能在重启，稍后会自动回来；也可以点下面的按钮重试。",
    },
    en: {
      title: "ChisaBot is updating",
      body: "The server is switching to a new version. This usually takes less than a minute. You'll be returned to your previous page automatically—no need to refresh.",
      retry: "Retry now",
      slow: "This is taking a little longer than usual. The server may be restarting and will come back automatically; you can also retry with the button below.",
    },
  };

  function normalizeLocale(value) {
    if (!value) return null;
    const normalized = String(value).trim().toLowerCase();
    if (
      normalized === "en" ||
      normalized.indexOf("en-") === 0 ||
      normalized.indexOf("en_") === 0
    )
      return "en";
    if (
      normalized === "zh" ||
      normalized.indexOf("zh-") === 0 ||
      normalized.indexOf("zh_") === 0
    )
      return "zh-CN";
    return null;
  }

  function readLocaleCookie() {
    try {
      const parts = document.cookie ? document.cookie.split(";") : [];
      for (const part of parts) {
        const index = part.indexOf("=");
        if (index < 0) continue;
        if (part.slice(0, index).trim() !== "chisabot.locale") continue;
        return decodeURIComponent(part.slice(index + 1).trim());
      }
    } catch {
      // Cookies may be unavailable; fall back to browser languages.
    }
    return null;
  }

  function detectLocale() {
    try {
      const stored = normalizeLocale(
        window.localStorage.getItem("chisabot.locale"),
      );
      if (stored) return stored;
    } catch {
      // Storage may be blocked; continue with cookies and browser languages.
    }
    const fromCookie = normalizeLocale(readLocaleCookie());
    if (fromCookie) return fromCookie;
    const candidates = (
      Array.isArray(navigator.languages) ? navigator.languages : []
    ).concat([navigator.language]);
    for (const candidate of candidates) {
      const normalized = normalizeLocale(candidate);
      if (normalized) return normalized;
    }
    return "zh-CN";
  }

  const locale = detectLocale();
  const messages = MESSAGES[locale] || MESSAGES["zh-CN"];
  document.documentElement.lang = locale;
  const translated = document.querySelectorAll("[data-i18n]");
  for (const element of translated) {
    const key = element.getAttribute("data-i18n");
    if (messages[key]) element.textContent = messages[key];
  }

  var tries = 0;
  var text = document.getElementById("u-text");
  function probe() {
    tries++;
    fetch("/health", { cache: "no-store", credentials: "same-origin" })
      .then((r) => {
        if (r.ok) location.reload();
        else later();
      })
      .catch(later);
  }
  function later() {
    if (tries === 45 && text) text.textContent = messages.slow;
    setTimeout(probe, tries < 45 ? 2000 : 6000);
  }
  document.getElementById("u-retry").addEventListener("click", () => {
    location.reload();
  });
  setTimeout(probe, 1500);
})();
