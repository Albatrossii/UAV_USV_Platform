# Optional, process-scoped sensor settings. The platform keeps its original start and stop commands.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$worker = Join-Path $root '.local-tools\san60-interpolation\cpp_collector\ei2d_local.exe'
$previousRoot = $env:GREEN_BOAT_LOCAL_ROOT
$previousEnabled = $env:GREEN_BOAT_ENABLED
$previousWorker = $env:SAN60_INTERPOLATION_WORKER
try {
    if (Test-Path -LiteralPath $worker -PathType Leaf) {
        $env:SAN60_INTERPOLATION_WORKER = $worker
    }
    if ((Test-Path -LiteralPath (Join-Path $root '.local-tools\green-boat\venv\Scripts\python.exe') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $root '.local-tools\green-boat\green_boat_v3.pt') -PathType Leaf)) {
        $env:GREEN_BOAT_LOCAL_ROOT = $root
        $env:GREEN_BOAT_ENABLED = 'true'
    }
    & (Join-Path $root 'scripts\demo.ps1') -Action Start
} finally {
    $env:GREEN_BOAT_LOCAL_ROOT = $previousRoot
    $env:GREEN_BOAT_ENABLED = $previousEnabled
    $env:SAN60_INTERPOLATION_WORKER = $previousWorker
}
