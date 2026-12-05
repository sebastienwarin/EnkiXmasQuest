# PocketBase

PocketBase is the authoritative application backend. Hooks and migrations in
this directory implement session lifecycle, registration, assignments, word
validation, race results, finale progress, audit, private operator routes and
the public snapshot. State is persisted before REST responses or SSE
invalidation. Browser animations and radio sends cannot award progress.

PocketBase version 0.40.5 is used by the local Compose stack and production
image. Review [Deployment](DEPLOYMENT.md) before operating a server; that guide
covers secrets, access boundaries, cold backup, migration and rollback.

## Local development

Prerequisites: Docker Engine with Compose, Node.js 22 or newer for tests, and
an external password file for the `quest_clock` account. From this directory,
set `QUEST_CLOCK_PASSWORD_FILE` to a local file outside Git and start the
isolated stack:

```powershell
$env:QUEST_CLOCK_IDENTITY = "quest_clock"
$env:QUEST_CLOCK_PASSWORD_FILE = "C:\private\quest-clock-password.txt"
docker compose up --build -d
docker compose logs --tail 50 pocketbase
```

PocketBase binds only to `127.0.0.1:8090`; data persists under local `pb_data`.
Create the PocketBase superuser and application accounts explicitly after
first start. Provision `quest_users` accounts with exact roles `quest_admin`,
`quest_bridge`, and `quest_clock` as required by the client. Migrations do not
seed credentials. The clock identity/password is not committed to the
repository.

Stop the local stack with `docker compose down`; this keeps `pb_data`. Do not
use a production database for tests or local experimentation.

## API and authority boundaries

The clients use authenticated `quest_users` accounts and server-side routes.
Public clients receive a deliberately limited snapshot; private session,
participant, bridge, qualification and audit data is restricted to Admin or
bridge roles. Expected words and private participant identities are not
embedded in public JavaScript.

The bridge submits accepted radio events and drains command intents. Ordered
race events require the authenticated bridge lease, matching Gateway epoch and
contiguous original envelopes; duplicates are idempotent and gaps/conflicts
are rejected without advancing game progress. See [Technical Contracts](../../TECHNICAL_CONTRACTS.md),
[Race](../../docs/Race.md), and
[Bridge Reliability](../../docs/Bridge-Reliability.md).

Session start, end, firmware qualification, finale transitions and exceptions
are revision-checked, idempotent and audited. The `quest_clock` process calls
the protected clock route so due server-owned transitions can progress
without an Admin tab. Its health is distinct from PocketBase's HTTP health.

## Tests and smoke tests

Node unit/domain tests are selected by `.test.cjs` files:

```powershell
node --test test\backend\*.test.cjs
node --test test\backend\quest-domain.test.cjs test\backend\quest-race.test.cjs test\backend\quest-clock.test.cjs
```

PocketBase smoke scripts are separate from unit tests. They launch a local
binary or Docker image and use disposable data:

```powershell
node test\backend\pocketbase-smoke.cjs --binary C:\path\to\pocketbase.exe
node test\backend\pocketbase-race-smoke.cjs C:\path\to\pocketbase.exe
```

Do not pass a production URL or production database to a smoke test. These
checks validate software routes and persistence, not radio or physical
hardware behavior.
