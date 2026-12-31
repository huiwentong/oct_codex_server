@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" %*
set "rc=%errorlevel%"
if not "%rc%"=="0" echo Installation or check failed. See the message above.
if "%~1"=="" pause
exit /b %rc%
