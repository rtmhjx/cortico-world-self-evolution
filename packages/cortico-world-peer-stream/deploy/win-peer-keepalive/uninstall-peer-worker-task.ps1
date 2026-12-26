#Requires -Version 5.1
<#
.SYNOPSIS
    Stop and remove Windows Task Scheduler keepalive task(s) for Cortico peer-stream worker
    (and optional callback receiver).
.DESCRIPTION
    Preserves all user data, config.json, callbacks.jsonl, and logs by default.
    Use -RemoveWrapperScripts to delete only the auto-generated wrapper scripts and XML files
    under <WorkerDir>\keepalive. Supports -DryRun and -WhatIf.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'Cortico-PeerWorker',
    [switch]$IncludeCallback,
    [string]$CallbackTaskName = 'Cortico-PeerCallback',
    [string]$WorkerDir = 'C:\Coopanion-worker',
    [string]$XmlOutDir = '',
    [switch]$RemoveWrapperScripts,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$targets = @($TaskName)
if ($IncludeCallback) {
    $targets += $CallbackTaskName
}

foreach ($name in $targets) {
    if ($DryRun) {
        Write-Host "[DRY-RUN] Would query/end/delete task: $name" -ForegroundColor Cyan
        Write-Host "[DRY-RUN]   schtasks.exe /End /TN `"$name`"" -ForegroundColor Cyan
        Write-Host "[DRY-RUN]   schtasks.exe /Delete /TN `"$name`" /F" -ForegroundColor Cyan
        continue
    }

    if (-not $PSCmdlet.ShouldProcess($name, 'Stop and delete scheduled task')) {
        continue
    }

    & schtasks.exe /Query /TN $name 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[SKIP] Task '$name' is not registered." -ForegroundColor Yellow
        continue
    }

    & schtasks.exe /End /TN $name 2>$null | Out-Null
    Start-Sleep -Milliseconds 500
    & schtasks.exe /Delete /TN $name /F
    if ($LASTEXITCODE -ne 0) {
        throw "schtasks /Delete failed for '$name' with exit code $LASTEXITCODE. If registered with OnStart/HighestAvailable, run PowerShell as Administrator."
    }
    Write-Host "[OK] Removed task '$name'." -ForegroundColor Green
}

if ($RemoveWrapperScripts) {
    $keepaliveDir = if ($XmlOutDir -and $XmlOutDir.Trim()) { $XmlOutDir.Trim() } else { Join-Path $WorkerDir 'keepalive' }
    $files = @(
        (Join-Path $keepaliveDir 'run-peer-worker.ps1'),
        (Join-Path $keepaliveDir "$TaskName.xml")
    )
    if ($IncludeCallback) {
        $files += (Join-Path $keepaliveDir 'run-callback-receiver.ps1')
        $files += (Join-Path $keepaliveDir "$CallbackTaskName.xml")
    }
    foreach ($f in $files) {
        if ($DryRun) {
            Write-Host "[DRY-RUN] Would remove wrapper file if present: $f" -ForegroundColor Cyan
            continue
        }
        if ((Test-Path -LiteralPath $f) -and $PSCmdlet.ShouldProcess($f, 'Remove generated wrapper/XML file')) {
            Remove-Item -LiteralPath $f -Force
            Write-Host "[OK] Removed $f" -ForegroundColor Green
        }
    }
}
