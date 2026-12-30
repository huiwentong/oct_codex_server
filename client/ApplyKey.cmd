@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0ApplyKey.ps1"
if errorlevel 1 (
  echo Check server status, certificate and application code.
  pause
  exit /b 1
)
