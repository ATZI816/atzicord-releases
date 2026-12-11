@echo off
setlocal
title Atzicord Installer - made by atzi
cd /d "%~dp0"

rem Find node.exe. A fresh Node.js install often isn't on this window's PATH yet
rem (Windows only refreshes PATH for new sessions), so also re-read PATH from the
rem registry and check Node's usual install folders.
set "NODE_EXE="
call :find_on_path
if not defined NODE_EXE (
    call :reload_path
    call :find_on_path
)
if not defined NODE_EXE call :try "%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE call :try "%ProgramW6432%\nodejs\node.exe"
if not defined NODE_EXE call :try "%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE call :try "%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if defined NVM_SYMLINK call :try "%NVM_SYMLINK%\node.exe"
if not defined NODE_EXE call :try "%ProgramFiles%\Volta\node.exe"
if not defined NODE_EXE call :try "%LOCALAPPDATA%\Volta\bin\node.exe"
if not defined NODE_EXE call :try "%USERPROFILE%\scoop\apps\nodejs-lts\current\node.exe"
if not defined NODE_EXE call :try "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"

if not defined NODE_EXE goto :no_node

rem make node's folder (and corepack/npm next to it) reachable for the installer
for %%D in ("%NODE_EXE%") do set "PATH=%%~dpD;%PATH%"
if defined ATZI_FIND_NODE_ONLY goto :print_node

"%NODE_EXE%" installer\index.mjs
if errorlevel 1 pause
exit /b

:print_node
echo %NODE_EXE%
exit /b 0

:no_node
echo.
echo  Node.js could not be found.
echo.
echo  1. Install the LTS version from https://nodejs.org  (the Windows Installer, .msi)
echo  2. Restart your PC, then run START-INSTALLER.bat again.
echo.
pause
exit /b 1

:find_on_path
for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"
exit /b

:reload_path
set "SYS_PATH="
set "USR_PATH="
for /f "skip=2 tokens=2,*" %%A in ('reg query "HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment" /v Path 2^>nul') do set "SYS_PATH=%%B"
for /f "skip=2 tokens=2,*" %%A in ('reg query "HKCU\Environment" /v Path 2^>nul') do set "USR_PATH=%%B"
call set "PATH=%SYS_PATH%;%USR_PATH%;%PATH%"
exit /b

:try
if exist "%~1" set "NODE_EXE=%~1"
exit /b
