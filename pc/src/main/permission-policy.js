"use strict";

/**
 * Electron 会话权限策略：只信任当前激活的 ChisaBot 服务器 origin。
 * - media：仅允许音频（语音听写/通话），禁止摄像头与屏幕捕获；
 * - notifications / fullscreen / clipboard-read / clipboard-sanitized-write / clipboard-write：
 *   允许服务器页面使用（与 Web 端功能一致；剪贴板写权限项参考 DS-Bot ALLOWED_MAIN_PERMISSIONS 补齐）；
 * - 其余权限（geolocation、usb、serial、midi、display-capture 等）一律拒绝。
 */

const TRUSTED_PERMISSIONS = new Set([
  "notifications",
  "fullscreen",
  "clipboard-read",
  "clipboard-sanitized-write",
  "clipboard-write",
]);

function originOf(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ""));
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

function isAudioOnly(mediaTypes) {
  if (!Array.isArray(mediaTypes) || mediaTypes.length === 0) return false;
  return mediaTypes.every((type) => String(type).toLowerCase() === "audio");
}

function createPermissionPolicy({
  getServerOrigin = () => "",
  askForMicrophone = () => Promise.resolve(true),
} = {}) {
  const isTrustedUrl = (rawUrl) => {
    const origin = originOf(rawUrl);
    const serverOrigin = originOf(getServerOrigin());
    return Boolean(origin && serverOrigin && origin === serverOrigin);
  };

  const evaluate = ({ permission, requestingUrl, mediaTypes }) => {
    if (!isTrustedUrl(requestingUrl)) return { allow: false, askMicrophone: false };
    if (permission === "media") {
      if (!isAudioOnly(mediaTypes)) return { allow: false, askMicrophone: false };
      return { allow: true, askMicrophone: true };
    }
    if (TRUSTED_PERMISSIONS.has(permission)) return { allow: true, askMicrophone: false };
    return { allow: false, askMicrophone: false };
  };

  const handleRequest = async ({ permission, requestingUrl, mediaTypes }) => {
    const decision = evaluate({ permission, requestingUrl, mediaTypes });
    if (!decision.allow) return false;
    if (decision.askMicrophone) {
      try {
        const granted = await askForMicrophone();
        return granted !== false;
      } catch {
        return false;
      }
    }
    return true;
  };

  const check = ({ permission, requestingUrl }) => {
    if (!isTrustedUrl(requestingUrl)) return false;
    if (permission === "media") return true;
    return TRUSTED_PERMISSIONS.has(permission);
  };

  return { isTrustedUrl, evaluate, handleRequest, check };
}

module.exports = {
  TRUSTED_PERMISSIONS,
  createPermissionPolicy,
  isAudioOnly,
  originOf,
};
