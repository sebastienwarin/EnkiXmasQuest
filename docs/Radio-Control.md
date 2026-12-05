# Pixel Buddy BLE Test — Radio Control

This guide documents the existing BLE GATT **test utility**, not the production
WebSerial control bridge or the future ENKI eSDK provisioning flow. Paths below
are relative to the repository root. For the production Gateway architecture,
see [Architecture](Architecture.md).

## Topology and operating limits

Chrome on Windows or Android connects over BLE GATT to one Buddy. That Buddy
relays commands over ESP-NOW to the group and continues running its own
animations. There is no required Wi-Fi access point or Internet connection.
Buddies do not relay packets to each other: this is a star topology, and each
receiver must be within range of the selected relay.

The browser cannot broadcast BLE commands to 70 GATT connections; it controls
one relay. The radio adapter uses the ESP-NOW broadcast address
`FF:FF:FF:FF:FF:FF`. Use the same `QUEST_RADIO_CHANNEL` (default 1, range
1–11) on every device. Do not connect the Buddies to a Wi-Fi access point that
may change the radio channel. There is no global arbitration between multiple
control stations; only one station should send commands at a time.

## Open the page

On Windows, open [`web/ble-test/index.html`](../web/ble-test/index.html) in
Chrome, select **Connect** and choose the flashed Buddy. On Android, serve the
directory from a trusted HTTPS origin and open it in Chrome; grant Bluetooth
or nearby-device permission. An HTTP LAN URL is not a secure context. Chrome
on iOS, Safari and Firefox are not supported by this page. Do not connect
multiple BLE applications to the same relay.

The page's color/animation display is a local preview, not a readback from
receivers. A relay status reports only the relay's processing; it cannot prove
that every Buddy received a broadcast.

## Commands

| ID | Firmware command | Effect |
| ---: | --- | --- |
| 0 | `Game` | Return to the game without clearing its progress. |
| 1 | `Blackout` | Turn off the matrix for the requested duration. |
| 2 | `Solid` | Show one color on all 64 LEDs. |
| 3 | `Pulse` | Pulse the selected color with a 1.6-second period. |
| 4 | `Rainbow` | Run the rainbow animation. |
| 5 | `Celebrate` | Expand colored rings. |
| 6 | `ResetGame` | Reset a locked game and cancel the animation. |
| 7 | `Pair` | Value 1 enters simulated bulb mode; 0 returns to game mode. |
| 8 | `Power` | Value 1 turns the bulb on; 0 turns it off with a 400 ms fade. |
| 9 | `Brightness` | Set intensity from 0 to 100%. |
| 10 | `Color` | Set RGB `0xRRGGBB` and turn the bulb on. |
| 11 | `White` | Set white temperature from 2200 to 6500 K and turn it on. |
| 12 | `Scene` | Select ENKI scene 1–15 and turn the bulb on. |

### Game and simulated bulb modes

Mode is stored in NVS under key `paired` in namespace `enki`. In game mode,
commands 8–12 are ignored with result 3, though animations 1–5 still run. In
simulated bulb mode, the last power, brightness, color/white/scene state is
restored and saved two seconds after the last change to reduce flash writes.
Bulb commands or `Pair` stop the current animation. The IMU and sensor-error
cross are used only in game mode.

Scenes are: 1 Wake up, 2 Bedtime (30 seconds, then hold the last frame),
3 Candlelight, 4 White spectrum, 5 Hot white, 6 Cold white, 7 Fireplace,
8 Ocean, 9 Glamour, 10 Forest, 11 Aurora, 12 Party, 13 Desert, 14 Club and
15 Christmas. Scene intensity is limited by `QUEST_BRIGHTNESS`. Simulated
pairing is local to this test utility and is not integration with the ENKI app.

Duration is 0–60,000 ms; zero means continue until another command. The page
offers 0.5–60 seconds or continuous mode. `Game` and `ResetGame` are immediate.
A new animation replaces the previous one; commands are not queued. The game
pauses during an animation and resumes afterward. FastLED brightness limits
also apply to animations. An animation can run without the IMU; the sensor
error cross has priority only in the game display.

## GATT and packet format

Stable UUIDs:

- Service: `c40b0001-72a2-4b6e-a4c7-91eaa5e0c001`
- Command WRITE with response: `c40b0002-72a2-4b6e-a4c7-91eaa5e0c001`
- Status READ / NOTIFY: `c40b0003-72a2-4b6e-a4c7-91eaa5e0c001`
- Bulb status READ: `c40b0004-72a2-4b6e-a4c7-91eaa5e0c001`

The command is 20 bytes, compatible with the minimum ATT MTU. It is encoded
field by field; the firmware does not deserialize a C struct or parse JSON:

| Bytes | Value |
| --- | --- |
| 0–1 | ASCII `EQ` |
| 2 | Version 1 |
| 3 | Command ID |
| 4–7 | Nonzero session `uint32`, little-endian |
| 8–11 | Nonzero, increasing sequence `uint32`, little-endian |
| 12–13 | Duration `uint16`, little-endian, 0–60,000 ms |
| 14–16 | 24-bit value, big-endian: RGB or a `Pair`/`Power`/`Brightness`/`White`/`Scene` argument |
| 17–19 | Reserved; must be zero |

BLE and ESP-NOW carry the same command packet. The page creates a random
session on each load and increments the sequence; reload before sequence
wraparound. The firmware remembers the highest sequence for the last 32
sessions to ignore stale or duplicate packets. This is not cryptographic
protection, and the history is lost on reboot. Callbacks validate and copy
packets into an eight-entry queue; the main loop applies commands and renders.

The 20-byte status packet begins with ASCII `ES`, then version. Byte 3 contains
bit 0 for ESP-NOW ready and bit 1 for bulb mode. Bytes 4–7 hold session,
8–11 sequence, 12 command, 13 result, 14–15 the device ID (`uint16` LE), and
16–19 the count of received radio packets (`uint32` LE). Results: 0 initial,
1 applied, 2 duplicate/stale ignored, 3 ignored in game mode, 4 invalid value,
5 radio send failed (local effect may still have occurred).

The 20-byte bulb status packet begins `EB`, then version, power state, intensity
and source (0 color, 1 white, 2 scene). RGB is in bytes 6–8, Kelvin
`uint16` LE in 9–10, scene in 11, paired state in 12; remaining bytes are zero.
The page reads it on connection and waits for a matching status after a write.
A GATT write response alone does not mean the game applied the command.
Invalid packets or a full queue are not applied; if no matching status arrives,
the page reports a missing acknowledgment. Serial diagnostic command `?`
counts these rejections.

The relay sends immediately and repeats twice at 50 ms intervals. A new
command replaces any pending repeats of the previous command. Receivers do not
relay the repeats. There is no per-Buddy acknowledgment, delivery guarantee or
perfect synchronization; validate range and loss at the intended venue. A
radio driver accepting a broadcast does not prove remote reception.

This prototype has no group key, encryption or BLE authentication. Any
compatible sender in range can control the devices. Do not use it to control a
lock or safety-critical mechanism; do not operate it in an untrusted
environment without adding authentication.

## Extending commands or scenes

To add a command:

1. Add an explicit value before `Count` in
   [`Control.h`](../firmware/pixel-buddy/lib/Quest/Control.h); preserve existing
   IDs and their page mapping.
2. Implement the effect in `Controller::render` or in the main loop for
   non-animation behavior. Define its priority and duration.
3. Add `id`, `key`, `label`, `icon` and `group` to
   `web/ble-test/protocol.js`; the page generates the button.
4. Add its local preview and a Unity test.
5. Update this command table. If the binary layout changes, increment the
   version and update both encoders and decoders.

A scene is a pure `(x, y, seconds) -> 0xRRGGBB` function in
[`Scenes.cpp`](../firmware/pixel-buddy/lib/Quest/Scenes.cpp), copied to
`web/ble-test/scenes.js` for its preview. Update both implementations, the
`Scenes`/`Names` arrays, `SceneCount`, `limits.sceneCount`, the protocol entry
and the Unity comparison test. Regenerate expected values with Node when a
covered scene changes.

## Validation and ESP-IDF notes

Protocol tests from the repository root:

```powershell
node --test test/web/protocol.test.cjs
```

The following are optional hardware commands, not part of software-only
validation. Check the actual board and serial port before any upload:

```powershell
pio test --project-dir firmware/pixel-buddy -e esp32-s3-devkitc-1 --upload-port COM5 --test-port COM5
pio run --project-dir firmware/pixel-buddy -e quest-debug --target upload --upload-port COM5
```

Unity tests temporarily replace the firmware. Afterward, the debug profile can
be rebuilt for the BLE bench; production uses `Build-Device.ps1` without a
per-device identity. The serial diagnostic `?` should report `radio=OK` and
`imu=OK`. To test radio relay, use at least two Buddies with distinct factory
MAC addresses, connect Chrome to one and verify both matrices. Browser BLE
connection, range and operation with 70 receivers require physical testing;
a browser mock does not replace them.

`Control.*`, `Bulb.*`, `Light.*` and `Scenes.cpp` are standard C++ and do not
depend on the radio stack. A future ESP-IDF port could keep that core and
replace the Arduino BLE/radio and NVS adapters with ESP-IDF equivalents. The
receive callback must continue to enqueue work rather than render or perform
long processing.
