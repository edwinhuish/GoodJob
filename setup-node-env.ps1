# 开发环境安装辅助脚本：Windows。
#
# 这个脚本是可选的环境配置工具，不属于项目开发流程的一部分：
# scripts/ 下的 .mjs 脚本默认 Node.js 与 npm/pnpm 已经就绪，不会自行安装环境。
#
# 用法（在仓库根目录的 PowerShell 中执行）：
#   powershell -ExecutionPolicy Bypass -File .\setup-node-env.ps1
#   powershell -ExecutionPolicy Bypass -File .\setup-node-env.ps1 -Check
#   powershell -ExecutionPolicy Bypass -File .\setup-node-env.ps1 -NodeMajor 22
#   powershell -ExecutionPolicy Bypass -File .\setup-node-env.ps1 -NoPnpm
#
# 安装方式按顺序尝试：winget -> 官方 MSI 静默安装。pnpm 通过 corepack 启用。

[CmdletBinding()]
param(
  [int]$NodeMajor = 0,
  [switch]$NoPnpm,
  [switch]$Check
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Write-Log { param([string]$Message) Write-Host "[setup] $Message" -ForegroundColor Cyan }
function Write-Warn { param([string]$Message) Write-Host "[setup] $Message" -ForegroundColor Yellow }
function Write-Fail { param([string]$Message) Write-Host "[setup] $Message" -ForegroundColor Red; exit 1 }

function Test-Command {
  param([string]$Name)
  return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

# 从 package.json 的 engines.node 读取最低大版本，避免与项目要求脱节。
function Get-DefaultNodeMajor {
  $packageJson = Join-Path $RootDir 'package.json'
  if (Test-Path $packageJson) {
    try {
      $engines = (Get-Content $packageJson -Raw | ConvertFrom-Json).engines
      if ($engines.node) {
        $digits = ($engines.node -replace '[^0-9.]', '')
        $major = 0
        if ([int]::TryParse(($digits -split '\.')[0], [ref]$major) -and $major -gt 0) { return $major }
      }
    } catch {
      # 解析失败时退回下面的默认值。
    }
  }
  return 22
}

function Show-Environment {
  $ok = $true
  if (Test-Command 'node') {
    Write-Log "Node.js 已安装：$(node -v)"
  } else {
    Write-Warn 'Node.js 未安装'
    $ok = $false
  }
  if (Test-Command 'pnpm') {
    Write-Log "pnpm 已安装：$(pnpm -v)"
  } else {
    Write-Warn 'pnpm 未安装'
    $ok = $false
  }
  return $ok
}

if ($NodeMajor -le 0) { $NodeMajor = Get-DefaultNodeMajor }

if ($Check) {
  if (Show-Environment) { Write-Log '环境已就绪'; exit 0 }
  Write-Fail '环境不完整，去掉 -Check 重新运行以安装'
}

function Install-NodeWithWinget {
  $packageId = "OpenJS.NodeJS.$NodeMajor"
  Write-Log "使用 winget 安装 $packageId"
  winget install --id $packageId --exact --silent --accept-package-agreements --accept-source-agreements
  return $LASTEXITCODE -eq 0
}

# 官方 MSI 文件名带具体补丁号，从 index.json 实时解析该大版本的最新版本。
function Resolve-NodeVersion {
  param([int]$Major)
  $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing
  # index.json 按版本从新到旧排列，取该大版本第一条即可。
  $match = $index | Where-Object { $_.version -match "^v$Major\." } | Select-Object -First 1
  if (-not $match) { Write-Fail "官方源找不到 Node.js $Major.x，请改 -NodeMajor" }
  return $match.version
}

function Install-NodeWithMsi {
  $version = Resolve-NodeVersion -Major $NodeMajor
  $installer = Join-Path $env:TEMP "$version-x64.msi"
  $url = "https://nodejs.org/dist/$version/node-$version-x64.msi"
  Write-Log "下载官方 MSI：$url"
  Invoke-WebRequest -Uri $url -OutFile $installer -UseBasicParsing
  Write-Log '静默安装 MSI'
  $process = Start-Process msiexec.exe -ArgumentList '/i', "`"$installer`"", '/qn', '/norestart' -Wait -PassThru
  Remove-Item $installer -Force -ErrorAction SilentlyContinue
  return $process.ExitCode -eq 0
}

$nodeReady = $false
if (Test-Command 'node') {
  $currentMajor = 0
  [void][int]::TryParse(((node -v) -replace '^v' -replace '\..*$', ''), [ref]$currentMajor)
  if ($currentMajor -ge $NodeMajor) {
    Write-Log "已有 Node.js $(node -v)，满足 >= $NodeMajor，跳过 Node.js 安装"
    $nodeReady = $true
  }
}

if (-not $nodeReady) {
  $installed = $false
  if (Test-Command 'winget') {
    $installed = Install-NodeWithWinget
  } else {
    Write-Warn '未找到 winget，改用官方 MSI 安装'
  }
  if (-not $installed) {
    $installed = Install-NodeWithMsi
  }
  if (-not $installed) { Write-Fail 'Node.js 安装失败，请手动安装后重新运行本脚本' }

  # winget / MSI 装完不会刷新当前进程的 PATH，重新拼一次。
  $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
    [System.Environment]::GetEnvironmentVariable('Path', 'User')
}

if (-not $NoPnpm) {
  if (Test-Command 'pnpm') {
    Write-Log 'pnpm 已存在，跳过安装'
  } elseif (Test-Command 'corepack') {
    Write-Log '通过 corepack 启用 pnpm'
    corepack enable
    corepack prepare pnpm@latest --activate
  } else {
    Write-Log '通过 npm 全局安装 pnpm'
    npm install -g pnpm
  }
}

Write-Log '完成。新开一个 PowerShell 后运行：pnpm install'
[void](Show-Environment)
