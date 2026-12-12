@echo off
title Restart Trading Desk
echo %date% %time% started > "%~dp0restart-log.txt"
netstat -ano | findstr ":5240" >> "%~dp0restart-log.txt"
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":5240" ^| findstr "LISTENING"') do taskkill /PID %%p /F >> "%~dp0restart-log.txt" 2>&1
echo Done. Trading Desk restarts by itself in about 10 seconds.
timeout /t 4 /nobreak >nul
