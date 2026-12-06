# Architecture

This page describes the implementation in the repository today. Shared message
shapes are covered by the [contract fixtures](../test/fixtures/) and their
tests; this is an architectural guide, not a second wire specification.
The [development guide](Development.md) describes the Explore, Experiment and
Reproduce paths. The thematic references cover
[sleigh racing](Race.md), [bridge reliability](Bridge-Reliability.md),
[session operations](Session-Operations.md), [diagnostics](Diagnostics.md),
and [the finale](Final-Illumine-Noel.md).

## System overview

```mermaid
flowchart LR
    P[Pixel Buddies] <-->|ESP-NOW| G[Gateway]
    G <-->|USB serial / JSONL| A[Admin bridge]
    A <-->|Authenticated API| B[PocketBase]
    T[Team] <-->|REST| B
    C[Control Center] -->|REST snapshots| B
    B -->|SSE invalidation| C
    B -->|SSE invalidation| T
    V[Virtual Buddy Hub] -. radio test setup .-> G
```

| Component | Responsibility |
| --- | --- |
| **Pixel Buddy** | Runs local interactions and LEDs, keeps its stable hardware identity, and sends radio events. Team, position, letter, and race symbol are assigned by the server. |
| **Gateway** | Bridges ESP-NOW and the Admin's USB serial connection. It validates and queues transport messages; it does not decide game state or score. |
| **PocketBase** | Owns sessions, assignments, accepted events, challenge progress, race results, and the command outbox. Mutations are validated and persisted server-side. |
| **Admin** | Operator console and the only WebSerial bridge. It forwards radio envelopes and durable transport work between Gateway and PocketBase. |
| **Team** | Participant page for team selection and word submission. The server validates and records the answer. |
| **Control Center** | Read-only public projection of the current server snapshot, with visual and optional audio presentation. |
| **Virtual Buddy Hub** | Reuses the Buddy session core to exercise multiple identities through a Hub radio adapter. It is a simulator, not multiple independent physical radios. |

PocketBase is authoritative. A Buddy may recognize a gesture or complete a local
animation, but only PocketBase can accept a game event or advance a phase.
Gateway and Admin are transports, not game authorities. The Control Center
never awards points or advances a challenge.

Team, Control Center, and Admin read REST snapshots. PocketBase's native
`quest/public` SSE notification invalidates a view; clients then fetch a fresh
snapshot. SSE is not an event log or a replacement for REST state. On reconnect,
clients resynchronize from REST rather than assuming they received every
notification.

## Transport and delivery guarantees

The production path is ESP-NOW between Buddies and Gateway, then compact JSON
Lines over USB serial to Admin. USB uses 921600 baud (115200 is selectable for
older Gateway firmware), 8N1, LF-terminated lines
up to 1024 bytes. ESP-NOW messages are limited to 250 bytes. The Gateway
broadcasts downlink commands; Buddies send uplink messages to the Gateway.
No Wi-Fi access point or phone connection is required for the game radio.

Both V1 and V2 messages are in use: V1 covers registration, assignment,
presence, session lifecycle, and final interactions; V2 covers race activation
(`RACE_SET`/`RACE_ACK`) and ordered race gestures (`SHAKE`). USB envelopes and
radio frames have separate schemas. The exact examples and size checks are in
the [V1 fixtures](../test/fixtures/contract-v1.jsonl),
[Gateway USB fixtures](../test/fixtures/gateway-usb-v1.jsonl),
[session lifecycle fixtures](../test/fixtures/session-lifecycle-v1.jsonl),
[final fixtures](../test/fixtures/final-v1.jsonl), and
[race V2 fixtures](../test/fixtures/challenge-2-v2.jsonl).

The acknowledgements below prove different things:

| Signal | What it proves |
| --- | --- |
| `QUEUED` | Gateway accepted a command into its send queue. |
| Driver acceptance / `DRIVER_ACCEPTED` | The radio driver accepted the send request; it does not prove receipt by a Buddy. |
| Buddy application ACK (for example `ASSIGN_ACK` or `RACE_ACK`) | A Buddy processed a command and sent its type-specific response. There is no generic per-recipient acknowledgement for a broadcast. |
| Business acknowledgement | PocketBase persisted and accepted the relevant event or state change. |

Commands keep stable operation IDs across bounded retries. The server outbox
and Admin's local queue support recovery; duplicate events are deduplicated
server-side by session, hardware identity, boot identity, and sequence. A
broadcast send is never evidence that every Buddy received or acted on it.
`RACE_ACK` is an application-level acknowledgement of race activation, not a
generic ESP-NOW receipt or a business-state acknowledgement.
The radio protocol is not cryptographically authenticated.

Race gestures use a stricter ordered path. Gateway assigns each accepted SHAKE
reception a Gateway-boot identity and monotonically increasing rank. Admin
persists envelopes in IndexedDB and submits contiguous batches under a single
Web Lock. PocketBase processes each batch transactionally and returns its
cursor. After an ambiguous HTTP result, the bridge reconciles the cursor and
replays the same batch. A gap or conflicting envelope is an explicit incident:
the system does not invent a missing gesture or award a penalty/result from a
send. SHAKE has no per-gesture `EVENT_ACK`; server acceptance is reflected in
the authoritative snapshot.

These mechanisms improve retry and recovery behavior; they do not guarantee
radio delivery, venue coverage, or operation at event scale. Software and Hub
simulations are not RF or hardware qualification.

## Session and challenge lifecycle

1. **Registration and assignment:** Buddies register with `HELLO`. The server
   freezes the retained roster, computes balanced teams, and issues
   assignments. Assignment acknowledgements are tracked per Buddy; a changed
   roster is not silently recalculated after it is frozen.
2. **Start and word:** The operator starts the game once. PocketBase records the
   start and opens the `WORD` phase atomically; Buddies start their local ball
   interaction. Revealing the Team QR remains a separate operator action.
   PocketBase validates word submissions and records team progress.
3. **Sleigh race:** The server creates the championship and duel state. Only
   one duel runs at a time. `READY` is server-controlled and requires the
   current assignment and activation acknowledgements, fresh presence,
   explicitly qualified firmware, and healthy ordered transport, clock, and
   watchdog evidence. The operator cannot bypass missing proof with a send or
   a UI state.
4. **Final:** PocketBase controls final stages and the roster-wide progress.
   Each Buddy measures its local upright hold and reports `ORIENTATION_LOCKED`;
   only server acceptance counts as a validation. The Control Center renders
   the public projection and does not infer a validation from an animation.
5. **Session end:** Archiving enters `ENDING` and persists `SESSION_END` work.
   Buddies persist a session tombstone before releasing that assignment.
   PocketBase moves to `ARCHIVED` after acknowledgements or the bounded
   20-second deadline, recording missing devices rather than claiming delivery.
   A later session uses an explicit Gateway sync; an absent Buddy reconciles its
   old session with the server before joining the new one.

## Technical choices and code map

- Firmware is PlatformIO + Arduino today. Portable C++ game/session logic is
  separated from Arduino, radio, sensor, display, and NVS adapters. ESP-IDF and
  the ENKI eSDK are not implemented. The separate BLE GATT utility is a
  development tool, not production provisioning or the game transport.
- One common Buddy firmware uses a stable hardware identity; assignment data
  is dynamic rather than encoded per-device at build time.
- Web applications are lightweight static modules. Admin owns WebSerial;
  public pages communicate with PocketBase and do not connect to the Gateway.
- Backend rules live in PocketBase hooks and migrations. Restricted collections
  are accessed through validated routes rather than direct client writes.

Start exploring in the component READMEs linked from the root [README](../README.md). The
portable Buddy and Gateway code is under `firmware/*/lib`; their hardware
adapters are under `src`. Backend domain, route, and race logic is under
`backend/pocketbase/pb_hooks`. Shared protocol examples are in
`test/fixtures`; unit, contract, integration, and browser tests are under
`test` and the firmware projects.
