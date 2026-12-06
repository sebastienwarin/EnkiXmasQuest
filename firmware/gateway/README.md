# Gateway

The Gateway is an ESP32 transport bridge between Pixel Buddies over ESP-NOW
and the Admin browser over USB serial. It validates and queues messages; it
does not own session state, game rules, scores or acceptance. The Admin is the
WebSerial bridge to PocketBase.

The firmware uses PlatformIO/Arduino, with portable C++ transport/session
logic in `lib/Gateway`. The ESP-NOW and serial adapters are in `src/main.cpp`.
The Gateway has one radio and broadcasts downlinks; Buddies send uplinks to its
single radio peer. It does not create independent radio links for each device.

## Build and software tests

From the repository root:

```powershell
pio run --project-dir firmware\gateway -e az-delivery-devkit-v4 -e gateway-esp32u
.\firmware\gateway\test\Run-HostTests.ps1
node --test test\contract-v1.test.cjs test\gateway-contract.test.cjs test\web\protocol.test.cjs
```

The host suite checks framing, message validation, bounded queues/retries,
duplicates, conflicts, diagnostics and the shared portable session core. It
does not emulate physical RF or establish delivery to a Buddy.

`az-delivery-devkit-v4` targets the AZ-Delivery board; `gateway-esp32u` uses
the generic ESP32-WROOM configuration. Both use a 4 MB flash configuration;
verify the actual board, flash, pins and antenna before any manual upload.
Without `-e`, PlatformIO builds both environments.

## Connection and delivery semantics

The USB connection uses compact LF-terminated JSON Lines at 921600 baud, 8N1.
Admin also offers 115200 baud for older Gateway firmware, not for the current
921600-baud firmware. Select the matching rate before connecting.
The host must issue `HOST_SYNC` before the Gateway emits `BEACON`. Channel
configuration must match the Buddy firmware. A Gateway reboot changes its
boot identity and clears in-memory queues/caches; the Admin must synchronize
again and reconcile durable state.

The transport distinguishes queueing, driver acceptance, radio receipt and
business acceptance:

- `QUEUED` means the request entered a Gateway queue.
- `DRIVER_ACCEPTED` means the radio driver accepted a transmission request.
- `RADIO_RX` reports an uplink received by the Gateway.
- Only an authenticated PocketBase result proves server-side event acceptance.

For V2 race traffic, the Gateway assigns an ordered rank and callback receive
time to each valid SHAKE reception. See [Race](../../docs/Race.md) and
[Bridge Reliability](../../docs/Bridge-Reliability.md) for replay and gap
handling. Exact V1/V2 messages and limits are in
[Technical Contracts](../../TECHNICAL_CONTRACTS.md) and
[shared fixtures](../../test/fixtures/).

The Gateway reserves output and receive capacity for critical traffic.
`HEARTBEAT` separates dropped presence telemetry from critical receive and
output losses, and reports firmware, heap and queue peaks. Admin accepts both
the extended and older heartbeat formats. Allocation failure prevents radio
readiness rather than silently disabling these buffers.

## Hardware bench and limitations

Hardware procedures require a verified board, explicitly selected serial port,
matching radio channel and production Buddy firmware. Use the
[diagnostics guide](../../docs/Diagnostics.md) and
[session operations guide](../../docs/Session-Operations.md). Do not run a
manual host that emits test acknowledgements against a live session.

The Gateway has no durable event database. A driver status cannot prove that
every broadcast recipient received or acted on a frame. V1 radio traffic is
not authenticated or encrypted. Host tests and Hub simulations do not qualify
range, interference, event-scale capacity, or real-device timing.

The production implementation was validated end-to-end without incident with
approximately 60 physical Pixel Buddies. The published source code was
additionally verified through automated regression tests, firmware builds, and
simulations involving up to 70 device identities; it has not been separately
requalified on physical hardware. These observations do not establish a
70-device limit, guaranteed delivery, or qualification for other venues and
hardware.
