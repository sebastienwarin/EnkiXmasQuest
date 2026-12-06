# Technical Contracts

This reference describes implemented shared boundaries. Exact accepted message
examples are maintained in [`test/fixtures/`](test/fixtures/) and tested by
the repository; a fixture is not itself a transport implementation. Current
behavior is established by code and tests. Intended game rules are in
[`GAME_SPEC.md`](GAME_SPEC.md), with race, bridge, session and finale operations
described in the [thematic guides](docs/).

## Authority and responsibilities

```text
Pixel Buddy ⇄ ESP-NOW ⇄ Gateway ⇄ USB JSONL ⇄ Admin ⇄ PocketBase
                                               ↑           ↓
                                      WebSerial bridge   REST/SSE
                                               Team / Control Center
```

PocketBase is authoritative for session state, assignments, accepted events,
progress, results, bridge ownership and audit. Team, Admin and Control Center
use server responses/snapshots. SSE is an invalidation signal; clients refresh
the REST snapshot. Gateway and Admin relay traffic and do not award progress.
A radio-driver status or HTTP transport response alone is not business
acceptance.

The firmware currently uses PlatformIO and Arduino. Keep portable game and
session logic in standard C++ outside Arduino, FastLED, SensorLib, ESP-NOW,
BLE and NVS adapters. There is no ESP-IDF port or ENKI eSDK integration.

## Common types and radio framing

- `v` is the integer protocol version; `t` is an exact, case-sensitive type.
- `s` is the canonical session UUID. Session messages carry it.
- `h` is the stable, opaque 16-character lowercase hexadecimal hardware ID.
  Physical Buddies derive it from `0000` plus the six factory eFuse MAC bytes.
  It does not encode team, position or color.
- `b` is a fresh 16-character hexadecimal boot ID per Buddy start. `q` is an
  unsigned 32-bit event sequence starting at 1 and never reused within that
  boot. Event deduplication uses `(s,h,b,q)`.
- `id` is a UUID for an operation/command. Repeated commands with an existing
  `id` must have identical contents or be rejected as a conflict.
- `rev` is the positive, monotonic assignment revision. Team ID is opaque and
  distinct from its color; `pos` is 1-based; team size is 4–7.
- ESP-NOW carries compact UTF-8 JSON without USB line terminators, with a
  maximum frame size of 250 bytes. Reject oversize or unknown-version/type
  frames; do not treat them as success. V1 radio is not authenticated or
  encrypted.

Gateway USB uses compact JSON Lines at 921600 baud, 8N1, LF terminated. Admin
also offers 115200 baud for older Gateway firmware; both ends must match. USB
messages use a 1024-byte line limit. `HOST_SYNC` is required before Gateway
beacons. A Gateway reboot changes its boot identity and clears in-memory
queues/caches; the host must synchronize and reconcile durable state.

## Acknowledgement and retry semantics

| Evidence | Meaning |
| --- | --- |
| `QUEUED` | Gateway accepted a request into a local queue. |
| `DRIVER_ACCEPTED` | Radio driver accepted a transmit request. |
| Radio reception | Gateway received an uplink frame or a Buddy received a downlink; this is not server persistence. |
| Positive `EVENT_ACK` | PocketBase accepted and persisted the corresponding business event. |

Buddy critical events retain a stable event tuple and retry a bounded number
of times; current base delays are 150, 300, 600, 1200 and 2000 ms with ±20%
jitter. A negative acknowledgement is an explicit refusal. The Buddy must not
advance optimistically. Presence is periodic and does not receive a
per-signal business ACK. Race V2 SHAKE also has no per-gesture `EVENT_ACK`;
the ordered server ingestion result governs progress. See
[Bridge Reliability](docs/Bridge-Reliability.md) for replay and cursor policy.

## V1 Buddy/Gateway messages

The `contract-v1.jsonl`, `gateway-usb-v1.jsonl`,
`session-lifecycle-v1.jsonl` and `final-v1.jsonl` fixtures contain full exact
frames. The principal contracts are:

| Message | Required payload fields (in addition to `v,t`) |
| --- | --- |
| `BEACON` | `s,channel`; broadcast by Gateway only after `HOST_SYNC`. |
| `HELLO` | `s,h,b,q,fw`; Buddy identity and firmware string. |
| `HELLO_ACK` | `id,s,to,b,q,accepted`; `to`, `b`, and `q` match received HELLO. |
| `ASSIGN` | `id,s,to,rev,team,pos,size,color,letter,symbol,dir`. |
| `ASSIGN_ACK` | `s,h,b,q,rev`; assignment is saved locally before emission. |
| `GAME_START` | `id,s,to,rev`; no wall-clock start time or duration. |
| `GAME_START_ACK` | `s,h,b,q,rev`; local confirmation, not server persistence. |
| `SYNC_REQUEST` | `s,h,b,q,rev`. |
| `SYNC_STATE` | `id,s,to,rev,phase,mode`; `FINAL` adds `final_rev`. |
| `SESSION_END` | `id,s,to`; `to` is `*` or a hardware ID. |
| `SESSION_END_ACK` | `s,h,b,q,id`; the ID matches the close command. |

Other implemented V1 frames include `PRESENCE`, `EVENT_ACK`, `CELEBRATE`,
`CELEBRATE_ACK`, `FINAL_ORIENT`, `ORIENTATION_LOCKED`, `FINAL_GO` and
`FINAL_TREE`; consult the fixtures for exact payloads. Fields must not be added
to V1 silently. Assignment retries must not reset an already running game.
After a positive HELLO acknowledgement, the Buddy synchronizes with the
authoritative session. Rebooted devices do not resume a game from NVS alone.

Current synchronization modes include `REGISTRATION/WAIT` and
`ASSIGNMENT/WAIT`, `STARTED/BALL` or `STARTED/CLUES`, `WORD/WAIT`, and
`SEQUENCE/WAIT`; final modes are listed below. `rev=0` is permitted only for a
pre-assignment wait state. The server confirms the current assignment revision
after a reboot. The Buddy persists an assignment before `ASSIGN_ACK`; only a
positive server `EVENT_ACK` confirms the event was accepted.

Assignment constraints: team ID is 1–8 ASCII alphanumeric/underscore/hyphen
characters; `rev` is 1–2,147,483,647; `size` is 4–7; `pos` is 1-based and no
greater than `size`; color is six uppercase hexadecimal digits and not black;
letter is `A`–`Z`; symbol is an integer 1–16; direction is `UP`, `DOWN`,
`LEFT` or `RIGHT`. The current race glyph registry uses seven personal symbol
IDs; physical recognition/legibility still requires qualification.

Gateway `BEACON` cadence is 2 seconds with ±20% jitter after synchronization.
Buddy HELLO starts after a per-device 0–5 second jitter, then repeats every
2 seconds ±20% until acknowledged; after five attempts it backs off to
15 seconds ±20% without abandoning the identity. After positive HELLO
acknowledgement, presence is sent every 5 seconds ±20% (4–6 seconds).
Critical Buddy events use at most five retries at the delays listed above.
Gateway downlink attempts are bounded; for the implemented assignment/start,
reboot and session-end commands, Gateway retries are three attempts spaced
100–500 ms apart. These transport retries do not prove Buddy reception.
Session close sends at most three durable `SESSION_END` offers, 5 seconds
apart, before the server's 20-second bounded finalization.

## Session close and transition

PocketBase enters `ENDING`, stops new registration/game work, creates a durable
`SESSION_END` intent and waits for device acknowledgements or the bounded
20-second close deadline. A Buddy persists its session tombstone before it
releases its assignment and emits `SESSION_END_ACK`. Timeout finalizes with a
missing-device record; it does not prove delivery.

Changing the Gateway's session requires an explicit `HOST_SYNC` with `from`
equal to the previously active session. During the close lock, only the
messages required to reconcile old devices may pass. A new beacon does not
release a Buddy from the previous session. See
[Session Operations](docs/Session-Operations.md).

## Race V2 transport

V2 activation and gesture examples are in
[`challenge-2-v2.jsonl`](test/fixtures/challenge-2-v2.jsonl). This extension
does not change V1 messages:

| Message | Required fields (in addition to `v,t`) |
| --- | --- |
| `RACE_SET` | `id,s,to,rev,d,n,on`; targets one participant. |
| `RACE_ACK` | `s,h,b,q,id,n`; confirms the matching activation command. |
| Race `SHAKE` | `s,d,h,b,q,n`; one gesture event, no application retry or individual `EVENT_ACK`. |
| Gateway `RADIO_RX` for SHAKE | `source,duplicate,gb,r,ms,frame`; `r` is the monotonic reception rank for the Gateway boot and `ms` is the callback receive time. |
| `RX_GAP` / receive status | Reports transport loss/high-water evidence; it never reconstructs a missing gesture. |

Admin persists the original envelopes before upload. Ordered batches contain
1–16 contiguous envelopes and are processed transactionally. A duplicate rank
must match previously stored contents; gaps, conflicts and cursor rollback are
explicit errors. An ambiguous HTTP result is resolved using the server cursor
and exact replay, not by resending a reconstructed gesture. The race rules and
server readiness conditions are in [Race](docs/Race.md).

## Finale V1 extension

The final fixtures preserve exact message bodies:

- `FINAL_ORIENT`, `FINAL_GO` and `FINAL_TREE`: `id,s,to,rev,final_rev`, where
  `to` is `*`.
- `ORIENTATION_LOCKED`: `s,h,b,q,rev,final_rev`; it retains its event tuple
  until the existing `EVENT_ACK`.
- `SYNC_STATE` in `phase=FINAL`: `id,s,to,rev,phase,mode,final_rev`, where
  mode is `ORIENT`, `VALIDATED`, `WHITE` or `TREE`.
- `EVENT_ACK` remains the existing V1 shape; no parallel final ACK format is
  introduced. `accepted=true` confirms server validation; `false` is refusal.

`final_rev` is positive and monotonic within a session finale. Same `(s,id)`
and identical body is idempotent; same revision with changed content is a
conflict; lower revisions are stale. A newer `FINAL_TREE` supersedes older
`FINAL_GO`. Final-stage business rules and orientation limits are in
[Final Illumination](docs/Final-Illumine-Noel.md).

## BLE build profiles

The separate `web/ble-test` GATT utility is implemented only for development:

| PlatformIO environment | `QUEST_ENABLE_BLE_TEST` | GATT/NimBLE |
| --- | ---: | --- |
| `quest-production` (default) | `0` | Excluded. |
| `quest-debug` | `1` | Included for testing. |
| `quest-shake-diagnostics` | `0` | Production radio profile with shake diagnostics. |
| `esp32-s3-devkitc-1` | `1` | Compatibility alias for `quest-debug`. |

This GATT profile is not game transport or ENKI eSDK provisioning. It must not
be enabled in the production firmware profile.

## Server and security boundaries

Browser roles are provisioned in the `quest_users` collection; clients use
separate Admin and bridge roles, and the clock process has its own role.
Private route authorization and input validation are server-side. Public
snapshots omit expected words, private identities, per-device readiness and
operator notes. The exact REST route set changes with backend features; see
the [PocketBase guide](backend/pocketbase/README.md) and its hooks.

Do not expose secrets in public JavaScript or Git. ESP-NOW V1 has no
cryptographic sender authentication, so network reception is not proof of
trusted device identity. Firmware version strings observed in HELLO are not
attestation or qualification. Software simulations and a Virtual Buddy Hub
do not establish physical-device or event-scale qualification.
