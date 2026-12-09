; ============================================================================
; QQ Agent - 补丁安装器 (NSIS 3.x / Unicode)
;
; 跟 installer.nsi 的分工：
;   installer.nsi  完整包 —— runtime\electron（219MB）+ snowluma（58MB）+ 一版程序目录，约 120MB
;   patch.nsi      补丁包 —— 只装 versions\<v>\app + launcher\，约 10MB
;
; 为什么需要它：改完 src/ 里的代码，完整包要重新走一遍 440MB 载荷的 lzma 压缩（实测 5 分钟级）。
; 而版本化布局天生支持"只换版本目录"——运行时、协议端、用户数据一动都不用动。
;
; 补丁包不做的事（很重要，别顺手加上）：
;   · 不装 runtime\electron  —— 219MB，一版共用的运行时不该跟着每次小改重发
;   · 不装 snowluma\         —— 58MB，协议端跟业务代码不同步发版
;   · 不装 data\             —— 用户数据，任何安装器都不该碰
;   · 不写 Uninstall.exe     —— 会让卸载程序指向"补丁"，卸载时删不干净
;   · 不写注册表里的 InstallPath / DisplayName / Publisher 等静态项 —— 完整包已经写过
;
; 三条铁律（与 installer.nsi 同源）：
;   ① 只复制不 rename：File 直接到位，绝不在加载路径上挪目录
;   ② 指针最后写：装到一半中断时 current.json 仍指旧版，启动器还能跑起来
;   ③ 升级先停应用：运行时目录被占用时连 rename 都是 EPERM
;
; 编译参数: -DAPP_VERSION -DAPP_BUILD_AT -DAPP_SRC -DOUT_FILE -DASSET_DIR
;   APP_SRC 指向补丁载荷（.patch），里面就是"要覆盖进安装根的子树"
; ============================================================================

Unicode true

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef APP_BUILD_AT
  !define APP_BUILD_AT ""
!endif
!ifndef APP_SRC
  !define APP_SRC "..\..\dist-installer\.patch"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "..\..\dist-installer\QQagent-Patch-${APP_VERSION}.exe"
!endif
!ifndef ASSET_DIR
  !define ASSET_DIR "."
!endif

!define APP_NAME      "QQ Agent"
!define APP_EXE       "QQ Agent.exe"
!define APP_RUNTIME   "runtime\electron"
!define APP_EXE_FILE  "$INSTDIR\${APP_RUNTIME}\${APP_EXE}"
!define APP_LAUNCHER  "$INSTDIR\launcher\QQAgent.vbs"
!define APP_WSCRIPT   "$SYSDIR\wscript.exe"
!define APP_REGKEY    "Software\QQAgent"
!define APP_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\QQAgent"

!define ASSET_ICO     "${ASSET_DIR}\qqagent.ico"
!define ASSET_UNICO   "${ASSET_DIR}\uninstall.ico"
!define ASSET_HEADER  "${ASSET_DIR}\header.bmp"
!define ASSET_WELCOME "${ASSET_DIR}\welcome.bmp"

Name "${APP_NAME} 更新 ${APP_VERSION}"
BrandingText "${APP_NAME} ${APP_VERSION} · 补丁"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\QQAgent"
InstallDirRegKey HKCU "${APP_REGKEY}" "InstallPath"

RequestExecutionLevel user
; 补丁载荷只有 10MB 级，字典不需要 64MB —— 压缩速度优先，这本来就是"快线"。
SetCompressor /SOLID lzma
SetCompressorDictSize 16
CRCCheck on
XPStyle on
ManifestDPIAware true

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName"      "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription"  "QQ Agent 更新程序"
VIAddVersionKey /LANG=2052 "CompanyName"      "白光 (liuyuyu599com-svg)"
VIAddVersionKey /LANG=2052 "LegalCopyright"   "MIT License (c) 2026 白光 (liuyuyu599com-svg)"
VIAddVersionKey /LANG=2052 "FileVersion"      "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion"   "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "OriginalFilename" "QQagent-Patch-${APP_VERSION}.exe"

Var PrevVersion

!define MUI_ABORTWARNING
!define MUI_ICON   "${ASSET_ICO}"
!define MUI_UNICON "${ASSET_UNICO}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "${ASSET_HEADER}"

!define MUI_FINISHPAGE_TITLE "QQ Agent 已更新到 ${APP_VERSION}"
!define MUI_FINISHPAGE_TEXT "程序目录已换到：$\r$\n$INSTDIR\versions\${APP_VERSION}\app$\r$\n$\r$\n运行时、协议端、你的配置与聊天记录都没有动。$\r$\n$\r$\n如果这一版起不来，启动器会自动退回上一版（连续失败两次就会退）。"
!define MUI_FINISHPAGE_RUN "${APP_LAUNCHER}"
!define MUI_FINISHPAGE_RUN_TEXT "现在启动 QQ Agent"
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchInstalledApp

!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

; --------------------------------------------------------------- 指针文件

; 与 installer.nsi 里的同名函数保持一致：$0=目标文件，$1=current，$2=previous（空串写 null）。
Function WritePointerFiles
  FileOpen $9 "$0" w
  FileWrite $9 '{$\r$\n'
  FileWrite $9 '  "schema": 1,$\r$\n'
  FileWrite $9 '  "current": "$1",$\r$\n'
  ${If} $2 == ""
    FileWrite $9 '  "previous": null,$\r$\n'
  ${Else}
    FileWrite $9 '  "previous": "$2",$\r$\n'
  ${EndIf}
  FileWrite $9 '  "health": "pending",$\r$\n'
  FileWrite $9 '  "failures": 0,$\r$\n'
  FileWrite $9 '  "updatedAt": "${APP_BUILD_AT}"$\r$\n'
  FileWrite $9 '}$\r$\n'
  FileClose $9
FunctionEnd

Function WriteInstallJson
  FileOpen $9 "$0" w
  FileWrite $9 '{$\r$\n'
  FileWrite $9 '  "schema": 1,$\r$\n'
  FileWrite $9 '  "appId": "com.qqagent.desktop",$\r$\n'
  FileWrite $9 '  "layout": "versioned",$\r$\n'
  FileWrite $9 '  "version": "${APP_VERSION}",$\r$\n'
  FileWrite $9 '  "installedAt": "${APP_BUILD_AT}"$\r$\n'
  FileWrite $9 '}$\r$\n'
  FileClose $9
FunctionEnd

; --------------------------------------------------------------- 安装前检查

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "QQ Agent 只有 64 位版本。"
    Abort
  ${EndIf}

  ; 定位安装根：注册表里记过的优先（用户可能装到了别的盘）。
  ; 只有 $INSTDIR 还是默认值时才用注册表覆盖 —— 否则会把 /D= 参数吃掉。
  ${If} $INSTDIR == "$LOCALAPPDATA\Programs\QQAgent"
    ReadRegStr $0 HKCU "${APP_REGKEY}" "InstallPath"
    ${If} $0 != ""
      StrCpy $INSTDIR $0
    ${EndIf}
  ${EndIf}

  ; 补丁只对"装过完整包"的安装根成立：没有运行时就没有可换的程序底座。
  ; 这一步不能省 —— 在空目录里跑补丁会造出一个永远起不来的半安装。
  ${IfNot} ${FileExists} "$INSTDIR\${APP_RUNTIME}\${APP_EXE}"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "没有找到 QQ Agent 的完整安装：$\r$\n$INSTDIR$\r$\n$\r$\n补丁只更新程序目录，不装运行时。请先安装完整包（QQagent-Setup-*.exe），再来跑这个补丁。"
    ${EndIf}
    SetErrorLevel 2
    Abort
  ${EndIf}

  ${IfNot} ${FileExists} "$INSTDIR\launcher\launcher.mjs"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "安装目录里没有启动器：$\r$\n$INSTDIR\launcher\launcher.mjs$\r$\n$\r$\n这是 1.2.0 之前的旧布局，补丁装不进去。请先跑一次完整包升级到版本化布局。"
    ${EndIf}
    SetErrorLevel 2
    Abort
  ${EndIf}
FunctionEnd

; 安装目录长度预算：版本目录名最长会到 20 字符以上，留足余量。
Function .onVerifyInstDir
  StrLen $0 "$INSTDIR"
  ${If} $0 > 150
    Abort
  ${EndIf}
FunctionEnd

; ------------------------------------------------------------------- 安装

Section "QQ Agent ${APP_VERSION} 程序" SEC_PROGRAM
  SectionIn RO

  ; 铁律③：先停应用。Electron 进程占着 versions\<v>\app 里的文件时，
  ; 连删除都会 EPERM（这不是理论风险，installer.nsi 里已经踩过）。
  nsExec::ExecToLog 'taskkill /IM "${APP_EXE}" /F'
  Pop $0
  Sleep 600

  ; 上一版是谁：注册表里的 Version 就是"当前有效版本"（完整包与补丁包都写它）。
  ; 同版本重装时清空 —— 指针不能把自己写成自己的上一版。
  ReadRegStr $PrevVersion HKCU "${APP_REGKEY}" "Version"
  ${If} $PrevVersion == "${APP_VERSION}"
    StrCpy $PrevVersion ""
  ${ElseIf} $PrevVersion != ""
    IfFileExists "$INSTDIR\versions\$PrevVersion\app\package.json" +2 0
      StrCpy $PrevVersion ""
  ${EndIf}

  ; 只清本版目录。别的版本、运行时、协议端、用户数据一律不动 ——
  ; 补丁的整个卖点就是"别的地方一个字节都不碰"。
  RMDir /r "$INSTDIR\versions\${APP_VERSION}"

  SetOutPath "$INSTDIR"
  File /r "${APP_SRC}\*.*"

  ; 铁律②：指针最后写。前面任何一步崩掉，current.json 还指着旧版本。
  StrCpy $0 "$INSTDIR\current.json"
  StrCpy $1 "${APP_VERSION}"
  StrCpy $2 "$PrevVersion"
  Call WritePointerFiles
  StrCpy $0 "$INSTDIR\install.json"
  Call WriteInstallJson

  ; 注册表只动"版本"这一项。InstallPath / DisplayName / Publisher / UninstallString
  ; 都是完整包写下的静态事实，补丁重复写它们只会多一个出错的机会。
  ;
  ; 但也得先确认"这套安装就是注册表里登记的那一套"：HKCU 的 Version 是完整包推导
  ; "上一版是谁"的依据，替一个没登记的安装写它，会让登记的那套误以为自己也升了级。
  StrCpy $0 ""
  ReadRegStr $0 HKCU "${APP_REGKEY}" "InstallPath"
  ${If} $0 == "$INSTDIR"
    WriteRegStr HKCU "${APP_REGKEY}" "Version" "${APP_VERSION}"
    WriteRegStr HKCU "${APP_UNINSTKEY}" "DisplayVersion" "${APP_VERSION}"
  ${Else}
    DetailPrint "这套安装没有登记在 HKCU，注册表版本号保持原样（只更新了文件与指针）"
  ${EndIf}
SectionEnd

Function LaunchInstalledApp
  Exec '"${APP_WSCRIPT}" "${APP_LAUNCHER}"'
FunctionEnd
