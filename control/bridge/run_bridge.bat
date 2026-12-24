@echo off
rem RIG-Arm <-> Coo MCP bridge (connect 小陆同学 MCP endpoint, expose Coo tools)
cd /d "%~dp0"
node bridge.mjs
pause
