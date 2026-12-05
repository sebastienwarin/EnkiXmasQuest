param([string]$Compiler = 'g++', [switch]$MeasureLoad)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$repository = Split-Path (Split-Path $project -Parent) -Parent
$json = Join-Path $project '.pio\libdeps\virtual-buddy-hub\ArduinoJson\src'
if (-not (Test-Path $json)) { throw 'Build the Hub first with PlatformIO.' }
$output = Join-Path $project '.pio\host-tests'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$core = Join-Path $project 'lib\Hub'
$session = Join-Path $repository 'firmware\pixel-buddy\lib\Session'
$gateway = Join-Path $repository 'firmware\gateway\lib\Gateway'
$executable = Join-Path $output 'hub-tests.exe'
$compilerPath = (Get-Command $Compiler -CommandType Application -ErrorAction Stop).Source
$prefix = @()
if ((Split-Path $compilerPath -Leaf) -eq 'zig.exe') { $prefix = @('c++') }
$previousPath = $env:PATH
try {
    $env:PATH = (Split-Path $compilerPath -Parent) + ';' + $previousPath
    & $compilerPath @prefix '-std=c++11' '-Wall' '-Wextra' '-Werror' "-I$json" "-I$core" "-I$session" "-I$gateway" `
        (Join-Path $PSScriptRoot 'host\hub_test.cpp') (Join-Path $core 'Hub.cpp') (Join-Path $core 'Console.cpp') `
        (Join-Path $session 'Session.cpp') (Join-Path $gateway 'Gateway.cpp') '-o' $executable
    if ($LASTEXITCODE -ne 0) { throw 'Hub host test compilation failed.' }
    $arguments = @((Join-Path $repository 'test\fixtures'))
    if ($MeasureLoad) { $arguments += '--measure-load' }
    & $executable @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Hub host tests failed.' }
} finally {
    $env:PATH = $previousPath
}
