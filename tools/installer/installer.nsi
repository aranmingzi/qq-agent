; ============================================================================
; QQ Agent - Windows 安装器 (NSIS 3.x / Unicode)
;
; per-user 安装: RequestExecutionLevel user, 默认 %LOCALAPPDATA%\Programs\QQAgent
;
; 版本化安装布局（2026-11-03）：
;   $INSTDIR\runtime\electron\        共享运行时（每版共用，不随版本复制）
;   $INSTDIR\versions\<版本>\app\      该版本的程序（约 10MB）
;   $INSTDIR\launcher\                 启动器（指针解析 / 健康检查 / 失败回退）
;   $INSTDIR\data\  $INSTDIR\snowluma\  用户数据与协议端（升级保留）
;   $INSTDIR\current.json $INSTDIR\install.json   指针
;
; 三条铁律（学 Estrella tools/install-commit.mjs）：
;   ① 只复制不 rename：先 File 到位，再切指针；绝不在加载路径上挪目录
;   ② 指针最后写：安装中断时 current.json 仍指旧版 —— 半装完不会指到坏版本
;   ③ 升级先停应用：运行时目录被占用时连 rename 都是 EPERM
;
; 编译参数: -DAPP_VERSION -DAPP_BUILD_AT -DAPP_SRC -DOUT_FILE -DASSET_DIR
; ============================================================================

Unicode true

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef APP_BUILD_AT
  !define APP_BUILD_AT ""
!endif
!ifndef APP_SRC
  !define APP_SRC "..\..\dist-installer\app"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "..\..\dist-installer\QQagent-Setup-${APP_VERSION}.exe"
!endif
!ifndef ASSET_DIR
  !define ASSET_DIR "."
!endif

!define APP_NAME      "QQ Agent"
!define APP_EXE       "QQ Agent.exe"
; 运行时目录与程序目录分开：更新只换 versions\<v>，运行时原地不动。
!define APP_RUNTIME   "runtime\electron"
!define APP_EXE_FILE  "$INSTDIR\${APP_RUNTIME}\${APP_EXE}"
!define APP_LAUNCHER  "$INSTDIR\launcher\QQAgent.vbs"
!define APP_WSCRIPT   "$SYSDIR\wscript.exe"
!define APP_PUBLISHER "白光 (liuyuyu599com-svg)"
!define APP_REGKEY    "Software\QQAgent"
!define APP_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\QQAgent"
!define MAX_PATH_LEN  150

!define ASSET_ICO     "${ASSET_DIR}\qqagent.ico"
!define ASSET_UNICO   "${ASSET_DIR}\uninstall.ico"
!define ASSET_WELCOME "${ASSET_DIR}\welcome.bmp"
!define ASSET_HEADER  "${ASSET_DIR}\header.bmp"

Name "${APP_NAME}"
BrandingText "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\QQAgent"
InstallDirRegKey HKCU "${APP_REGKEY}" "InstallPath"

RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
CRCCheck on
XPStyle on
ManifestDPIAware true

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName"      "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription"  "QQ Agent 安装程序"
VIAddVersionKey /LANG=2052 "CompanyName"      "${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "LegalCopyright"   "MIT License (c) 2026 ${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileVersion"      "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion"   "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "OriginalFilename" "QQagent-Setup-${APP_VERSION}.exe"

Var PreserveKeep
Var PreserveCheckbox
Var PreservePageDialog
Var PrevVersion
; 这次安装是否有权接管桌面图标 / 开始菜单 / 注册表（见 Function DecideRegistration）。
Var IsRegistered
; 注册表里记着的旧安装根（只用于提示文案）。
Var RegInstallPath

!define MUI_ABORTWARNING
!define MUI_ICON   "${ASSET_ICO}"
!define MUI_UNICON "${ASSET_UNICO}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "${ASSET_HEADER}"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${ASSET_WELCOME}"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${ASSET_WELCOME}"

!define MUI_WELCOMEPAGE_TITLE "安装 QQ Agent"
!define MUI_WELCOMEPAGE_TEXT "$\r$\n这个向导会把 QQ Agent 装到你的电脑上。$\r$\n$\r$\n- 装好后桌面会有图标，双击就能用。$\r$\n- 不需要管理员权限，装在当前用户目录里。$\r$\n- 第一次使用前，请先用小号登录 PC 版 QQ，并准备好自己的 API Key。$\r$\n- 升级安装会保留你的配置、聊天记录与记忆。$\r$\n$\r$\n点「下一步」继续。"

!define MUI_DIRECTORYPAGE_TEXT_TOP "把 QQ Agent 装在下面这个目录。$\r$\n$\r$\n建议保持默认（在你的用户目录里，不需要管理员权限）。如果换到别的盘，完整路径不要超过 ${MAX_PATH_LEN} 个字符。"

!define MUI_FINISHPAGE_TITLE "QQ Agent 装好了"
!define MUI_FINISHPAGE_TEXT "QQ Agent ${APP_VERSION} 已安装到：$\r$\n$INSTDIR$\r$\n$\r$\n第一次启动后会自动打开控制台：先扫码登录协议端，再填群号和 API Key，点「一键启动」。$\r$\n$\r$\n卸载默认保留你的配置与聊天记录；想彻底删除请在卸载时勾选删除数据。"
!define MUI_FINISHPAGE_RUN "${APP_LAUNCHER}"
!define MUI_FINISHPAGE_RUN_TEXT "现在启动 QQ Agent"
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchInstalledApp
!define MUI_FINISHPAGE_SHOWREADME "$INSTDIR\README.html"
!define MUI_FINISHPAGE_SHOWREADME_TEXT "打开使用说明（README.html）"
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED

!define MUI_UNCONFIRMPAGE_TEXT_TOP "准备卸载 QQ Agent。$\r$\n$\r$\n下一步会让你选是否连数据一起删。不确定就保留，重装后还能接着用。"
!define MUI_UNFINISHPAGE_NOAUTOCLOSE

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
UninstPage custom un.PreservePageCreate un.PreservePageLeave
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

LangString DESC_CORE      ${LANG_SIMPCHINESE} "程序本体（含协议端 NapCat 与全部依赖）。必装。"
LangString DESC_DESKTOP   ${LANG_SIMPCHINESE} "在桌面放一个 QQ Agent 图标。"
LangString DESC_STARTMENU ${LANG_SIMPCHINESE} "在开始菜单建一个文件夹，含启动、使用说明与卸载。"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "QQ Agent 是 64 位程序，当前系统是 32 位 Windows，装不了。"
    Abort
  ${EndIf}

  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONEXCLAMATION|MB_YESNO "QQ Agent 需要 Windows 10 或更高版本，当前系统更老，装上也大概率起不来。$\r$\n$\r$\n仍然继续安装吗？" IDYES +2
    Abort
  ${EndIf}

  ; 只有用户没指定目录时才沿用上次的安装根（升级就地覆盖）。
  ; 判据是 $INSTDIR 还是不是默认值：/D= 与目录页都会先把它改掉，
  ; 无条件用注册表覆盖会静默吃掉用户的 /D= —— 表现是"装到别处"。
  ${If} $INSTDIR == "$LOCALAPPDATA\Programs\QQAgent"
    ReadRegStr $0 HKCU "${APP_REGKEY}" "InstallPath"
    ${If} $0 != ""
      StrCpy $INSTDIR $0
    ${EndIf}
  ${EndIf}

  ; ---------------------------------------------------------------------------
  ; 谁有权改"HKCU 里的那套指针 + 桌面图标 + 开始菜单"（2026-11-02 事故后加）。
  ;
  ; 事故：拿完整包在 %TEMP%\qqagent-rename-probe 里跑安装测试，安装器无条件
  ; WriteRegStr InstallPath / 无条件 CreateShortCut $DESKTOP\QQ Agent.lnk。
  ; 结果是：桌面图标、开始菜单、卸载注册表全被指到临时目录；临时目录一删，
  ; 用户桌面上那个 QQ Agent 就彻底打不开了 —— 真实安装在 %LOCALAPPDATA% 里好好的。
  ;
  ; 闸门逻辑见 Function DecideRegistration：只有"默认目录 / 就地升级 / 首次安装"
  ; 这三种情况才接管全局身份，否则本次装成旁观者（文件照装，不碰注册表与快捷方式）。
  ; ---------------------------------------------------------------------------
  Call DecideRegistration

  ; 旁观者模式在交互安装时要说清楚，否则用户会以为"装完了却找不到图标"。
  ${If} $IsRegistered == "0"
    ${IfNot} ${Silent}
      MessageBox MB_ICONINFORMATION|MB_OK "这次会装到：$\r$\n$INSTDIR$\r$\n$\r$\n这台机器上已经有一个 QQ Agent（在 $RegInstallPath），所以本次安装不会改动$\r$\n桌面图标、开始菜单和卸载登记 —— 那些还是原来那一套，免得把能用的安装指坏。$\r$\n$\r$\n想升级那个已有的安装：直接运行它的安装程序，或用补丁包。$\r$\n想接管桌面图标：先卸载旧的，或把安装目录写回 $LOCALAPPDATA\Programs\QQAgent。"
    ${EndIf}
  ${EndIf}
FunctionEnd

; 判定本次安装能不能接管全局身份。读 $INSTDIR，写 $IsRegistered（"0"/"1"），
; 顺带把注册表里记着的旧安装根放进 $RegInstallPath 供提示文案使用。
; .onInit 调一次用于提前提示，SEC_CORE 开头再调一次 ——
; 目录页可以把 $INSTDIR 改掉，最终生效的必须是最后一次判定。
Function DecideRegistration
  StrCpy $IsRegistered "0"
  ReadRegStr $RegInstallPath HKCU "${APP_REGKEY}" "InstallPath"

  ${If} $INSTDIR == "$LOCALAPPDATA\Programs\QQAgent"
    StrCpy $IsRegistered "1"
  ${ElseIf} $RegInstallPath == ""
    ; 注册表里没有任何安装记录 = 第一次装，接管是正确行为。
    StrCpy $IsRegistered "1"
  ${ElseIf} $RegInstallPath == "$INSTDIR"
    ; 目标就是注册表里登记的那个根 = 在自己身上重装/修复，身份本来就是我的。
    ; 这条不能少：装坏的机器上 runtime 或 current.json 可能已经缺了，
    ; 单靠下面的"文件齐不齐"会把修复安装误判成旁观者，越修越坏。
    StrCpy $IsRegistered "1"
  ${ElseIf} ${FileExists} "$INSTDIR\${APP_RUNTIME}\${APP_EXE}"
    ; 目标目录里已经有一整套完整安装 = 就地升级，身份本来就该跟着走。
    ${If} ${FileExists} "$INSTDIR\current.json"
      StrCpy $IsRegistered "1"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function .onVerifyInstDir
  StrLen $0 "$INSTDIR"
  ${If} $0 > ${MAX_PATH_LEN}
    Abort
  ${EndIf}
  ${If} $INSTDIR == ""
    Abort
  ${EndIf}
FunctionEnd

; 写一个 JSON 指针文件（NSIS 没有 JSON 库，字段少到可以手写）。
; $0 = 目标文件, $1 = current, $2 = previous（空串 = null）
Function WritePointerFiles
  FileOpen $3 "$0" w
  FileWrite $3 "{$\r$\n  $\"schema$\": 1,$\r$\n  $\"current$\": $\"$1$\",$\r$\n  $\"previous$\": "
  ${If} $2 == ""
    FileWrite $3 "null"
  ${Else}
    FileWrite $3 "$\"$2$\""
  ${EndIf}
  FileWrite $3 ",$\r$\n  $\"health$\": $\"pending$\",$\r$\n  $\"failures$\": 0,$\r$\n  $\"updatedAt$\": $\"${APP_BUILD_AT}$\"$\r$\n}$\r$\n"
  FileClose $3
FunctionEnd

; 写 install.json：只放布局元信息。installRoot 故意不写 ——
; 安装根里全是反斜杠，NSIS 手写 JSON 转义容易出错；安装根由启动器/diag 从自身路径推导。
Function WriteInstallJson
  FileOpen $3 "$0" w
  FileWrite $3 "{$\r$\n  $\"schema$\": 1,$\r$\n  $\"appId$\": $\"com.qqagent.desktop$\",$\r$\n  $\"layout$\": $\"versioned$\",$\r$\n  $\"version$\": $\"${APP_VERSION}$\",$\r$\n  $\"installedAt$\": $\"${APP_BUILD_AT}$\"$\r$\n}$\r$\n"
  FileClose $3
FunctionEnd

Section "QQ Agent 主程序" SEC_CORE
  SectionIn RO

  ; 铁律③：升级先停应用。运行时目录被占用时，连 rename 都是 EPERM。
  ; 注意：按映像名杀，不按路径 —— 版本目录变了，路径也就变了。
  nsExec::ExecToLog 'taskkill /IM "${APP_EXE}" /F'
  Pop $0
  Sleep 600

  ; 目录页可能把 $INSTDIR 改过，所以身份判定要在真正落盘前重算一次 ——
  ; .onInit 那次只负责提前给用户提示，最终生效的必须是这里的结论。
  Call DecideRegistration

  ; 上一版是哪一版？同版本重装时不能把"同名"当成可以回退的旧版。
  ReadRegStr $PrevVersion HKCU "${APP_REGKEY}" "Version"
  ${If} $PrevVersion == "${APP_VERSION}"
    StrCpy $PrevVersion ""
  ${ElseIf} $PrevVersion != ""
    IfFileExists "$INSTDIR\versions\$PrevVersion\app\package.json" +2 0
      StrCpy $PrevVersion ""
  ${EndIf}

  ; 同版本重装：先清掉同一个版本目录，免得旧文件残留（File 只覆盖同名文件，不删多余文件）。
  RMDir /r "$INSTDIR\versions\${APP_VERSION}"

  ; ---------------------------------------------------------------------------
  ; 用户数据保护（2026-11-03 重写。旧实现有实测事故，别再改回去）
  ;
  ; 旧实现把 data / snowluma\config / snowluma\logs 等 Rename 到 _qqagent_preserve，
  ; 装完再 Rename 回来。两个致命点：
  ;   ① Rename 目录遇到占用（napcat 子进程还捏着 logs、杀软扫描中）会静默失败 ——
  ;      NSIS 的 Rename 不返回错误。失败之后载荷里的出厂 data\config.json 就把用户的
  ;      配置（API Key / masterQQ / 人设 / 记忆）覆盖成空种子。
  ;   ② 还原段是 IfFileExists + 相对跳转，preserve 目录一旦缺失，整段检查会一起跳过去。
  ;
  ; 新实现不用 Rename，改成两趟 + SetOverwrite：
  ;   第一趟 off：整棵载荷落位，但只补缺不覆盖。
  ;              新装 = 目标为空 → 全部落位（含出厂种子）；
  ;              升级 = 同名文件跳过 → 用户数据天然保住，新增配置文件照样补上。
  ;   第二趟 on ：程序区强制刷新，保证升级真的换了代码（不会因为 off 冻住旧程序）。
  ; 覆盖开关本身就是保护，不依赖任何会静默失败的 Rename。
  ; ---------------------------------------------------------------------------

  ; 第一趟：整棵树，只补缺。
  ; SetOverwrite off = 目标已存在就跳过，不存在才落位。新装时目标为空 → 全部落位
  ; （含出厂种子 config.json）；升级时同名文件被跳过 → 用户的 data\config.json、
  ; 记忆、日记、snowluma\config\onebot11.json 天然保住。不依赖任何 Rename。
  SetOverwrite off
  SetOutPath "$INSTDIR"
  File /r "${APP_SRC}\*.*"

  ; 第二趟：程序区强制刷新，保证升级真的换了代码（第一趟的 off 不会冻住它们）。
  ;
  ; /x 的实测语义（NSIS 3.x，probe7/8/9/10 四组探针）：
  ;   裸目录名 "config"        → 在整个递归树的**任意深度**匹配（连 node_modules/x/config 也排）
  ;   带层级 "snowluma\config" → **完全不生效**，什么都不会被排除
  ;   带层级 + 通配 "data\*.*"  → 同样不生效
  ; 所以这里只能用裸名，并把断言放在构建期：make-installer 会检查 snowluma 树下
  ; 不存在嵌套的 config / logs / cache，否则 /x 会把程序文件一起排掉。
  ; 见 tools/make-installer.mjs 的 assertSnowlumaUserDirs()。
  SetOverwrite on
  SetOutPath "$INSTDIR"
  File /r "${APP_SRC}\launcher\*.*"
  File /r "${APP_SRC}\runtime\*.*"
  File /r "${APP_SRC}\versions\*.*"
  File /r /x "config" /x "logs" /x "cache" "${APP_SRC}\snowluma\*.*"
  File "${APP_SRC}\BUILD-INFO.txt"
  File "${APP_SRC}\LICENSE"
  File "${APP_SRC}\README.html"
  File "${APP_SRC}\THIRD-PARTY-NOTICES.md"
  File "${APP_SRC}\install.json"
  ; 载荷清单必须跟着版本走，否则 verify-payload / diag 会拿旧清单核对新文件。
  File "${APP_SRC}\payload-manifest.json"
  File "${APP_SRC}\payload-manifest.json.sig"
  ; config.example.json 是只读参考（对照全部键用），不是用户资产，跟着版本刷新。
  SetOutPath "$INSTDIR\data"
  File "${APP_SRC}\data\config.example.json"
  SetOutPath "$INSTDIR"
  ; data\ 其余文件与 current.json 故意不在这里铺：
  ;   data\       = 用户资产，只走第一趟的 off（新装补种子，升级保原样）
  ;   current.json = 指针，下面 Call WritePointerFiles 最后写（铁律②）
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 铁律②：指针最后写。上面任何一步崩了，current.json 还指着旧版本。
  StrCpy $0 "$INSTDIR\current.json"
  StrCpy $1 "${APP_VERSION}"
  ; $2 = 可回退的上一版。没传的话 $2 是函数里残留的旧值，
  ; 指针会写成 previous:null —— 启动器就永远没有回退目标（实测踩过）。
  StrCpy $2 "$PrevVersion"
  Call WritePointerFiles
  StrCpy $0 "$INSTDIR\install.json"
  Call WriteInstallJson

  ; ---------------------------------------------------------------------------
  ; 注册表与"系统里这个应用是谁"绑在一起，所以只有接管模式才能写。
  ; 旁观者模式下写了 InstallPath，就等于把别人的安装登记改指到本次目录 ——
  ; 2026-11-02 那次事故正是这么把用户桌面图标指死到临时目录的。
  ; ---------------------------------------------------------------------------
  ${If} $IsRegistered == "1"
    WriteRegStr HKCU "${APP_REGKEY}" "InstallPath" "$INSTDIR"
    WriteRegStr HKCU "${APP_REGKEY}" "Version" "${APP_VERSION}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayName" "${APP_NAME}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "Publisher" "${APP_PUBLISHER}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayIcon" "${APP_EXE_FILE}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${APP_UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
    WriteRegDWORD HKCU "${APP_UNINSTKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${APP_UNINSTKEY}" "NoRepair" 1

    ; GetSize 的输出顺序：$0=体积（KB，因 /S=0K）、$1=文件数、$2=文件夹数。
    ; EstimatedSize 要的是 KB 体积，用 $0；误用 $1 会写成文件数。
    ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
    WriteRegDWORD HKCU "${APP_UNINSTKEY}" "EstimatedSize" "$0"
  ${Else}
    ; 旁观者模式下也把 Version 记在自己的 install.json 里（上面已写），
    ; 但绝不能写 HKCU —— 那会让控制面板里的 QQ Agent 指向本目录。
    DetailPrint "旁观者安装：不改动 HKCU 里的 QQ Agent 登记（既有安装在 $RegInstallPath）"
  ${EndIf}
SectionEnd

Section "桌面快捷方式" SEC_DESKTOP
  ; 快捷方式指向 wscript.exe + 启动器：双击走的是"解析指针 → 起进程 → 等健康"，
  ; 不是直接 Exec 程序本体。直接 Exec 会绕过健康检查与失败回退。
  ;
  ; 只有接管模式才碰桌面：旁观者模式下覆盖桌面图标 = 把用户能用的入口指到本次目录。
  ; 这正是 2026-11-02 事故的现场（桌面图标被指到 %TEMP% 下，临时目录一删就打不开）。
  ${If} $IsRegistered == "1"
    CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "${APP_WSCRIPT}" '"${APP_LAUNCHER}"' "${APP_EXE_FILE}" 0 SW_SHOWNORMAL "" "启动 ${APP_NAME}"
  ${Else}
    DetailPrint "旁观者安装：不改动桌面快捷方式"
  ${EndIf}
SectionEnd

Section "开始菜单快捷方式" SEC_STARTMENU
  ${If} $IsRegistered == "1"
    CreateDirectory "$SMPROGRAMS\${APP_NAME}"
    CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "${APP_WSCRIPT}" '"${APP_LAUNCHER}"' "${APP_EXE_FILE}" 0
    CreateShortCut "$SMPROGRAMS\${APP_NAME}\使用说明.lnk" "$INSTDIR\README.html" "" "$INSTDIR\README.html" 0
    CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0
  ${Else}
    DetailPrint "旁观者安装：不改动开始菜单"
  ${EndIf}
SectionEnd

Function LaunchInstalledApp
  Exec '"${APP_WSCRIPT}" "${APP_LAUNCHER}"'
FunctionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_CORE}      $(DESC_CORE)
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_DESKTOP}   $(DESC_DESKTOP)
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_STARTMENU} $(DESC_STARTMENU)
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /IM "${APP_EXE}" /F'
  Pop $0
  Sleep 600

  ; ---------------------------------------------------------------------------
  ; 这个卸载器有没有资格删"全局身份"？（2026-11-02 事故后加）
  ;
  ; 旁观者安装（装到非默认目录、且没接管注册表）也会生成自己的 Uninstall.exe。
  ; 它要是无条件删桌面图标和 HKCU 两个键，就变成了"卸载 A 却把 B 的入口删了"。
  ; 判据：注册表里记着的 InstallPath 是不是就是我这个目录 —— 是才算这套安装的主人。
  ; 不是主人就只清自己的目录，不碰快捷方式、不碰别人的登记。
  ; ---------------------------------------------------------------------------
  StrCpy $IsRegistered "0"
  ReadRegStr $0 HKCU "${APP_REGKEY}" "InstallPath"
  ${If} $0 == "$INSTDIR"
    StrCpy $IsRegistered "1"
  ${EndIf}

  ${If} $IsRegistered == "1"
    Delete "$DESKTOP\${APP_NAME}.lnk"
    Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
    Delete "$SMPROGRAMS\${APP_NAME}\使用说明.lnk"
    Delete "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk"
    RMDir "$SMPROGRAMS\${APP_NAME}"
    DeleteRegKey HKCU "${APP_UNINSTKEY}"
    DeleteRegKey HKCU "${APP_REGKEY}"
  ${Else}
    ; 只删自己这一份的开始菜单项（路径里带本次目录名，不会误伤别人）。
    DetailPrint "这套安装没有接管桌面与开始菜单，卸载时也不去动它们"
  ${EndIf}

  ; 先删指针：删到一半中断时，下次启动不会读到"指向已删版本"的 current.json。
  Delete "$INSTDIR\current.json"
  Delete "$INSTDIR\install.json"

  ; ---------------------------------------------------------------------------
  ; 🔴 语音包/引擎保护（2026-11-07 50GB 事故后加，改之前先读这段）
  ;
  ; 事故现场：engines/ 下 9 个 junction 还在，但它们指向的
  ;   gpt-sovits-models / diffsinger-hutao / background_music / rvc/models …
  ; 目录里**内容被清空**（目录还在、mtime 变了）。50GB 引擎与角色音色找不回来。
  ;
  ; 根因判定：junction 是重解析点，`RMDir /r "$INSTDIR"` 会跟进去把目标里的
  ; 内容一起删 —— 于是"卸载程序"删掉了 C:\QQAgent 里几个 GB 的角色音色。
  ; （Node 侧的 rmSync / cpSync 都实测过，不穿透重解析点，所以不是应用自己删的。）
  ;
  ; 对策：卸载时**不整删 $INSTDIR**，只按白名单逐个删已知子目录。
  ;       engines 不在名单里，它的 junction 一个都不会被遍历到。
  ;       白名单删完目录还在（空的 engines 壳），留着无害，用户想删自己删。
  ; 为什么不 Rename 到 TEMP：跨盘 Rename 直接失败，而用户完全可以把程序装在 D:。
  ; ---------------------------------------------------------------------------

  RMDir /r "$TEMP\qqagent-data-keep"
  ${If} $PreserveKeep == "1"
    ; 保留的是"用户的东西"：数据、协议端配置与日志、任务目录、工作区。
    ; 运行时与版本目录一律删掉 —— 它们能重装，用户的聊天记录不能。
    CreateDirectory "$TEMP\qqagent-data-keep"
    IfFileExists "$INSTDIR\data\*.*" 0 +2
      Rename "$INSTDIR\data" "$TEMP\qqagent-data-keep\data"
    IfFileExists "$INSTDIR\snowluma\config\*.*" 0 +3
      CreateDirectory "$TEMP\qqagent-data-keep\snowluma"
      Rename "$INSTDIR\snowluma\config" "$TEMP\qqagent-data-keep\snowluma\config"
    IfFileExists "$INSTDIR\snowluma\logs\*.*" 0 +3
      CreateDirectory "$TEMP\qqagent-data-keep\snowluma"
      Rename "$INSTDIR\snowluma\logs" "$TEMP\qqagent-data-keep\snowluma\logs"
    IfFileExists "$INSTDIR\dsh-work\*.*" 0 +2
      Rename "$INSTDIR\dsh-work" "$TEMP\qqagent-data-keep\dsh-work"
    IfFileExists "$INSTDIR\workspace\*.*" 0 +2
      Rename "$INSTDIR\workspace" "$TEMP\qqagent-data-keep\workspace"
    ; 只删白名单里的子目录，绝不 RMDir /r 整个安装根 —— engines 下的 junction
    ; 一旦被递归遍历，就会删进用户保存语音包的真实目录里（11-07 事故）。
    RMDir /r "$INSTDIR\runtime"
    RMDir /r "$INSTDIR\versions"
    RMDir /r "$INSTDIR\launcher"
    RMDir /r "$INSTDIR\snowluma"
    RMDir /r "$INSTDIR\dsh-work"
    RMDir /r "$INSTDIR\node_modules"
    Delete "$INSTDIR\*.json"
    Delete "$INSTDIR\*.txt"
    Delete "$INSTDIR\*.md"
    Delete "$INSTDIR\*.html"
    Delete "$INSTDIR\*.exe"
    Delete "$INSTDIR\*.dll"
    Delete "$INSTDIR\*.vbs"
    ; engines 空壳留着：里面是 junction，删目录本身也可能带走链接
    CreateDirectory "$INSTDIR"
    IfFileExists "$TEMP\qqagent-data-keep\data\*.*" 0 +2
      Rename "$TEMP\qqagent-data-keep\data" "$INSTDIR\data"
    IfFileExists "$TEMP\qqagent-data-keep\snowluma\config\*.*" 0 +3
      CreateDirectory "$INSTDIR\snowluma"
      Rename "$TEMP\qqagent-data-keep\snowluma\config" "$INSTDIR\snowluma\config"
    IfFileExists "$TEMP\qqagent-data-keep\snowluma\logs\*.*" 0 +3
      CreateDirectory "$INSTDIR\snowluma"
      Rename "$TEMP\qqagent-data-keep\snowluma\logs" "$INSTDIR\snowluma\logs"
    IfFileExists "$TEMP\qqagent-data-keep\dsh-work\*.*" 0 +2
      Rename "$TEMP\qqagent-data-keep\dsh-work" "$INSTDIR\dsh-work"
    IfFileExists "$TEMP\qqagent-data-keep\workspace\*.*" 0 +2
      Rename "$TEMP\qqagent-data-keep\workspace" "$INSTDIR\workspace"

    RMDir /r "$TEMP\qqagent-data-keep"
    ${IfNot} ${Silent}
      MessageBox MB_ICONINFORMATION|MB_OK "已卸载 QQ Agent。$\r$\n$\r$\n你的配置、聊天记录与记忆仍保留在：$\r$\n$INSTDIR\data$\r$\n$\r$\n想彻底删掉的话，直接删这个文件夹即可。"
    ${EndIf}
  ${Else}
    ; 只删白名单里的子目录，绝不 RMDir /r 整个安装根 —— engines 下的 junction
    ; 一旦被递归遍历，就会删进用户保存语音包的真实目录里（11-07 事故）。
    RMDir /r "$INSTDIR\runtime"
    RMDir /r "$INSTDIR\versions"
    RMDir /r "$INSTDIR\launcher"
    RMDir /r "$INSTDIR\snowluma"
    RMDir /r "$INSTDIR\dsh-work"
    RMDir /r "$INSTDIR\node_modules"
    Delete "$INSTDIR\*.json"
    Delete "$INSTDIR\*.txt"
    Delete "$INSTDIR\*.md"
    Delete "$INSTDIR\*.html"
    Delete "$INSTDIR\*.exe"
    Delete "$INSTDIR\*.dll"
    Delete "$INSTDIR\*.vbs"
    ; engines 空壳留着：里面是 junction，删目录本身也可能带走链接

  ${EndIf}
SectionEnd

Function un.PreservePageCreate
  !insertmacro MUI_HEADER_TEXT "卸载选项" "选择是否保留你的数据"

  nsDialogs::Create 1018
  Pop $PreservePageDialog
  ${If} $PreservePageDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 46u "卸载程序会删掉程序文件、桌面图标与开始菜单项。$\r$\n$\r$\n你的 data 文件夹里有：API Key、群号设置、聊天记录、记忆与日记。删掉就无法恢复。"
  Pop $0
  ${NSD_CreateCheckbox} 0 52u 100% 22u "一并删除 data 文件夹（配置 / 聊天记录 / 记忆）"
  Pop $PreserveCheckbox

  ${If} $PreserveKeep == "0"
    ${NSD_SetState} $PreserveCheckbox ${BST_CHECKED}
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function un.PreservePageLeave
  ${NSD_GetState} $PreserveCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $PreserveKeep "0"
  ${Else}
    StrCpy $PreserveKeep "1"
  ${EndIf}
FunctionEnd

Function un.onInit
  StrCpy $PreserveKeep "1"
  ; 静默卸载不会走自定义页，所以给脚本留一个显式开关：
  ;   Uninstall.exe /S /PURGEDATA=1   —— 连 data 一起删
  ; 不写这个参数就一律保留数据，宁可不删，也别替别人删掉聊天记录。
  ${GetParameters} $0
  ${GetOptions} $0 "/PURGEDATA=" $1
  ${If} $1 == "1"
    StrCpy $PreserveKeep "0"
  ${EndIf}
FunctionEnd
