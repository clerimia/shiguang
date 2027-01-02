export interface InstallPs1Config {
  bundleUrl: string;
  wsUrl: string;
  sha256: string;
  version: string;
}

export function renderInstallPs1(
  cfg: InstallPs1Config,
  psQuote: (value: string) => string,
): string {
  return `param(
  [string]$Code = '',
  [string]$InstallDir = '',
  [string]$Workspace = '',
  [string]$WsUrl = '',
  [switch]$NoService,
  [switch]$SkipPair
)

$ErrorActionPreference = 'Stop'

$BundleUrl = ${psQuote(cfg.bundleUrl)}
$DefaultWsUrl = ${psQuote(cfg.wsUrl)}
$ExpectedSha256 = ${psQuote(cfg.sha256)}
$BundleVersion = ${psQuote(cfg.version)}

function Assert-NoControlChars {
  param([string]$Label, [string]$Value)
  if ($Value -match '[\\r\\n\\0]') {
    throw "$Label must not contain control or newline characters."
  }
}

function Assert-ValidWsUrl {
  param([string]$Url)
  Assert-NoControlChars -Label 'WsUrl' -Value $Url
  $isWss = $Url -match '^wss://[A-Za-z0-9.:\\[\\]-]+/api/machine/ws$'
  $isLoopbackWs = $Url -match '^ws://(localhost|127\\.[0-9.]+|\\[::1\\])(:[0-9]+)?/api/machine/ws$'
  if (-not ($isWss -or $isLoopbackWs)) {
    throw 'Invalid MACHINE_WS_URL. Expected wss://host/api/machine/ws (ws:// only on loopback).'
  }
}

function Protect-PrivateFile {
  param([string]$FilePath)
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = [IO.File]::GetAccessControl($FilePath)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  [IO.File]::SetAccessControl($FilePath, $acl)
}

function Format-PsSingleQuote {
  param([string]$Value)
  return "'" + $Value.Replace("'", "''") + "'"
}

& {
  # Ensure TLS 1.2 on Windows PowerShell 5.1
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  }

  # 1. Verify Node.js >= 22
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw "Node.js >= 22 is required but 'node' was not found in PATH."
  }
  $nodePath = $nodeCmd.Source
  $foundVersion = (& $nodePath -v | Out-String).Trim()
  if ($foundVersion -notmatch '^v?(\\d+)\\.') {
    throw "Node.js >= 22 is required (found $foundVersion)."
  }
  $nodeMajor = [int]$Matches[1]
  if ($nodeMajor -lt 22) {
    throw "Node.js >= 22 is required (found $foundVersion)."
  }

  # 2. Resolve directories & configuration
  if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $baseDir = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\\Local' }
    $InstallDir = Join-Path $baseDir 'shiguang-machine'
  }
  $InstallDir = [IO.Path]::GetFullPath($InstallDir)
  if ([string]::IsNullOrWhiteSpace($Workspace)) {
    $Workspace = Join-Path $InstallDir 'workspace'
  }
  $Workspace = [IO.Path]::GetFullPath($Workspace)
  if ([string]::IsNullOrWhiteSpace($WsUrl)) {
    $WsUrl = $DefaultWsUrl
  }

  Assert-NoControlChars -Label 'InstallDir' -Value $InstallDir
  Assert-NoControlChars -Label 'Workspace' -Value $Workspace
  Assert-ValidWsUrl -Url $WsUrl

  $logDir = Join-Path $InstallDir 'logs'
  $bundlePath = Join-Path $InstallDir 'machine-daemon.mjs'
  $envFile = Join-Path $InstallDir '.env'
  $credsFile = Join-Path $InstallDir '.env.machine-credentials.json'
  $tmpBundle = Join-Path $InstallDir ('.machine-daemon.' + [Guid]::NewGuid().ToString('N') + '.tmp')
  $utf8NoBom = [Text.UTF8Encoding]::new($false)

  New-Item -ItemType Directory -Path $InstallDir, $Workspace, $logDir -Force | Out-Null

  # 3. Download & verify bundle SHA-256
  try {
    Write-Host "[shiguang-machine] Downloading daemon v$BundleVersion from $BundleUrl ..."
    Invoke-WebRequest -UseBasicParsing -Uri $BundleUrl -OutFile $tmpBundle -MaximumRedirection 0 -TimeoutSec 60
    $actualSha256 = (Get-FileHash -Path $tmpBundle -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha256 -ne $ExpectedSha256) {
      throw "SHA-256 verification failed for machine-daemon.mjs. Expected $ExpectedSha256, got $actualSha256."
    }
    Move-Item -Path $tmpBundle -Destination $bundlePath -Force
    Write-Host "[shiguang-machine] Verified SHA-256: $actualSha256"
  } finally {
    if (Test-Path -LiteralPath $tmpBundle) {
      Remove-Item -LiteralPath $tmpBundle -Force -ErrorAction SilentlyContinue
    }
  }

  # 4. Write .env (UTF-8 without BOM, private ACL, no secrets)
  $envLines = @(
    "MACHINE_WS_URL=$WsUrl"
    "MACHINE_WORKSPACE=$Workspace"
    "MACHINE_ENV_FILE=$envFile"
    "MACHINE_CREDENTIALS_FILE=$credsFile"
    "MACHINE_HEALTH_HOST=127.0.0.1"
    "MACHINE_HEALTH_PORT=18790"
  )
  [IO.File]::WriteAllText($envFile, (($envLines -join "\`n") + "\`n"), $utf8NoBom)
  Protect-PrivateFile -FilePath $envFile

  # 5. Pair device safely via stdin (never pass code in argv or save to .env)
  if (-not $SkipPair) {
    $pairingCode = $Code
    if ([string]::IsNullOrWhiteSpace($pairingCode) -and -not [string]::IsNullOrWhiteSpace($env:MACHINE_PAIRING_CODE)) {
      $pairingCode = $env:MACHINE_PAIRING_CODE
    }
    if ([string]::IsNullOrWhiteSpace($pairingCode) -and [Environment]::UserInteractive) {
      $secure = Read-Host -Prompt 'Pairing code' -AsSecureString
      $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
      try {
        $pairingCode = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
      } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
      }
    }
    if ([string]::IsNullOrWhiteSpace($pairingCode)) {
      throw 'Pairing code is required. Pass -Code <code> or set MACHINE_PAIRING_CODE.'
    }
    $pairingCode = $pairingCode.Trim()
    if ($pairingCode -notmatch '^[\\x21-\\x7e]{24,128}$') {
      throw 'Invalid pairing code format.'
    }

    Write-Host '[shiguang-machine] Pairing device ...'
    $savedEnv = @{
      MACHINE_PAIRING_CODE = $env:MACHINE_PAIRING_CODE
      MACHINE_ENV_FILE = $env:MACHINE_ENV_FILE
      MACHINE_CREDENTIALS_FILE = $env:MACHINE_CREDENTIALS_FILE
      MACHINE_WS_URL = $env:MACHINE_WS_URL
      MACHINE_WORKSPACE = $env:MACHINE_WORKSPACE
    }
    Push-Location -LiteralPath $InstallDir
    try {
      Remove-Item Env:MACHINE_PAIRING_CODE -ErrorAction SilentlyContinue
      $env:MACHINE_ENV_FILE = $envFile
      $env:MACHINE_CREDENTIALS_FILE = $credsFile
      $env:MACHINE_WS_URL = $WsUrl
      $env:MACHINE_WORKSPACE = $Workspace
      $pairingCode | & $nodePath $bundlePath pair --replace
      if ($LASTEXITCODE -ne 0) {
        throw "Pairing failed with exit code $LASTEXITCODE."
      }
    } finally {
      $pairingCode = $null
      Pop-Location
      foreach ($k in $savedEnv.Keys) {
        if ($null -eq $savedEnv[$k]) {
          Remove-Item -LiteralPath "Env:$k" -ErrorAction SilentlyContinue
        } else {
          Set-Item -LiteralPath "Env:$k" -Value $savedEnv[$k]
        }
      }
    }
  }

  if ($NoService) {
    Write-Host "[shiguang-machine] Installed at $bundlePath (service registration skipped)."
    return
  }

  # 6. Write secret-free launcher & register/start Scheduled Task
  $launcherPath = Join-Path $InstallDir 'run.ps1'
  $stdoutLog = Join-Path $logDir 'daemon.log'
  $stderrLog = Join-Path $logDir 'daemon.err.log'
  $launcherLines = @(
    '$ErrorActionPreference = ''Stop'''
    ('Set-Location -LiteralPath ' + (Format-PsSingleQuote $InstallDir))
    ('$env:MACHINE_ENV_FILE = ' + (Format-PsSingleQuote $envFile))
    ('$env:MACHINE_CREDENTIALS_FILE = ' + (Format-PsSingleQuote $credsFile))
    ('& ' + (Format-PsSingleQuote $nodePath) + ' ' + (Format-PsSingleQuote $bundlePath) + ' >> ' + (Format-PsSingleQuote $stdoutLog) + ' 2>> ' + (Format-PsSingleQuote $stderrLog))
  )
  [IO.File]::WriteAllText($launcherPath, (($launcherLines -join "\`n") + "\`n"), $utf8NoBom)
  Protect-PrivateFile -FilePath $launcherPath

  $taskName = 'ShiGuangMachine'
  $registered = $false
  try {
    $psExe = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    $taskArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $launcherPath + '"'
    $action = New-ScheduledTaskAction -Execute $psExe -Argument $taskArgs -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing) {
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'ShiGuang Personal Machine Daemon' | Out-Null
    Start-ScheduledTask -TaskName $taskName
    $registered = $true
    Write-Host "[shiguang-machine] Scheduled Task '$taskName' registered and started."
  } catch {
    Write-Warning "Could not register Scheduled Task ($($_.Exception.Message)). Starting daemon in background instead."
  }

  if (-not $registered) {
    Start-Process -FilePath $nodePath -ArgumentList @('"' + $bundlePath + '"') -WorkingDirectory $InstallDir -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog | Out-Null
    Write-Host "[shiguang-machine] Started in background. Logs: $stdoutLog"
  }
}
`;
}
