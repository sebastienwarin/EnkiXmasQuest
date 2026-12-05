# Virtual Buddy Hub

The Virtual Buddy Hub is a test instrument built on one ESP32-WROOM board. It
hosts multiple virtual Buddy identities while sharing one ESP-NOW radio, one
Gateway peer, and the portable Pixel Buddy session logic. It is useful for
exercising registration, assignment, lifecycle and software integration paths;
it is not a fleet of independent radios.

The Hub uses PlatformIO/Arduino. `lib/Hub` contains the host-testable scheduler
and virtual-device coordination; `src/main.cpp` adapts UART, ESP-NOW and NVS.
It does not add Wi-Fi, BLE, continuous IMU input, an independent score engine,
or an alternate server protocol.

## Build and host tests

From the repository root:

```powershell
pio run --project-dir firmware\virtual-buddy-hub -e virtual-buddy-hub
.\firmware\virtual-buddy-hub\test\Run-HostTests.ps1
node --test firmware\virtual-buddy-hub\test\firmware-config.test.cjs
```

Compilation does not upload firmware. Upload and console monitoring require
manual board and port verification; `COM10` in PlatformIO configuration is a
default example, not a port guarantee. Follow the relevant serial-console
instructions in source and the shared [Development guide](../../docs/Development.md).
The configured `COM10` is only a default; identify the Hub port manually, and
never select `COM6`, which is reserved for the Gateway. Never use an
erase-flash option as a normal update step.

## Identity, scheduling and storage

Virtual identities use a Hub-specific namespace derived from the Hub's eFuse
identity and a one-based index. It is separate from factory-MAC identities
used by physical Buddies. The active count is selected explicitly through the
UART console; it is not automatically restored as a fleet on boot. The Hub
uses bounded shared TX/SHAKE buffers, an eight-entry RX queue, and
round-robin scheduling over the same radio and peer.

The Hub has a dedicated 256 KiB NVS partition and schema-versioned migration;
the original partition area is retained for non-destructive migration. NVS
stores local Hub state, not server authority. After a Gateway/session change,
the Hub still requires server/Gateway synchronization; stored state alone
cannot restart a game or release a Buddy assignment.

The available UART commands include `help`, `status`, `list [first last]`,
`enable <1|4|10|20|35|50|65>`, `reboot <index>`, `shake <index>` and
`final <count>`. `enable` is explicit, RAM-only and locked until a physical
reset; unsupported counts are refused. A failed allocation, NVS check or
migration leaves the active count at zero and does not erase storage.

The current storage implementation uses NVS schema 1 with a 648-byte
`Stored` record per identity. It checks available NVS entries before
activation, preserves the previous 20 KiB partition for migration, and writes
validated migrated records to `hub_nvs` without deleting their sources. The
heap guard reserves 48 KiB and budgets `sizeof(Slot) + 16` bytes for every
requested identity plus one temporary slot for atomic reboot; the largest
available block must also hold one such allocation. These are admission
guards, not a measured runtime capacity guarantee. `status` reports free,
minimum and largest heap blocks, NVS usage/reserve, queue and traffic counters,
and loop-task stack high-water mark. The Hub loop task has a configured
16 KiB stack.

## Qualification evidence and limits

Reported qualification and simulation observations are retained here only as
scoped evidence, not as a capacity claim:

- The 10-virtual-device step is the only physical Hub cohort reported as
  qualified; firmware status still marks hardware qualification above 10 as
  pending. This does not qualify 65 virtual devices, 70 physical Buddies, or
  a full event.
- A software-model registration scenario reported 65 virtual plus 5 physical
  identities registered after stabilization. It did not establish reliable
  delivery, bounded acknowledgement latency, or independent physical RF.
- A separate captured registration metric reported 81.96 seconds from first
  virtual-slot discovery to HELLO acknowledgement. The capture did not include
  the initial HELLO/outbox chronology, so the cause was not attributed and the
  value is not a service-level target.
- Software-model transition scenarios reported presence gaps up to 15.63
  seconds, exceeding the server's 15-second online freshness threshold. A
  stable 120-second scenario reported a 6.18-second maximum. These are model
  observations, not physical RF measurements.
- The Hub does not exercise each Buddy's IMU, enclosure, LEDs, power draw,
  thermal behavior, or orientation/shake detection. One radio also cannot
  reproduce independent-device collision and range behavior.

Use the Hub alongside the real Gateway and an isolated local PocketBase only
when a test requires the complete software path. For event readiness, test
physical Buddies and venue conditions separately. See
[Diagnostics](../../docs/Diagnostics.md),
[Bridge Reliability](../../docs/Bridge-Reliability.md), and
[Session Operations](../../docs/Session-Operations.md).
