[CmdletBinding()]
param(
  [int]$Port = 8787,
  [string]$PersistDir = "",
  [string]$CloudflaredPath = "",
  [ValidateSet("auto", "http2", "quic")]
  [string]$TunnelProtocol = "auto",
  [switch]$CheckOnly,
  [switch]$LocalOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$ApiDir = Join-Path $RepoRoot "apps\api"
$WebDistIndex = Join-Path $RepoRoot "apps\web\dist\index.html"
$WranglerCmd = Join-Path $ApiDir "node_modules\.bin\wrangler.cmd"
$DevVarsPath = Join-Path $ApiDir ".dev.vars"
$LegacyWranglerDir = [System.IO.Path]::GetFullPath((Join-Path $ApiDir ".wrangler"))

if ([string]::IsNullOrWhiteSpace($PersistDir)) {
  $ResolvedPersistDir = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot ".wrangler\t5-preview"))
} elseif ([System.IO.Path]::IsPathRooted($PersistDir)) {
  $ResolvedPersistDir = [System.IO.Path]::GetFullPath($PersistDir)
} else {
  $ResolvedPersistDir = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).ProviderPath $PersistDir))
}

function Read-DevVars {
  param([string]$Path)
  $map = @{}
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  foreach ($rawLine in [System.IO.File]::ReadAllLines($Path, $utf8)) {
    $line = $rawLine.Trim()
    if ($line -eq "" -or $line.StartsWith("#")) { continue }
    $eqIndex = $line.IndexOf("=")
    if ($eqIndex -le 0) { continue }
    $key = $line.Substring(0, $eqIndex).Trim()
    $val = $line.Substring($eqIndex + 1).Trim()
    if ($val.Length -ge 2) {
      $first = $val[0]
      $last = $val[$val.Length - 1]
      if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
        $val = $val.Substring(1, $val.Length - 2)
      }
    }
    $map[$key] = $val
  }
  return $map
}

function Invoke-LocalGet {
  param([string]$Url)
  $req = [System.Net.HttpWebRequest]::CreateHttp($Url)
  $req.Method = "GET"
  $req.Proxy = $null
  $req.Timeout = 3000
  $req.ReadWriteTimeout = 3000
  try {
    $resp = [System.Net.HttpWebResponse]$req.GetResponse()
    try {
      $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
      try {
        return @{
          StatusCode = [int]$resp.StatusCode
          Body       = $reader.ReadToEnd()
        }
      } finally {
        $reader.Dispose()
      }
    } finally {
      $resp.Dispose()
    }
  } catch [System.Net.WebException] {
    $errResp = $_.Exception.Response -as [System.Net.HttpWebResponse]
    if ($null -eq $errResp) {
      return $null
    }
    try {
      $reader = New-Object System.IO.StreamReader($errResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
      try {
        return @{
          StatusCode = [int]$errResp.StatusCode
          Body       = $reader.ReadToEnd()
        }
      } finally {
        $reader.Dispose()
      }
    } finally {
      $errResp.Dispose()
    }
  }
}

function Resolve-CloudflaredBinary {
  param([string]$ExplicitPath)
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    if (Test-Path -LiteralPath $ExplicitPath -PathType Leaf) {
      return (Resolve-Path -LiteralPath $ExplicitPath).ProviderPath
    }
    return $null
  }
  if (-not [string]::IsNullOrWhiteSpace($env:CLOUDFLARED_PATH)) {
    if (Test-Path -LiteralPath $env:CLOUDFLARED_PATH -PathType Leaf) {
      return (Resolve-Path -LiteralPath $env:CLOUDFLARED_PATH).ProviderPath
    }
    return $null
  }
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.PSObject.Properties["Source"] -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
    return $cmd.Source
  }
  $candidates = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\cloudflared\cloudflared-windows-amd64.exe"))
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\cloudflared\cloudflared.exe"))
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\cloudflared.exe"))
  }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
    $candidates.Add((Join-Path $env:ProgramFiles "cloudflared\cloudflared.exe"))
  }
  $programFilesX86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
  if (-not [string]::IsNullOrWhiteSpace($programFilesX86)) {
    $candidates.Add((Join-Path $programFilesX86 "cloudflared\cloudflared.exe"))
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }
  return $null
}

function Test-LocalPortInUse {
  param([int]$TargetPort)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $async = $client.BeginConnect("127.0.0.1", $TargetPort, $null, $null)
    if ($async.AsyncWaitHandle.WaitOne(500)) {
      try {
        $client.EndConnect($async)
        return $true
      } catch {
        return $false
      }
    }
    return $false
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

$errors = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]

if ($Port -lt 1 -or $Port -gt 65535) {
  $errors.Add("Port 无效（必须在 1..65535 范围内）。")
}

if (-not (Test-Path -LiteralPath $WebDistIndex -PathType Leaf)) {
  $errors.Add("缺少前端构建产物 apps\web\dist\index.html，请先运行 pnpm --filter @shiguang/web build。")
}

if (-not (Test-Path -LiteralPath $WranglerCmd -PathType Leaf)) {
  $errors.Add("未找到 Wrangler CLI（apps\api\node_modules\.bin\wrangler.cmd），请先运行 pnpm install --frozen-lockfile。")
}

if (-not (Test-Path -LiteralPath (Join-Path $ApiDir "node_modules\nanoid"))) {
  $errors.Add("缺少依赖链接 apps\api\node_modules\nanoid，请先运行 pnpm install --frozen-lockfile。")
}

$normalizedPersist = $ResolvedPersistDir.TrimEnd('\', '/')
$normalizedLegacy = $LegacyWranglerDir.TrimEnd('\', '/')
$sep = [System.IO.Path]::DirectorySeparatorChar
if (
  $normalizedPersist.Equals($normalizedLegacy, [System.StringComparison]::OrdinalIgnoreCase) -or
  $normalizedPersist.StartsWith($normalizedLegacy + $sep, [System.StringComparison]::OrdinalIgnoreCase)
) {
  $errors.Add("PersistDir 不能指向或位于旧本地数据目录 apps\api\.wrangler 内，必须使用独立隔离目录。")
}

$devVars = $null
if (-not (Test-Path -LiteralPath $DevVarsPath -PathType Leaf)) {
  $errors.Add("缺少配置文件 apps\api\.dev.vars。")
} else {
  $devVars = Read-DevVars -Path $DevVarsPath

  $authMode = if ($devVars.ContainsKey("AUTH_MODE")) { $devVars["AUTH_MODE"] } else { "" }
  if ($authMode -ne "auth0") {
    $errors.Add("AUTH_MODE 未设为 auth0（T5 真邮 OTP 预览要求 AUTH_MODE=auth0）。")
  }

  $sessionSecret = if ($devVars.ContainsKey("SESSION_SECRET")) { $devVars["SESSION_SECRET"] } else { "" }
  if ([string]::IsNullOrWhiteSpace($sessionSecret)) {
    $errors.Add("SESSION_SECRET 缺失或为空。")
  } elseif ($sessionSecret.Length -lt 32) {
    $warnings.Add("SESSION_SECRET 长度不足 32 字符，建议使用 >= 32 字节随机串。")
  }

  $adminEmail = if ($devVars.ContainsKey("ADMIN_EMAIL")) { $devVars["ADMIN_EMAIL"] } else { "" }
  $placeholderEmails = @("admin@example.test", "admin@localhost.invalid", "name@example.com")
  if ([string]::IsNullOrWhiteSpace($adminEmail)) {
    $errors.Add("ADMIN_EMAIL 未填写。")
  } elseif ($placeholderEmails -contains $adminEmail.ToLowerInvariant()) {
    $errors.Add("ADMIN_EMAIL 仍为示例占位邮箱，请填写实际管理员邮箱。")
  } elseif ($adminEmail -notmatch "^[^@\s]+@[^@\s]+\.[^@\s]+$") {
    $errors.Add("ADMIN_EMAIL 格式无效。")
  }

  $auth0Domain = if ($devVars.ContainsKey("AUTH0_DOMAIN")) { $devVars["AUTH0_DOMAIN"] } else { "" }
  if ([string]::IsNullOrWhiteSpace($auth0Domain)) {
    $errors.Add("AUTH0_DOMAIN 未填写。")
  } else {
    $cleanDomain = ($auth0Domain -replace "^https://", "").TrimEnd("/")
    if ($cleanDomain -notmatch "^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$") {
      $errors.Add("AUTH0_DOMAIN 格式无效（请填写 Auth0 Tenant 域名，例如 xxx.us.auth0.com）。")
    }
  }

  $auth0ClientId = if ($devVars.ContainsKey("AUTH0_CLIENT_ID")) { $devVars["AUTH0_CLIENT_ID"] } else { "" }
  if ([string]::IsNullOrWhiteSpace($auth0ClientId)) {
    $errors.Add("AUTH0_CLIENT_ID 未填写。")
  }

  $auth0ClientSecret = if ($devVars.ContainsKey("AUTH0_CLIENT_SECRET")) { $devVars["AUTH0_CLIENT_SECRET"] } else { "" }
  if ([string]::IsNullOrWhiteSpace($auth0ClientSecret)) {
    $errors.Add("AUTH0_CLIENT_SECRET 未填写。")
  }
}

$resolvedCloudflared = $null
if (-not $LocalOnly) {
  $resolvedCloudflared = Resolve-CloudflaredBinary -ExplicitPath $CloudflaredPath
  if (-not $resolvedCloudflared) {
    $errors.Add("未找到 cloudflared 可执行文件（可用 -CloudflaredPath 或 CLOUDFLARED_PATH 指定路径）。")
  }
}

if (($Port -ge 1 -and $Port -le 65535) -and (Test-LocalPortInUse -TargetPort $Port)) {
  $errors.Add("本地端口 127.0.0.1:$Port 已被占用，请先释放或通过 -Port 指定其他端口。")
}

foreach ($warn in $warnings) {
  Write-Warning $warn
}

if ($errors.Count -gt 0) {
  Write-Host "预检未通过，缺少或无效的启动条件：" -ForegroundColor Red
  foreach ($err in $errors) {
    Write-Host ("  - " + $err) -ForegroundColor Red
  }
  Write-Host "请补齐 apps\api\.dev.vars 后先运行检查：" -ForegroundColor Yellow
  Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-t5-preview.ps1 -CheckOnly" -ForegroundColor Yellow
  Write-Host "已停止启动，未开放公网隧道。" -ForegroundColor Red
  exit 1
}

if ($CheckOnly) {
  Write-Host "T5 本地预览预检通过：" -ForegroundColor Green
  Write-Host ("  - 前端构建: " + $WebDistIndex)
  Write-Host ("  - 隔离数据目录: " + $ResolvedPersistDir)
  Write-Host ("  - 监听端口: 127.0.0.1:" + $Port)
  if ($LocalOnly) {
    Write-Host "  - 隧道模式: 仅本机 (-LocalOnly)"
  } else {
    Write-Host ("  - cloudflared: " + $resolvedCloudflared)
  }
  Write-Host "  - .dev.vars 必需字段: AUTH_MODE=auth0, SESSION_SECRET, ADMIN_EMAIL, AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_CLIENT_SECRET 均已就绪"
  exit 0
}

$logDir = Join-Path $ResolvedPersistDir "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$outLog = Join-Path $logDir "wrangler.out.log"
$errLog = Join-Path $logDir "wrangler.err.log"

$wranglerArgs = @(
  "dev",
  "--ip", "127.0.0.1",
  "--port", "$Port",
  "--persist-to", "`"$ResolvedPersistDir`"",
  "--show-interactive-dev-session=false"
)

$wranglerProc = $null
try {
  Write-Host "正在启动本地 Wrangler 预览（隔离数据目录：$ResolvedPersistDir）..."
  $wranglerProc = Start-Process `
    -FilePath $WranglerCmd `
    -ArgumentList $wranglerArgs `
    -WorkingDirectory $ApiDir `
    -NoNewWindow `
    -PassThru `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog

  $ready = $false
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($wranglerProc.HasExited) {
      Write-Host ("Wrangler 提前退出（退出码 " + $wranglerProc.ExitCode + "），请查看日志：$outLog 与 $errLog") -ForegroundColor Red
      Write-Host "已停止启动，未开放公网隧道。" -ForegroundColor Red
      exit 1
    }
    $probe = Invoke-LocalGet -Url ("http://127.0.0.1:" + $Port + "/api/auth/config")
    if ($null -ne $probe -and $probe.StatusCode -eq 200) {
      try {
        $cfg = $probe.Body | ConvertFrom-Json
        if ($cfg.auth_mode -eq "email_otp") {
          $ready = $true
          break
        }
      } catch {
        # Keep polling until JSON is ready.
      }
    }
    Start-Sleep -Milliseconds 500
  }

  if (-not $ready) {
    Write-Host "等待本地 Wrangler 就绪超时（30s），请查看日志：$outLog 与 $errLog" -ForegroundColor Red
    Write-Host "已停止启动，未开放公网隧道。" -ForegroundColor Red
    exit 1
  }

  Write-Host ("本地预览已就绪：http://127.0.0.1:" + $Port) -ForegroundColor Green
  Write-Host ("隔离持久化目录：" + $ResolvedPersistDir)
  Write-Host "提示：Auth0 Dashboard 需已启用 Passwordless Email、Passwordless OTP Grant 与 Custom Email Provider（Resend SMTP）；.dev.vars 中的 RESEND_API_KEY 仅用于智能体审批发信工具。" -ForegroundColor Cyan

  if ($LocalOnly) {
    Write-Host "已以仅本机模式启动，未开放公网隧道。按 Ctrl+C 停止。" -ForegroundColor Yellow
    Wait-Process -Id $wranglerProc.Id
  } else {
    $cfArgs = @("tunnel", "--no-autoupdate", "--url", ("http://127.0.0.1:" + $Port))
    if ($TunnelProtocol -ne "auto") {
      $cfArgs += @("--protocol", $TunnelProtocol)
    }
    Write-Host "正在启动 Cloudflare Quick Tunnel（若本机代理/防火墙拦截 UDP QUIC 7844，可加 -TunnelProtocol http2 重试）..." -ForegroundColor Cyan
    & $resolvedCloudflared @cfArgs
  }
} finally {
  if ($null -ne $wranglerProc) {
    try {
      $wranglerProc.Refresh()
      if (-not $wranglerProc.HasExited) {
        & taskkill.exe /PID $wranglerProc.Id /T /F 2>$null | Out-Null
      }
    } catch {
      # Best-effort cleanup.
    }
  }
}
