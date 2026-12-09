@echo off
chcp 65001 >nul
echo [1/2] Installing dependencies...
call npm install
echo [2/2] Building Windows .exe installer (no CMD window + Auto-Updater)...
call npm run build:win
echo.
echo Build finished! Check the "dist" folder for your .exe installer and latest.yml.
pause
