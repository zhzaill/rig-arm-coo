@echo off
setlocal
cd /d "%~dp0"
python control_panel.py %*
if errorlevel 1 pause
