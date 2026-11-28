@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 Prompt Desk...
start "" http://127.0.0.1:8787
node server.js
pause
