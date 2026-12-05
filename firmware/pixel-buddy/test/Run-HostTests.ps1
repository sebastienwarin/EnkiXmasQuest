param([string]$Compiler = 'g++')

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$repository = Split-Path (Split-Path $project -Parent) -Parent
$dependencies = Join-Path $project '.pio\libdeps\quest-production'
$json = Join-Path $dependencies 'ArduinoJson\src'
$unity = Join-Path $dependencies 'Unity\src'
if (-not (Test-Path $unity)) {
    throw 'Build the hardware tests first: pio test -e quest-production --without-uploading --without-testing'
}
$output = Join-Path $project '.pio\host-tests'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$prefix = @()
if ((Split-Path $Compiler -Leaf) -eq 'zig.exe') { $prefix = @('c++') }
$quest = Join-Path $project 'lib\Quest'
$session = Join-Path $project 'lib\Session'
$common = @('-x', 'c++', '-std=c++11', '-Wall', '-Wextra', '-Werror', "-I$unity", "-I$json", "-I$quest", "-I$session")
$unitySource = Join-Path $unity 'unity.c'
$sessionExe = Join-Path $output 'session-tests.exe'
& $Compiler @prefix @common (Join-Path $PSScriptRoot 'host\session_test.cpp') (Join-Path $session 'Session.cpp') $unitySource '-o' $sessionExe
if ($LASTEXITCODE -ne 0) { throw 'Host session test compilation failed.' }
& $sessionExe (Join-Path $repository 'test\fixtures\contract-v1.jsonl') (Join-Path $repository 'test\fixtures\assignment-four-v1.jsonl')
if ($LASTEXITCODE -ne 0) { throw 'Host session tests failed.' }
$questExe = Join-Path $output 'quest-tests.exe'
$sources = @(Get-ChildItem $quest -Filter '*.cpp' | ForEach-Object { $_.FullName })
& $Compiler @prefix @common (Join-Path $PSScriptRoot 'test_quest\test_main.cpp') @sources $unitySource '-o' $questExe
if ($LASTEXITCODE -ne 0) { throw 'Host game test compilation failed.' }
& $questExe (Join-Path $repository 'test\fixtures\team-identities-v1.jsonl')
if ($LASTEXITCODE -ne 0) { throw 'Host game tests failed.' }
& (Join-Path $PSScriptRoot 'Run-ShakeReplay.ps1') -Check -Compiler $Compiler
