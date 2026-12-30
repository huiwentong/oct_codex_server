@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Manage.ps1" -Action Stop
if errorlevel 1 (
  echo Stop failed.
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
echo Stop completed.
if /i not "%~1"=="--quiet" pause
