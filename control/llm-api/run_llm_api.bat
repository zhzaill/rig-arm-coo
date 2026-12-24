@echo off
rem Coo as an OpenAI-compatible LLM API (for RIG-Arm rig_local firmware BYOK)
cd /d "%~dp0"
node server.mjs
pause
