#Requires -Version 5.1
<#
.SYNOPSIS
    Register Windows Task Scheduler keepalive task(s) for Cortico peer-stream worker
    (and optional callback receiver), decoupled from the main instance workspace_run lifecycle.
.DESCRIPTION
    Uses native Windows schtasks.exe with UTF-16LE Task Scheduler 1.2 XML (no NSSM or
    third-party service wrapper required). Configures boot/logon autostart, automatic
    restart on failure, ExecutionTimeLimit=PT0S (disables the 72-hour default kill),
    battery-safe execution, and UTF-8 (no BOM) log redirection via Start-Process so
    PowerShell 5.1 does not corrupt Node.js logs with UTF-16LE/GBK mojibake.

    Staging deliverable: preview with -DryRun or -WhatIf before applying on Windows 11.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$AppDir = 'C:\Coopanion\resources\app',
    [string]$WorkerDir = 'C:\Coopanion-worker',
    [string]$DataDir = '',
    [string]$TaskName = 'Cortico-PeerWorker',
    [string]$NodePath = '',
    [ValidateSet('OnStart', 'OnLogon')]
    [string]$Trigger = 'OnStart',
    [string]$RunAsUser = '',
    [ValidateSet('HighestAvailable', 'LeastPrivilege')]
    [string]$RunLevel = '',
    [ValidateRange(1, 60)]
    [int]$RestartIntervalMinutes = 1,
    [ValidateRange(1, 999)]
    [int]$RestartCount = 999,
    [ValidateRange(0, 600)]
    [int]$BootDelaySeconds = 30,
    [string]$CoopanionVersion = '0.2.28',
    [string]$EnvFile = '',
    [string]$StartPaused = '1',
    [switch]$IncludeCallback,
    [string]$CallbackTaskName = 'Cortico-PeerCallback',
    [string]$CallbackScript = '',
    [ValidateRange(1, 65535)]
    [int]$CallbackPort = 7801,
    [string]$CallbackOutPath = '',
    [string]$XmlOutDir = '',
    [switch]$StartNow,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Escape-XmlText {
    param([string]$Value)
    if ($null -eq $Value) { return '' }
    return [System.Security.SecurityElement]::Escape($Value)
}

function ConvertTo-PsSingleQuoted {
    param([string]$Value)
    if ($null -eq $Value) { return "''" }
    return "'" + $Value.Replace("'", "''") + "'"
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

function Write-Utf16Xml {
    param([string]$Path, [string]$Content)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $enc = New-Object System.Text.UnicodeEncoding($false, $true)
    [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

function Resolve-NodeExecutable {
    param([string]$Explicit)
    if ($Explicit -and $Explicit.Trim()) {
        return $Explicit.Trim()
    }
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        return $cmd.Source
    }
    return 'node.exe'
}

function New-TaskXml {
    param(
        [string]$Description,
        [string]$TriggerType,
        [int]$DelaySec,
        [string]$PrincipalUser,
        [string]$PrincipalLogonType,
        [string]$PrincipalRunLevel,
        [string]$Command,
        [string]$Arguments,
        [string]$WorkingDirectory,
        [int]$RetryMinutes,
        [int]$RetryCount
    )

    if ($TriggerType -eq 'OnStart') {
        $delayBlock = ''
        if ($DelaySec -gt 0) {
            $delayBlock = "`r`n      <Delay>PT${DelaySec}S</Delay>"
        }
        $triggerXml = @"
    <BootTrigger>$delayBlock
      <Enabled>true</Enabled>
    </BootTrigger>
"@
    } else {
        $triggerXml = @"
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
"@
    }

    $logonTypeLine = ''
    if ($PrincipalLogonType) {
        $logonTypeLine = "`r`n      <LogonType>$(Escape-XmlText $PrincipalLogonType)</LogonType>"
    }

    $descEsc = Escape-XmlText $Description
    $userEsc = Escape-XmlText $PrincipalUser
    $levelEsc = Escape-XmlText $PrincipalRunLevel
    $cmdEsc = Escape-XmlText $Command
    $argsEsc = Escape-XmlText $Arguments
    $cwdEsc = Escape-XmlText $WorkingDirectory

    return @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>Cortico-Peer-Keepalive</Author>
    <Description>$descEsc</Description>
  </RegistrationInfo>
  <Triggers>
$triggerXml
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$userEsc</UserId>$logonTypeLine
      <RunLevel>$levelEsc</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT${RetryMinutes}M</Interval>
      <Count>$RetryCount</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$cmdEsc</Command>
      <Arguments>$argsEsc</Arguments>
      <WorkingDirectory>$cwdEsc</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}

function New-WorkerWrapperScript {
    param(
        [string]$ResolvedNode,
        [string]$ResolvedAppDir,
        [string]$ResolvedDataDir,
        [string]$ResolvedEnvFile,
        [string]$Version,
        [string]$PausedFlag
    )

    $qNode = ConvertTo-PsSingleQuoted $ResolvedNode
    $qApp = ConvertTo-PsSingleQuoted $ResolvedAppDir
    $qData = ConvertTo-PsSingleQuoted $ResolvedDataDir
    $qEnv = ConvertTo-PsSingleQuoted $ResolvedEnvFile
    $qVer = ConvertTo-PsSingleQuoted $Version
    $qPaused = ConvertTo-PsSingleQuoted $PausedFlag

    return @"
#Requires -Version 5.1
# Auto-generated by install-peer-worker-task.ps1. No secrets are stored in this file.
Set-StrictMode -Version Latest
`$ErrorActionPreference = 'Stop'

`$NodeExe = $qNode
`$AppDir = $qApp
`$DataDir = $qData
`$EnvFile = $qEnv
`$LogDir = Join-Path `$DataDir 'logs'
`$PidFile = Join-Path `$LogDir 'worker-core.pid'
`$OutLog = Join-Path `$LogDir 'worker-core.out.log'
`$ErrLog = Join-Path `$LogDir 'worker-core.err.log'
`$LifecycleLog = Join-Path `$LogDir 'worker-core.lifecycle.log'
New-Item -ItemType Directory -Force -Path `$LogDir | Out-Null

`$Utf8NoBom = New-Object System.Text.UTF8Encoding(`$false)
[Console]::OutputEncoding = `$Utf8NoBom
`$OutputEncoding = `$Utf8NoBom

function Write-Lifecycle {
    param([string]`$Message)
    `$line = ('[{0}] {1}' -f ([DateTime]::UtcNow.ToString('o')), `$Message) + [Environment]::NewLine
    [System.IO.File]::AppendAllText(`$LifecycleLog, `$line, `$Utf8NoBom)
}

function Rotate-LogFile {
    param([string]`$Path, [int]`$Keep = 5)
    if (-not (Test-Path -LiteralPath `$Path)) { return }
    `$info = Get-Item -LiteralPath `$Path
    if (`$info.Length -le 0) { return }
    for (`$i = `$Keep; `$i -ge 2; `$i--) {
        `$src = '{0}.{1}' -f `$Path, (`$i - 1)
        `$dst = '{0}.{1}' -f `$Path, `$i
        if (Test-Path -LiteralPath `$src) {
            Move-Item -LiteralPath `$src -Destination `$dst -Force
        }
    }
    Move-Item -LiteralPath `$Path -Destination ('{0}.1' -f `$Path) -Force
}

function Import-DotEnvFile {
    param([string]`$Path)
    if (-not `$Path -or -not (Test-Path -LiteralPath `$Path)) { return }
    foreach (`$raw in [System.IO.File]::ReadAllLines(`$Path, `$Utf8NoBom)) {
        `$line = `$raw.Trim()
        if (-not `$line -or `$line.StartsWith('#')) { continue }
        if (`$line.StartsWith('export ')) { `$line = `$line.Substring(7).Trim() }
        `$eq = `$line.IndexOf('=')
        if (`$eq -le 0) { continue }
        `$k = `$line.Substring(0, `$eq).Trim()
        if (`$k -notmatch '^[A-Za-z_][A-Za-z0-9_]*`$') { continue }
        `$v = `$line.Substring(`$eq + 1).Trim()
        if ((`$v.Length -ge 2) -and ((`$v.StartsWith('"') -and `$v.EndsWith('"')) -or (`$v.StartsWith("'") -and `$v.EndsWith("'")))) {
            `$v = `$v.Substring(1, `$v.Length - 2)
        }
        [System.Environment]::SetEnvironmentVariable(`$k, `$v, 'Process')
    }
}

Import-DotEnvFile -Path `$EnvFile

`$env:CORTICO_COMPANION_DATA = `$DataDir
`$env:CORTICO_HOME = `$DataDir
`$env:CORTICO_EXTENSIONS_DIR = Join-Path `$DataDir 'extensions'
`$env:CORTICO_SUPERVISED = '1'
`$env:CORTICO_START_PAUSED = $qPaused
`$env:COOPANION_VERSION = $qVer
`$env:COOPANION_CHANNEL = 'stable'
`$env:COOPANION_SELF_UPDATE = '0'
`$env:NO_COLOR = '1'

Rotate-LogFile -Path `$OutLog -Keep 5
Rotate-LogFile -Path `$ErrLog -Keep 5

`$nodeArgs = @(
    '--use-env-proxy',
    '--use-system-ca',
    '--expose-gc',
    '--import',
    'tsx',
    'core/boot.ts'
)

`$proc = `$null
`$exitCode = 1
try {
    Write-Lifecycle ('starting worker: node={0} cwd={1} dataDir={2}' -f `$NodeExe, `$AppDir, `$DataDir)
    # Start-Process preserves raw UTF-8 bytes emitted by Node.js (avoids PS 5.1 Out-File UTF-16LE/GBK mojibake).
    `$proc = Start-Process -FilePath `$NodeExe ``
        -ArgumentList `$nodeArgs ``
        -WorkingDirectory `$AppDir ``
        -NoNewWindow ``
        -PassThru ``
        -RedirectStandardOutput `$OutLog ``
        -RedirectStandardError `$ErrLog
    [System.IO.File]::WriteAllText(`$PidFile, [string]`$proc.Id, `$Utf8NoBom)
    `$proc.WaitForExit()
    `$exitCode = [int]`$proc.ExitCode
    Write-Lifecycle ('worker exited: pid={0} exitCode={1}' -f `$proc.Id, `$exitCode)
} catch {
    Write-Lifecycle ('worker launch error: {0}' -f `$_.Exception.Message)
    `$exitCode = 1
} finally {
    if (`$proc -and -not `$proc.HasExited) {
        try { Stop-Process -Id `$proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
    if (Test-Path -LiteralPath `$PidFile) {
        Remove-Item -LiteralPath `$PidFile -Force -ErrorAction SilentlyContinue
    }
}
exit `$exitCode
"@
}

function New-CallbackWrapperScript {
    param(
        [string]$ResolvedNode,
        [string]$ResolvedDataDir,
        [string]$ResolvedEnvFile,
        [string]$ResolvedCallbackScript,
        [int]$Port,
        [string]$OutPath
    )

    $qNode = ConvertTo-PsSingleQuoted $ResolvedNode
    $qData = ConvertTo-PsSingleQuoted $ResolvedDataDir
    $qEnv = ConvertTo-PsSingleQuoted $ResolvedEnvFile
    $qScript = ConvertTo-PsSingleQuoted $ResolvedCallbackScript
    $qOut = ConvertTo-PsSingleQuoted $OutPath
    $qWorkDir = ConvertTo-PsSingleQuoted (Split-Path -Parent $ResolvedCallbackScript)

    return @"
#Requires -Version 5.1
# Auto-generated by install-peer-worker-task.ps1. No secrets are stored in this file.
Set-StrictMode -Version Latest
`$ErrorActionPreference = 'Stop'

`$NodeExe = $qNode
`$DataDir = $qData
`$EnvFile = $qEnv
`$CallbackScript = $qScript
`$WorkDir = $qWorkDir
`$LogDir = Join-Path `$DataDir 'logs'
`$PidFile = Join-Path `$LogDir 'callback.pid'
`$OutLog = Join-Path `$LogDir 'callback.out.log'
`$ErrLog = Join-Path `$LogDir 'callback.err.log'
`$LifecycleLog = Join-Path `$LogDir 'callback.lifecycle.log'
New-Item -ItemType Directory -Force -Path `$LogDir | Out-Null

`$Utf8NoBom = New-Object System.Text.UTF8Encoding(`$false)
[Console]::OutputEncoding = `$Utf8NoBom
`$OutputEncoding = `$Utf8NoBom

function Write-Lifecycle {
    param([string]`$Message)
    `$line = ('[{0}] {1}' -f ([DateTime]::UtcNow.ToString('o')), `$Message) + [Environment]::NewLine
    [System.IO.File]::AppendAllText(`$LifecycleLog, `$line, `$Utf8NoBom)
}

function Rotate-LogFile {
    param([string]`$Path, [int]`$Keep = 5)
    if (-not (Test-Path -LiteralPath `$Path)) { return }
    `$info = Get-Item -LiteralPath `$Path
    if (`$info.Length -le 0) { return }
    for (`$i = `$Keep; `$i -ge 2; `$i--) {
        `$src = '{0}.{1}' -f `$Path, (`$i - 1)
        `$dst = '{0}.{1}' -f `$Path, `$i
        if (Test-Path -LiteralPath `$src) {
            Move-Item -LiteralPath `$src -Destination `$dst -Force
        }
    }
    Move-Item -LiteralPath `$Path -Destination ('{0}.1' -f `$Path) -Force
}

function Import-DotEnvFile {
    param([string]`$Path)
    if (-not `$Path -or -not (Test-Path -LiteralPath `$Path)) { return }
    foreach (`$raw in [System.IO.File]::ReadAllLines(`$Path, `$Utf8NoBom)) {
        `$line = `$raw.Trim()
        if (-not `$line -or `$line.StartsWith('#')) { continue }
        if (`$line.StartsWith('export ')) { `$line = `$line.Substring(7).Trim() }
        `$eq = `$line.IndexOf('=')
        if (`$eq -le 0) { continue }
        `$k = `$line.Substring(0, `$eq).Trim()
        if (`$k -notmatch '^[A-Za-z_][A-Za-z0-9_]*`$') { continue }
        `$v = `$line.Substring(`$eq + 1).Trim()
        if ((`$v.Length -ge 2) -and ((`$v.StartsWith('"') -and `$v.EndsWith('"')) -or (`$v.StartsWith("'") -and `$v.EndsWith("'")))) {
            `$v = `$v.Substring(1, `$v.Length - 2)
        }
        [System.Environment]::SetEnvironmentVariable(`$k, `$v, 'Process')
    }
}

function Quote-WinArg {
    param([string]`$Arg)
    if (`$Arg -notmatch '[\s"]') { return `$Arg }
    return '"' + (`$Arg -replace '(\\*)"', '`$1`$1\"' -replace '(\\+)$', '`$1`$1') + '"'
}

Import-DotEnvFile -Path `$EnvFile
`$env:PEER_CALLBACK_PORT = '$Port'
`$env:PEER_CALLBACK_OUT = $qOut
`$env:NO_COLOR = '1'

Rotate-LogFile -Path `$OutLog -Keep 5
Rotate-LogFile -Path `$ErrLog -Keep 5

`$proc = `$null
`$exitCode = 1
try {
    Write-Lifecycle ('starting callback receiver: port={0} script={1}' -f '$Port', `$CallbackScript)
    `$quotedScript = Quote-WinArg -Arg `$CallbackScript
    `$proc = Start-Process -FilePath `$NodeExe ``
        -ArgumentList `$quotedScript ``
        -WorkingDirectory `$WorkDir ``
        -NoNewWindow ``
        -PassThru ``
        -RedirectStandardOutput `$OutLog ``
        -RedirectStandardError `$ErrLog
    [System.IO.File]::WriteAllText(`$PidFile, [string]`$proc.Id, `$Utf8NoBom)
    `$proc.WaitForExit()
    `$exitCode = [int]`$proc.ExitCode
    Write-Lifecycle ('callback receiver exited: pid={0} exitCode={1}' -f `$proc.Id, `$exitCode)
} catch {
    Write-Lifecycle ('callback launch error: {0}' -f `$_.Exception.Message)
    `$exitCode = 1
} finally {
    if (`$proc -and -not `$proc.HasExited) {
        try { Stop-Process -Id `$proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
    if (Test-Path -LiteralPath `$PidFile) {
        Remove-Item -LiteralPath `$PidFile -Force -ErrorAction SilentlyContinue
    }
}
exit `$exitCode
"@
}

$resolvedDataDir = if ($DataDir -and $DataDir.Trim()) { $DataDir.Trim() } else { Join-Path $WorkerDir 'data' }
$resolvedNode = Resolve-NodeExecutable -Explicit $NodePath
$resolvedEnvFile = if ($EnvFile -and $EnvFile.Trim()) { $EnvFile.Trim() } else { Join-Path $WorkerDir '.env' }
$keepaliveDir = if ($XmlOutDir -and $XmlOutDir.Trim()) { $XmlOutDir.Trim() } else { Join-Path $WorkerDir 'keepalive' }

if (-not $RunAsUser) {
    if ($Trigger -eq 'OnStart') {
        $RunAsUser = 'S-1-5-18'
    } else {
        if ($env:USERDOMAIN) {
            $RunAsUser = "$env:USERDOMAIN\$env:USERNAME"
        } else {
            $RunAsUser = $env:USERNAME
        }
    }
}
if (-not $RunLevel) {
    $RunLevel = if ($Trigger -eq 'OnStart') { 'HighestAvailable' } else { 'LeastPrivilege' }
}
$logonType = if ($RunAsUser -eq 'S-1-5-18' -or $RunAsUser -eq 'NT AUTHORITY\SYSTEM') { '' } else { 'InteractiveToken' }

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not $env:SystemRoot) { $psExe = 'powershell.exe' }

$workerWrapperPath = Join-Path $keepaliveDir 'run-peer-worker.ps1'
$workerXmlPath = Join-Path $keepaliveDir "$TaskName.xml"
$workerWrapperContent = New-WorkerWrapperScript `
    -ResolvedNode $resolvedNode `
    -ResolvedAppDir $AppDir `
    -ResolvedDataDir $resolvedDataDir `
    -ResolvedEnvFile $resolvedEnvFile `
    -Version $CoopanionVersion `
    -PausedFlag $StartPaused
$workerArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $workerWrapperPath + '"'
$workerXmlContent = New-TaskXml `
    -Description "Cortico peer-stream worker keepalive ($WorkerDir); detached from main workspace_run." `
    -TriggerType $Trigger `
    -DelaySec $BootDelaySeconds `
    -PrincipalUser $RunAsUser `
    -PrincipalLogonType $logonType `
    -PrincipalRunLevel $RunLevel `
    -Command $psExe `
    -Arguments $workerArgs `
    -WorkingDirectory $WorkerDir `
    -RetryMinutes $RestartIntervalMinutes `
    -RetryCount $RestartCount

$plan = @()
$plan += [pscustomobject]@{
    TaskName       = $TaskName
    WrapperPath    = $workerWrapperPath
    WrapperContent = $workerWrapperContent
    XmlPath        = $workerXmlPath
    XmlContent     = $workerXmlContent
}

if ($IncludeCallback) {
    $resolvedCallbackScript = if ($CallbackScript -and $CallbackScript.Trim()) {
        $CallbackScript.Trim()
    } else {
        Join-Path $WorkerDir 'callback-receiver.mjs'
    }
    $resolvedCallbackOut = if ($CallbackOutPath -and $CallbackOutPath.Trim()) {
        $CallbackOutPath.Trim()
    } else {
        Join-Path $resolvedDataDir 'logs\callbacks.jsonl'
    }
    $cbWrapperPath = Join-Path $keepaliveDir 'run-callback-receiver.ps1'
    $cbXmlPath = Join-Path $keepaliveDir "$CallbackTaskName.xml"
    $cbWrapperContent = New-CallbackWrapperScript `
        -ResolvedNode $resolvedNode `
        -ResolvedDataDir $resolvedDataDir `
        -ResolvedEnvFile $resolvedEnvFile `
        -ResolvedCallbackScript $resolvedCallbackScript `
        -Port $CallbackPort `
        -OutPath $resolvedCallbackOut
    $cbArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $cbWrapperPath + '"'
    $cbXmlContent = New-TaskXml `
        -Description "Cortico peer-stream callback receiver keepalive (127.0.0.1:$CallbackPort)." `
        -TriggerType $Trigger `
        -DelaySec $BootDelaySeconds `
        -PrincipalUser $RunAsUser `
        -PrincipalLogonType $logonType `
        -PrincipalRunLevel $RunLevel `
        -Command $psExe `
        -Arguments $cbArgs `
        -WorkingDirectory $WorkerDir `
        -RetryMinutes $RestartIntervalMinutes `
        -RetryCount $RestartCount
    $plan += [pscustomobject]@{
        TaskName       = $CallbackTaskName
        WrapperPath    = $cbWrapperPath
        WrapperContent = $cbWrapperContent
        XmlPath        = $cbXmlPath
        XmlContent     = $cbXmlContent
    }
}

foreach ($item in $plan) {
    if ($DryRun) {
        Write-Host "[DRY-RUN] Would write wrapper: $($item.WrapperPath)" -ForegroundColor Cyan
        Write-Host "[DRY-RUN] Would write XML (UTF-16LE): $($item.XmlPath)" -ForegroundColor Cyan
        Write-Host "[DRY-RUN] Would execute: schtasks.exe /Create /TN `"$($item.TaskName)`" /XML `"$($item.XmlPath)`" /F" -ForegroundColor Cyan
        if ($StartNow) {
            Write-Host "[DRY-RUN] Would execute: schtasks.exe /Run /TN `"$($item.TaskName)`"" -ForegroundColor Cyan
        }
        if ($XmlOutDir) {
            Write-Utf8NoBom -Path $item.WrapperPath -Content $item.WrapperContent
            Write-Utf16Xml -Path $item.XmlPath -Content $item.XmlContent
        }
        continue
    }

    if ($PSCmdlet.ShouldProcess($item.TaskName, "Create scheduled task from $($item.XmlPath)")) {
        Write-Utf8NoBom -Path $item.WrapperPath -Content $item.WrapperContent
        Write-Utf16Xml -Path $item.XmlPath -Content $item.XmlContent

        & schtasks.exe /Create /TN $item.TaskName /XML $item.XmlPath /F
        if ($LASTEXITCODE -ne 0) {
            throw "schtasks /Create failed for '$($item.TaskName)' with exit code $LASTEXITCODE. If using -Trigger OnStart, run PowerShell as Administrator or retry with -Trigger OnLogon."
        }
        Write-Host "[OK] Registered task '$($item.TaskName)' (trigger=$Trigger, restart=${RestartIntervalMinutes}m x $RestartCount, limit=PT0S)." -ForegroundColor Green

        if ($StartNow) {
            & schtasks.exe /Run /TN $item.TaskName
            if ($LASTEXITCODE -ne 0) {
                throw "schtasks /Run failed for '$($item.TaskName)' with exit code $LASTEXITCODE."
            }
            Write-Host "[OK] Started task '$($item.TaskName)'." -ForegroundColor Green
        }
    }
}

if (-not $DryRun -and -not $StartNow) {
    Write-Host "Tip: run check-peer-worker-health.ps1 after starting with: schtasks /Run /TN `"$TaskName`"" -ForegroundColor Yellow
}
