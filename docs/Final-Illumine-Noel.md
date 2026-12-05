# Final Illumination

The finale is a PocketBase-controlled session phase with a public Control
Center projection and Buddy-local animations. Software integration is present;
hardware and venue qualification remain separate.

## Stages and progress

Normal entry requires a completed championship with no active duel. A
confirmed direct-entry path from assignment is also implemented; it begins at
`REVEAL` without synthetic race results. Neither path changes championship
standings.

The official stages are `PODIUM`, `REVEAL`, `ORIENTATION`, `COUNTDOWN`,
`PHOTO` and `TREE`. PocketBase persists each transition and `final_rev`.
`quest-clock` advances configured stage deadlines without a browser. Default
deadlines are 10 seconds for PODIUM, REVEAL and COUNTDOWN; orientation has no
automatic timeout.

The roster denominator `N` is frozen from retained, actively assigned devices
at final entry, independent of online presence. `V` counts unique
server-accepted `ORIENTATION_LOCKED` events; `B = floor(70 × V / N)`. Explicit
missing-device resolutions are kept separately and never inflate `V`. The
server starts COUNTDOWN when `V + resolved = N`. The Control Center renders
official progress and keeps resolved participants distinguishable from
validated participants.

At actual entry to `PHOTO`, PocketBase persists `climax_started_at` equal to
the stage start time and creates the `FINAL_GO` intent transactionally. `TREE`
alone is not proof that PHOTO occurred; without the marker the public display
keeps the star dark. The marker is retained in TREE and through reload.
`FINAL_TREE` can interrupt an earlier stage.

The public presentation retains the official podium until REVEAL. During
ORIENTATION, the `B` validated bulbs illuminate a fixed 70-position tree from
the bottom up; three garlands and visual glow strengthen at 25%, 50% and 75%
of `V/N`. The public progress indicator may include resolved absences in its
completion, but the separate validated count remains `V/N`. In COUNTDOWN,
server timestamps drive the two announcement messages and the final 3-2-1;
an expired deadline does not advance the browser's stage. At PHOTO the star
lights and a six-second climax plays three 12-ray fireworks staggered at 0,
700 and 1400 ms; each burst lasts 2.8 seconds. Twenty-eight palette-colored
glitters use 11–17 second falls. The title enters over 1.2 seconds and the
subtitle follows 650 ms later. After the climax, ambient fireworks cycle every
9 seconds with staggered bursts. TREE keeps that scene only when
`climax_started_at` proves PHOTO occurred. Reload restores the current scene
without replaying its historical entrance. Reduced-motion mode removes
decorative particles and motion while preserving the official state.

## Radio and Buddy behavior

V1 final frames are defined by
[final-v1.jsonl](../test/fixtures/final-v1.jsonl). `FINAL_ORIENT`,
`FINAL_GO` and `FINAL_TREE` are collective broadcasts. The server uses the
existing durable command outbox; an Admin bridge must be connected and
synchronized for physical radio delivery. `QUEUED` or `DRIVER_ACCEPTED` does
not prove individual reception.

Each Buddy applies only a current-session, assignment-revision and
`final_rev`-valid command. `ORIENTATION_LOCKED` retains its event tuple over
bounded retries. Only a positive PocketBase `EVENT_ACK` confirms the business
validation. Duplicate events return the original result, and a later sequence
from the same device cannot increase `V`.

The gesture requires the tree upright: screen vertical, tree tip up and USB
port down. `UprightHold` filters acceleration for about 60 ms, enters at
30 degrees from upright, exits beyond 40 degrees, fills in 3 seconds and
decays in 1.5 seconds. Invalid acceleration, magnitude outside 0.55–1.45 g,
missing IMU or a sample gap over 100 ms prevents growth. These are implemented
software thresholds, **not qualified across physical Buddies**.

After local success, the existing green celebration ring plays; validated
states retain the full green growing tree. `FINAL_GO` starts an autonomous
white twinkle of about 20 LEDs with no local timeout. `FINAL_TREE` uses the
existing Christmas scene (scene 15) until `SESSION_END`; duplicate TREE
commands do not restart its animation clock. `SESSION_END` returns the Buddy
to discovery using the existing lifecycle.

## Operator and display behavior

`POST /api/quest/final/admin/command` provides the final-stage actions:
`begin_final`, `begin_final_direct`, `advance_stage`, `force_stage`,
`resolve_missing`, `replay_cc_effect`, `reemit_final_orient`,
`send_final_go`, `reemit_final_go` and `final_tree`. Mutations use Admin role,
idempotency keys and expected phase/final revisions. Sensitive overrides,
resolutions, GO and TREE require confirmation and a reason.

The public snapshot contains only stage/progress/timestamps and replay
revision. Admin receives the private participant and audit details. SSE
invalidates; REST remains authoritative. Control Center animations are local
presentation and are not replayed merely because of reload or reconnect.

The UI follows the official stage timestamps. TREE is shown as a Christmas
scene only when the persisted climax marker proves that PHOTO occurred. The
audio layer is optional; missing MP3 files do not affect game state.

## Evidence and limitations

Software validation has covered final PocketBase transactions and projections,
stage deadlines/recovery, concurrent and duplicate orientation events, the
real Hub/Gateway C++ cores in a simulated transport chain, Admin interactions,
and deterministic Control Center previews. Reported integration scenarios
included virtual-device cohorts; these tests are not physical RF tests.

Still requiring hardware/event qualification: radio reception and skew,
orientation sign and thresholds on each enclosure, sensor noise, display
brightness/legibility, white power/thermal behavior, long-duration animation,
and projector/browser timing. The Hub is one radio and does not reproduce
independent physical links. Admin WebSerial remains the only physical bridge;
with Admin closed, server outbox commands wait rather than being broadcast.

Useful test selectors:

```powershell
node --test test\backend\quest-domain.test.cjs test\web\admin-race.test.mjs test\web\admin-ui.test.mjs test\web\control-center-final.test.mjs
.\test\backend\Run-FinalIntegration.ps1 -PocketBase C:\path\to\pocketbase.exe -Compiler C:\path\to\g++.exe
```

PocketBase integrations use disposable local databases. These commands do not
deploy services or flash hardware.
