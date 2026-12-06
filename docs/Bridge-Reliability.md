# Bridge Reliability

The Admin browser is the current WebSerial bridge between Gateway and
PocketBase. Gateway, Admin and the server have different responsibilities;
transport acceptance is never a substitute for application or business
acknowledgement.

## Ordered race events

For V2 race traffic, the Gateway assigns `gb`, `r` and `ms` at reception.
`r` is strictly increasing for every valid SHAKE reception in that Gateway
boot, including duplicates. `ms` is the callback receive time, not USB-send or
browser time. The callback remains short; JSON parsing and business processing
happen later. If an allocated rank cannot be delivered, Gateway reports
`RX_GAP` or exposes the gap through the next higher rank/status. It never
reconstructs the missing gesture.

Admin persists original `RADIO_RX` envelopes in IndexedDB before submitting
them. Ordered batches contain 1–16 contiguous lines; one batch is in flight,
and Web Locks prevent concurrent drains. A pending first row blocks later
ranks. After an ambiguous response, the bridge reconciles the server cursor
and replays the same contents. Accepted receipts are removed locally in one
IndexedDB transaction. Storage exhaustion, tuple conflict, cursor rollback or
an irrecoverable gap is surfaced; clearing IndexedDB is not a recovery
procedure.

PocketBase serializes ordered events transactionally. A duplicate rank must
match the stored envelope; an already accepted device tuple returns its
original result. A new rank must extend the cursor contiguously. Gaps and
conflicting content do not advance progress. HTTP acceptance acknowledges the
batch transport, not a separate Buddy-level SHAKE receipt. SHAKE has no
per-gesture `EVENT_ACK`.

Presence, durable V1 ingestion, ordered race ingestion and command outbox are
separate drains. The durable V1 drain offers up to 12 sequential POSTs; the
presence path offers up to 20 fresh signals per drain in groups of four
concurrent requests; the command outbox requests one command at a time. These
are bounded software policies, not throughput guarantees.

The Gateway reserves queue space for critical messages and reports dropped
presence telemetry separately from critical loss. Admin reserves local queue
space for ordered SHAKE and other critical traffic. Identical pending non-SHAKE
uplinks may be coalesced; transmit results are not. Handler errors and full
queues are reported without silently terminating the serial reader.

## Ownership lease and health

The bridge lease is owned by authenticated account, persistent bridge instance
and Gateway boot. Ownership TTL is 30 seconds; transport health must be fresh
within 3 seconds for preparation/readiness and while a duel is running. Health
and clock probes use a dedicated path, separate from the ordered Web Lock.
Clock calibration is refreshed periodically; READY also requires its bounded
age and uncertainty and a recent server watchdog tick.

Only the same owner, instance and `gb` can resume an expired lease, and only
when no duel is active. Rearming preserves the cursor and accepted envelopes,
clears health/calibration eligibility, and requires fresh health and clock
proof. It refuses to rewind the cursor or if another valid Gateway epoch owns
the session. A duel in PREPARING, READY or RUNNING blocks rearming. A different
owner or browser instance cannot silently take ownership.

Historical Gateway race losses can be baselined only outside a duel with a
reconciled cursor, healthy compatible transport and valid clock. The baseline
is frozen during preparation and play; new losses remain incidents. A server
incident or unresolved gap is never cleared by baselining. Clock probes are
single-flight, and use the pre-probe Gateway time as the monotonicity floor;
the server still enforces the clock uncertainty and probe window.

The Admin keeps the bridge connection exclusive within the browser profile.
Late responses from an earlier connection/session/boot must not revive its
state. Returning from a suspended tab, network reconnect, `pageshow`, or a
long timer gap triggers requalification; it does not replay game mutations.

## Recovery procedure

1. Keep the existing browser profile and IndexedDB. Do not clear the queue or
   manually edit its cursor.
2. Reconnect as the existing `quest_bridge` owner and inspect the transport
   status, health age, lease state, `gb`, and ordered cursor.
3. Outside a duel, let the same bridge instance rearm an expired lease, then
   wait for fresh health and clock qualification. Reconcile from the server
   cursor and replay exact envelopes.
4. During a duel, do not force a new epoch or rearm. Let the server watchdog
   record the transport incident, or use the audited cancellation when
   permitted. Wait for real IDLE acknowledgements before another attempt. If
   an IDLE acknowledgement is missing, the operator can reissue only pending
   IDLE commands with a reason and confirmation; old acknowledgements cannot
   satisfy the new commands. An absent Buddy is not treated as acknowledged.
5. A new Gateway boot changes `gb`. It requires a new epoch outside an active
   duel and cannot inherit an unacknowledged old cursor. If old local SHAKE
   envelopes block recovery, the operator can request their archival with a
   reason and confirmation. The server must audit and authorize it before local
   rows are moved to the browser archive; a current-epoch conflict remains
   blocking. No gesture is reconstructed.
6. If USB closure fails or remains pending, Admin retains the port and browser
   lock and refuses reconnection until closure is confirmed. Retry release and
   follow the displayed recovery instructions; do not open a second owner.

The bridge lease is not a lock that guarantees browser execution. If the
browser or Admin closes, physical commands waiting in PocketBase's outbox are
not sent until an authorized bridge reconnects.

## Evidence and limits

The host load harness uses the real C++ Gateway/Session and bridge code with
modeled serial and HTTP delays. It is not a physical radio test. Reported
scenarios showed transition-time presence gaps up to 15.63 seconds, exceeding
the server's 15-second online freshness threshold; a stable 120-second Hub run
reported a 6.18-second maximum. These observations are a software-model risk,
not proof that physical event operation will behave the same way.

Relevant tests and simulation entry points:

```powershell
node --test test\web\ordered.test.mjs test\web\bridge-lease.test.mjs test\web\bridge-load.test.mjs
node test\backend\pocketbase-race-smoke.cjs C:\path\to\pocketbase.exe
.\test\backend\Run-RadioSimulation.ps1 -PocketBase C:\path\to\pocketbase.exe
```

All server smokes must use a disposable PocketBase executable/database. Do not
share raw browser HAR files or diagnostics containing authorization headers,
tokens or private participant details.
