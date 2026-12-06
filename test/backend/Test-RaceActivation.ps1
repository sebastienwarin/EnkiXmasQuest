param(
    [Parameter(Mandatory = $true)][string]$Port,
    [Parameter(Mandatory = $true)][string]$SessionId,
    [Parameter(Mandatory = $true)][ValidateCount(4, 4)][string[]]$HardwareId,
    [ValidateRange(1, 2147483647)][int]$AssignmentRevision = 1,
    [Parameter(Mandatory = $true)][ValidateRange(0, 2147483645)][int]$LastActivationRevision,
    [ValidateRange(1, 11)][int]$Channel = 1,
    [ValidateSet(921600, 115200)][int]$Baud = 921600,
    [string]$Capture = (Join-Path $env:TEMP ('quest-four-acks-' + [guid]::NewGuid().ToString('N') + '.jsonl'))
)

$ErrorActionPreference = 'Stop'
if ($SessionId -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
    @($HardwareId | Select-Object -Unique).Count -ne 4 -or
    @($HardwareId | Where-Object { $_ -cnotmatch '^[0-9a-f]{16}$' }).Count) {
    throw 'Require a canonical session UUID and four distinct hardware IDs.'
}
if (Test-Path $Capture) { throw 'Capture must be a new file outside production data.' }
$fixture = Get-Content (Join-Path $PSScriptRoot '..\fixtures\challenge-2-v2.jsonl') -First 1 | ConvertFrom-Json
# Current Gateway firmware uses 921600; pass -Baud 115200 only for an older Gateway.
$serial = New-Object System.IO.Ports.SerialPort($Port, $Baud)
$serial.NewLine = "`n"
$serial.ReadTimeout = 50
$serial.WriteTimeout = 1000

function Send-Frame($Message) {
    $serial.WriteLine(($Message | ConvertTo-Json -Compress -Depth 8))
}
function Read-Frame {
    try { $line = $serial.ReadLine().TrimEnd("`r") }
    catch [System.TimeoutException] { return $null }
    [System.IO.File]::AppendAllText($Capture, $line + "`n")
    try { return ($line | ConvertFrom-Json) } catch { return $null }
}
function Wait-Frame([scriptblock]$Matches) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt 5000) {
        $message = Read-Frame
        if ($message -and (& $Matches $message)) { return $message }
    }
    throw 'Gateway handshake timed out; no Buddy application proof was inferred.'
}
function Measure-Activation([bool]$On, [int]$Revision, [string]$Duel, [string]$GatewayBoot) {
    $commands = @{}
    $proofs = @{}
    foreach ($hardware in $HardwareId) {
        $frame = $fixture | ConvertTo-Json -Compress | ConvertFrom-Json
        $frame.id = [guid]::NewGuid().ToString()
        $frame.s = $SessionId; $frame.to = $hardware; $frame.rev = $AssignmentRevision
        $frame.d = $Duel; $frame.n = $Revision; $frame.on = $On
        $command = @{ v = 2; t = 'HOST_RADIO_TX'; id = [guid]::NewGuid().ToString(); frame = $frame }
        $commands[$hardware] = $command
        Send-Frame $command
    }
    $replayed = $false
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt 7000) {
        $message = Read-Frame
        if (-not $message -or $message.v -ne 2 -or $message.t -ne 'RADIO_RX' -or
            $message.gb -cne $GatewayBoot -or $message.frame.t -ne 'RACE_ACK') { continue }
        $ack = $message.frame
        $command = $commands[$ack.h]
        $envelopeKeys = ($message.PSObject.Properties.Name | Sort-Object) -join ' '
        $ackKeys = ($ack.PSObject.Properties.Name | Sort-Object) -join ' '
        if ($envelopeKeys -cne 'duplicate frame gb source t v' -or
            $ackKeys -cne 'b h id n q s t v' -or $message.duplicate -isnot [bool] -or
            $message.source -cnotmatch '^[0-9a-f]{12}$' -or
            -not ($ack.q -is [int] -or $ack.q -is [long]) -or
            -not $command -or $ack.v -ne 2 -or $ack.s -cne $SessionId -or
            $ack.id -cne $command.frame.id -or $ack.n -ne $Revision -or
            $ack.b -cnotmatch '^[0-9a-f]{16}$' -or $ack.q -lt 1 -or $ack.q -gt 4294967295) {
            throw 'Unexpected RACE_ACK; not counted as a proof.'
        }
        $body = $ack | ConvertTo-Json -Compress
        if ($proofs.ContainsKey($ack.h) -and $proofs[$ack.h] -cne $body) {
            throw 'Unstable ACK tuple within one intention/boot.'
        }
        $proofs[$ack.h] = $body
        if ($proofs.Count -eq 4 -and -not $replayed) {
            foreach ($command in $commands.Values) { Send-Frame $command }
            $replayed = $true
        }
    }
    if ($proofs.Count -ne 4) { throw "Only $($proofs.Count)/4 physical ACKs; inspect $Capture" }
    Write-Output "PASS physical on=$On n=$Revision : 4/4 real ACKs, four unique intentions, stable replay"
}

try {
    $serial.Open()
    Send-Frame @{ v = 1; t = 'HOST_STATUS' }
    $ready = Wait-Frame { param($message) $message.t -eq 'GATEWAY_READY' }
    if (-not $ready.radio_ready -or $ready.channel -ne $Channel) { throw 'Gateway channel/radio not ready.' }
    $syncId = [guid]::NewGuid().ToString()
    Send-Frame @{ v = 1; t = 'HOST_SYNC'; id = $syncId; s = $SessionId; channel = $Channel }
    $null = Wait-Frame { param($message) $message.t -eq 'HOST_SYNC_RESULT' -and $message.id -eq $syncId }
    Send-Frame @{ v = 2; t = 'HOST_CAPS' }
    $caps = Wait-Frame { param($message) $message.t -eq 'GATEWAY_CAPS' -and $message.b -eq $ready.b }
    if ($caps.race -ne 2) { throw 'Gateway activation V2 is unavailable.' }
    $duel = [guid]::NewGuid().ToString('N').Substring(0, 16)
    try {
        Measure-Activation $true ($LastActivationRevision + 1) $duel $ready.b
    } finally {
        Measure-Activation $false ($LastActivationRevision + 2) $duel $ready.b
    }
    Write-Output "Capture: $Capture ; no EVENT_ACK, fake presence or backend mutation generated."
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
}