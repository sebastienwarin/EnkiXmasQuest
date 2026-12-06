# Sleigh Race

This guide describes the implemented server-led championship, its transport
requirements, operator flow, and limits. Exact message fields are in
[TECHNICAL_CONTRACTS.md](../TECHNICAL_CONTRACTS.md); shared protocol examples
are in [challenge-2-v2.jsonl](../test/fixtures/challenge-2-v2.jsonl).

## Game model

The race is a championship inside the `SEQUENCE` session phase. The current
assignment is frozen; each team has 4–7 members, and a championship has 3–10
teams. The current assignment rules therefore require at least 15 retained
Buddies to form three teams. Four physical devices alone can exercise
Challenge 1, but cannot form a production-eligible championship.
The server creates a fixed ring calendar: each team plays two duels against
different neighbors, one duel at a time.

`ASSIGN.symbol` assigns each member one of seven stable personal glyphs.
The server maps hardware identity to team, slot and expected symbol. A Buddy
does not send its symbol, team, score or progress in a race gesture. The
Control Center uses the public team identity and revealed glyphs; it never
reconstructs the private sequence.

Each lane's ten-symbol sequence is generated from the actual team assignment,
covers its assigned symbols and avoids identical adjacent symbols. Four
positions are public initially; the server reveals subsequent positions as
accepted progress advances. The UI never derives the unrevealed suffix.

PocketBase persists the championship calendar, frozen Challenge 1 bonus,
duels, progress, accepted ordered-event cursor and standings. The schedule,
results and ranking are server-owned. A duel has two distinct teams and only
one duel may be active at a time.

## Duel lifecycle and readiness

1. **Open championship:** the Admin action checks the current session,
   assignment and word results, then freezes the bonus (rank 1: +2; ranks
   2–3: +1; others: 0). Direct-entry sessions use zero bonus.
2. **Prepare:** PocketBase creates a persistent duel and activation intents
   (`RACE_SET`) for the two participating teams only. A 30-second preparation
   timeout is diagnostic; it does not invent readiness or start the duel.
3. **READY:** the server requires current-boot `RACE_ACK` for each participant,
   current assignment acknowledgements, fresh presence, explicitly qualified
   firmware, a healthy bridge lease, compatible ordered receive, valid clock
   calibration, no unresolved sequence gap, and a recent watchdog tick.
   The Admin cannot override missing transport proof.
4. **Start:** an operator action rechecks readiness and writes the start time
   and 90-second deadline. READY has no running countdown. The browser does not
   decide the winner when its displayed timer reaches zero.
5. **Finish:** first to ten accepted advances wins. At the server deadline,
   higher progress wins; equal progress is a draw. Transport incidents finish
   invalid with no points rather than being counted as a defeat. Participants
   must acknowledge `IDLE` before the next duel or replay can be prepared.

Cancellation is an audited, confirmed operator action, including for a
stalled PREPARING or READY duel. It preserves the attempt as invalid and
awards no points. Pending IDLE commands can be reissued with an audited reason
and confirmation, but real acknowledgements remain required. A replay uses a
new duel identity; homologated results are immutable.

## Gesture and ordered transport

The Buddy sends one V2 `SHAKE` event for a recognized gesture. It has no
per-gesture `EVENT_ACK` and no application retry. Gateway assigns each valid
radio reception a Gateway boot (`gb`), monotonically increasing rank (`r`) and
callback receive time (`ms`); duplicate receptions also receive ranks. The
Admin persists the original envelopes and sends contiguous batches of at most
16 under a Web Lock. PocketBase transactionally accepts the next contiguous
rank or returns an explicit gap/conflict. On an ambiguous HTTP result, the
bridge reads the server cursor and replays the exact batch.

A missing rank, `RX_GAP`, conflicting duplicate, expired health, or invalid
clock is an incident, not a gesture to infer. Historical losses can only be
baselined under the qualified conditions described in the bridge guide; new
losses during a duel remain incidents. Never skip a row, fabricate a
rank, or treat `DRIVER_ACCEPTED` as server acceptance. See
[Bridge Reliability](Bridge-Reliability.md) for ownership, cursor recovery,
lease rules and operator steps.

The server rejects stale or out-of-window gestures without penalties.
Per-device anti-rebound is 450 ms; the team admission interval is at least
300 ms after a valid advance and 1000 ms after an accepted wrong symbol. A
wrong admissible symbol freezes only that team for a fixed 1000 ms; the freeze
does not accumulate or extend. The public projection reveals four glyphs
initially and reveals further glyphs as progress advances.

Valid duels award 3 points for a win, 1 per team for a draw, and 0 for a loss.
Invalid/cancelled attempts award no points. The frozen Challenge 1 bonus is
rank 1: +2; ranks 2–3: +1; all others: 0. Standings sort by total points,
duel points, aggregate valid-duel progress, then stable team ID. The server
stores these results; the browser never recalculates a tiebreak.

## Public presentation

The Control Center consumes the public REST snapshot; PocketBase SSE is only an
invalidation signal. The browser renders two equally scaled lanes, official
progress, revealed glyphs, expected index, a captured freeze and the server
deadline. It does not show private sequence data, hardware IDs or readiness
ACKs. A timer at zero shows that the result is pending until PocketBase returns
the terminal result.

The presentation has four states:

- **Preparation:** PREPARING and READY remain distinct; READY waits for the
  operator and shows no running countdown or private glyphs.
- **Running:** two equal-height lanes show twenty fixed cells and server
  `progress`; revealed symbols come only from the public `revealed` projection,
  and the expected position is the server's `expected_index`. Standings and
  future symbols are hidden.
- **Result:** winner, reason and scores come from the persisted duel result.
  TIMEOUT does not imply a finish-line crossing; a draw is symmetric and an
  invalid/cancelled attempt awards no points.
- **Inter-duel/standings:** the display shows the server ordering and first
  scheduled fixture. It never starts the next duel automatically. A final
  podium requires a unique, valid server ranking; the browser does not break
  ties or infer that the championship is complete from an empty calendar.

The public projection contains only official race state, calendar, two public
lanes, revealed symbols and standings. `race:null` means the championship has
not been opened; it is not a zero-score championship. A result only becomes
official in standings when the server's calendar associates it with the
fixture. Duplicate snapshots or reconnects do not replay old celebrations.

The race animation is presentation only. Reloads and reconnects do not replay
old celebrations; reduced-motion mode removes motion effects. The
[Control Center preview](../tools/Preview-ControlCenter.cjs) uses deterministic
fixtures and is not a radio or backend simulation.

A valid result observed live can show a six-second presentation before the
standings scene. Reloading, reconnecting, an interrupted observation, or first
seeing an already-finished duel goes directly to the official standings or a
neutral invalid-result view. This presentation history is ephemeral and does
not alter the server snapshot.

## Verification and limitations

Relevant software checks include:

```powershell
node --test test\backend\quest-race.test.cjs test\web\admin-race.test.mjs test\web\control-center.test.mjs
node test\backend\pocketbase-race-smoke.cjs C:\path\to\pocketbase.exe
node test\backend\radio-flow.cjs C:\path\to\pocketbase.exe firmware\gateway\.pio\host-tests\radio-harness.exe --race 15 65 70
```

PocketBase smokes use disposable local data. Host simulations exercise shared
C++ and software failure paths; they do not prove physical RF, sensor detection,
projector legibility, power or 15-participant operation. Firmware qualification
is explicit per version and session. A Hub identity is not evidence that an
equivalent number of independent radios has been qualified.
