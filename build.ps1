<#
.SYNOPSIS
    一键构建 VNDB 视觉小说典藏馆 Windows 原生桌面客户端（WPF + WebView2，.NET Framework 4.8）。
.EXAMPLE
    .\build.ps1
    .\build.ps1 -CreateShortcut
#>
param(
    [switch]$CreateShortcut
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$wpf = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF"
if (-not (Test-Path $csc)) {
    throw "未找到 .NET Framework 4.8 编译器：$csc"
}

$needDlls = @(
    'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.Wpf.dll',
    'WebView2Loader.dll'
)
$missing = $needDlls | Where-Object { -not (Test-Path (Join-Path $root $_)) }
if ($missing.Count -gt 0) {
    Write-Host "检测到根目录缺少以下 Microsoft.Web.WebView2 依赖文件：" -ForegroundColor Yellow
    $missing | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
    Write-Host ""
    Write-Host "请从 NuGet 下载 Microsoft.Web.WebView2（例如 https://www.nuget.org/packages/Microsoft.Web.WebView2 ），" -ForegroundColor Cyan
    Write-Host "解压后将 lib\net462\Microsoft.Web.WebView2.{Core,Wpf}.dll 与 runtimes\win-x64\native\WebView2Loader.dll 放到本目录后重新运行 .\build.ps1。" -ForegroundColor Cyan
    exit 1
}

$nodePath = Join-Path $root 'service-v5\node.exe'
if (-not (Test-Path $nodePath)) {
    $sysNode = (Get-Command node -ErrorAction SilentlyContinue)
    if ($sysNode) {
        Write-Host "[提示] 正在复制系统 node.exe 到 service-v5\node.exe 以便桌面客户端独立运行..." -ForegroundColor Cyan
        Copy-Item $sysNode.Source $nodePath -Force
    } else {
        Write-Host "[警告] 未找到 service-v5\node.exe 或系统 Node.js，编译后的客户端运行前需放入 Node.js 20+ (x64) 的 node.exe。" -ForegroundColor Yellow
    }
}

$icoSrc = Join-Path $root 'desktop-src\vndb-app-icon.ico'
$icoRoot = Join-Path $root 'vndb-app-icon.ico'
Copy-Item $icoSrc $icoRoot -Force

Write-Host "正在编译 VNDB-WPF.exe ..." -ForegroundColor Cyan
& $csc /nologo /target:winexe /platform:x64 /optimize+ /utf8output `
    "/win32icon:$icoRoot" `
    "/out:$root\VNDB-WPF.exe" `
    "/r:$wpf\PresentationCore.dll" `
    "/r:$wpf\PresentationFramework.dll" `
    "/r:$wpf\WindowsBase.dll" `
    "/r:System.Xaml.dll" `
    "/r:System.Drawing.dll" `
    "/r:System.Windows.Forms.dll" `
    "/r:System.Net.Http.dll" `
    "/r:System.Web.Extensions.dll" `
    "/r:$root\Microsoft.Web.WebView2.Core.dll" `
    "/r:$root\Microsoft.Web.WebView2.Wpf.dll" `
    "$root\desktop-src\VndbDesktopHost.cs"

if ($LASTEXITCODE -ne 0) { throw "编译失败，退出码 $LASTEXITCODE" }
Write-Host "编译成功：$root\VNDB-WPF.exe" -ForegroundColor Green

if ($CreateShortcut) {
    $ws = New-Object -ComObject WScript.Shell
    $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'VNDB 中文站.lnk'
    $s = $ws.CreateShortcut($lnk)
    $s.TargetPath = Join-Path $root 'VNDB-WPF.exe'
    $s.WorkingDirectory = $root
    $s.IconLocation = "$icoRoot,0"
    $s.Description = 'VNDB 视觉小说典藏馆'
    $s.Save()
    Write-Host "已创建桌面快捷方式：$lnk" -ForegroundColor Green
}
