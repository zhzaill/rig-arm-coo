@echo off
setlocal
cd /d "%~dp0"
python -u shadow.py --demo --view --loop %*
if errorlevel 1 pause
