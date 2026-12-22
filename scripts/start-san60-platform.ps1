[CmdletBinding()]
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
# npm can pass PowerShell 7's module path to Windows PowerShell 5.1.
# Resolve built-in cmdlets from the matching runtime in this launcher only.
if ($PSVersionTable.PSEdition -eq 'Desktop') {
  $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
}
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$localVoiceConfig = Join-Path $repo 'config/aliyun-demo.local.psd1'
if (Test-Path -LiteralPath $localVoiceConfig -PathType Leaf) {
  $options = @{ IncludeSan60 = $true }
  if ($CheckOnly) { $options.CheckOnly = $true }
  & (Join-Path $PSScriptRoot 'start-aliyun-demo.ps1') @options
} else {
  if ($CheckOnly) { throw 'Voice configuration is missing: config/aliyun-demo.local.psd1' }
  & node (Join-Path $PSScriptRoot 'san60-dev.mjs')
  if ($LASTEXITCODE -ne 0) { throw "SAN60 platform exited with code $LASTEXITCODE." }
}
