@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Ask.ps1" -Interactive
if errorlevel 1 (
  echo Check your local API key, server status, and LAN connection.
  pause
  exit /b 1
)
