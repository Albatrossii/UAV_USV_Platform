param(
    [string]$Config = '',
    [string]$Python = ''
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $Config) { $Config = Join-Path $projectRoot 'vehicle-gateway/config.local.json' }
if (-not $Python) { $Python = Join-Path $projectRoot 'vehicle-gateway/.venv/Scripts/python.exe' }
if (-not (Test-Path -LiteralPath $Config)) { throw 'Create vehicle-gateway/config.local.json from config.example.json before starting.' }
if (-not (Test-Path -LiteralPath $Python)) { throw 'Create vehicle-gateway/.venv and install vehicle-gateway/requirements.txt first, or pass -Python.' }
if (-not $env:GROUND_STATION_TOKEN -or $env:GROUND_STATION_TOKEN.Length -lt 32) { throw 'Set GROUND_STATION_TOKEN (at least 32 characters) in the private environment of both backend and adapter.' }
Write-Host 'Starting MAVLink adapter. This launcher does not change control enablement or start vehicles.'
& $Python (Join-Path $projectRoot 'vehicle-gateway/gateway.py') --config $Config
exit $LASTEXITCODE
