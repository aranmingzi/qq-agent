@echo off
rem ---------------------------------------------------------------------------
rem  Nahida / Sparkle / Robin  GPT-SoVITS voice pack one-click install
rem
rem    run-install-singers.bat            full install
rem    run-install-singers.bat -DryRun    plan only, download nothing
rem    run-install-singers.bat -SkipDownload
rem    run-install-singers.bat -StartEngine
rem
rem  Staging dir : C:\QQAgent\dsh-work\singer-install
rem  Report      : C:\QQAgent\dsh-work\singer-install\install-report.md
rem  Exit codes  : 0 ok / 2 copy verify failed / 3 download failed / 4 no engine root
rem ---------------------------------------------------------------------------
setlocal
cd /d "%~dp0"
title GPT-SoVITS voice pack install

set PS=powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-gpt-sovits-singers.ps1"

echo ==========================================================
echo  Step 1/2  syntax + plan check (-DryRun)
echo ==========================================================
%PS% -DryRun
set RC1=%ERRORLEVEL%
echo.
if not "%RC1%"=="0" if not "%RC1%"=="4" (
  echo DryRun exited %RC1% - the script did not complete cleanly.
  echo Fix the message above before running the real install.
  pause
  exit /b 1
)

echo ==========================================================
echo  Step 2/2  real install (about 800 MB download)
echo ==========================================================
%PS% %*
set RC=%ERRORLEVEL%

echo.
echo ----------------------------------------------------------
echo EXIT=%RC%   (0 ok / 2 verify / 3 download / 4 no engine)
echo ----------------------------------------------------------
if exist "C:\QQAgent\dsh-work\singer-install\install-report.md" (
  echo Report: C:\QQAgent\dsh-work\singer-install\install-report.md
  start "" "C:\QQAgent\dsh-work\singer-install\install-report.md"
)
pause
endlocal
exit /b %RC%
