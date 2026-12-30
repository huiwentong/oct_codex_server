@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Manage.ps1" -Action Status
if errorlevel 1 (
  echo Status failed.
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
echo Status completed.
if /i not "%~1"=="--quiet" pause
