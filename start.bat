@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js not found. Please install Node.js 18+ & pause & exit /b 1)
set FOUND=
where claude >nul 2>nul && set FOUND=1
where agy >nul 2>nul && set FOUND=1
where codex >nul 2>nul && set FOUND=1
if not defined FOUND (echo No supported AI CLI found. Install and log in to claude, agy or codex first. & pause & exit /b 1)
if "%PORT%"=="" set PORT=3939
node room.js status --port %PORT% >nul 2>nul && (start http://127.0.0.1:%PORT% & exit /b 0)
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://127.0.0.1:%PORT%"
node server.js
pause
