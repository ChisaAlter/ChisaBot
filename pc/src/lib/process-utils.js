"use strict";
/**
 * 跨平台子进程启动、Windows `.cmd`/`.bat` 安全转义与整树终止原语（单信源）。
 */
const { spawn } = require("node:child_process");

const WIN_CMD_META_RE = /([()\][%!^"`<>&|;, *?])/g;
const WIN_ARG_META_RE = /([()!%^&<>"|])/g;
const WIN_SAFE_ARG_RE = /^[A-Za-z0-9._:+/@\\-]+$/;

function killTree(child, platform = process.platform, signal = "SIGKILL") {
  if (!child?.pid) return;
  try {
    if (platform === "win32") {
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        {
          windowsHide: true,
          stdio: "ignore",
        },
      );
      killer.on("error", () => {});
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

/**
 * Windows cmd.exe 命令路径转义（配合 cmd.exe /d /s /c + windowsVerbatimArguments 使用）。
 */
function escapeWinCmdCommand(filePath) {
  return String(filePath ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(WIN_CMD_META_RE, "^$1");
}

/**
 * Windows cmd.exe 参数安全转义（面向 .cmd / .bat 两段解析）：
 * 1) 纯安全简单参数原样传递，兼容 `if "%~1"=="--version"` 等批处理写法；
 * 2) 其余参数按 MSVCRT 规则加双引号并转义反斜杠/双引号，再对 cmd.exe 元字符执行两轮 ^ 转义，
 *    阻断 `"` 提前闭合引发的 `&|<>` 命令注入以及 `%VAR%` 环境变量展开。
 */
function quoteWinCmdToken(value) {
  const text = String(value ?? "").replace(/[\r\n]+/g, " ");
  if (text.length > 0 && WIN_SAFE_ARG_RE.test(text)) {
    return text;
  }
  let escaped = text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  escaped = escaped.replace(WIN_ARG_META_RE, "^$1");
  escaped = escaped.replace(WIN_ARG_META_RE, "^$1");
  return escaped;
}

/**
 * Windows `.cmd` / `.bat` shim 安全调用构造（cmd /d /s /c + 外层双引号 + windowsVerbatimArguments）。
 */
function buildWinCmdInvocation(file, args = [], env = process.env) {
  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  const argList = Array.isArray(args) ? args.map(String) : [];
  const cmdTokens = [
    escapeWinCmdCommand(file),
    ...argList.map(quoteWinCmdToken),
  ];
  const commandLine = `"${cmdTokens.join(" ")}"`;
  return {
    file: comspec,
    args: ["/d", "/s", "/c", commandLine],
    windowsVerbatimArguments: true,
  };
}

/**
 * 跨平台安全启动子进程：
 * Windows 下 .cmd / .bat 统一经 ComSpec /d /s /c + windowsVerbatimArguments 启动。
 */
function spawnCommand(file, args = [], options = {}) {
  const win = process.platform === "win32";
  const argList = Array.isArray(args) ? args.map(String) : [];
  const isWinBatch = win && /\.(cmd|bat)$/i.test(String(file || ""));
  if (isWinBatch && !options.shell) {
    const inv = buildWinCmdInvocation(file, argList, process.env);
    const { shell: _ignoredShell, ...restOptions } = options;
    return spawn(inv.file, inv.args, {
      ...restOptions,
      shell: false,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
    });
  }
  return spawn(file, argList, options);
}

module.exports = {
  killTree,
  escapeWinCmdCommand,
  quoteWinCmdToken,
  buildWinCmdInvocation,
  spawnCommand,
};
