"use strict";
/**
 * ChisaBot NSIS 构建钩子（pc/package.json `build.beforeBuild`）。
 *
 * 薄适配自 deepseek-ai/deepseek-harness `apps/desktop/scripts/windows-directory-installer.mjs`
 * （MIT License — Copyright (c) 2026 DeepSeek；commit c66d0951286d8351e85186dc50d660ae2703ba4c）：
 * 在 `NsisTarget.prototype.computeFinalScript` 上挂一次幂等补丁，把 electron-builder 模板
 * `installSection.nsh` 的 `extractUsing7za` 宏替换为直接解压到 `$INSTDIR`（不再经过
 * `$PLUGINSDIR\7z-out` 二次 CopyFiles），并在 `assistedInstaller.nsh` 的 InstFiles 页挂上
 * 自定义进度条（见 pc/build/installer.nsh `chisabotInstFilesShow`）。
 *
 * 任何模板锚点找不到唯一匹配都直接抛错中止构建（fail-closed），绝不静默退回旧的二次拷贝路径。
 */
const fs = require("node:fs/promises");
const path = require("node:path");

const PATCHED = Symbol.for("chisabot.pc.nsisBuildHook.patched");

function replaceOnce(source, before, after, label) {
  const parts = source.split(before);
  if (parts.length !== 2) {
    throw new Error(
      `[nsis-build-hook] NSIS 模板锚点不唯一或缺失（${label || before}）：预期恰好 1 处，实际 ${parts.length - 1} 处`,
    );
  }
  return parts.join(after);
}

/**
 * 改造 `installSection.nsh`：
 * 1. 覆盖 `extractUsing7za`：直接解到当前 `$OUTDIR`（进入 `installApplicationFiles` 前已 `SetOutPath $INSTDIR`），
 *    删除 `$PLUGINSDIR\7z-out` 临时解压、`CopyFiles` 重试循环与全量重解兜底；
 * 2. Section 开头执行 `chisabotPrepareProgress`（隐藏原进度条，见 installer.nsh）；解压用
 *    `Nsis7z::ExtractWithCallback` 把进度写进可见替代进度条，无替代控件时回退普通 `Extract`；
 * 3. 写注册表前切换阶段文案为「正在配置应用与快捷方式…」。
 *
 * 解压失败由 `chisabotVerifyExtracted` 校验关键产物（Nsis7z 插件不回传错误码），缺失即报错退出。
 */
function patchInstallSection(source) {
  let result = source.replaceAll("\r\n", "\n");
  result = replaceOnce(
    result,
    "!include installer.nsh",
    `!include installer.nsh
!macroundef extractUsing7za
!macro extractUsing7za FILE
  !insertmacro chisabotSetStageText "$(chisabotStageExtract)"
  \${If} $chisabotProgressBar != 0
    Push $R9
    GetFunctionAddress $R9 chisabotExtractProgress
    Nsis7z::ExtractWithCallback "\${FILE}" $R9
    Pop $R9
  \${Else}
    Nsis7z::Extract "\${FILE}"
  \${EndIf}
  !insertmacro chisabotVerifyExtracted
!macroend
!insertmacro chisabotPrepareProgress`,
    "installSection.nsh: extractUsing7za",
  );
  result = replaceOnce(
    result,
    "!insertmacro registryAddInstallInfo",
    `!insertmacro chisabotSetStageText "$(chisabotStageConfigure)"
!insertmacro registryAddInstallInfo`,
    "installSection.nsh: registryAddInstallInfo",
  );
  return result;
}

/**
 * 改造 `assistedInstaller.nsh`：把 InstFiles 页 SHOW 回调挂到 `chisabotInstFilesShow`。
 * 必须紧贴 `!insertmacro MUI_PAGE_INSTFILES` 注入——MUI2 的 `MUI_PAGE_FUNCTION_CUSTOM` 会把
 * `MUI_PAGE_CUSTOMFUNCTION_SHOW` 消费后 `!undef`，提前全局定义会被更早的向导页吃掉。
 */
function patchAssistedInstaller(source) {
  const result = source.replaceAll("\r\n", "\n");
  return replaceOnce(
    result,
    "!insertmacro MUI_PAGE_INSTFILES",
    `!ifndef BUILD_UNINSTALLER
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW chisabotInstFilesShow
!endif
!insertmacro MUI_PAGE_INSTFILES`,
    "assistedInstaller.nsh: MUI_PAGE_INSTFILES",
  );
}

function resolveTemplatesDir() {
  return path.join(
    path.dirname(require.resolve("app-builder-lib/package.json")),
    "templates",
    "nsis",
  );
}

async function adaptFinalScript(target, source) {
  const templatesDir = resolveTemplatesDir();
  const outDir = path.join(target.outDir, ".nsis-chisabot");
  await fs.mkdir(outDir, { recursive: true });
  const installSectionPath = path.join(outDir, "installSection.nsh");
  const assistedInstallerPath = path.join(outDir, "assistedInstaller.nsh");
  await fs.writeFile(
    installSectionPath,
    patchInstallSection(
      await fs.readFile(path.join(templatesDir, "installSection.nsh"), "utf8"),
    ),
    "utf8",
  );
  await fs.writeFile(
    assistedInstallerPath,
    patchAssistedInstaller(
      await fs.readFile(
        path.join(templatesDir, "assistedInstaller.nsh"),
        "utf8",
      ),
    ),
    "utf8",
  );
  let adapted = replaceOnce(
    source,
    '!include "installSection.nsh"',
    `!include "${installSectionPath}"`,
    "installer.nsi: installSection.nsh",
  );
  adapted = replaceOnce(
    adapted,
    '!include "assistedInstaller.nsh"',
    `!include "${assistedInstallerPath}"`,
    "installer.nsi: assistedInstaller.nsh",
  );
  return adapted;
}

function installNsisTemplatePatch() {
  require("app-builder-lib");
  const {
    NsisTarget,
  } = require("app-builder-lib/out/targets/nsis/NsisTarget.js");
  const prototype = NsisTarget.prototype;
  if (prototype[PATCHED]) return;
  prototype[PATCHED] = true;
  const computeFinalScript = prototype.computeFinalScript;
  prototype.computeFinalScript = async function chisabotComputeFinalScript(
    originalScript,
    ...args
  ) {
    const adapted = await adaptFinalScript(this, originalScript);
    return computeFinalScript.call(this, adapted, ...args);
  };
}

async function beforeBuild() {
  installNsisTemplatePatch();
  return true;
}

module.exports = {
  beforeBuild,
  patchInstallSection,
  patchAssistedInstaller,
  adaptFinalScript,
  installNsisTemplatePatch,
  replaceOnce,
  resolveTemplatesDir,
};
