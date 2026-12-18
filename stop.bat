@echo off
cd /d "%~dp0"
node room.js stop --all
if not errorlevel 1 goto done
choice /m "Close anyway"
if errorlevel 2 goto done
node room.js stop --all --force
:done
pause
