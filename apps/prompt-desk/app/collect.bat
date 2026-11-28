@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 抓取一轮 X 监控（默认 4 个账号，每个 15 条）...
node collect.mjs --accounts 4 --per 15
echo.
echo 完成。刷新工作台即可看到新内容。
pause
