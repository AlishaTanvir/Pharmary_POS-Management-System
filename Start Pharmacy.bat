@echo off
title Pharmacy POS launcher
cd /d "%~dp0"

rem Already running? Just open the dashboard.
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port 3001 -WarningAction SilentlyContinue).TcpTestSucceeded){exit 0}else{exit 1}" >nul
if %errorlevel%==0 goto open

echo Starting Pharmacy POS (database + server)...
start "Pharmacy POS server - close this window to stop" cmd /k "npm run local"

echo Waiting for the server to be ready...
powershell -NoProfile -Command "for($i=0;$i -lt 90;$i++){try{$c=New-Object Net.Sockets.TcpClient('127.0.0.1',3001);$c.Close();exit 0}catch{Start-Sleep 1}};exit 1"
if not %errorlevel%==0 (
  echo The server did not start. Check the "Pharmacy POS server" window for errors.
  pause
  exit /b 1
)

:open
start "" "http://127.0.0.1:3001/#live"
exit /b 0
