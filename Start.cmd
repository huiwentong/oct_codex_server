@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Manage.ps1" -Action Start
if errorlevel 1 (
  echo Start failed.
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
echo Start completed.
if /i not "%~1"=="--quiet" pause
