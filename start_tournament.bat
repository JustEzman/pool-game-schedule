@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在啟動撞球比賽網站伺服器...
python server.py 8000
pause
