# ENKI Christmas Quest — Game Specification

This is the functional design reference for the event, not an implementation
status report. The repository code, shared fixtures and
[architecture guide](docs/Architecture.md) describe what is currently present;
do not infer that every designed behavior has been implemented or qualified.

## Purpose and constraints

- A connected Christmas event lasting at most 80–90 minutes for about 70
  colleagues; the final attendance is not known in advance.
- Each participant decorates a 3D-printed tree containing a Waveshare
  ESP32-S3-Matrix (8×8 RGB matrix and accelerometer), powered over USB.
- The current firmware uses PlatformIO and Arduino. A future ESP-IDF firmware
  may integrate the ENKI eSDK for BLE provisioning, certificates, platform
  connectivity and capabilities. That integration is not demonstrated here.
  The GATT page in `web/ble-test` is a separate development tool, not eSDK
  provisioning or proof of ENKI compatibility.
- The host operates the game from the Admin browser. Buddies do not require
  venue Wi-Fi or phone pairing during play.

## Game phases and intended flow

1. **`REGISTRATION`** — Buddies discover the Gateway over ESP-NOW, send
   `HELLO`, and await confirmation. A Buddy with no confirmation remains
   identifiable and retries. Registration does not start the game.
2. **`ASSIGNMENT`** — The operator closes registration and freezes a balanced
   roster across one to ten teams. The common Buddy firmware uses a stable,
   unique hardware identity; the server assigns team, position, letter,
   personal symbol and final direction dynamically. These game clues are not
   per-device build settings. Each Buddy confirms its assignment revision;
   the roster is not silently recalculated after freezing.
3. **`STARTED / BALL`** — The operator starts the game. Each Buddy runs the
   local blue-ball-on-yellow-target puzzle. The intended hold time is **5
   seconds**. Participants can receive an operator-assisted fallback.
4. **`CLUES`** — On a shake, the matrix cycles through the team shape, position
   number and letter. Digits and letters retain their glyphs and use the team
   color. Team shape is a secondary visual cue, stable across teams and
   separate from the personal challenge symbols.
5. **`WORD`** — The single **Start game** action opens word submission in the
   same server transaction as `GAME_START`; Buddies still begin with the ball
   puzzle. Revealing the shared Team QR is a separate staging decision. Team
   submits answers to the server; solutions must not be exposed in public
   JavaScript. Multiple spectators may use a team page, but the server owns one
   team progression. A correct answer advances the session to
   `SEQUENCE_READY`.

   On the first correct answer, PocketBase records the acceptance time and
   team rank. Team shows the success state and announces a later challenge
   without making that challenge playable prematurely. The result is restored
   from server state after reload. Buddies on the winning team receive a
   targeted five-second celebration, then show a softly pulsing team-colored
   tree until the next phase or session end.

   The operator may explicitly close Challenge 1 before every team succeeds.
   The operation requires a reason and confirmation, preserves actual
   validations/ranks/bonuses, marks the remaining teams incomplete, rejects
   later answers and enters `SEQUENCE`. Opening the championship remains a
   separate action and does not start a duel.
6. **`SEQUENCE` — Sleigh Race** — One duel runs at a time; each team has two
   duels against different opponents. A duel contains two independent
   ten-symbol sequences, using the personal symbols assigned to team members.
   Ten positions are shown, initially revealing four symbols. A correct shake
   advances progress; an admissible incorrect symbol causes a non-extendable
   1,000 ms freeze. Duplicates, stale events and events that arrive too early
   are ignored without penalty. First to ten wins; at 90 seconds the greater
   progress wins, otherwise the duel is a draw. Duel points are 3/1/0 for
   win/draw/loss, with the Challenge 1 bonus added to the championship score.
   The Control Center is the public play surface. The detailed rules, standings
   and tiebreakers are in
   [Challenge 2 — Sleigh Race](docs/Race.md).
7. **`FINAL`** — The operator explicitly starts the final after the active
   teams are complete; it must not start irreversibly by itself. Each active
   participant holds the Buddy upright (matrix vertical, tree tip up, USB
   connector down). The local sensor recognizes a sustained posture and locks
   success. One `ORIENTATION_LOCKED` event is reported and must be accepted by
   the server. The Control Center distinguishes accepted Buddy validations
   from operator-resolved absences. The operator has an explicit recovery for
   a failed Buddy.
8. **`CELEBRATION`** — A preparation command is followed by tree animations,
   an optional large tree and the “JOYEUX NOËL ENKI !” display. Radio commands
   are retried and acknowledged according to their criticality. Do not promise
   perfect synchronization without physical measurements.
9. **`ENKI_REVEAL`** — Demonstrate color, brightness and scenes on a
   preconfigured connected device only if the real ENKI eSDK integration is
   available and tested. The BLE test prototype is not that integration.

## Participants and failure handling

- Only the **frozen roster** determines word assignments, teams and final
  denominator. A normal start requires all current assignment acknowledgments.
  An explicitly forced, confirmed and audited start must not invent
  acknowledgments or redistribute teams. `registered`, `online` and
  `assignment_acknowledged` are distinct states.
- Extra Buddies can join before roster freeze. After freeze, additions are not
  automatic. An operator can replace a failed Buddy with a reserve without
  changing other participants' letters or words.
- Intended event size is 4–70 Buddies, with balanced teams of 4–7. One to
  three Buddies are rejected. Four Buddies can form a coherent four-letter
  team. For 65 participants, the target is five teams of seven and five teams
  of six; 70 participants make ten teams of seven.
- The public surfaces are the Control Center and Team page; Admin has elevated
  access. The server validates, audits and makes phase changes idempotent.
- Private Admin views may show expected words, positions, letters, symbols,
  short identities, presence, acknowledgments and contact time for recovery.
  These answers and hardware identities must not leak into public APIs, SSE or
  Team.
- Before a Buddy solves the ball puzzle, it must not reveal team color or shape.
  Assignment and acknowledgment indicators remain distinct. After success,
  the team shape, number and letter may be displayed in the team color.
- Before the operator reveals the Team QR, the Control Center must not expose
  team names, colors, shapes, progress or standings. QR reveal and team
  visibility are a deliberate operator action; a server-side reveal state
  survives reload/reconnect and resets with a new session.

## Operations and transport principles

- Session archival is explicit: `ENDING` is followed by `ARCHIVED` after Buddy
  release acknowledgments or a bounded 20-second deadline. Buddies clear only
  their session assignment, never their hardware identity or reboot history.
  An absent Buddy must reconcile its previous session with the server before
  joining another one.
- PocketBase is the persistent source of truth. Web clients use REST snapshots
  and realtime SSE invalidations. Admin is the only browser owner of WebSerial.
- PocketBase's runtime URL is configurable and must not be hard-coded in public
  JavaScript or firmware. No credentials or secrets belong in Git. Validate
  REST/SSE behavior behind the reverse proxy for each deployment.
- The Gateway and Buddies use ESP-NOW on a fixed channel. Reception is
  asynchronous; application acknowledgments, bounded retries, deduplication,
  session/epoch and assignment revision protect state. Do not stream IMU data.
- A received radio event is not automatically accepted by the server, and a
  radio send is not proof that every Buddy received a command.
- Admin must support Gateway reconnection, assignment/phase replay, Buddy
  replacement, audited exceptional recovery, duel control and an explicit
  final fallback.
- After disconnect or reboot, restore the stable hardware identity and recent
  assignment as appropriate, reconnect to the Gateway and resynchronize the
  server-controlled phase without replaying accepted duels.

## Open design questions

- Exact API and authentication for Team submissions, and acknowledgment
  semantics for each transport.
- Real-world support for 70 Buddies, requiring load tests and venue trials.
- Sufficient French word inventory for distinct, balanced teams at edge sizes.
- Physical posture tolerances for the enclosure and sensor orientation.
- Availability and provisioning procedure for the future ENKI eSDK and
  ESP-IDF firmware; the separate BLE test tool must remain distinct.
