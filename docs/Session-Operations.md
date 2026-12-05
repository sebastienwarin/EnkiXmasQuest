# Session Operations

PocketBase owns the session lifecycle. Admin actions are authenticated,
revision-checked, idempotent and audited. Gateway and browser transport
statuses do not establish business state.

## Create, assign and start

1. Create a session with an explicit channel and, when relevant, a firmware
   profile. A firmware version observed in `HELLO` is not automatically
   qualified. The server freezes the retained roster when registration closes;
   it does not silently recalculate assignments afterward.
2. Preview and create assignments. The current game accepts 4–70 retained
   devices; teams have 4–7 members. Wait for current-revision `ASSIGN_ACK`
   events accepted by PocketBase.
3. Start once. The transaction persists `GAME_START`, `started_at`, the
   technical start state and `WORD`/`WORD_OPEN` for teams. QR visibility is a
   separate, initially hidden Admin action. A repeated or forced start does
   not fabricate acknowledgements.
4. Use the normal participant page and server snapshots for word completion.
   Race or final entry depends on the selected session path and the server's
   validated preconditions; consult [Race](Race.md) or
   [Final Illumination](Final-Illumine-Noel.md).

An ambiguous Admin HTTP response must be resumed with the same idempotency key
and request body. Do not issue a replacement mutation until the server result
has been read.

## Archive and recover

`archive_session` enters `ENDING` transactionally, closes registration, hides
the QR, cancels obsolete game/reboot outbox work, records an audit, and creates
a durable `SESSION_END` intent. The session remains active for transport
reconciliation until all enrolled devices acknowledge or the bounded
20-second deadline expires.

A Buddy writes its session tombstone before removing the assignment and sending
`SESSION_END_ACK`. A storage failure is an explicit refusal; it does not
release the Buddy optimistically. No eFuse, global NVS erase or reboot is
required. Gateway blocks further game/reboot commands for the closing session.

PocketBase finalizes `ARCHIVED` with a persistent missing-device summary after
the acknowledgements or timeout. Timeout is a degraded result, not evidence
that every command was delivered. A later session can be created after
finalization. The bridge performs explicit `HOST_SYNC` with `from` set to the
previous Gateway session. An absent Buddy consults its old session and can be
released only by the server; a new session beacon alone never releases it.

The existing device assignment records for the old session remain for audit.
The next session receives new assignments. A Buddy that reboots does not start
from NVS alone; it waits for HELLO and authoritative synchronization.

## Start chapter and firmware profile

At creation, the server may apply a named firmware profile from the persistent
catalogue. It snapshots only versions currently qualified and compatible with
that profile. An empty allowlist blocks race READY. The detected HELLO string
is not cryptographic attestation and never qualifies itself.

The Admin can select a documented start path after assignment acknowledgements:

- normal Challenge 1 start;
- direct championship entry where server eligibility is satisfied;
- direct final entry from assignment, which begins at `REVEAL` and does not
  create a championship or GAME_START.

The chapter is fixed for the session. Direct entry is an audited, confirmed
exception, not a way to bypass missing assignment acknowledgements or a server
precondition.

## Verification

```powershell
node --test test\backend\quest-domain.test.cjs test\backend\quest-race.test.cjs
node test\backend\session-start-smoke.cjs C:\path\to\pocketbase.exe
node test\backend\session-start-firmware-smoke.cjs C:\path\to\pocketbase.exe
node test\backend\pocketbase-smoke.cjs --binary C:\path\to\pocketbase.exe
```

Use the maintained [PocketBase guide](../backend/pocketbase/README.md) for
local account setup and [Deployment](../backend/pocketbase/DEPLOYMENT.md) for
manual deployment, backup and rollback precautions. Smokes use disposable
databases; they do not operate on hosted PocketBase or hardware.
