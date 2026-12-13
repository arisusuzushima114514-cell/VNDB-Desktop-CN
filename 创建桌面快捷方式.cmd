@echo off
chcp 65001 >nul
setlocal
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ws = New-Object -ComObject WScript.Shell; " ^
  "$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'VNDB 中文站.lnk'; " ^
  "$s = $ws.CreateShortcut($lnk); " ^
  "$s.TargetPath = '%APP_DIR%\VNDB-WPF.exe'; " ^
  "$s.WorkingDirectory = '%APP_DIR%'; " ^
  "$s.IconLocation = '%APP_DIR%\vndb-app-icon.ico,0'; " ^
  "$s.Description = 'VNDB 视觉小说典藏馆'; " ^
  "$s.Save(); " ^
  "Write-Host '已成功在桌面创建快捷方式：' $lnk"
pause
