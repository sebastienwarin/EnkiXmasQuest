param([string]$Compiler = 'g++')

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$repository = Split-Path (Split-Path $project -Parent) -Parent
$json = Join-Path $project '.pio\libdeps\az-delivery-devkit-v4\ArduinoJson\src'
if (-not (Test-Path $json)) {
    throw 'Build the Gateway first: pio run --project-dir firmware\gateway'
}
$output = Join-Path $project '.pio\host-tests'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$prefix = @()
if ((Split-Path $Compiler -Leaf) -eq 'zig.exe') { $prefix = @('c++') }
$core = Join-Path $project 'lib\Gateway'
$session = Join-Path $repository 'firmware\pixel-buddy\lib\Session'
$executable = Join-Path $output 'gateway-tests.exe'
$compilerPath = (Get-Command $Compiler -CommandType Application -ErrorAction Stop).Source
$previousPath = $env:PATH
try {
    $env:PATH = (Split-Path $compilerPath -Parent) + ';' + $previousPath
    & $compilerPath @prefix '-std=c++11' '-Wall' '-Wextra' '-Werror' "-I$json" "-I$core" "-I$session" `
        (Join-Path $PSScriptRoot 'host\gateway_test.cpp') (Join-Path $core 'Gateway.cpp') `
        (Join-Path $session 'Session.cpp') '-o' $executable
    if ($LASTEXITCODE -ne 0) { throw "Gateway host test compilation failed (exit $LASTEXITCODE)." }
    & $executable (Join-Path $repository 'test\fixtures\contract-v1.jsonl') `
        (Join-Path $repository 'test\fixtures\gateway-usb-v1.jsonl') `
        (Join-Path $repository 'test\fixtures\assignment-four-v1.jsonl')
    if ($LASTEXITCODE -ne 0) { throw "Gateway host tests failed (exit $LASTEXITCODE)." }
} finally {
    $env:PATH = $previousPath
}
