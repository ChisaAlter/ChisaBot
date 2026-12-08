"use strict";
/**
 * 跨平台环境变量与用户目录解析工具（单信源）。
 * 统一处理 Windows 大小写不敏感环境变量查询/删除/规范写入与 `~` 路径展开。
 */
const os = require("node:os");
const path = require("node:path");

function stripWrappingQuotes(value) {
  if (typeof value !== "string") return "";
  let text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function getOwnEnvCaseInsensitive(
  envObj,
  key,
  { alwaysCaseInsensitive = false } = {},
) {
  if (!envObj || typeof envObj !== "object") return undefined;
  if (!alwaysCaseInsensitive && process.platform !== "win32") {
    return Object.hasOwn(envObj, key) ? envObj[key] : undefined;
  }
  if (alwaysCaseInsensitive && Object.hasOwn(envObj, key)) {
    return envObj[key];
  }
  const lower = key.toLowerCase();
  let matched;
  let found = false;
  for (const k of Object.keys(envObj)) {
    if (k.toLowerCase() === lower && envObj[k] !== undefined) {
      matched = envObj[k];
      found = true;
    }
  }
  return found ? matched : undefined;
}

function hasOwnEnvCaseInsensitive(
  envObj,
  key,
  { alwaysCaseInsensitive = false } = {},
) {
  if (!envObj || typeof envObj !== "object") return false;
  if (!alwaysCaseInsensitive && process.platform !== "win32") {
    return Object.hasOwn(envObj, key);
  }
  const lower = key.toLowerCase();
  return Object.keys(envObj).some((k) => k.toLowerCase() === lower);
}

function deleteEnvCaseInsensitive(
  envObj,
  key,
  { alwaysCaseInsensitive = false } = {},
) {
  if (!envObj || typeof envObj !== "object") return;
  if (!alwaysCaseInsensitive && process.platform !== "win32") {
    delete envObj[key];
    return;
  }
  const lower = key.toLowerCase();
  for (const k of Object.keys(envObj)) {
    if (k.toLowerCase() === lower) {
      delete envObj[k];
    }
  }
}

function setEnvCanonical(envObj, key, value, opts) {
  deleteEnvCaseInsensitive(envObj, key, opts);
  envObj[key] = value;
}

function getEnvValue(customEnv, key) {
  const fromCustom = getOwnEnvCaseInsensitive(customEnv, key);
  if (fromCustom !== undefined) return String(fromCustom);
  const fromProcess = process.env[key];
  return fromProcess !== undefined ? String(fromProcess) : undefined;
}

function getHomeDir(customEnv) {
  const win = process.platform === "win32";
  const customHome = win
    ? getOwnEnvCaseInsensitive(customEnv, "USERPROFILE") ||
      getOwnEnvCaseInsensitive(customEnv, "HOME")
    : getOwnEnvCaseInsensitive(customEnv, "HOME");
  if (customHome && String(customHome).trim()) {
    return stripWrappingQuotes(String(customHome));
  }
  return os.homedir();
}

function expandHomeWithEnv(rawPath, customEnv) {
  const trimmed = stripWrappingQuotes(rawPath);
  if (!trimmed) return null;
  const home = getHomeDir(customEnv);
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

module.exports = {
  stripWrappingQuotes,
  getOwnEnvCaseInsensitive,
  hasOwnEnvCaseInsensitive,
  deleteEnvCaseInsensitive,
  setEnvCanonical,
  getEnvValue,
  getHomeDir,
  expandHomeWithEnv,
};
