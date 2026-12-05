# Pixel Buddy BLE Test

This standalone page exercises the Buddy's BLE GATT test commands, colors,
animations and lighting scenes. It is not part of the production game transport
or the future ENKI eSDK provisioning flow.

On Windows, open [index.html](index.html) in Chrome. On Android, serve this
directory from a trusted HTTPS origin and open it in Chrome. Grant Bluetooth
permissions and connect to one Buddy; that device relays commands over ESP-NOW.
Use one controller at a time and do not operate the tool during a game.

The page's local preview is not a readback from a Buddy. A BLE write or relay
status does not prove that every radio receiver applied the command. Production
firmware disables the GATT test profile; see the
[Pixel Buddy guide](../../firmware/pixel-buddy/README.md) for the debug build
and [Radio Control](../../docs/Radio-Control.md) for the packet format,
supported commands, browser requirements and limitations.

Run its protocol tests from the repository root:

```powershell
node --test test/web/protocol.test.cjs
```
