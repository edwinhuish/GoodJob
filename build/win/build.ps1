#Requires -Version 5.1
<#
.SYNOPSIS
    GoodJob CRM Windows 构建脚本（自带独立运行时）。

.DESCRIPTION
    自行下载 Node.js 官方发行包与 pnpm 独立二进制到 .runtime-cache\，
    全程不调用系统已安装的 node / npm / pnpm。
    构建入口、任务编排与启动器安装在本脚本内完成；只有必须依赖 Node 的步骤
    （各包编译、ZIP 压缩/解压、依赖树落盘、sha256 清单、Ed25519 签名）才调用
    build\win\build.mjs，通用能力在 build\ 复用。
    package 任务只组装便携包目录；本脚本安装启动器后再调用 build.mjs 的 archive
    生成最终 ZIP，确保 ZIP 内含 .cmd 启动器与 runtime 脚本。

.PARAMETER Task
    package  构建 Windows x64 便携包（默认）：组装目录 → 安装启动器 → 归档 ZIP
    test     校验已构建的便携包结构
    mirror   生成签名更新镜像

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File build\win\build.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File build\win\build.ps1 -Task test -Archive dist-packages\GoodJob-CRM-v3.6.1-Windows-x64-Portable.zip

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File build\win\build.ps1 -Task mirror -Version 3.6.1 -MirrorDir D:\mirror -AssetBaseUrl https://cdn.example.com/goodjob
#>
[CmdletBinding()]
param(
    [ValidateSet("package", "test", "mirror")]
    [string]$Task = "package",
    [string]$Version = "",
    [string]$Archive = "",
    [string]$MirrorDir = "",
    [string]$AssetBaseUrl = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
Set-Location $ProjectRoot

$NodeVersion = if ($env:GOODJOB_NODE_VERSION) { $env:GOODJOB_NODE_VERSION } else { "v22.23.2" }
$PnpmVersion = if ($env:GOODJOB_PNPM_VERSION) { $env:GOODJOB_PNPM_VERSION } else { "10.34.9" }
$CacheRoot = if ($env:GOODJOB_RUNTIME_CACHE) { $env:GOODJOB_RUNTIME_CACHE } else { Join-Path $ProjectRoot ".runtime-cache" }

function Write-Log([string]$Message) { Write-Host "[BUILD] $Message" -ForegroundColor Green }
function Fail([string]$Message) { Write-Host "[ERROR] $Message" -ForegroundColor Red; exit 1 }

function Invoke-Download([string]$Url, [string]$Target) {
    $dir = Split-Path -Parent $Target
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Write-Log "  下载 $(Split-Path -Leaf $Target)"
    try {
        Invoke-WebRequest -Uri $Url -OutFile $Target -UseBasicParsing -MaximumRedirection 5
    } catch {
        Fail "下载失败：$Url（$($_.Exception.Message)）"
    }
}

function Get-Sha256([string]$File) { (Get-FileHash -Path $File -Algorithm SHA256).Hash.ToLowerInvariant() }

# ── 1. 准备独立 Node.js（官方发行包，内含 npm/npx）────────────────────────
$NodeDir = Join-Path $CacheRoot "node-$NodeVersion-win-x64"
$NodeExe = Join-Path $NodeDir "node.exe"
$NpmCmd = Join-Path $NodeDir "npm.cmd"
if (-not (Test-Path $NodeExe)) {
    $NodeBase = "https://nodejs.org/dist/$NodeVersion"
    $NodeZipName = "node-$NodeVersion-win-x64.zip"
    $NodeZip = Join-Path $CacheRoot $NodeZipName
    $ShasumsFile = Join-Path $CacheRoot "SHASUMS256-$NodeVersion.txt"

    Write-Log "部署独立 Node.js $NodeVersion (win-x64)"
    if (-not (Test-Path $ShasumsFile)) { Invoke-Download "$NodeBase/SHASUMS256.txt" $ShasumsFile }
    if (-not (Test-Path $NodeZip)) { Invoke-Download "$NodeBase/$NodeZipName" $NodeZip }

    $expected = (Select-String -Path $ShasumsFile -Pattern "\s$([regex]::Escape($NodeZipName))$" |
        Select-Object -First 1).Line
    if (-not $expected) { Fail "SHASUMS256.txt 中找不到 $NodeZipName" }
    $expectedHash = ($expected -split '\s+')[0].ToLowerInvariant()
    $actualHash = Get-Sha256 $NodeZip
    if ($expectedHash -ne $actualHash) { Fail "Node.js 校验失败：期望 $expectedHash，实际 $actualHash" }

    Expand-Archive -Path $NodeZip -DestinationPath $CacheRoot -Force
    Remove-Item $NodeZip -Force -ErrorAction SilentlyContinue
}
if (-not (Test-Path $NodeExe)) { Fail "Node.js 运行时不完整：$NodeDir" }

# ── 2. 准备独立 pnpm 二进制 ───────────────────────────────────────────────
$PnpmDir = Join-Path $CacheRoot "pnpm"
$PnpmExe = Join-Path $PnpmDir "pnpm.exe"
if (-not (Test-Path $PnpmExe)) {
    Write-Log "部署独立 pnpm $PnpmVersion (win-x64)"
    Invoke-Download "https://github.com/pnpm/pnpm/releases/download/v$PnpmVersion/pnpm-win-x64.exe" $PnpmExe
}

$env:PATH = "$NodeDir;$PnpmDir;$env:PATH"
$env:GOODJOB_PROJECT_ROOT = $ProjectRoot
$env:GOODJOB_NODE_BIN = $NodeExe
$env:GOODJOB_PNPM_BIN = $PnpmExe
$env:GOODJOB_NPM_BIN = $NpmCmd
$env:GOODJOB_RUNTIME_CACHE = $CacheRoot
$env:NO_COLOR = "1"

Write-Log "运行时：$(& $NodeExe --version) / pnpm $(& $PnpmExe --version)"

# ── 3. 安装依赖 ──────────────────────────────────────────────────────────
# package 需要完整源码依赖；test / mirror 复用根目录的 archiver、yauzl，
# 根 node_modules 缺失时也补一次安装。
if ($Task -eq "package" -or -not (Test-Path (Join-Path $ProjectRoot "node_modules"))) {
    Write-Log "安装依赖（pnpm install --frozen-lockfile）"
    & $PnpmExe install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { Fail "依赖安装失败" }
}

# ── 4. 执行打包逻辑 ──────────────────────────────────────────────────────
$JsPath = Join-Path $ScriptDir "build.mjs"
if (-not (Test-Path $JsPath)) { Fail "找不到打包逻辑：$JsPath" }

$jsArgs = @($JsPath, $Task)
switch ($Task) {
    "package" { if ($Version) { $jsArgs += $Version } }
    "test" { if (-not $Archive) { Fail "缺少 -Archive 参数" } $jsArgs += $Archive }
    "mirror" {
        if (-not $Version -or -not $MirrorDir) { Fail "缺少 -Version 或 -MirrorDir 参数" }
        $jsArgs += $Version
        $jsArgs += $MirrorDir
        if ($AssetBaseUrl) { $jsArgs += $AssetBaseUrl }
    }
}

Write-Log "执行任务：$Task"
& $NodeExe @jsArgs
if ($LASTEXITCODE -ne 0) { Fail "任务 $Task 失败" }

# ── 5. 安装启动、停止、诊断与事务更新脚本，然后归档 ZIP ─────────────────
# 安装必须在归档之前完成：package 只组装目录，ZIP 由 archive 任务生成，
# 这样 ZIP 才会包含 runtime 内的 ps1 与包根的 .cmd 启动器。
if ($Task -eq "package") {
    $ProductVersion = $Version
    if (-not $ProductVersion) {
        $frontendPkg = Join-Path $ProjectRoot "packages\frontend\package.json"
        $ProductVersion = (Get-Content -Raw $frontendPkg | ConvertFrom-Json).version
    }
    $PackageRoot = Join-Path $ProjectRoot ".build\win\GoodJob-CRM-Windows-v$ProductVersion"
    $RuntimeRoot = Join-Path $PackageRoot "runtime"
    $PayloadDir = Join-Path $ScriptDir "payload"
    if (-not (Test-Path $PackageRoot)) { Fail "找不到打包目录：$PackageRoot" }
    if (-not (Test-Path $RuntimeRoot)) { Fail "找不到运行时目录：$RuntimeRoot" }

    Write-Log "安装启动、停止、诊断与事务更新脚本"
    Get-ChildItem -Path $PayloadDir -File | Where-Object { $_.Extension -ne ".cmd" } |
        ForEach-Object { Copy-Item $_.FullName (Join-Path $RuntimeRoot $_.Name) -Force }
    $launchers = @{
        "start-goodjob.cmd"    = "START-GOODJOB.cmd"
        "stop-goodjob.cmd"     = "STOP-GOODJOB.cmd"
        "diagnose-goodjob.cmd" = "DIAGNOSE-GOODJOB.cmd"
        "update-goodjob.cmd"   = "UPDATE-GOODJOB.cmd"
    }
    foreach ($template in $launchers.Keys) {
        Copy-Item (Join-Path $PayloadDir $template) (Join-Path $PackageRoot $launchers[$template]) -Force
    }

    Write-Log "归档 Windows ZIP"
    & $NodeExe $JsPath "archive" $ProductVersion
    if ($LASTEXITCODE -ne 0) { Fail "归档失败" }
}
