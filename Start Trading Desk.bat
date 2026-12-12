@echo off
title Trading Desk
cd /d "%~dp0"
echo Starting Trading Desk on http://localhost:5240 ...
start "" cmd /c "timeout /t 6 >nul & start http://localhost:5240"
call npm start
pause
