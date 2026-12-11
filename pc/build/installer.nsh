; ChisaBot 安装脚本补充（package.json build.nsis.include；docs/online-update.md §2.1）。
;
; electron-builder 的安装包在更新模式（--updated，在线更新默认就是这样运行的）下会保留旧的快捷方式
; （keepShortcuts），也不刷新 Windows 图标缓存：exe 里的图标换了，桌面 / 开始菜单 / 任务栏上看到的还是旧的。
; 只刷新缓存也不一定够（0.1.11 在 Windows 11 上重新安装后图标仍是旧的）：资源管理器按「图标文件路径 + 序号」
; 缓存，exe 路径没变就可能继续用旧图。所以快捷方式的图标不再指向 exe，而是指向按内容哈希命名的
; resources\icons\chisabot-<哈希>.ico（build/icons/，pc/scripts/win-icon.mjs 生成）——新路径缓存里没有，一定按新文件读。
; 每次安装（全新安装、更新、重新安装）结束时这里都会：
;   1. 把还存在的桌面、开始菜单快捷方式重写一遍，图标 = 上面的 .ico（找不到就用 exe）；用户删掉的不会再建；
;   2. 通知资源管理器这几个文件变了（SHCNE_UPDATEITEM）和图标关联变了（SHCNE_ASSOCCHANGED + SHCNF_FLUSH）；
;   3. 运行 ie4uinit.exe -show（Windows 10/11 重建图标缓存；旧系统用 -ClearIconCache），失败就算了。
; 任务栏固定的快捷方式由客户端启动时更新（src/shell-refresh.js），安装程序不碰它。

!ifndef BUILD_UNINSTALLER
!include "getProcessInfo.nsh"
Var pid
Var chisabotIcon
Var chisabotDidPrune
!endif

; 使用 Windows 扩展长路径前缀（\\?\）调用 cmd rd /s /q，绕过默认关闭 LongPathsEnabled 时的
; MAX_PATH（260 字符）限制，并以 RMDir /r 兜底。调用前必须已校验目标为合法非根目录。
!macro chisabotRemoveLongDir DIR_PATH
  Push $0
  Push $1
  Push $2
  StrCpy $0 "${DIR_PATH}"
  ${Do}
    StrCpy $1 $0 1 -1
    ${If} $1 != "\"
      ${ExitDo}
    ${EndIf}
    StrCpy $0 $0 -1
  ${Loop}
  StrLen $1 $0
  ${If} $1 > 3
    StrCpy $1 $0 1 1
    ${If} $1 == ":"
      StrCpy $2 "\\?\$0"
    ${Else}
      StrCpy $2 "$0"
    ${EndIf}
    nsExec::Exec '"$SYSDIR\cmd.exe" /d /c "rd /s /q "$2""'
    Pop $1
    RMDir /r "$0"
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER
; 升级自 v0.1.219 / v0.1.220 等历史版本时，旧版卸载程序仍会运行 electron-builder 默认的
; un.atomicRMDir（把所有文件逐一 Rename 到 %TEMP%\nsXXXX.tmp\old-install），
; 其中无头 DSH 永不加载的 @deepseek-ai\dsh-experimental-inspector\lib\devtools 相对路径达 210 字符，
; 会触发 Windows MAX_PATH 失败并报「Failed to uninstall old application files...: 2」。
;
; 仅在同时确认 ChisaBot.exe 与 resources\app.asar 均未被占用后，才用 \\?\ 裁剪上述无用 devtools 静态目录：
;  - 绝不删除 server.mjs 或其它运行时文件，即使后续步骤因锁定中止，旧安装的本地模式仍可完整启动；
;  - 同步覆盖普通安装（customCheckAppRunning）、UAC 提权全用户子进程（customInit）及卸载后兜底重试
;    （customUnInstallCheck / customUnInstallCheckCurrentUser），确保所有提权与非提权路径均不跳过。
!macro chisabotPruneLegacyDevtoolsAt TARGET_DIR
  Push $0
  Push $1
  Push $R8
  StrCpy $chisabotDidPrune "0"
  StrCpy $R8 "${TARGET_DIR}"
  ${Do}
    StrCpy $0 $R8 1 -1
    ${If} $0 != "\"
      ${ExitDo}
    ${EndIf}
    StrCpy $R8 $R8 -1
  ${Loop}
  ${if} $R8 != ""
  ${andIf} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
  ${andIf} ${FileExists} "$R8\resources\local-server\server.mjs"
  ${andIf} ${FileExists} "$R8\resources\local-server\runtime\dsh\node_modules\@deepseek-ai\dsh-experimental-inspector\lib\devtools\*.*"
    StrCpy $1 "0"
    Delete "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating"
    ClearErrors
    Rename "$R8\${APP_EXECUTABLE_FILENAME}" "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating"
    ${ifNot} ${Errors}
      ${if} ${FileExists} "$R8\resources\app.asar"
        Delete "$R8\resources\app.asar.chisabot-updating"
        ClearErrors
        Rename "$R8\resources\app.asar" "$R8\resources\app.asar.chisabot-updating"
        ${ifNot} ${Errors}
          Rename "$R8\resources\app.asar.chisabot-updating" "$R8\resources\app.asar"
          StrCpy $1 "1"
        ${endIf}
      ${else}
        StrCpy $1 "1"
      ${endIf}
      Rename "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating" "$R8\${APP_EXECUTABLE_FILENAME}"
    ${endIf}
    ${if} $1 == "1"
      !insertmacro chisabotRemoveLongDir "$R8\resources\local-server\runtime\dsh\node_modules\@deepseek-ai\dsh-experimental-inspector\lib\devtools"
      ${ifNot} ${FileExists} "$R8\resources\local-server\runtime\dsh\node_modules\@deepseek-ai\dsh-experimental-inspector\lib\devtools\*.*"
        StrCpy $chisabotDidPrune "1"
      ${endIf}
    ${endIf}
  ${endIf}
  ClearErrors
  Pop $R8
  Pop $1
  Pop $0
!macroend

!macro chisabotPruneAllInstalledLegacyDevtools
  Push $R8
  ReadRegStr $R8 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R8 != ""
    !insertmacro chisabotPruneLegacyDevtoolsAt "$R8"
  ${endIf}
  ${if} $installMode == "all"
  ${orIf} ${UAC_IsAdmin}
    ReadRegStr $R8 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $R8 != ""
      !insertmacro chisabotPruneLegacyDevtoolsAt "$R8"
    ${endIf}
  ${endIf}
  !insertmacro chisabotPruneLegacyDevtoolsAt "$INSTDIR"
  Pop $R8
!macroend

!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !insertmacro chisabotPruneAllInstalledLegacyDevtools
!macroend

!macro chisabotHandleUninstallResult ROOT_KEY
  ${if} ${Errors}
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return
  ${endIf}

  ${if} $R0 != 0
    Push $R8
    !insertmacro readReg $R8 "${ROOT_KEY}" "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $R8 != ""
      !insertmacro chisabotPruneLegacyDevtoolsAt "$R8"
    ${else}
      !insertmacro chisabotPruneLegacyDevtoolsAt "$INSTDIR"
    ${endIf}
    Pop $R8
    ${if} $chisabotDidPrune == "1"
      Push "${ROOT_KEY}"
      Call uninstallOldVersion
      ${if} ${Errors}
        DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
        Return
      ${endIf}
    ${endIf}
  ${endIf}

  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend

!macro customUnInstallCheck
  !insertmacro chisabotHandleUninstallResult SHELL_CONTEXT
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro chisabotHandleUninstallResult HKEY_CURRENT_USER
!macroend
!endif

!ifdef BUILD_UNINSTALLER
; 新版卸载程序（含静默更新 --updated 与常规卸载）接管目录清理：
;  - --updated 时仅对核心二进制/asar 做 O(1) 原地重命名探活，避免跨目录搬运数万小文件导致 MAX_PATH 失败与分钟级卡顿；
;  - 确认无进程占用后切出 $INSTDIR 并使用 \\?\ 长路径整目录删除。
!macro customRemoveFiles
  Push $R8
  StrCpy $R8 "$INSTDIR"
  ${if} $R8 != ""
    ${if} ${isUpdated}
      ${if} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
        Delete "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating"
        ClearErrors
        Rename "$R8\${APP_EXECUTABLE_FILENAME}" "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating"
        ${if} ${Errors}
          DetailPrint "File is busy, aborting: $R8\${APP_EXECUTABLE_FILENAME}"
          Pop $R8
          Abort `Can't rename "$R8\${APP_EXECUTABLE_FILENAME}".`
        ${endIf}
        ${if} ${FileExists} "$R8\resources\app.asar"
          Delete "$R8\resources\app.asar.chisabot-updating"
          ClearErrors
          Rename "$R8\resources\app.asar" "$R8\resources\app.asar.chisabot-updating"
          ${if} ${Errors}
            Rename "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating" "$R8\${APP_EXECUTABLE_FILENAME}"
            DetailPrint "File is busy, aborting: $R8\resources\app.asar"
            Pop $R8
            Abort `Can't rename "$R8\resources\app.asar".`
          ${endIf}
          Rename "$R8\resources\app.asar.chisabot-updating" "$R8\resources\app.asar"
        ${endIf}
        Rename "$R8\${APP_EXECUTABLE_FILENAME}.chisabot-updating" "$R8\${APP_EXECUTABLE_FILENAME}"
      ${endIf}
    ${endIf}
    SetOutPath $TEMP
    ${if} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
    ${orIf} ${FileExists} "$R8\${UNINSTALL_FILENAME}"
      !insertmacro chisabotRemoveLongDir "$R8"
    ${else}
      RMDir /r "$R8"
    ${endIf}
  ${endIf}
  Pop $R8
!macroend
!endif

; 改名迁移（ChisaBot PC → ChisaBot，0.1.129）：productName 换了以后默认安装目录变成 Programs\ChisaBot，
; 不把旧安装卸掉，更新会并排装出第二个程序。这里在安装前先找到旧版的卸载入口静默卸掉——
; 旧进程此时已退出（自动更新走 quitAndInstall），文件能删干净；旧卸载程序只删自己的安装目录和
; 快捷方式，userData 在别处不受影响。入口两处都查：注册表卸载串（自定义目录装法）+ 默认安装目录。
!macro customInit
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\cn.ayase.chisabot.pc" "UninstallString"
  ${if} $0 == ""
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ChisaBot PC" "UninstallString"
  ${endIf}
  ${if} $0 == ""
    ${if} ${FileExists} "$LOCALAPPDATA\Programs\ChisaBot PC\Uninstall ChisaBotPC.exe"
      StrCpy $0 '"$LOCALAPPDATA\Programs\ChisaBot PC\Uninstall ChisaBotPC.exe"'
    ${endIf}
  ${endIf}
  ${if} $0 != ""
    ExecWait '$0 /S'
  ${endIf}
  ; UAC 提权后的全用户安装子进程会跳过 installSection.nsh 中的 CHECK_APP_RUNNING，
  ; 在此处提前清理历史遗留的无用 devtools 超长目录（仅在 exe 与 app.asar 均未占用时执行）。
  !ifndef BUILD_UNINSTALLER
    ${if} ${UAC_IsInnerInstance}
    ${andIf} ${UAC_IsAdmin}
      !insertmacro chisabotPruneAllInstalledLegacyDevtools
    ${endIf}
  !endif
!macroend

!macro chisabotFindIcon
  Push $R8
  Push $R9
  StrCpy $chisabotIcon "$appExe"
  ClearErrors
  FindFirst $R8 $R9 "$INSTDIR\resources\icons\chisabot-*.ico"
  ${if} $R9 != ""
    StrCpy $chisabotIcon "$INSTDIR\resources\icons\$R9"
  ${endIf}
  FindClose $R8
  ClearErrors
  Pop $R9
  Pop $R8
!macroend

!macro chisabotRefreshLink LINK
  ${if} ${FileExists} "${LINK}"
    CreateShortCut "${LINK}" "$appExe" "" "$chisabotIcon" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
    ; SHCNE_UPDATEITEM = 0x2000, SHCNF_PATHW = 0x0005
    System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x0005, w "${LINK}", i 0)'
  ${endIf}
!macroend

!macro customInstall
  !insertmacro chisabotFindIcon
  !insertmacro chisabotRefreshLink "$newDesktopLink"
  !insertmacro chisabotRefreshLink "$newStartMenuLink"
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x0005, w "$appExe", i 0)'
  ; SHCNE_ASSOCCHANGED = 0x08000000, SHCNF_FLUSH = 0x1000
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, i 0, i 0)'
  ${if} ${FileExists} "$SYSDIR\ie4uinit.exe"
    nsExec::Exec '"$SYSDIR\ie4uinit.exe" -show'
    Pop $0
    ${if} $0 != 0
      nsExec::Exec '"$SYSDIR\ie4uinit.exe" -ClearIconCache'
      Pop $0
    ${endIf}
  ${endIf}
!macroend
