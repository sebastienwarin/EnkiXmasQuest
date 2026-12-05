# Pixel Buddy

Pixel Buddy is the participant device: an ESP32-S3-Matrix, 8×8 RGB matrix,
motion sensor and 3D-printed enclosure. One firmware project serves all
Buddies. PocketBase assigns team, position, letter and symbol per session;
device identity is derived from the stable factory eFuse MAC, not build-time
game indices.

The firmware uses PlatformIO with Arduino today. Portable game/session logic
is under `lib/Quest` and `lib/Session`; hardware, radio, LED, sensor and storage
adapters are kept in `src/`. The project is experimental and has not been
qualified for event-scale operation.

## Hardware and profiles

The documented target is the Waveshare ESP32-S3-Matrix (4 MB flash; PSRAM is
not enabled). The project pins PlatformIO platform 6.12.0, FastLED 3.9.20,
SensorLib 0.3.1 and ArduinoJson 6.21.5. The BLE debug environment additionally
uses NimBLE-Arduino 1.4.3.

| Environment | Purpose |
| --- | --- |
| `quest-production` | Default ESP-NOW game firmware. Sets `QUEST_ENABLE_BLE_TEST=0`; excludes the GATT relay and NimBLE dependency. |
| `quest-debug` | Debug/BLE-test firmware. Sets `QUEST_ENABLE_BLE_TEST=1`; includes BLE test commands. |
| `quest-shake-diagnostics` | Production radio profile with local shake diagnostics enabled. |
| `esp32-s3-devkitc-1` | Compatibility alias extending `quest-debug`. |

The BLE GATT page is a separate one-device development tool, not game
transport or ENKI eSDK provisioning. The eSDK and ESP-IDF port are not
implemented. Keep the existing brightness ceiling (32/255) and non-blocking
animation behavior.

## Build, tests and manual hardware actions

From the repository root, compilation does not upload firmware:

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-production
pio run --project-dir firmware\pixel-buddy -e quest-debug
.\firmware\pixel-buddy\test\Run-HostTests.ps1
.\firmware\pixel-buddy\test\Run-ShakeReplay.ps1
node --test test\contract-v1.test.cjs test\symbols-v2.test.cjs test\web\protocol.test.cjs
```

Host tests exercise the portable C++ state/session logic and replay the
versioned shake traces. They do not measure sensor performance on every board.
PlatformIO Unity tests require a connected compatible board and explicitly
named serial port:

```powershell
pio test --project-dir firmware\pixel-buddy -e quest-production -f test_quest --upload-port COM5 --test-port COM5
```

To flash manually, verify the board and port first. Never assume `COM5`:

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-production --target upload --upload-port COM5
```

`COM5` is an example only. Flashing debug firmware changes the Buddy to the BLE
test profile; rebuild and flash `quest-production` explicitly before game use.
Do not erase NVS as a routine recovery step.

For BLE testing, compile `quest-debug`, then use
[BLE Test](../../web/ble-test/README.md) with a supported browser and one
Buddy. The utility's simulated bulb and local previews do not prove radio
delivery. Radio relay behavior requires multiple physical Buddies and
independent verification.

## Current behavior and limitations

- HELLO and session synchronization are server-led; a reboot does not resume a
  game from NVS alone. The Buddy waits for authoritative synchronization.
- Assignment data is persisted before `ASSIGN_ACK`; durable game events wait
  for PocketBase `EVENT_ACK`. A send or radio-driver status is not business
  acceptance.
- Race SHAKE is an ordered V2 transport event and has no per-gesture
  `EVENT_ACK`. See [Race](../../docs/Race.md) and
  [Bridge Reliability](../../docs/Bridge-Reliability.md).
- The finale orientation thresholds and animation are implemented in software,
  but sensor thresholds, enclosure orientation, visibility, power and thermal
  behavior require hardware qualification. See
  [Final Illumination](../../docs/Final-Illumine-Noel.md).
- ESP-NOW V1 is not authenticated or encrypted. Do not treat it as a secure
  control channel.

The [technical contracts](../../TECHNICAL_CONTRACTS.md) and shared
[fixtures](../../test/fixtures/) define the wire formats.
