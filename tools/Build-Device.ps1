param(
    [switch]$Upload,
    [switch]$SkipBuild,
    [string]$Port
)

$ErrorActionPreference = 'Stop'
if ($Upload -and $Port -notmatch '^COM[1-9][0-9]*$') {
    throw 'Flash explicite : fournir -Upload -Port COMx.'
}
if ($SkipBuild -and -not $Upload) { throw '-SkipBuild exige -Upload.' }
if ($Port -and -not $Upload) { throw '-Port exige -Upload.' }
if ($env:PLATFORMIO_BUILD_FLAGS -match 'QUEST_(DEVICE_ID|COLOR_RGB|DIGIT|LETTER_ASCII)') {
    throw 'Flags legacy interdits : identite eFuse et affectation serveur uniquement.'
}
$platformioCommand = Get-Command platformio -ErrorAction SilentlyContinue
$platformio = if ($platformioCommand) { $platformioCommand.Source } else {
    Join-Path $env:USERPROFILE '.platformio\penv\Scripts\platformio.exe'
}
if (-not (Test-Path $platformio)) {
    throw 'PlatformIO introuvable.'
}
$repository = Split-Path $PSScriptRoot -Parent
$project = Join-Path $repository 'firmware\pixel-buddy'
$arguments = @('run', '--project-dir', $project, '-e', 'quest-production')
if (-not $SkipBuild) {
    & $platformio @arguments
    if ($LASTEXITCODE -ne 0) { throw "PlatformIO a echoue ($LASTEXITCODE)." }
}
$build = Join-Path $project '.pio\build\quest-production'
foreach ($image in @('firmware.bin', 'bootloader.bin', 'partitions.bin')) {
    if (-not (Test-Path (Join-Path $build $image))) { throw "Image absente : $image. Compiler sans -SkipBuild." }
}
Write-Host "Firmware commun SHA256 : $((Get-FileHash (Join-Path $build 'firmware.bin') -Algorithm SHA256).Hash)"
if ($Upload) {
    & $platformio @arguments '--target' 'nobuild' '--target' 'upload' '--upload-port' $Port
    if ($LASTEXITCODE -ne 0) { throw "Flash PlatformIO a echoue ($LASTEXITCODE)." }
}