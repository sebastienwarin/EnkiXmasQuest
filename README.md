<p align="center"><a href="README.md">English</a> | <a href="README.fr.md">Français</a></p>

<p align="center">
  <img src="assets/media/enki-logo.svg" alt="ENKI logo" width="150">
</p>

# ENKI Christmas Quest

> **70 connected Christmas trees. One team. One collective adventure.**

[![Source code license: MIT](https://img.shields.io/badge/license-MIT-555)](LICENSE)

What happens when a tech team turns its Christmas party into a real-world
multiplayer game?

On December 8, 2026, the ENKI team brought that idea to life through ENKI
Christmas Quest, an interactive adventure combining DIY electronics,
embedded systems, multiplayer challenges and the world of connected homes.
At its heart is the **Pixel Buddy**: a customizable 3D-printed Christmas tree
powered by a Waveshare ESP32-S3, designed to become a game controller, a
connected companion and a personal gift to take home.

<p align="center">
  <strong><a href="#getting-started">Getting started</a></strong> ·
  <a href="#experience">The experience</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Documentation</a>
</p>

<p align="center">
  <img src="assets/media/pixel-buddy-hero.png" alt="An illuminated Pixel Buddy beside an ENKI battery" width="100%">
</p>
<p align="center"><em>Meet the Pixel Buddy: a personal creation with a collective mission.</em></p>

## The Quest in action

<p align="center">
  <img src="assets/media/event/event-buddies-in-action.jpg" alt="Several participants holding and interacting with illuminated Pixel Buddies" width="100%">
</p>

<p align="center">
  <img src="assets/media/event/event-sleigh-race-public.webp" alt="Animated footage of the real Christmas Quest sleigh race on the shared screen" width="49%">
  <img src="assets/media/event/event-workshop-readme.jpg" alt="Participants preparing printed tree parts together around a workshop table" width="49%">
</p>
<p align="center"><em>From crafting individual Pixel Buddies to playing together — real moments from December 8, 2026.</em></p>

<a id="experience"></a>
## The experience

The quest began with a handful of parts and ended with a room working together.

### 1. Light up Christmas

A Christmas gift is usually personal: chosen for one person and taken home by
one person. Christmas Quest starts there, then gives the gift a second
purpose. Every tree belongs to someone, but each one also has a part to play
in a shared adventure.

The idea is simple: make something together, discover the people around you
and bring a forest of little lights to life.

<p align="center">
  <img src="assets/media/event/event-workshop-setup.jpg" alt="Rows of prepared Pixel Buddy enclosures and components laid out for the event fleet" width="100%">
</p>
<p align="center"><em>Seventy little trees, ready for their own adventure.</em></p>

### 2. Build your Buddy

At first, participants discover 3D-printed pieces and decorations without
knowing what comes next. They assemble their trees, choose colors and decorate
them freely. A star, a trunk and little ornaments turn the same set of parts
into a creation with its own personality.

<p align="center">
  <img src="assets/media/pixel-buddy-kit-readme.jpg" alt="Pixel Buddy kit with printed parts, circuit board, USB cable and ENKI battery" width="34%">
  <img src="assets/media/pixel-buddy-parts-readme.jpg" alt="Undecorated 3D-printed tree, trunk and star" width="40%">
  <img src="assets/media/pixel-buddy-parts-decorated.png" alt="Decorated Pixel Buddy enclosure before the electronics are fitted" width="22%">
</p>
<p align="center"><em>From a set of pieces to a tree with its own personality.</em></p>
<p align="center">
  <img src="assets/media/event/event-customization-readme.jpg" alt="A participant decorating a Pixel Buddy with colorful ornaments" width="49%">
  <img src="assets/media/event/event-personalized-tree-readme.jpg" alt="A participant showing a finished, personalized Pixel Buddy" width="49%">
</p>
<p align="center"><em>Each participant added their own colors and details to the shared design.</em></p>

### 3. Bring it to life

Then comes a second surprise: a **Waveshare ESP32-S3-Matrix** board, ready to
fit behind the opening. Its 8×8 matrix of 64 RGB LEDs and 6-axis IMU
(three-axis accelerometer and gyroscope) give the tree new possibilities.
The host hands out ENKI batteries, and the first USB connection lights up
each creation. The handmade tree becomes a Pixel Buddy, ready to join the
adventure.

<p align="center">
  <img src="assets/media/illustrations/insert-the-board.png" alt="Illustration showing how the Waveshare board fits into the back of the tree, with the USB connector facing down" width="49%">
  <img src="assets/media/illustrations/wake-up-your-buddy.png" alt="Illustration showing a USB power bank bringing the Pixel Buddy to life" width="49%">
</p>
<p align="center"><em>Fit the board with USB facing down, then connect USB power to light up the matrix.</em></p>

### 4. Join the Quest

The operator creates a session in **Admin** and connects the Gateway.
Powered-on Buddies discover it over ESP-NOW and register; the shared **Control
Center** shows the room's progress. The operator freezes the roster and the
server assigns teams and clues before starting the game.

<p align="center">
  <img src="assets/media/event/event-ready-to-play-readme.jpg" alt="A participant watches the shared Christmas Quest screen during the event" width="42%">
  <a href="assets/media/registration-waiting.png"><img src="assets/media/registration-waiting.png" alt="Sample Control Center registration screen showing the collective tree" width="56%"></a>
</p>
<p align="center"><em>Real event moment beside a sample Control Center state: each registered Buddy adds a light to the shared tree.</em></p>

### 5. The Christmas challenges

**A little skill.** After the host starts the game, participants tilt their
Buddy to guide a blue pixel onto a target and hold it there for five seconds.
The tree is now a game controller as well as a display.

**Find your people.** A shake reveals a team marker, a position and a letter.
Participants compare clues, find their teammates and assemble a secret word.
Once the host reveals the shared QR code, a team can submit its answer on a
phone. The server checks the word and the Control Center celebrates the
result.

<p align="center">
  <img src="assets/media/event/event-team-challenge.jpg" alt="Participants using their physical Pixel Buddies together during a team challenge" width="100%">
</p>
<p align="center"><em>Teams compared clues and used their Buddies together during the real challenge.</em></p>

<p align="center">
  <a href="assets/media/team-ui-flow.gif"><img src="assets/media/team-ui-flow.gif" alt="Team page demonstration on a phone, from team selection to word submission" width="20.2%"></a>
  <a href="assets/media/team-word-success.gif"><img src="assets/media/team-word-success.gif" alt="Control Center demonstration of a word success and team progress" width="77.8%"></a>
</p>
<p align="center"><em>Interface demo: from the team's phone to the shared screen.</em></p>

**Race together.** Next come head-to-head sleigh duels. Each team follows its
own sequence of personal symbols; players shake their Buddies when their turn
comes. The Control Center brings the race to life while the server validates
the gestures and keeps the official standings. The championship closes with a
shared podium.

<p align="center">
  <img src="assets/media/sleigh-race-flow.gif" alt="Control Center demonstration of a sleigh duel and its result" width="100%">
</p>
<p align="center"><em>Interface demo: a sleigh duel from start to result.</em></p>

### 6. The Grand Finale

After the races, the quest becomes collective again. Everyone holds their
Buddy upright, tree tip up and USB connector down. As the Buddies validate
their orientation, the shared tree fills with light. The Control Center leads
the countdown and a celebratory scene, creating a moment for a group photo
while shared commands coordinate the Buddies' finale animations.

<p align="center">
  <img src="assets/media/finale-climax.gif" alt="Control Center demonstration of the nearly lit tree, countdown and finale celebration" width="100%">
</p>
<p align="center"><em>Interface demo: the last lights come together, the countdown begins and the star lights up.</em></p>

### 7. Take the adventure home

As a final surprise, a dedicated demonstration showed how a Pixel Buddy could
also be controlled through the ENKI smart-home ecosystem, like a connected
light. That event demonstration was separate from this open-source
repository: ENKI eSDK integration is not implemented in the public firmware.

Every participant took home their personalized Pixel Buddy. Add its optional
ornament loop to hang it on the tree, or use the printed desktop stand to
display it year-round.

<p align="center">
  <img src="assets/media/event/event-buddy-home-public.jpg" alt="A participant's illuminated Pixel Buddy hanging on a Christmas tree, with its printed stand visible below" width="29.1%">
  <a href="assets/media/illustrations/take-your-buddy-home.png"><img src="assets/media/illustrations/take-your-buddy-home.png" alt="Illustration of the personalized Pixel Buddy displayed as a tree ornament or on its desktop stand" width="68.9%"></a>
</p>
<p align="center"><em>A real Buddy beside the take-home idea: your creation, on the tree or on your desk.</em></p>

## Behind the experience

<a id="architecture"></a>
### System architecture

<p align="center">
  <a href="assets/media/illustrations/system-architecture.png"><img src="assets/media/illustrations/system-architecture.png" alt="ENKI Christmas Quest architecture: Pixel Buddies communicate over ESP-NOW with the Gateway; Admin bridges USB serial to authoritative PocketBase; Team and Control Center read game state; Quest Clock monitors timed operations; Virtual Buddy Hub supports simulation" width="100%"></a>
</p>

**PocketBase** validates words and game events and is the source of truth for
assignments, accepted events, game phases and results. **Team** is the mobile
word-submission page; **Control Center** turns public game state into the
room's shared display.
Clients read REST snapshots, including after reconnecting; SSE notifications
only tell them to fetch fresh state. The separate **Quest Clock** service
monitors timed operations.

See [Architecture](docs/Architecture.md) for the full Mermaid view,
component boundaries and delivery guarantees, and
[Technical Contracts](TECHNICAL_CONTRACTS.md) for message shapes.

### Pixel Buddy: a little tree with a lot to do

The custom 3D-printed enclosure holds a Waveshare ESP32-S3-Matrix board, an
8×8 matrix of 64 RGB LEDs and a QMI8658 6-axis IMU (three-axis accelerometer
and gyroscope). The public game firmware uses the accelerometer to detect
tilt, shake and orientation locally and sends compact events instead of
streaming IMU data. USB power keeps the Buddy portable with a battery, while
the matrix displays feedback, clues and celebrations.

A single PlatformIO/Arduino firmware serves every Buddy. Each device has a
stable hardware identity; the server assigns its team, color, position,
letter and personal symbol for the session. Portable C++ game and session
logic is kept separate from hardware adapters.

### Radio, Gateway and real-time orchestration

ESP-NOW connects the Buddies to an **ESP32 Gateway** without requiring a venue
Wi-Fi access point for game radio. The Gateway passes radio messages to
**Admin** over USB serial, and Admin relays them to PocketBase.

### Admin application

Admin is the operator console for preparing sessions, controlling game phases
and monitoring fleet status.

<p align="center">
  <img src="assets/media/admin-live-session.png" alt="Admin dashboard showing an example championship session" width="100%">
</p>
<p align="center"><em>Example championship session in Admin.</em></p>

### Virtual Buddy Hub

The **Virtual Buddy Hub** runs multiple virtual Buddy identities through one
shared ESP-NOW radio, making it possible to exercise session and radio flows
without preparing a full fleet.

### BLE Test: a separate debug utility

The independent [BLE Test](web/ble-test/README.md) utility uses a development
GATT profile to explore colors, animations and lighting controls. It is
separate from both production ESP-NOW firmware and ENKI eSDK provisioning.

### Engineering highlights

- **A resilient event path:** bounded retries, acknowledgements,
  deduplication and resynchronization help Buddies and the bridge recover.
  Race gestures use ordered ingestion so the server can process the original
  sequence consistently.
- **Simulation and tests:** shared protocol fixtures, C++ host tests, backend
  and web tests, and the Virtual Buddy Hub make different parts of the
  experience easier to exercise.
- **Preparing a fleet:** common firmware builds and a guarded Windows flash
  station support repeatable device preparation.
- **CI/CD:** Gitea Actions workflows run selected tests, build images and
  perform smoke checks. When the registry is configured, successful Gitea
  default-branch runs publish tagged images; deployment remains a separate
  manual step.

### Built with AI-assisted engineering

AI assisted the design, firmware, web applications, tests and documentation.
Hands-on electronics, rapid prototyping and real-world testing shaped the
experience alongside it.

## The project in numbers

<table>
  <tr>
    <td align="center" width="33%"><strong>70</strong><br>Buddies<br>made</td>
    <td align="center" width="33%"><strong>3</strong><br>firmware<br>projects</td>
    <td align="center" width="33%"><strong>4</strong><br>web apps</td>
  </tr>
  <tr>
    <td align="center"><strong>3</strong><br>Docker<br>services</td>
    <td align="center"><strong>18</strong><br>PocketBase<br>collections</td>
    <td align="center"><strong>591</strong><br>auto&shy;mated<br>test cases</td>
  </tr>
</table>

The automated test count combines 422 Node.js and 27 Python cases from earlier
validation with 142 registered native C++ host cases. It excludes device runs,
trace replays and standalone smoke runs.

<a id="getting-started"></a>
## Getting started

### Explore — preview the interfaces

With **Node.js 22+**, run the deterministic previews without physical
hardware or PocketBase. Start each command in its own PowerShell window:

```powershell
node tools\Preview-ControlCenter.cjs 8790
```

```powershell
node tools\Preview-TeamAdmin.cjs 8791
```

Open `http://127.0.0.1:8790/control-center/` for the Control Center and
`http://127.0.0.1:8791/` for Team and Admin. The previews use sample scenarios.
See the [Development guide](docs/Development.md#team-and-control-center-previews).

### Build your own Pixel Buddy

**Hardware:** Waveshare ESP32-S3-Matrix, plus a USB data cable (not a
charge-only cable). A printed enclosure, decorations and a USB power bank are
optional.

#### 3D printing

The original 3D-printable parts are available in
[`hardware/3d-print/`](hardware/3d-print/):

- [Christmas tree](hardware/3d-print/Sapin.stl)
- [Trunk](hardware/3d-print/buche%20tree.stl)
- [Star](hardware/3d-print/star.stl)
- [Desktop stand](hardware/3d-print/socle%20de%20sapin.stl)

Print, assemble and customize your own Pixel Buddy!

Install **PlatformIO Core/CLI** and build the separate debug profile from the
repository root:

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug
```

To upload manually, replace `COM5` with the port shown for the board in
Windows Device Manager:

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug --target upload --upload-port COM5
```

The board normally enters its bootloader automatically. If upload cannot
connect, hold **BOOT**, tap **RESET**, release **BOOT**, then retry; the port
may change. This `quest-debug` build enables the BLE Test GATT utility and is
**not** the production ESP-NOW multiplayer firmware.

Serve the BLE Test page locally from the repository root (Python 3 required):

```powershell
py -m http.server 8765 --bind 127.0.0.1 --directory web\ble-test
```

Open [http://127.0.0.1:8765/](http://127.0.0.1:8765/) in Chrome on Windows,
select **Connect**, and grant Bluetooth permission. Web Bluetooth requires a
supported Chrome browser and a secure context; localhost qualifies. The page
can control the debug Buddy's light mode, color, brightness, white tone,
scenes and temporary animations. On Android, serve it over trusted HTTPS.
See the [Pixel Buddy guide](firmware/pixel-buddy/README.md) and
[BLE Test guide](web/ble-test/README.md) for profile details and limitations.

### Run your own Christmas Quest

Full-stack deployment combines the Gateway, PocketBase and Quest Clock, the
web applications and physical Buddies. Start with the
[Development guide](docs/Development.md) and component guides. Use an isolated
PocketBase instance, explicitly set and verify Admin's target before signing
in, and follow the guides' safety and configuration precautions.

## Repository structure

| Path | Contents |
| --- | --- |
| [`firmware/`](firmware/) | Pixel Buddy, Gateway and Virtual Buddy Hub firmware. |
| [`hardware/`](hardware/) | 3D-printable Pixel Buddy enclosure and accessories. |
| [`backend/pocketbase/`](backend/pocketbase/) | Server hooks, migrations and local backend setup. |
| [`web/`](web/) | Admin, Team, Control Center, BLE test utility and deployment files. |
| [`docs/`](docs/) | Architecture, development and thematic technical guides. |
| [`test/`](test/) | Shared contract fixtures and automated tests. |
| [`tools/`](tools/) | Local previews, development servers and build/flash utilities. |
| [`assets/media/`](assets/media/) | Project photographs, logo and interface demonstrations. |
| [`.gitea/workflows/`](.gitea/workflows/) | Gitea Actions workflows. |

<a id="documentation"></a>
## Documentation

- [Architecture](docs/Architecture.md), [Development](docs/Development.md),
  [Game specification](GAME_SPEC.md) and
  [Technical contracts](TECHNICAL_CONTRACTS.md)
- Thematic guides: [Sleigh Race](docs/Race.md),
  [Ordered radio transport](docs/Bridge-Reliability.md),
  [Session lifecycle](docs/Session-Operations.md),
  [Radio diagnostics](docs/Diagnostics.md),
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
- [Gitea Web workflow](.gitea/workflows/web.yaml),
  [Gitea PocketBase workflow](.gitea/workflows/pocketbase.yaml) and
  [Web deployment](web/DEPLOYMENT.md)

## Acknowledgments

Thank you to the ENKI team for making the event possible, and to every
participant who built a Buddy, joined the challenges and brought the shared
adventure to life.

Thanks also to [Dagoma](https://www.dagoma3d.com/), our 3D printing partner,
for designing and printing the 70 Pixel Buddy enclosures and sharing the
original STL files with the community.

## Brand and license

The source code is licensed under the [MIT License](LICENSE). The ENKI name,
logo and visual identity, along with event photographs, remain subject to
separate trademark, image and publication rights; the source-code license
does not grant those rights.
