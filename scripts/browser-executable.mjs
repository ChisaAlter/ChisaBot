import { existsSync } from "node:fs";

/**
 * 零下载复用本机已安装的 Chromium 系浏览器（Edge / Chrome / Chromium）。
 * 覆盖 Windows / macOS / Linux 三平台，环境变量 CHISABOT_VERIFY_BROWSER_PATH / CHROME_PATH 优先。
 */
export function browserCandidates(
  platform = process.platform,
  env = process.env,
) {
  const fromEnv = [
    env.CHISABOT_VERIFY_BROWSER_PATH?.trim(),
    env.CHROME_PATH?.trim(),
  ].filter(Boolean);

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    const userLocal = localAppData
      ? [
          `${localAppData}\\Microsoft\\Edge\\Application\\msedge.exe`,
          `${localAppData}\\Google\\Chrome\\Application\\chrome.exe`,
        ]
      : [];
    return [
      ...fromEnv,
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ...userLocal,
    ];
  }

  if (platform === "darwin") {
    return [
      ...fromEnv,
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }

  return [
    ...fromEnv,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

export function resolveBrowserExecutable(
  platform = process.platform,
  env = process.env,
) {
  for (const candidate of browserCandidates(platform, env)) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * 无头启动参数：仅在 Linux 容器环境附加 --no-sandbox 与 --disable-dev-shm-usage。
 */
export function headlessChromiumArgs(platform = process.platform) {
  return [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    ...(platform === "linux"
      ? ["--no-sandbox", "--disable-dev-shm-usage"]
      : []),
  ];
}
