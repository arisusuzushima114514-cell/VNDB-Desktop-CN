@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 20 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)
set VNDB_DATA_DIR=%~dp0user-data\data
set VNDB_MEDIA_CACHE_DIR=%~dp0user-data\media-cache
echo 正在启动 VNDB 视觉小说典藏馆（本地 Web 模式）...
start "" http://127.0.0.1:8787/
node service-v5\server.js
