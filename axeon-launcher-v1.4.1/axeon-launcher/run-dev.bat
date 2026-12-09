@echo off
chcp 65001 >nul
echo [1/2] Checking Node.js dependencies...
if not exist "node_modules" (
  call npm install
)
echo [2/2] Starting Rift Minecraft Launcher...
call npm start
pause
