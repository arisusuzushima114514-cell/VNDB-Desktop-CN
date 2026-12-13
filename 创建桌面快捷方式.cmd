@echo off
chcp 65001 >nul
setlocal
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'VNDB 中文站.lnk'; " ^
  "if (Test-Path $lnk) { Remove-Item $lnk -Force }; " ^
  "$ws = New-Object -ComObject WScript.Shell; " ^
  "$s = $ws.CreateShortcut($lnk); " ^
  "$s.TargetPath = '%APP_DIR%\VNDB-WPF.exe'; " ^
  "$s.WorkingDirectory = '%APP_DIR%'; " ^
  "$s.IconLocation = '%APP_DIR%\VNDB-WPF.exe,0'; " ^
  "$s.Description = 'VNDB 视觉小说典藏馆'; " ^
  "$s.Save(); " ^
  "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Sh { [DllImport(\"shell32.dll\")] public static extern void SHChangeNotify(int e, uint f, IntPtr a, IntPtr b); }'; " ^
  "[Sh]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero); " ^
  "Write-Host '已成功在桌面创建快捷方式并刷新图标：' $lnk"
pause
