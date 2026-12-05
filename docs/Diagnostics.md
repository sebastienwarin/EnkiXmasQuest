# Diagnostics and Recovery

Use server evidence to distinguish application state from transport status.
`QUEUED` means accepted into a Gateway queue; `DRIVER_ACCEPTED` means the radio
driver accepted a request. Neither proves Buddy reception, server persistence
or game progress.

## Read the evidence by layer

| Layer | Useful evidence | What it does not prove |
| --- | --- | --- |
| Buddy | Hardware ID, boot ID, sequence, local state and sensor diagnostics (`?` where available). | Server acceptance or remote radio delivery. |
| Gateway | `GATEWAY_READY`, `HEARTBEAT`, `RADIO_RX`, driver status and dropped counters. | Durable server processing, or delivery of a broadcast to every Buddy. |
| Admin bridge | Authenticated role, session/boot, outbox state, IndexedDB queue, ordered cursor, lease/health, recent transport and failure categories. | Physical receipt based on a send status. |
| PocketBase | Admin/private snapshot, persisted event acknowledgements, presence timestamps, final result and audit. | Physical behavior not represented by accepted events. |
| Public display | Public REST projection and visible connection state. | Private acknowledgements, event history or readiness details. |

PocketBase `quest/public` SSE is an invalidation signal. Clients refresh the
REST snapshot on connect/reconnect and periodically. A missing SSE message is
not missing business state if the subsequent REST snapshot is current.

## Common incidents

- **Buddy offline:** server presence expires after 15 seconds without a fresh
  accepted signal. This does not remove its retained roster slot or prove
  hardware failure. Check the latest boot/sequence and Gateway dropped counters.
- **Assignment/start not confirmed:** inspect the private snapshot for the
  current revision and per-device business ACK. Reissue only through the
  idempotent Admin operation; do not infer acceptance from the Gateway status.
- **Stale or changed boot:** Buddy must HELLO and synchronize against the
  server. Do not reuse a previous boot tuple or assume NVS alone starts a game.
- **Ordered race gap/conflict:** keep the IndexedDB queue, owner instance,
  `gb`, and cursor. Do not skip ranks, delete the queue, or fabricate a SHAKE.
  Follow [Bridge Reliability](Bridge-Reliability.md).
- **Expired bridge lease:** only the same owner/instance/Gateway boot can rearm
  it outside an active duel. During a duel, let the watchdog record the
  transport incident or use the audited cancellation path.
- **Session remains ENDING:** inspect the server's expected/received end
  acknowledgements and deadline. At timeout the server records missing devices;
  that is not proof of delivery.
- **Unexpected Hub delay:** compare Hub `status`/`list`, Gateway heartbeat and
  drop counters, Admin queue age/outbox and PocketBase `last_seen_at`. Local
  Hub link status and driver MAC callbacks are not server presence.

## Privacy and operational care

Use the Admin's bounded radio diagnostic export when available. It is intended
to omit tokens, passwords and raw request bodies; review before sharing any
export. Never publish authorization headers, browser storage, HAR files,
private snapshots, expected words or complete hardware IDs. Do not clear
IndexedDB as a first-line repair: it may contain unacknowledged events.

No automatic device flash, service deployment, NVS erase or credential
rotation is part of diagnostics. Check the actual board and serial port before
any manual upload procedure in a component guide.

## Controlled physical radio check

Use an isolated local PocketBase session and the real Admin bridge; a manual
serial host that fabricates acknowledgements is not an end-to-end test.

1. Confirm the Gateway and Buddies use the same configured ESP-NOW channel,
   flash Buddies with `quest-production`, and select the actual Gateway serial
   port. Close PlatformIO monitors and any other serial client.
2. Connect Admin and verify `GATEWAY_READY`, then the matching `HOST_SYNC_RESULT`.
   Wait for real HELLO frames and current-boot acknowledgements before closing
   registration. A startup log or `DRIVER_ACCEPTED` is not a Buddy ACK.
3. Use a disposable session with at least four assigned Buddies for the
   current minimum roster. Verify each current-revision `ASSIGN_ACK` in the
   private Admin snapshot before starting. Start only through the normal
   operator action and verify the resulting server state.
4. Test one Buddy reboot in the disposable session: the hardware ID should
   remain stable, the boot ID should change, and the Buddy should wait for
   server synchronization rather than starting from NVS alone.
5. Archive through Admin and verify real `SESSION_END_ACK` events or the
   server's bounded missing-device result. A transport queue or timeout must
   not be reported as successful delivery.

For race operation, use the separate READY requirements in
[Race](Race.md); the two-device Gateway bench cannot create a valid
championship. Physical checks still do not establish venue coverage or
event-scale reliability.

## Tests and qualification boundaries

```powershell
node --test test\backend\*.test.cjs test\web\*.test.mjs test\web\*.test.cjs
python tools\test_flash_station.py
.\firmware\pixel-buddy\test\Run-HostTests.ps1
.\firmware\gateway\test\Run-HostTests.ps1
.\firmware\virtual-buddy-hub\test\Run-HostTests.ps1
```

Use targeted `.test.*` selectors for Node unit tests. Files named `*-smoke.cjs`
are separate, may launch PocketBase/Docker, and must be run only with
disposable local data and an explicit executable/image. Host C++ tests use
simulated clocks and radio; PocketBase smokes use disposable databases; neither
qualifies physical RF, IMU thresholds, LED visibility, thermal behavior or
event-scale operation.
