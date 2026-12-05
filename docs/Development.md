# Local Development

This guide covers local development and safe validation. It does not describe
production deployment. Start with the root [README](../README.md) for the
project overview and [Architecture](Architecture.md) for component boundaries.

## Prerequisites

- **Node.js 22 or newer** for the Web tools and Node test runner. The repository
  tests use Node's built-in test runner; there is no root `npm install` step.
- **PlatformIO CLI** for ESP32 builds. The project pins PlatformIO platform and
  library versions in each firmware project's `platformio.ini`.
- **A C++ host compiler** such as `g++` for the firmware host-test scripts.
- **Docker Engine and Compose** only for the local PocketBase stack.
  `backend/pocketbase/compose.yaml` uses PocketBase 0.40.5.
- **Python is optional.** The IMU capture utility needs `pyserial` and a Buddy
  flashed with the diagnostics firmware. Screenshot capture tools have their
  own optional Playwright/Pillow/FFmpeg prerequisites; neither is needed for
  normal builds, tests, or the browser previews.
- Python's standard-library test runner can run the flash-station unit tests
  with `python tools\test_flash_station.py`. Windows job-object cases are
  skipped on other platforms; the flash-station utility itself targets Windows.

## Repository map

| Path | Contents |
| --- | --- |
| `firmware/pixel-buddy` | Buddy firmware, portable C++ logic, hardware adapters, and host tests. |
| `firmware/gateway` | USB/ESP-NOW Gateway and host tests. |
| `firmware/virtual-buddy-hub` | Multi-identity simulator and host tests. |
| `backend/pocketbase` | PocketBase hooks, migrations, Docker Compose, and backend guide. |
| `web/admin`, `web/team`, `web/control-center` | Static browser applications. Admin owns the WebSerial bridge. |
| `web/ble-test` | Separate BLE development utility; not the production game transport. |
| `test/fixtures` | Shared V1/V2 JSONL protocol examples and UI fixtures. |
| `test/backend`, `test/web` | Backend/domain/smoke tests and browser-module tests. |
| `tools` | Loopback development servers and deterministic browser previews. |

For responsibilities and message-flow boundaries, see
[Architecture](Architecture.md).

## Choose a reproducible path

### Explore — browser interfaces without hardware

The previews serve deterministic synthetic scenarios; they do not connect to
PocketBase or model radio delivery:

```powershell
node tools\Preview-ControlCenter.cjs 8790
node tools\Preview-TeamAdmin.cjs 8791
```

Open `http://127.0.0.1:8790/control-center/` and
`http://127.0.0.1:8791/`. The second preview includes Team and Admin. Stop each
server with Ctrl+C. For a real Admin-to-PocketBase workflow with a simulated
Gateway, use the [Admin simulator guide](../web/admin/README.md#browser-and-gateway)
and a disposable local session; simulator registrations and submissions are
real backend writes. The previews alone require no PocketBase or hardware.

### Experiment — Pixel Buddy BLE test

Use a compatible Waveshare ESP32-S3-Matrix, PlatformIO, and Chrome on Windows
or Android. Compile the separate debug profile (compile only):

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug
```

`quest-production` disables this GATT test path; `quest-debug` enables it.
Flashing is a separate, manual hardware operation and is not part of this
guide's validation. Open `web/ble-test/index.html` in Chrome on Windows, or
serve the directory from a trusted HTTPS origin on Android. Grant Bluetooth
permissions and connect one Buddy as the ESP-NOW relay. The other Buddies must
use the same radio channel and be in range. The page's offline animation/bulb
preview is local only; it does not demonstrate radio reception. Browser support,
packet behavior, and limitations are documented in
[BLE Test](../web/ble-test/README.md) and [Radio Control](Radio-Control.md).

### Reproduce — local software stack and firmware builds

For PocketBase and its clock service, follow the
[local backend setup](../backend/pocketbase/README.md#local-development);
provide the `quest_clock` account and password file outside the repository.
Then set `POCKETBASE_URL=http://127.0.0.1:8090` before starting the Admin
development server as described above. The Compose database persists in
`backend\pocketbase\pb_data`; use disposable data and credentials.

Build the firmware without uploading it:

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-production
pio run --project-dir firmware\gateway
pio run --project-dir firmware\virtual-buddy-hub -e virtual-buddy-hub
```

The [Virtual Buddy Hub](../firmware/virtual-buddy-hub/README.md) can provide
multiple simulated identities over one radio during a controlled rehearsal;
it does not qualify independent RF links or event-scale operation. For a full
local deployment of all interfaces against PocketBase, start the local backend
as described below and serve the existing static files from the repository root:

```powershell
python -m http.server 8088 --bind 127.0.0.1 --directory web
```

The checked-in `web\admin\runtime-config.json` targets
`http://127.0.0.1:8090/`. Open `/admin/`, `/team/` and `/control-center/` at
`http://127.0.0.1:8088`; Admin still needs authenticated local accounts and a
Gateway connection for hardware play. This standard-library server is for local
development only, not production hosting. Production image and proxy
configuration are covered by the [web deployment guide](../web/DEPLOYMENT.md).
Create a disposable session in Admin, freeze assignments and wait for the
current assignment acknowledgments before starting. The normal start opens
`WORD`; QR reveal is a separate operator action. Follow the component guides
for Gateway and Buddy channel configuration, manual flashing and radio checks.
Optional audio requirements are in
[Control Center Audio](../web/control-center/AUDIO.md).

## Run local applications

### Admin with a local PocketBase

The Admin server defaults to the loopback PocketBase URL in its runtime
configuration. **Always set `POCKETBASE_URL` explicitly before starting it**
so local work cannot accidentally target another instance. The repository's
PocketBase Compose stack binds its HTTP port to
`127.0.0.1:8090` and stores local data in `backend/pocketbase/pb_data`.

The complete Compose stack also starts `quest-clock` and therefore requires a
locally provisioned clock account and an external password file. Set those
values before starting Compose; do not put credentials in the repository:

```powershell
Set-Location backend\pocketbase
$env:QUEST_CLOCK_IDENTITY = 'local-quest-clock-account'
$env:QUEST_CLOCK_PASSWORD_FILE = 'C:\path\to\local-clock-password'
docker compose up --build -d
```

Create the local PocketBase superuser and the required `quest_users` roles
(`quest_admin`, `quest_bridge`, and, for race timing, `quest_clock`) through the
local PocketBase setup. No credentials are seeded by migrations. PocketBase's
local admin UI is at `http://127.0.0.1:8090/_/`. To stop the stack, run
`docker compose down` from `backend\pocketbase`; this leaves `pb_data` intact.

In another PowerShell terminal, from the repository root, explicitly target
that local instance before starting Admin:

```powershell
$env:POCKETBASE_URL = 'http://127.0.0.1:8090'
node tools\Serve-Admin.cjs
```

Open `http://127.0.0.1:8080/admin/`. `Serve-Admin.cjs` serves Admin only and
listens on loopback. A local web server by itself does not make its backend
local; verify the URL printed at startup.

### Team and Control Center previews

These repository previews use deterministic fixtures and fake REST/SSE
responses. They are for visual review, not backend integration:

```powershell
node tools\Preview-ControlCenter.cjs 8790
node tools\Preview-TeamAdmin.cjs 8791
```

Open `http://127.0.0.1:8790/control-center/` for the Control Center preview;
the second preview provides the Team and Admin scenarios at
`http://127.0.0.1:8791/`. Stop either process with Ctrl+C. There is no
repository-provided local static-server procedure here for running Team or
Control Center against a real local PocketBase; do not treat these fixtures as
an end-to-end run.

## Tests and builds

Run commands from the repository root unless noted. These commands do not
flash hardware:

```powershell
# Backend domain tests (no running PocketBase instance).
node --test test\backend\*.test.cjs

# Contract and shared-symbol tests.
node --test test\contract-v1.test.cjs test\symbols-v2.test.cjs

# Web module tests.
node --test test\web\*.test.mjs test\web\*.test.cjs

# Python flash-station unit tests (standard library; no device access).
python tools\test_flash_station.py

# Resolve the PlatformIO dependencies used by the host-test runners.
Set-Location firmware\pixel-buddy
pio test -e quest-production -f test_quest --without-uploading --without-testing
Set-Location ..\..
pio run --project-dir firmware\gateway
pio run --project-dir firmware\virtual-buddy-hub -e virtual-buddy-hub

# Firmware host tests; requires a C++ compiler and the dependencies above.
.\firmware\pixel-buddy\test\Run-HostTests.ps1
.\firmware\gateway\test\Run-HostTests.ps1
.\firmware\virtual-buddy-hub\test\Run-HostTests.ps1

# Compile-only Buddy build; does not upload firmware.
pio run --project-dir firmware\pixel-buddy -e quest-production
```

PocketBase smoke tests that accept a PocketBase executable create disposable
local test data. For example:

```powershell
node test\backend\pocketbase-smoke.cjs --binary C:\path\to\pocketbase.exe
```

The race smoke exercises the real server deadline and can take at least the
90-second duel window:

```powershell
node test\backend\pocketbase-race-smoke.cjs C:\path\to\pocketbase.exe
```

These tests do not connect to the hosted instance or exercise physical RF.
Check the relevant component README before running specialized smokes.

## Safety and qualification

- For local work, explicitly
  point `POCKETBASE_URL` to `http://127.0.0.1:8090` and verify the URL printed
  by the local server.
- `pio run` compiles only. Commands containing `--target upload`, `-t upload`,
  or a serial monitor port access real hardware; confirm the board and COM port
  before using any such procedure in a component guide.
- Compose uses a local database, but it persists under `pb_data`. Do not reuse
  production data or credentials. The local setup does not seed users.
- Do not run image-publishing or deployment commands as part of local
  development. Publishing and deployment procedures are outside this guide.
- A failed/expired transport, missing acknowledgement, or missing READY proof
  must remain visible; do not substitute a simulator or UI action for server
  acceptance.

Treat validation results as separate levels:

1. **Unit tests** exercise isolated C++, JavaScript, or backend-domain behavior.
2. **Contract tests** check shared message vectors, bounds, and schema details;
   they do not prove radio delivery.
3. **Simulations** exercise multiple logical Buddies and failure/retry paths.
   They do not model independent RF links or venue conditions.
4. **Integration tests** connect real software components, often with a
   disposable PocketBase database and simulated USB/radio. They are not a
   substitute for a physical device test.
5. **Hardware qualification** requires explicit tests on the actual Buddy,
   Gateway, power supply, and venue conditions.
6. **Event-scale qualification** requires measurements with the intended
   physical fleet and venue. Passing software tests or running the Virtual
   Buddy Hub does not establish this level.

For component-specific hardware procedures and test limitations, see the
[Pixel Buddy](../firmware/pixel-buddy/README.md),
[Gateway](../firmware/gateway/README.md),
[Virtual Buddy Hub](../firmware/virtual-buddy-hub/README.md),
[PocketBase](../backend/pocketbase/README.md), and
[Admin](../web/admin/README.md) guides.
