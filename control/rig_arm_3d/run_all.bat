@echo off
setlocal
cd /d "%~dp0"
start "RIG-Arm 3D" python viewer.py %*
start "RIG-Arm Control" python control_panel.py %*
