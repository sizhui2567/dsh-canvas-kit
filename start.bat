@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   没找到 Node.js。先装一个 18 或更高版本：https://nodejs.org
  echo.
  pause
  exit /b 1
)
node start.mjs %*
if errorlevel 1 pause
