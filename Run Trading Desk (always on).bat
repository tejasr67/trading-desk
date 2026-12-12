@echo off
title Trading Desk (always on - close this window to stop)
cd /d "%~dp0"
echo Trading Desk keeps running here and restarts itself if it ever stops.
echo Dashboard: http://localhost:5240   Telegram: your bot
echo Keep the laptop plugged in (on battery it sleeps after a few minutes).
echo.
:loop
for /f "delims=" %%k in ('powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('FMP_API_KEY','User')"') do set "FMP_API_KEY=%%k"
echo [%date% %time%] starting...
node --disable-warning=ExperimentalWarning server\index.mjs >> "data\desk.log" 2>&1
echo [%date% %time%] stopped, restarting in 10 seconds...
timeout /t 10 /nobreak >nul
goto loop
