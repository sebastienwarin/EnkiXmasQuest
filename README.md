<p align="center"><a href="README.md">English</a> | <a href="README.fr.md">Français</a></p>

<p align="center">
  <img src="assets/media/enki-logo.svg" alt="ENKI logo" width="150">
</p>

# ENKI Christmas Quest

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **70 participants. 70 connected Christmas trees. One collective adventure.**

ENKI Christmas Quest turns Enki's Christmas team event into an interactive
adventure combining DIY electronics, multiplayer challenges and the world of
connected homes. Each participant builds, personalizes and brings to life a
**Pixel Buddy**: a little tree that becomes a game companion, a connected
object and a gift to keep.

<p align="center">
  <img src="assets/media/pixel-buddy-hero.png" alt="An illuminated Pixel Buddy beside an ENKI battery" width="800">
</p>
<p align="center"><em>Meet the Pixel Buddy: a personal creation with a collective mission.</em></p>

## The experience

Designed for a Christmas event with 70 colleagues and their Buddies, the quest
starts with a handful of parts and ends with a room working together.

### 1. Light up Christmas

A Christmas gift is usually personal: chosen for one person and taken home by
one person. Christmas Quest starts there, then gives the gift a second
purpose. Every tree belongs to someone, but each one also has a part to play
in a shared adventure.

The idea is simple: make something together, discover the people around you
and bring a forest of little lights to life.

### 2. Build your Buddy

At first, participants discover 3D-printed pieces and decorations without
knowing what comes next. They assemble their trees, choose colors and decorate
them freely. A star, a trunk and little ornaments turn the same set of parts
into a creation with its own personality.

<p align="center">
  <img src="assets/media/pixel-buddy-kit.jpg" alt="Pixel Buddy kit with printed parts, circuit board, USB cable and ENKI battery" width="33%">
  <img src="assets/media/pixel-buddy-parts.jpg" alt="Undecorated 3D-printed tree, trunk and star" width="39%">
  <img src="assets/media/pixel-buddy-parts-decorated.png" alt="Decorated Pixel Buddy enclosure before the electronics are fitted" width="22%">
</p>
<p align="center"><em>From a set of pieces to a tree with its own personality.</em></p>

### 3. Bring it to life

Then comes a second surprise: a **Waveshare ESP32-S3-Matrix** board, ready to
fit behind the opening. Its 8×8 RGB display and motion sensor give the tree
new possibilities. The host hands out ENKI batteries, and the first USB
connection lights up each creation. The handmade tree becomes a Pixel Buddy,
ready to join the adventure.

<p align="center">
  <img src="assets/media/pixel-buddy-board.jpg" alt="Waveshare board fitted to the back of the printed tree" width="24%">
  <img src="assets/media/pixel-buddy-rear.jpg" alt="Rear view of the assembled Pixel Buddy with its electronic board" width="17%">
  <img src="assets/media/pixel-buddy-decorated.png" alt="Finished decorated Pixel Buddy with its LED matrix illuminated" width="53%">
</p>
<p align="center"><em>The board slots into the tree; the matrix brings it to life.</em></p>

### 4. Join the Quest

The operator creates a session in **Admin** and connects the Gateway.
Powered-on Buddies discover it over ESP-NOW and register; the shared **Control
Center** shows the room's progress. The operator freezes the roster and the
server assigns teams and clues before starting the game.

<p align="center">
  <img src="assets/media/registration-waiting.png" alt="Control Center registration screen showing the collective tree" width="700">
</p>
<p align="center"><em>Each connected Buddy adds a light to the shared tree.</em></p>

### 5. The Christmas challenges

**A little skill.** After the host starts the game, participants tilt their
Buddy to guide a blue pixel onto a target and hold it there for five seconds.
The tree is now a game controller as well as a display.

<p align="center">
  <img src="assets/media/pixel-buddy-handheld.png" alt="An illuminated Pixel Buddy held in one hand" width="360">
</p>
<p align="center"><em>A connected companion, small enough to play with in your hand.</em></p>

**Find your people.** A shake reveals a team marker, a position and a letter.
Participants compare clues, find their teammates and assemble a secret word.
Once the host reveals the shared QR code, a team can submit its answer on a
phone. The server checks the word and the Control Center celebrates the
result.

<p align="center">
  <img src="assets/media/team-ui-flow.gif" alt="Team page demonstration on a phone, from team selection to word submission" width="19%">
  <img src="assets/media/team-word-success.gif" alt="Control Center demonstration of a word success and team progress" width="74%">
</p>
<p align="center"><em>From the team's phone to a shared moment on the big screen.</em></p>

<p align="center">
  <img src="assets/media/challenge1-ranking.png" alt="Example Control Center standings for the word challenge" width="700">
</p>
<p align="center"><em>Teams see their progress as the words are found.</em></p>

**Race together.** Next come head-to-head sleigh duels. Each team follows its
own sequence of personal symbols; players shake their Buddies when their turn
comes. The Control Center brings the race to life while the server validates
the gestures and keeps the official standings.

<p align="center">
  <img src="assets/media/sleigh-race-flow.gif" alt="Control Center demonstration of a sleigh duel and its result" width="700">
</p>
<p align="center"><em>A duel unfolds on the shared screen.</em></p>

<p align="center">
  <img src="assets/media/championship-ranking.png" alt="Example sleigh championship standings and podium" width="700">
</p>
<p align="center"><em>The championship brings the teams back together for the podium.</em></p>

### 6. The Grand Finale

After the races, the quest becomes collective again. Everyone holds their
Buddy upright, tree tip up and USB connector down. As the Buddies validate
their orientation, the shared tree fills with light. The Control Center leads
the countdown and a celebratory scene, creating a moment for a group photo
while shared commands coordinate the Buddies' finale animations.

<p align="center">
  <img src="assets/media/finale-progress.png" alt="Control Center demonstration of collective finale progress" width="700">
</p>
<p align="center"><em>Individual actions build one collective tree.</em></p>

<p align="center">
  <img src="assets/media/finale-climax.gif" alt="Control Center demonstration of the countdown and illuminated finale" width="700">
</p>
<p align="center"><em>One countdown, one room, one illuminated finale.</em></p>

At the end, each participant takes home their own Pixel Buddy: a unique object
made by hand and a reminder of an adventure shared with everyone in the room.

## Behind the experience

### Pixel Buddy: a little tree with a lot to do

The custom 3D-printed enclosure holds a Waveshare ESP32-S3-Matrix board, an
8×8 RGB LED matrix and an accelerometer. USB power keeps it portable with a
battery. Tilting, shaking and holding the tree upright become natural game
gestures; the matrix turns feedback, clues and celebrations into pixels.

A single PlatformIO/Arduino firmware serves every Buddy. Each device has a
stable hardware identity; the server assigns its team, color, position,
letter and personal symbol for the session. Portable C++ game and session
logic is kept separate from hardware adapters.

### Radio, Gateway and real-time orchestration

ESP-NOW connects the Buddies to a **Gateway** without requiring a venue Wi-Fi
access point for game radio. The Gateway bridges radio traffic over USB serial
to **Admin**, the operator console. Admin prepares sessions, manages game
actions and forwards messages to **PocketBase**, the authoritative backend.

PocketBase owns assignments, accepted events, results and game phases.
**Team** gives participants a mobile word-submission page; **Control Center**
turns the public state into the room's shared display. REST snapshots keep the
interfaces consistent, while realtime/SSE notifications prompt them to refresh.

<p align="center">
  <img src="assets/media/admin-live-session.png" alt="Admin dashboard showing an example championship session" width="700">
</p>
<p align="center"><em>Admin brings session controls and live operational information together.</em></p>

### Virtual Buddy Hub and the Enki ecosystem

The **Virtual Buddy Hub** runs multiple virtual Buddy identities through one
shared ESP-NOW radio, making it possible to exercise session and radio flows
without preparing a full fleet.

The project is inspired by the Enki connected-home ecosystem. The independent
[BLE Test](web/ble-test/README.md) utility explores colors, animations and
simulated lighting controls. Looking ahead, ENKI eSDK integration could bring
the Buddy into that ecosystem; it is not implemented in the current firmware.

## System architecture

```mermaid
flowchart LR
    P[Pixel Buddies] <-->|ESP-NOW| G[Gateway]
    G <-->|USB serial / JSONL| A[Admin bridge]
    A <-->|Authenticated API| B[PocketBase]
    T[Team] <-->|REST| B
    C[Control Center] -->|REST snapshots| B
    B -->|SSE invalidation| C
    B -->|SSE invalidation| T
    V[Virtual Buddy Hub<br/>test tool] -. one-radio test traffic .-> G
```

For example, a shake travels from Buddy to Gateway, through Admin's bridge,
then to PocketBase for validation. The Control Center refreshes the
authoritative snapshot and displays the result. See
[Architecture](docs/Architecture.md) and
[Technical Contracts](TECHNICAL_CONTRACTS.md) for the details.

## Engineering highlights

- **Multi-device orchestration:** designed for an event of 70 participants,
  each Buddy has a stable hardware identity, discovers the Gateway and receives
  a dynamic team assignment. Together, they enable real-time interactions and
  coordinated collective scenes.
- **Motion without a data stream:** tilt, shake and orientation are recognized
  locally; compact events travel over ESP-NOW instead of continuous IMU data.
- **A resilient event path:** bounded retries, acknowledgements,
  deduplication and resynchronization help Buddies and the bridge recover.
  Race gestures use ordered ingestion so the server can process the original
  sequence consistently.
- **One source of truth:** PocketBase validates words and game events, owns
  progression and results, and lets browsers reconnect to current state.
- **Simulation and tests:** shared protocol fixtures, C++ host tests, backend
  and web tests, and the Virtual Buddy Hub make different parts of the
  experience easier to exercise.
- **Preparing a fleet:** common firmware builds and a guarded Windows flash
  station support repeatable device preparation.
- **CI/CD:** Gitea Actions workflows run selected tests, build images and
  perform smoke checks; optional image publication is separate from deployment.

## Getting started

### Explore — preview the interfaces

With **Node.js 22+**, run the deterministic previews without hardware or
PocketBase:

```powershell
node tools\Preview-ControlCenter.cjs 8790
node tools\Preview-TeamAdmin.cjs 8791
```

Open `http://127.0.0.1:8790/control-center/` for the Control Center and
`http://127.0.0.1:8791/` for Team and Admin. The previews use sample scenarios.
See the [Development guide](docs/Development.md#choose-a-reproducible-path).

### Experiment — try a Pixel Buddy

Use a compatible **Waveshare ESP32-S3-Matrix**, PlatformIO CLI and Chrome on
Windows or Android. Build the separate BLE test profile:

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug
```

This compiles without flashing. For the manual upload and browser setup,
including Android HTTPS requirements, see the
[Pixel Buddy guide](firmware/pixel-buddy/README.md) and
[BLE Test](web/ble-test/README.md). BLE Test is a development utility,
distinct from production game transport.

### Reproduce — run the full stack

Follow the [Development guide](docs/Development.md) and component guides for
the local PocketBase stack, web interfaces and firmware builds. The software
path uses Node.js 22+, PlatformIO, a C++ host compiler and Docker Compose;
physical play also needs compatible Buddies and a Gateway. Use an isolated
PocketBase instance and explicitly verify Admin's target before signing in.

## Repository structure

| Path | Contents |
| --- | --- |
| [`firmware/`](firmware/) | Pixel Buddy, Gateway and Virtual Buddy Hub firmware. |
| [`backend/pocketbase/`](backend/pocketbase/) | Server hooks, migrations and local backend setup. |
| [`web/`](web/) | Admin, Team, Control Center, BLE test utility and deployment files. |
| [`docs/`](docs/) | Architecture, development and thematic technical guides. |
| [`test/`](test/) | Shared contract fixtures and automated tests. |
| [`tools/`](tools/) | Local previews, development servers and build/flash utilities. |
| [`assets/media/`](assets/media/) | Project photographs, logo and interface demonstrations. |
| [`.gitea/workflows/`](.gitea/workflows/) | Gitea Actions workflows. |

## Documentation

- [Architecture](docs/Architecture.md), [Development](docs/Development.md),
  [Game specification](GAME_SPEC.md) and
  [Technical contracts](TECHNICAL_CONTRACTS.md)
- Thematic guides: [Race](docs/Race.md),
  [Bridge Reliability](docs/Bridge-Reliability.md),
  [Session Operations](docs/Session-Operations.md),
  [Diagnostics](docs/Diagnostics.md),
  [Final Illumination](docs/Final-Illumine-Noel.md) and
  [Radio Control](docs/Radio-Control.md)
- Component guides:
  [Pixel Buddy](firmware/pixel-buddy/README.md),
  [Gateway](firmware/gateway/README.md),
  [Virtual Buddy Hub](firmware/virtual-buddy-hub/README.md),
  [PocketBase](backend/pocketbase/README.md),
  [Admin](web/admin/README.md), [Team](web/team/README.md),
  [Control Center](web/control-center/README.md) and
  [BLE Test](web/ble-test/README.md)
- [Gitea CI/CD](docs/Gitea-CI-CD.md) and
  [Web deployment](web/DEPLOYMENT.md)

## Brand and license

The source code is licensed under the [MIT License](LICENSE),
copyright 2026 Sébastien Warin.

The ENKI name and visual identity are subject to applicable
trademark rights and are not covered by the MIT License.

Third-party components and media remain subject to their
respective rights, licenses and attribution requirements.
