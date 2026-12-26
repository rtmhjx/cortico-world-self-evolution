# Headless Cortico worker instance (peer-stream) for Windows.
# Run with schtasks so it survives reboots:
#   schtasks /Create /TN "Cortico Worker" /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Cortico-worker\windows-worker.ps1" /SC ONSTART /RL HIGHEST /F
#   schtasks /Run /TN "Cortico Worker"
$ErrorActionPreference = 'Stop'
$AppDir  = if ($env:COOPANION_APP_DIR) { $env:COOPANION_APP_DIR } else { 'C:\Cortico\resources\app' }
$DataDir = if ($env:CORTICO_COMPANION_DATA) {$env:CORTICO_COMPANION_DATA } else { 'C:\Cortico-worker\data' }
$LogDir  = Join-Path $DataDir 'logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$env:CORTICO_COMPANION_DATA = $DataDir
$env:CORTICO_HOME = $DataDir
$env:CORTICO_EXTENSIONS_DIR = Join-Path $DataDir 'extensions'
$env:CORTICO_SUPERVISED = '1'
$env:CORTICO_START_PAUSED = '1'
$env:COOPANION_VERSION = '0.2.28'
$env:COOPANION_CHANNEL = 'stable'
$env:COOPANION_SELF_UPDATE = '0'

Set-Location $AppDir
node --use-env-proxy --use-system-ca --expose-gc --import tsx core/boot.ts 2>&1 | Out-File -FilePath (Join-Path $LogDir 'worker-core.log') -Encoding utf8 -Append
