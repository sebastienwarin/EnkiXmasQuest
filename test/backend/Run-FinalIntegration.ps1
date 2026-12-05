param(
    [Parameter(Mandatory = $true)][string]$PocketBase,
    [string]$Compiler = 'g++'
)

$ErrorActionPreference = 'Stop'
$smokes = @(
    'final-climax-migration-smoke.cjs',
    'final-operation-capacity-smoke.cjs',
    'final-recovery-smoke.cjs',
    'admin-race-smoke.cjs'
)
foreach ($smoke in $smokes) {
    Write-Output "Running $smoke"
    & node (Join-Path $PSScriptRoot $smoke) $PocketBase
    if ($LASTEXITCODE -ne 0) { throw "$smoke failed (exit $LASTEXITCODE)" }
}
& (Join-Path $PSScriptRoot 'Run-RadioSimulation.ps1') -PocketBase $PocketBase -Compiler $Compiler -Final
