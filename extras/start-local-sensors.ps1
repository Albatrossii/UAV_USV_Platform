# Run this from a Windows x64 checkout. Hardware connections and credentials stay local.
[CmdletBinding()]
param(
    [switch]$PrepareOnly,
    [string]$Python
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$worker = Join-Path $root '.local-tools\san60-interpolation\cpp_collector\ei2d_local.exe'

# The launcher can default to a newer Python without compatible CPU wheels.
if (!$Python) {
    $probe = 'import sys; print(sys.executable) if (3, 10) <= sys.version_info[:2] <= (3, 12) and sys.maxsize > 2**32 else sys.exit(1)'
    $command = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($command -and $command.Source -notlike '*\Microsoft\WindowsApps\python.exe') {
        try { $Python = & $command.Source -c $probe 2>$null }
        catch { $Python = $null }
    }
    if (!$Python -and (Get-Command py.exe -ErrorAction SilentlyContinue)) {
        foreach ($version in '-3.10', '-3.11', '-3.12') {
            # Windows PowerShell 5.1 can throw when py reports a missing version on stderr.
            try { $Python = & py.exe $version -c $probe 2>$null }
            catch { continue }
            if ($Python) { break }
        }
    }
    if (!$Python) { throw 'Install Python 3.10-3.12 x64 or specify -Python with the path to python.exe.' }
}
& $Python -B -X utf8 (Join-Path $PSScriptRoot 'install-sensor-assets.py') --prepare
if ($LASTEXITCODE -ne 0) { throw 'Sensor setup failed. Check the file hashes and Python dependency output above.' }

$frontend = Join-Path $root 'frontend'
if (!(Test-Path -LiteralPath (Join-Path $frontend 'node_modules'))) {
    & npm.cmd --prefix $frontend ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Frontend dependency setup failed.' }
} elseif (!(Test-Path -LiteralPath (Join-Path $frontend 'node_modules\plotly.js-dist-min\plotly.min.js')) -or
          !(Test-Path -LiteralPath (Join-Path $frontend 'node_modules\vite\bin\vite.js'))) {
    & npm.cmd --prefix $frontend install --no-save --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Frontend dependencies need to be updated.' }
}
if ($PrepareOnly) { return }

$previous = @{}
foreach ($name in 'GREEN_BOAT_LOCAL_ROOT','GREEN_BOAT_ENABLED','SAN60_INTERPOLATION_WORKER','SPRING_CONFIG_ADDITIONAL_LOCATION','PLATFORM_INTEGRATION_TOKEN','APP_ALGORITHM_PYTHON_COMMAND') {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    $env:SAN60_INTERPOLATION_WORKER = $worker
    $env:GREEN_BOAT_LOCAL_ROOT = $root
    $env:GREEN_BOAT_ENABLED = 'true'
    if (!$env:APP_ALGORITHM_PYTHON_COMMAND -and !$env:PYTHON_EXECUTABLE -and
        !(Test-Path -LiteralPath (Join-Path $root 'algorithm-service\.venv\Scripts\python.exe'))) {
        $env:APP_ALGORITHM_PYTHON_COMMAND = Join-Path $root '.local-tools\green-boat\venv\Scripts\python.exe'
    }
    if (Test-Path -LiteralPath (Join-Path $root 'config\aliyun-demo.local.psd1') -PathType Leaf) {
        & (Join-Path $root 'scripts\demo.ps1') -Action Start
    } else {
        # A clean checkout uses the normal MySQL platform settings, without the voice demo.
        $resources = Join-Path $root 'backend\src\main\resources'
        if (!$env:SPRING_CONFIG_ADDITIONAL_LOCATION -and
            !(Test-Path -LiteralPath (Join-Path $resources 'application-local.yml') -PathType Leaf)) {
            if (!$env:BOOTSTRAP_ADMIN_PASSWORD) {
                throw 'Set BOOTSTRAP_ADMIN_PASSWORD in this terminal and configure MYSQL_URL, MYSQL_USERNAME and MYSQL_PASSWORD for your local database.'
            }
            $env:SPRING_CONFIG_ADDITIONAL_LOCATION = 'file:' + (Join-Path $resources 'application-local.example.yml').Replace('\','/')
            if (!$env:PLATFORM_INTEGRATION_TOKEN) {
                $env:PLATFORM_INTEGRATION_TOKEN = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
            }
        }
        & node.exe (Join-Path $root 'scripts\dev.mjs')
        if ($LASTEXITCODE -ne 0) { throw 'Platform startup failed. See the messages above.' }
    }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
