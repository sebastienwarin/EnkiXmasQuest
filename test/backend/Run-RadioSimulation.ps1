param(
    [Parameter(Mandatory = $true)][string]$PocketBase,
    [string]$Compiler = 'g++',
    [switch]$Final
)
$ErrorActionPreference = 'Stop'
$repository = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$gateway = Join-Path $repository 'firmware\gateway'
$session = Join-Path $repository 'firmware\pixel-buddy\lib\Session'
$hub = Join-Path $repository 'firmware\virtual-buddy-hub\lib\Hub'
$json = Join-Path $gateway '.pio\libdeps\az-delivery-devkit-v4\ArduinoJson\src'
$hostTests = Join-Path $gateway '.pio\host-tests'
$output = Join-Path $hostTests 'radio-harness.exe'
$compilerPath = (Get-Command $Compiler -CommandType Application -ErrorAction Stop).Source
if (-not (Test-Path -LiteralPath $json -PathType Container)) {
    throw "ArduinoJson dependency not found: $json. Restore the Gateway PlatformIO dependencies first."
}
New-Item -ItemType Directory -Force -Path $hostTests | Out-Null
$previousPath = $env:PATH
try {
    $env:PATH = (Split-Path $compilerPath -Parent) + ';' + $previousPath
    & $compilerPath '-std=c++11' '-Wall' '-Wextra' '-Werror' "-I$json" "-I$gateway\lib\Gateway" "-I$session" "-I$hub" `
        (Join-Path $PSScriptRoot 'radio-harness.cpp') (Join-Path $gateway 'lib\Gateway\Gateway.cpp') `
        (Join-Path $session 'Session.cpp') (Join-Path $hub 'Hub.cpp') '-o' $output
    if ($LASTEXITCODE -ne 0) { throw 'Radio harness compilation failed' }
    $arguments = @((Join-Path $PSScriptRoot 'radio-flow.cjs'), $PocketBase, $output)
    if ($Final) { $arguments += @('--final', '35') }
    & node @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Radio simulation failed' }
} finally {
    $env:PATH = $previousPath
}
