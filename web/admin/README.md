# Admin

Admin is the French-language operator console. It prepares sessions, manages
assignments and game actions, shows private operational evidence, and owns the
browser's WebSerial connection to one Gateway. PocketBase remains authoritative
for session state, accepted events, results and audit records.

The Admin is a static browser application with no build/install step. Its
transport bridge persists durable work locally and forwards it to PocketBase
when connected. Close/reconnect behavior and ordered replay are described in
[Bridge Reliability](../../docs/Bridge-Reliability.md); lifecycle actions are
in [Session Operations](../../docs/Session-Operations.md).

## Run locally

For an isolated end-to-end software setup, start the local PocketBase stack
using its [guide](../../backend/pocketbase/README.md), then start the static
Admin server from the repository root:

```powershell
node tools\Serve-Admin.cjs
```

Open `http://127.0.0.1:8080/admin/`. The server serves static files; it does not
start PocketBase or make its target local by itself. Review
`web/admin/runtime-config.json` and confirm `POCKETBASE_URL` points to the
intended isolated instance before signing in. The application does not embed
credentials.

For deployment, follow [Web Deployment](../DEPLOYMENT.md), including HTTPS,
CORS, CSP, runtime configuration and persistent-auth handling.

## Browser and Gateway

Physical Gateway access uses WebSerial and requires a supported Chromium
browser, a secure context (localhost or HTTPS), user permission and manual
selection of the correct serial port. Only the Admin should own that port;
close other monitors and serial tools first. The Admin reconnects to an
authorized bridge lease, then requalifies session, Gateway boot, health, clock
and cursor. A send or `DRIVER_ACCEPTED` status is not a Buddy or server
acknowledgement.

Select 921600 baud for the current Gateway firmware or 115200 for an older
firmware before connecting. Admin remembers the selection. If port closure is
not confirmed, follow the displayed recovery instructions; the port and
single-owner lock remain held until closure succeeds.

The race controls provide audited cancellation and reissue of missing IDLE
commands. The transport controls also offer audited archival of an old local
SHAKE epoch when the server permits it. Neither operation invents a Buddy
acknowledgement or a gesture; see [Bridge Reliability](../../docs/Bridge-Reliability.md).

The integrated simulator has no physical radio, Buddy NVS, sensor, or
event-scale model. It still sends mutations to the configured PocketBase
instance; use a disposable local database and never operate it against a live
session.

## Tests and limits

```powershell
node --test test\web\admin.test.mjs test\web\admin-ui.test.mjs test\web\admin-race.test.mjs test\web\bridge-lease.test.mjs test\web\ordered.test.mjs
```

These are browser-module/software tests, not WebSerial or RF qualification.
Use [Diagnostics](../../docs/Diagnostics.md) to interpret private snapshots,
queue state and acknowledgements. UI copy remains French.
