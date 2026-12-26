#Requires -Version 5.1
<#
.SYNOPSIS
    Read-only health check for Windows Cortico peer-stream worker and callback receiver.
.DESCRIPTION
    Checks four signals without modifying system state:
      1. Windows Task Scheduler registration and run status (schtasks /Query).
      2. Loopback TCP listening ports (default: 7811 peer-stream, 17799 web, 7801 callback).
      3. Log file modification freshness (worker-core.out.log, worker-core.err.log, callback.out.log).
      4. Last heartbeat / state update age via HTTP /v1/status (token read from -TokenFile,
         -EnvFile, or $env:PEER_STREAM_TOKEN; never printed) with peer-stream-state.json fallback.

    Prints red alerts when any threshold is exceeded and returns exit code:
      0 = OK, 1 = WARN, 2 = CRIT.
#>
[CmdletBinding()]
param(
    [string]$WorkerDir = 'C:\Coopanion-worker',
    [string]$DataDir = '',
    [string]$TaskName = 'Cortico-PeerWorker',
    [string]$CallbackTaskName = 'Cortico-PeerCallback',
    [switch]$CheckCallbackTask,
    [string]$PeerHost = '127.0.0.1',
    [int]$PeerPort = 7811,
    [int]$WebPort = 17799,
    [int]$CallbackPort = 7801,
    [string]$TokenFile = '',
    [string]$EnvFile = '',
    [string]$StateFile = '',
    [string[]]$LogPaths = @(),
    [int]$WarnHeartbeatMinutes = 60,
    [int]$CritHeartbeatMinutes = 1440,
    [int]$WarnLogAgeMinutes = 1440,
    [int]$CritLogAgeMinutes = 4320,
    [int]$HttpTimeoutSec = 5,
    [switch]$SkipTaskCheck,
    [switch]$SkipPortCheck,
    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Format-AgeHuman {
    param([double]$Seconds)
    $s = [Math]::Max(0, [Math]::Round($Seconds))
    if ($s -lt 60) { return ('{0}s' -f [int]$s) }
    $m = [Math]::Floor($s / 60)
    if ($m -lt 60) { return ('{0}m{1}s' -f [int]$m, [int]($s % 60)) }
    $h = [Math]::Floor($m / 60)
    if ($h -lt 24) { return ('{0}h{1}m' -f [int]$h, [int]($m % 60)) }
    $d = [Math]::Floor($h / 24)
    return ('{0}d{1}h' -f [int]$d, [int]($h % 24))
}

function Add-CheckResult {
    param(
        [System.Collections.Generic.List[object]]$List,
        [string]$Category,
        [string]$Name,
        [ValidateSet('OK', 'WARN', 'CRIT', 'SKIP')][string]$Level,
        [string]$Detail
    )
    $List.Add([pscustomobject]@{
        category = $Category
        name     = $Name
        level    = $Level
        detail   = $Detail
    })
}

function Read-TokenFromEnvFile {
    param([string]$Path, [string]$Key = 'PEER_STREAM_TOKEN')
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return '' }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    foreach ($raw in [System.IO.File]::ReadAllLines($Path, $utf8)) {
        $line = $raw.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        if ($line.StartsWith('export ')) { $line = $line.Substring(7).Trim() }
        $eq = $line.IndexOf('=')
        if ($eq -le 0) { continue }
        $k = $line.Substring(0, $eq).Trim()
        if ($k -ne $Key) { continue }
        $v = $line.Substring($eq + 1).Trim()
        if (($v.Length -ge 2) -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) {
            $v = $v.Substring(1, $v.Length - 2)
        }
        return $v
    }
    return ''
}

function Resolve-BearerToken {
    param([string]$ExplicitTokenFile, [string]$ExplicitEnvFile, [string]$ResolvedDataDir)
    if ($ExplicitTokenFile -and (Test-Path -LiteralPath $ExplicitTokenFile)) {
        return ([System.IO.File]::ReadAllText($ExplicitTokenFile)).Trim()
    }
    if ($env:PEER_STREAM_TOKEN -and $env:PEER_STREAM_TOKEN.Trim()) {
        return $env:PEER_STREAM_TOKEN.Trim()
    }
    $envCandidates = @()
    if ($ExplicitEnvFile) { $envCandidates += $ExplicitEnvFile }
    $envCandidates += (Join-Path $WorkerDir '.env')
    foreach ($cand in $envCandidates) {
        $tok = Read-TokenFromEnvFile -Path $cand -Key 'PEER_STREAM_TOKEN'
        if ($tok) { return $tok }
    }
    $tokenCandidates = @(
        (Join-Path $ResolvedDataDir 'peer-stream.token'),
        (Join-Path $ResolvedDataDir 'home\companion\data\peer-stream.token')
    )
    foreach ($cand in $tokenCandidates) {
        if (Test-Path -LiteralPath $cand) {
            $val = ([System.IO.File]::ReadAllText($cand)).Trim()
            if ($val) { return $val }
        }
    }
    return ''
}

function Test-LoopbackPortListening {
    param([string]$HostAddr, [int]$Port, [int]$TimeoutMs = 1500)
    $netCmd = Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue
    if ($netCmd) {
        try {
            $conns = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)
            if ($conns.Count -gt 0) { return $true }
        } catch {
            # Fallback to TCP connect probe below.
        }
    }
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($HostAddr, $Port, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false) -and $client.Connected) {
            $client.EndConnect($iar)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Parse-IsoUtc {
    param($Raw)
    if ($null -eq $Raw) { return $null }
    if ($Raw -is [DateTime]) {
        return $Raw.ToUniversalTime()
    }
    if ($Raw -is [DateTimeOffset]) {
        return $Raw.UtcDateTime
    }
    if (-not ($Raw -is [string]) -or -not $Raw.Trim()) { return $null }
    try {
        $dto = [DateTimeOffset]::Parse($Raw, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal)
        return $dto.UtcDateTime
    } catch {
        return $null
    }
}

function Get-ObjectProp {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $null }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function Select-FreshestTimestamp {
    param($Payload)
    $candidates = New-Object 'System.Collections.Generic.List[object]'
    $pairs = @(
        @{ source = 'heartbeatAt'; value = (Get-ObjectProp $Payload 'heartbeatAt') },
        @{ source = 'stateUpdatedAt'; value = (Get-ObjectProp $Payload 'stateUpdatedAt') },
        @{ source = 'lastTurnEnded.at'; value = (Get-ObjectProp (Get-ObjectProp $Payload 'lastTurnEnded') 'at') },
        @{ source = 'runPhase.enteredAt'; value = (Get-ObjectProp (Get-ObjectProp $Payload 'runPhase') 'enteredAt') },
        @{ source = 'lastReportAt'; value = (Get-ObjectProp $Payload 'lastReportAt') },
        @{ source = 'activeTask.updatedAt'; value = (Get-ObjectProp (Get-ObjectProp $Payload 'activeTask') 'updatedAt') }
    )
    $recent = Get-ObjectProp $Payload 'recentTasks'
    if ($null -ne $recent) {
        $recentArr = @($recent)
        if ($recentArr.Count -gt 0) {
            $firstRecent = $recentArr[0]
            $pairs += @{ source = 'recentTasks[0].finishedAt'; value = (Get-ObjectProp $firstRecent 'finishedAt') }
            $pairs += @{ source = 'recentTasks[0].updatedAt'; value = (Get-ObjectProp $firstRecent 'updatedAt') }
        }
    }
    foreach ($p in $pairs) {
        $dt = Parse-IsoUtc -Raw $p.value
        if ($null -ne $dt) {
            $candidates.Add([pscustomobject]@{ source = $p.source; utc = $dt; raw = [string]$p.value })
        }
    }
    if ($candidates.Count -eq 0) { return $null }
    return ($candidates | Sort-Object -Property utc -Descending | Select-Object -First 1)
}

function Check-SchTask {
    param([string]$Name, [System.Collections.Generic.List[object]]$Results)
    try {
        $raw = & schtasks.exe /Query /TN $Name /FO CSV /NH 2>$null
        if ($LASTEXITCODE -ne 0) {
            Add-CheckResult -List $Results -Category 'task' -Name $Name -Level 'CRIT' -Detail 'scheduled task not found or inaccessible'
            return
        }
        $line = ($raw | Where-Object { $_ -and $_.Trim() } | Select-Object -First 1)
        if (-not $line) {
            Add-CheckResult -List $Results -Category 'task' -Name $Name -Level 'WARN' -Detail 'task exists but status line empty'
            return
        }
        # CSV columns from schtasks /NH: "TaskName","Next Run Time","Status" (locale-independent positions).
        $cols = @($line | ConvertFrom-Csv -Header @('TaskName', 'NextRun', 'Status'))
        $statusText = if ($cols.Count -gt 0) { [string]$cols[0].Status } else { $line }
        # Matches EN/ZH/JA task states using ASCII \uXXXX escapes (safe on any PS 5.1 codepage).
        $isHealthy = ($statusText -match 'Running|Ready|\u6b63\u5728\u8fd0\u884c|\u5c31\u7eea|\u5b9f\u884c\u4e2d|\u6e96\u5099\u5b8c\u4e86')
        $level = if ($isHealthy) { 'OK' } else { 'WARN' }
        Add-CheckResult -List $Results -Category 'task' -Name $Name -Level $level -Detail ("status={0}" -f $statusText)
    } catch {
        Add-CheckResult -List $Results -Category 'task' -Name $Name -Level 'WARN' -Detail ("schtasks query failed: {0}" -f $_.Exception.Message)
    }
}

$nowUtc = [DateTime]::UtcNow
$resolvedDataDir = if ($DataDir -and $DataDir.Trim()) { $DataDir.Trim() } else { Join-Path $WorkerDir 'data' }
$results = New-Object 'System.Collections.Generic.List[object]'

# 1. Task Scheduler checks
if ($SkipTaskCheck) {
    Add-CheckResult -List $results -Category 'task' -Name $TaskName -Level 'SKIP' -Detail 'skipped by -SkipTaskCheck'
} else {
    Check-SchTask -Name $TaskName -Results $results
    if ($CheckCallbackTask) {
        Check-SchTask -Name $CallbackTaskName -Results $results
    }
}

# 2. TCP port checks
if ($SkipPortCheck) {
    Add-CheckResult -List $results -Category 'port' -Name 'ports' -Level 'SKIP' -Detail 'skipped by -SkipPortCheck'
} else {
    $portSpecs = @(
        @{ label = 'peer-stream'; port = $PeerPort },
        @{ label = 'worker-web'; port = $WebPort }
    )
    if ($CallbackPort -gt 0) {
        $portSpecs += @{ label = 'callback'; port = $CallbackPort }
    }
    foreach ($ps in $portSpecs) {
        if ($ps.port -le 0) { continue }
        $listening = Test-LoopbackPortListening -HostAddr $PeerHost -Port $ps.port
        if ($listening) {
            Add-CheckResult -List $results -Category 'port' -Name ("{0}:{1}" -f $ps.label, $ps.port) -Level 'OK' -Detail 'listening'
        } else {
            Add-CheckResult -List $results -Category 'port' -Name ("{0}:{1}" -f $ps.label, $ps.port) -Level 'CRIT' -Detail 'NOT listening'
        }
    }
}

# 3. Log freshness checks
$targetLogs = if ($LogPaths.Count -gt 0) {
    $LogPaths
} else {
    @(
        (Join-Path $resolvedDataDir 'logs\worker-core.out.log'),
        (Join-Path $resolvedDataDir 'logs\worker-core.err.log'),
        (Join-Path $resolvedDataDir 'logs\callback.out.log')
    )
}
foreach ($lp in $targetLogs) {
    $leaf = Split-Path -Leaf $lp
    if (-not (Test-Path -LiteralPath $lp)) {
        Add-CheckResult -List $results -Category 'log' -Name $leaf -Level 'WARN' -Detail ("missing: {0}" -f $lp)
        continue
    }
    $fi = Get-Item -LiteralPath $lp
    $ageSec = [Math]::Max(0, ($nowUtc - $fi.LastWriteTimeUtc).TotalSeconds)
    $ageMin = $ageSec / 60.0
    $ageHuman = Format-AgeHuman -Seconds $ageSec
    if ($ageMin -ge $CritLogAgeMinutes) {
        Add-CheckResult -List $results -Category 'log' -Name $leaf -Level 'CRIT' -Detail ("stale log age={0} (threshold={1}m) size={2}B updated={3}" -f $ageHuman, $CritLogAgeMinutes, $fi.Length, $fi.LastWriteTimeUtc.ToString('o'))
    } elseif ($ageMin -ge $WarnLogAgeMinutes) {
        Add-CheckResult -List $results -Category 'log' -Name $leaf -Level 'WARN' -Detail ("log age={0} (threshold={1}m) size={2}B updated={3}" -f $ageHuman, $WarnLogAgeMinutes, $fi.Length, $fi.LastWriteTimeUtc.ToString('o'))
    } else {
        Add-CheckResult -List $results -Category 'log' -Name $leaf -Level 'OK' -Detail ("age={0} size={1}B updated={2}" -f $ageHuman, $fi.Length, $fi.LastWriteTimeUtc.ToString('o'))
    }
}

# 4. Heartbeat / state freshness check
$heartbeatSample = $null
$httpReachable = $false
$token = Resolve-BearerToken -ExplicitTokenFile $TokenFile -ExplicitEnvFile $EnvFile -ResolvedDataDir $resolvedDataDir

if ($token -and $PeerPort -gt 0) {
    try {
        $uri = "http://${PeerHost}:${PeerPort}/v1/status"
        $headers = @{ Authorization = "Bearer $token" }
        $resp = Invoke-RestMethod -Method Get -Uri $uri -Headers $headers -TimeoutSec $HttpTimeoutSec -ErrorAction Stop
        $httpReachable = $true
        $heartbeatSample = Select-FreshestTimestamp -Payload $resp
        $taskId = [string](Get-ObjectProp $resp 'activeTaskId')
        if (-not $taskId) { $taskId = 'idle' }
        $epoch = Get-ObjectProp $resp 'epoch'
        $phaseState = [string](Get-ObjectProp (Get-ObjectProp $resp 'runPhase') 'state')
        if (-not $phaseState) { $phaseState = 'unknown' }
        Add-CheckResult -List $results -Category 'http' -Name '/v1/status' -Level 'OK' -Detail ("reachable task={0} phase={1} epoch={2}" -f $taskId, $phaseState, $epoch)
    } catch {
        Add-CheckResult -List $results -Category 'http' -Name '/v1/status' -Level 'CRIT' -Detail ("unreachable or auth failed: {0}" -f $_.Exception.Message)
    }
} elseif (-not $token) {
    Add-CheckResult -List $results -Category 'http' -Name '/v1/status' -Level 'SKIP' -Detail 'no token found (-TokenFile, PEER_STREAM_TOKEN, .env, or peer-stream.token)'
}

if ($null -eq $heartbeatSample) {
    $stateCandidates = @()
    if ($StateFile) { $stateCandidates += $StateFile }
    $stateCandidates += @(
        (Join-Path $resolvedDataDir 'peer-stream-state.json'),
        (Join-Path $resolvedDataDir 'home\companion\data\peer-stream-state.json')
    )
    foreach ($sf in $stateCandidates) {
        if (-not (Test-Path -LiteralPath $sf)) { continue }
        try {
            $fi = Get-Item -LiteralPath $sf
            $parsed = Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json
            $heartbeatSample = Select-FreshestTimestamp -Payload $parsed
            if ($null -eq $heartbeatSample) {
                $heartbeatSample = [pscustomobject]@{
                    source = 'stateFile.mtime'
                    utc    = $fi.LastWriteTimeUtc
                    raw    = $fi.LastWriteTimeUtc.ToString('o')
                }
            }
            break
        } catch {
            Add-CheckResult -List $results -Category 'heartbeat' -Name 'state-file' -Level 'WARN' -Detail ("failed reading {0}: {1}" -f $sf, $_.Exception.Message)
        }
    }
}

if ($null -eq $heartbeatSample) {
    $hbLevel = if ($httpReachable) { 'OK' } else { 'WARN' }
    Add-CheckResult -List $results -Category 'heartbeat' -Name 'last-heartbeat' -Level $hbLevel -Detail 'no heartbeat/report/task timestamp recorded yet'
} else {
    $hbAgeSec = [Math]::Max(0, ($nowUtc - $heartbeatSample.utc).TotalSeconds)
    $hbAgeMin = $hbAgeSec / 60.0
    $hbHuman = Format-AgeHuman -Seconds $hbAgeSec
    $aliveHint = if ($httpReachable) { ' (HTTP alive: idle without recent task/report)' } else { '' }
    if ($hbAgeMin -ge $CritHeartbeatMinutes) {
        Add-CheckResult -List $results -Category 'heartbeat' -Name 'last-heartbeat' -Level 'CRIT' -Detail ("STALE heartbeat age={0} >= {1}m source={2} last={3}{4}" -f $hbHuman, $CritHeartbeatMinutes, $heartbeatSample.source, $heartbeatSample.raw, $aliveHint)
    } elseif ($hbAgeMin -ge $WarnHeartbeatMinutes) {
        Add-CheckResult -List $results -Category 'heartbeat' -Name 'last-heartbeat' -Level 'WARN' -Detail ("stale heartbeat age={0} >= {1}m source={2} last={3}{4}" -f $hbHuman, $WarnHeartbeatMinutes, $heartbeatSample.source, $heartbeatSample.raw, $aliveHint)
    } else {
        Add-CheckResult -List $results -Category 'heartbeat' -Name 'last-heartbeat' -Level 'OK' -Detail ("age={0} source={1} last={2}" -f $hbHuman, $heartbeatSample.source, $heartbeatSample.raw)
    }
}

$hasCrit = @($results | Where-Object { $_.level -eq 'CRIT' }).Count -gt 0
$hasWarn = @($results | Where-Object { $_.level -eq 'WARN' }).Count -gt 0
$overall = if ($hasCrit) { 'CRIT' } elseif ($hasWarn) { 'WARN' } else { 'OK' }
$exitCode = if ($hasCrit) { 2 } elseif ($hasWarn) { 1 } else { 0 }

if ($Json) {
    $payload = [ordered]@{
        checkedAt = $nowUtc.ToString('o')
        overall   = $overall
        exitCode  = $exitCode
        checks    = @($results)
    }
    Write-Output ($payload | ConvertTo-Json -Depth 5)
} else {
    Write-Host ("=== Cortico Peer Worker Health ({0}) ===" -f $nowUtc.ToString('yyyy-MM-dd HH:mm:ssZ'))
    foreach ($r in $results) {
        $color = switch ($r.level) {
            'OK'   { 'Green' }
            'WARN' { 'Yellow' }
            'CRIT' { 'Red' }
            default { 'Gray' }
        }
        Write-Host ("[{0}] {1}/{2}: {3}" -f $r.level.PadRight(4), $r.category, $r.name, $r.detail) -ForegroundColor $color
    }
    $summaryColor = if ($overall -eq 'CRIT') { 'Red' } elseif ($overall -eq 'WARN') { 'Yellow' } else { 'Green' }
    Write-Host ("Overall: {0} (exit={1})" -f $overall, $exitCode) -ForegroundColor $summaryColor
}

exit $exitCode
