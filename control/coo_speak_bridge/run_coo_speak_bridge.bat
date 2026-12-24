@echo off
rem coo_speak_bridge — Coo 朗读气泡(pet_say) 镜像到 RIG-Arm 卡卡喇叭
rem 前台运行，日志同时打印并追加到 logs\bridge-YYYY-MM-DD.jsonl；Ctrl+C 退出。
cd /d "%~dp0"
chcp 65001 >nul
where node >nul 2>nul
if errorlevel 1 (
  set "NODE=node"
) else (
  set "NODE=node"
)
"%NODE%" bridge.mjs
pause
