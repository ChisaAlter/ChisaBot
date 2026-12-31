; ChisaBot 安装脚本补充（package.json build.nsis.include；docs/online-update.md §2.1）。
;
; electron-builder 的安装包在更新模式（--updated，在线更新默认就是这样运行的）下会保留旧的快捷方式
; （keepShortcuts），也不刷新 Windows 图标缓存：exe 里的图标换了，桌面 / 开始菜单 / 任务栏上看到的还是旧的。
; 只刷新缓存也不一定够（0.1.11 在 Windows 11 上重新安装后图标仍是旧的）：资源管理器按「图标文件路径 + 序号」
; 缓存，exe 路径没变就可能继续用旧图。所以快捷方式的图标不再指向 exe，而是指向按内容哈希命名的
; resources\icons\chisabot-<哈希>.ico（build/icons/，pc/scripts/win-icon.mjs 生成）——新路径缓存里没有，一定按新文件读。
; 每次安装（全新安装、更新、重新安装）结束时这里都会：
;   1. 把还存在的桌面、开始菜单快捷方式重写一遍，图标 = 上面的 .ico（找不到就用 exe）；用户删掉的不会再建；
;   2. 通知资源管理器这几个文件变了（SHCNE_UPDATEITEM）和图标关联变了（SHCNE_ASSOCCHANGED + SHCNF_FLUSHNOWAIT，
;      非阻塞；DS-Bot #3581 同款写法，常量值见 MinGW shlobj.h：SHCNF_FLUSHNOWAIT = 0x3000）；
;   3. 异步启动 ie4uinit.exe -show（Windows 10/11 重建图标缓存；GUI 子系统不弹控制台，Exec 不等待）。
; 任务栏固定的快捷方式由客户端启动时更新（src/shell-refresh.js），安装程序不碰它。
;
; 进度条（pc/scripts/nsis-build-hook.cjs 注入 InstFiles 页 SHOW 回调）：
;   Nsis7z 与 NSIS 原生指令计数都会写同一个进度条控件 1004（electron-builder #10469），两套刻度互相覆盖
;   会把进度条拉回。这里在 InstFiles 页显示时创建一个同位置同风格的替代进度条（ID 1005，范围 0..30000），
;   进入安装段第一条指令时把原控件（ID 1004）改名 1010 并隐藏；解压改用 Nsis7z::ExtractWithCallback，
;   由回调按已完成/总字节把进度单调写入可见的替代控件（0..30000），NSIS 指令计数与 Nsis7z 内部写入只落
;   在隐藏的原控件上。customInstall 收尾时把可见控件置满 30000。控件创建失败时保留原控件行为。
;
; 安装模式（chisabotResolveInstallMode）：默认「仅为我安装」（HKCU /currentuser），向导里仍保留
; 「为所有用户安装」选项（HKLM /allusers）；静默运行（--updated /S、fullInstall /S --force-run）钉死
; 已有安装形态，永不跨模式，也不因残留的 HKLM 键触发 UAC。显式 All→Current 切换由 customPageAfterChangeDir
; 的无内容确认页卸载旧的全用户安装：已提权（High IL）直接 ExecWait，未提权（Medium）才 ExecShellWait runas
; 提权一次；成功后 Abort 跳过本页进入 InstFiles，失败/取消提示后回到目录页（DS-Bot dsbCheckInstDir 同款
; 「create 回调里 Abort 跳过页面」模式）。
!include "LogicLib.nsh"
!include "WinMessages.nsh"

!ifndef BUILD_UNINSTALLER
!include "getProcessInfo.nsh"
Var pid
Var chisabotIcon
Var chisabotDidPrune
Var chisabotProgressBar
Var chisabotProgressValue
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
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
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

; 按真实注册表（HKCU/HKLM 的 InstallLocation）重置 $hasPerUserInstallation / $hasPerMachineInstallation。
; 这两个变量被 multiUserUi 的 InstModeChange 用来决定 InstallMode 页说明文案（「已存在安装」/「全新安装」），
; 只有确实存在旧安装时才置 "1"，纯净环境必须保持 "0"。
!macro chisabotDetectExistingInstalls
  StrCpy $hasPerMachineInstallation "0"
  StrCpy $hasPerUserInstallation "0"
  ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R1 != ""
    StrCpy $hasPerUserInstallation "1"
  ${endIf}
  ReadRegStr $R1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R1 != ""
    StrCpy $hasPerMachineInstallation "1"
  ${endIf}
!macroend

; 安装模式归一化（唯一决策点，仅在 customInit 里调用一次，紧跟 initMultiUser 之后）：
;   A. 提权内部子进程：固定 All Users（只服务用户主动选择的全用户安装）；
;   B. 命令行显式 /allusers 或 /currentuser：按标志（has* 按真实注册表，仅静默 /allusers 强制
;      $hasPerMachineInstallation=1 以触发静默提权；/currentuser 清零 $hasPerMachineInstallation 防误提权）；
;   C. 静默运行：HKCU 有安装 → per-user（并清零 $hasPerMachineInstallation，避免触发 UAC_RunElevated）；
;      HKCU 无、HKLM 有 → per-machine；都没有 → per-user（has* 均保持 "0"）；
;   D. 交互式向导：一律先按 per-user（首屏默认勾选「仅为我安装」，即使 HKLM 有残留键），
;      但 $hasPerUserInstallation / $hasPerMachineInstallation 保留按真实注册表算出的值，
;      纯净首屏文案显示「全新安装」而不是「已存在安装」。
; 四个分支互斥，同一时刻只走一支。
!macro chisabotResolveInstallMode
  !ifndef INSTALL_MODE_PER_ALL_USERS
    ${if} ${UAC_IsInnerInstance}
    ${andIf} ${UAC_IsAdmin}
      !insertmacro setInstallModePerAllUsers
      Goto chisabotResolveModeDone
    ${endIf}

    ${GetParameters} $R0
    StrCpy $R2 ""
    ${GetOptions} $R0 "/allusers" $R1
    ${ifNot} ${Errors}
      StrCpy $R2 "allusers"
    ${endIf}
    ${GetOptions} $R0 "/currentuser" $R1
    ${ifNot} ${Errors}
      ${if} $R2 == "allusers"
        StrCpy $R2 "both"
      ${else}
        StrCpy $R2 "currentuser"
      ${endIf}
    ${endIf}

    ${if} $R2 == "allusers"
      !insertmacro setInstallModePerAllUsers
      !insertmacro chisabotDetectExistingInstalls
      ${if} ${Silent}
        StrCpy $hasPerMachineInstallation "1"
      ${endIf}
      Goto chisabotResolveModeDone
    ${endIf}
    ${if} $R2 == "currentuser"
      !insertmacro setInstallModePerUser
      !insertmacro chisabotDetectExistingInstalls
      StrCpy $hasPerMachineInstallation "0"
      Goto chisabotResolveModeDone
    ${endIf}
    ${if} $R2 == "both"
      DetailPrint "Both /allusers and /currentuser were given; installing for the current user only."
      !insertmacro setInstallModePerUser
      !insertmacro chisabotDetectExistingInstalls
      StrCpy $hasPerMachineInstallation "0"
      Goto chisabotResolveModeDone
    ${endIf}

    ${if} ${Silent}
      ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $R1 != ""
        !insertmacro setInstallModePerUser
        StrCpy $hasPerMachineInstallation "0"
        StrCpy $hasPerUserInstallation "1"
        Goto chisabotResolveModeDone
      ${endIf}
      ReadRegStr $R1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $R1 != ""
        !insertmacro setInstallModePerAllUsers
        StrCpy $hasPerMachineInstallation "1"
        StrCpy $hasPerUserInstallation "0"
        Goto chisabotResolveModeDone
      ${endIf}
      !insertmacro setInstallModePerUser
      StrCpy $hasPerMachineInstallation "0"
      StrCpy $hasPerUserInstallation "0"
      Goto chisabotResolveModeDone
    ${endIf}

    !insertmacro setInstallModePerUser
    chisabotResolveModeDone:
  !endif
!macroend

; 改名迁移（ChisaBot PC → ChisaBot，0.1.129）+ 安装模式归一化。
; 顺序：先卸旧名 → chisabotResolveInstallMode 确定最终 $INSTDIR / SHELL_CONTEXT → 再做依赖
; $installMode/$INSTDIR 的历史 devtools 裁剪。
!macro customInit
  StrCpy $chisabotProgressBar 0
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
  !ifndef BUILD_UNINSTALLER
    !insertmacro chisabotResolveInstallMode
    ; UAC 提权后的全用户安装子进程会跳过 installSection.nsh 中的 CHECK_APP_RUNNING，
    ; 在此处提前清理历史遗留的无用 devtools 超长目录（仅在 exe 与 app.asar 均未占用时执行）。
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
    ; SHCNE_UPDATEITEM = 0x2000, SHCNF_PATHW | SHCNF_FLUSHNOWAIT = 0x0005 | 0x3000
    System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x3005, w "${LINK}", i 0)'
  ${endIf}
!macroend

; 进度条/阶段文案平台胶水（NSIS 原生控件，不改样式与布局）：
;   - chisabotInstFilesShow：InstFiles 页 SHOW 时按原进度条几何与样式创建可见替代控件（ID 1005），
;     范围 0..30000，并把控件句柄存进 $chisabotProgressBar（CreateWindowExW 的 .r0 输出在 $0）；
;   - chisabotPrepareProgress：进入安装段第一条指令时，把原控件（ID 1004）改名 1010 并隐藏，
;     重置可见替代控件刻度与单调计数（不改替代控件 ID，避免依赖 GetDlgItem 的旧控件映射）；
;   - chisabotExtractProgress：Nsis7z::ExtractWithCallback 回调，把已完成/总字节映射到 0..30000
;     并只在大于上次值时写入可见替代控件（单调不回跳）；
;   - chisabotSetStageText：更新进度条上方状态文本（ID 1006）。
!macro chisabotDefineProgressGlue
  !ifndef BUILD_UNINSTALLER
    Function chisabotInstFilesShow
      Push $0
      Push $1
      Push $2
      Push $3
      Push $4
      Push $5
      Push $R0
      StrCpy $chisabotProgressBar 0
      StrCmp $HWNDPARENT "" chisabotInstFilesShowDone
      StrCmp $HWNDPARENT "0" chisabotInstFilesShowDone
      FindWindow $R0 "#32770" "" $HWNDPARENT
      StrCmp $R0 "" chisabotInstFilesShowDone
      GetDlgItem $0 $R0 1004
      StrCmp $0 "" chisabotInstFilesShowDone
      System::Alloc 16
      Pop $1
      System::Call 'user32::GetWindowRect(p $0, p $1) i .r2'
      System::Call 'user32::MapWindowPoints(p 0, p $R0, p $1, i 2) i .r2'
      System::Call '*$1(i .r2, i .r3, i .r4, i .r5)'
      System::Free $1
      IntOp $4 $4 - $2
      IntOp $5 $5 - $3
      System::Call 'user32::GetWindowLongW(p $0, i -16) i .r1'
      System::Call 'user32::CreateWindowExW(i 0, w "msctls_progress32", w "", i $1, i $2, i $3, i $4, i $5, p $R0, p 1005, p 0, p 0) p .r0'
      StrCpy $chisabotProgressBar $0
      StrCpy $chisabotProgressValue 0
      StrCmp $chisabotProgressBar "0" chisabotInstFilesShowDone
      StrCmp $chisabotProgressBar "" chisabotInstFilesShowDone
      SendMessage $chisabotProgressBar ${PBM_SETRANGE32} 0 30000
      SendMessage $chisabotProgressBar ${PBM_SETPOS} 0 0
      chisabotInstFilesShowDone:
      Pop $R0
      Pop $5
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
    FunctionEnd

    Function chisabotExtractProgress
      Pop $R8
      Pop $R9
      ${If} $chisabotProgressBar != 0
      ${AndIf} $R9 != 0
        System::Int64Op $R8 * 30000
        Pop $R7
        System::Int64Op $R7 / $R9
        Pop $R7
        ${If} $R7 < 0
          StrCpy $R7 0
        ${endIf}
        ${If} $R7 > 30000
          StrCpy $R7 30000
        ${endIf}
        ${If} $R7 > $chisabotProgressValue
          StrCpy $chisabotProgressValue $R7
          SendMessage $chisabotProgressBar ${PBM_SETPOS} $chisabotProgressValue 0
        ${endIf}
      ${endIf}
    FunctionEnd
  !endif
!macroend

!macro chisabotPrepareProgress
  ${If} $chisabotProgressBar != 0
  ${AndIf} $HWNDPARENT != 0
    Push $0
    Push $1
    FindWindow $0 "#32770" "" $HWNDPARENT
    ${If} $0 != 0
      GetDlgItem $1 $0 1004
      ${If} $1 != 0
        System::Call 'user32::SetWindowLongW(p $1, i -12, i 1010)'
        ShowWindow $1 0
        StrCpy $chisabotProgressValue 0
        SendMessage $chisabotProgressBar ${PBM_SETRANGE32} 0 30000
        SendMessage $chisabotProgressBar ${PBM_SETPOS} 0 0
      ${EndIf}
    ${EndIf}
    Pop $1
    Pop $0
  ${EndIf}
!macroend

!macro chisabotSetStageText TEXT
  ${If} $HWNDPARENT != 0
    Push $0
    Push $1
    FindWindow $0 "#32770" "" $HWNDPARENT
    ${If} $0 != 0
      GetDlgItem $1 $0 1006
      ${If} $1 != 0
        SendMessage $1 ${WM_SETTEXT} 0 "STR:${TEXT}"
      ${EndIf}
    ${EndIf}
    Pop $1
    Pop $0
  ${EndIf}
!macroend

; Nsis7z 插件不回传错误码：解压后校验关键产物，缺失即报错退出（不再有 7z-out / CopyFiles 重试循环）。
!macro chisabotVerifyExtracted
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
    DetailPrint "Extraction failed: $INSTDIR"
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(chisabotExtractFailed)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

; 显式 All Users → 仅为我安装：无内容确认页（create 回调里 Abort = 跳过本页；成功后直接进入 InstFiles）。
; 已提权（High IL / UAC 管理员）直接用 ExecWait 静默卸载旧全用户安装；仅未提权（Medium 交互）才用
; ExecShellWait "runas" 弹一次 UAC。旧卸载器失败/取消时保持旧安装完好，提示后回到目录页，不卡死。
!macro chisabotDefineCrossModeCleanup
  !ifndef BUILD_UNINSTALLER
    Function chisabotCrossModeCleanupPage
      ${If} ${isUpdated}
      ${OrIf} ${Silent}
      ${OrIf} $installMode != "CurrentUser"
        Abort
      ${EndIf}
      ReadRegStr $R0 HKLM "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      ${If} $R0 == ""
        Abort
      ${EndIf}
      ReadRegStr $R1 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
      ${If} $R1 == ""
        Abort
      ${EndIf}
      ${IfNot} ${FileExists} "$R1\${UNINSTALL_FILENAME}"
        Abort
      ${EndIf}
      DetailPrint "ChisaBot cross-mode cleanup: found per-machine installation at $R1"
      MessageBox MB_YESNO|MB_ICONQUESTION "$(chisabotCrossModeConfirm)" /SD IDNO IDNO chisabotCrossModeDeclined
      DetailPrint "ChisaBot cross-mode cleanup: user confirmed; removing per-machine installation"
      ${If} ${UAC_IsAdmin}
        ClearErrors
        ExecWait '"$R1\${UNINSTALL_FILENAME}" /S /allusers _?=$R1' $0
        ${If} ${Errors}
          StrCpy $R2 "$(chisabotCrossModeFailedLaunch)"
          Goto chisabotCrossModeFailed
        ${EndIf}
        DetailPrint "ChisaBot cross-mode cleanup: old uninstaller exit code=$0"
        ${If} $0 != "0"
          StrCpy $R2 "$(chisabotCrossModeFailedExitCode)$0"
          Goto chisabotCrossModeFailed
        ${EndIf}
      ${Else}
        ClearErrors
        ExecShellWait "runas" "$R1\${UNINSTALL_FILENAME}" '/S /allusers _?=$R1' SW_HIDE
        ${If} ${Errors}
          StrCpy $R2 "$(chisabotCrossModeFailedLaunch)"
          Goto chisabotCrossModeFailed
        ${EndIf}
        DetailPrint "ChisaBot cross-mode cleanup: elevated uninstaller finished"
      ${EndIf}
      ReadRegStr $R2 HKLM "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      ${If} $R2 != ""
        DetailPrint "ChisaBot cross-mode cleanup: HKLM UninstallString still present"
        StrCpy $R2 "$(chisabotCrossModeFailedKey)"
        Goto chisabotCrossModeFailed
      ${EndIf}
      ReadRegStr $R2 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
      ${If} $R2 != ""
        DetailPrint "ChisaBot cross-mode cleanup: HKLM InstallLocation still present"
        StrCpy $R2 "$(chisabotCrossModeFailedKey)"
        Goto chisabotCrossModeFailed
      ${EndIf}
      DetailPrint "ChisaBot cross-mode cleanup: old per-machine installation removed"
      Abort

      chisabotCrossModeDeclined:
        DetailPrint "ChisaBot cross-mode cleanup: user declined"
        SendMessage $HWNDPARENT 0x408 -1 0
        Abort

      chisabotCrossModeFailed:
        DetailPrint "ChisaBot cross-mode cleanup failed: $R2"
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(chisabotCrossModeFailed)$\r$\n$R2" /SD IDOK
        SendMessage $HWNDPARENT 0x408 -1 0
        Abort
    FunctionEnd
  !endif
!macroend

!macro customPageAfterChangeDir
  !ifndef BUILD_UNINSTALLER
    Page custom chisabotCrossModeCleanupPage
  !endif
!macroend

!macro customHeader
  !ifdef LANG_SIMPCHINESE
    LangString chisabotStageExtract ${LANG_SIMPCHINESE} "正在写入程序文件…"
    LangString chisabotStageConfigure ${LANG_SIMPCHINESE} "正在配置应用与快捷方式…"
    LangString chisabotStageFinish ${LANG_SIMPCHINESE} "正在完成安装…"
    LangString chisabotExtractFailed ${LANG_SIMPCHINESE} "写入程序文件失败，请检查磁盘空间后重试。"
    LangString chisabotCrossModeConfirm ${LANG_SIMPCHINESE} "检测到本机已为所有用户安装过 ChisaBot。$\r$\n改为仅为我安装需要先移除全用户安装（不会删除你的个人数据），是否继续？"
    LangString chisabotCrossModeFailed ${LANG_SIMPCHINESE} "移除全用户安装失败或已取消，请重试或先手动卸载「为所有用户安装」的 ChisaBot。"
    LangString chisabotCrossModeFailedLaunch ${LANG_SIMPCHINESE} "无法启动旧卸载程序（可能取消了提权）。"
    LangString chisabotCrossModeFailedExitCode ${LANG_SIMPCHINESE} "旧卸载程序退出码："
    LangString chisabotCrossModeFailedKey ${LANG_SIMPCHINESE} "旧全用户安装的注册表信息仍然存在。"
  !endif
  !ifdef LANG_ENGLISH
    LangString chisabotStageExtract ${LANG_ENGLISH} "Extracting program files…"
    LangString chisabotStageConfigure ${LANG_ENGLISH} "Configuring app and shortcuts…"
    LangString chisabotStageFinish ${LANG_ENGLISH} "Finishing installation…"
    LangString chisabotExtractFailed ${LANG_ENGLISH} "Failed to write program files. Check free disk space and try again."
    LangString chisabotCrossModeConfirm ${LANG_ENGLISH} "ChisaBot was previously installed for all users.$\r$\nInstalling for me only requires removing the all-users installation first (your personal data is kept). Continue?"
    LangString chisabotCrossModeFailed ${LANG_ENGLISH} "Could not remove the all-users installation (cancelled or failed). Try again, or uninstall the all-users ChisaBot manually first."
    LangString chisabotCrossModeFailedLaunch ${LANG_ENGLISH} "Could not start the old uninstaller (elevation may have been cancelled)."
    LangString chisabotCrossModeFailedExitCode ${LANG_ENGLISH} "Old uninstaller exit code: "
    LangString chisabotCrossModeFailedKey ${LANG_ENGLISH} "The old all-users installation registry entries are still present."
  !endif
  !insertmacro chisabotDefineProgressGlue
  !insertmacro chisabotDefineCrossModeCleanup
!macroend

!macro customInstall
  !insertmacro chisabotFindIcon
  !insertmacro chisabotRefreshLink "$newDesktopLink"
  !insertmacro chisabotRefreshLink "$newStartMenuLink"
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x3005, w "$appExe", i 0)'
  ; SHCNE_ASSOCCHANGED = 0x08000000, SHCNF_IDLIST | SHCNF_FLUSHNOWAIT = 0x3000
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x3000, i 0, i 0)'
  ${if} ${FileExists} "$SYSDIR\ie4uinit.exe"
    Exec '"$SYSDIR\ie4uinit.exe" -show'
  ${endIf}
  !insertmacro chisabotSetStageText "$(chisabotStageFinish)"
  ${If} $chisabotProgressBar != 0
    StrCpy $chisabotProgressValue 30000
    SendMessage $chisabotProgressBar ${PBM_SETRANGE32} 0 30000
    SendMessage $chisabotProgressBar ${PBM_SETPOS} 30000 0
  ${EndIf}
!macroend
