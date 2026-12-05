param(
    [string[]]$Trace = @(),
    [switch]$Check,
    [string]$Compiler = 'g++'
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$quest = Join-Path $project 'lib\Quest'
$output = Join-Path $project '.pio\host-tests'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$prefix = @()
if ((Split-Path $Compiler -Leaf) -eq 'zig.exe') { $prefix = @('c++') }
$exe = Join-Path $output 'shake-replay.exe'
& $Compiler @prefix -x c++ -std=c++11 -Wall -Wextra -Werror -DQUEST_SHAKE_DIAGNOSTICS=1 "-I$quest" `
    (Join-Path $PSScriptRoot 'host\shake_replay.cpp') (Join-Path $quest 'ShakeDetector.cpp') -o $exe
if ($LASTEXITCODE -ne 0) { throw 'Shake replay compilation failed.' }
if (-not $Trace.Count) {
    $Trace = @(Get-ChildItem (Join-Path $PSScriptRoot 'shake_traces') -Filter '*.csv' -ErrorAction SilentlyContinue |
        Sort-Object Name | ForEach-Object { $_.FullName })
}
if (-not $Trace.Count) { Write-Host 'No shake trace found in test\shake_traces.'; return }
$arguments = @($Trace)
if ($Check) { $arguments = @('--check') + $arguments }
& $exe @arguments
if ($LASTEXITCODE -ne 0) { throw 'Shake replay reported mismatches or non-deterministic results.' }
