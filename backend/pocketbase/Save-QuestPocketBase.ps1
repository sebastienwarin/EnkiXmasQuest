$ErrorActionPreference = "Stop"

$root = $PSScriptRoot
$container = "pocketbase"
$backupRoot = Join-Path $root "pb_backups"
$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupPath = Join-Path $backupRoot $timestamp

$runningServices = docker compose --project-directory $root -f (Join-Path $root "compose.yaml") ps --status running --services
if ($LASTEXITCODE -ne 0) {
    throw "Impossible de vérifier l’état de PocketBase avec Docker Compose."
}
if ($runningServices -notcontains $container) {
    throw "Le service PocketBase doit être démarré avant la sauvegarde."
}

docker compose --project-directory $root -f (Join-Path $root "compose.yaml") stop $container
if ($LASTEXITCODE -ne 0) {
    throw "L’arrêt de PocketBase a échoué; aucune copie n’a été effectuée."
}

try {
    New-Item -ItemType Directory -Path $backupPath -Force | Out-Null
    $dataPath = Join-Path $root "pb_data"
    if (-not (Test-Path -LiteralPath $dataPath)) {
        throw "Le dossier pb_data est absent après l’arrêt du service."
    }
    Get-ChildItem -LiteralPath $dataPath -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $backupPath -Recurse
    }
    Write-Output "Sauvegarde SQLite créée : $backupPath"
}
finally {
    docker compose --project-directory $root -f (Join-Path $root "compose.yaml") start $container
    if ($LASTEXITCODE -ne 0) {
        throw "La sauvegarde est terminée, mais PocketBase n’a pas redémarré."
    }
}
