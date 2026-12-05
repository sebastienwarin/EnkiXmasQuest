# Control Center

The Control Center is the read-only public display for the event. It renders
PocketBase's public REST snapshot; PocketBase SSE is only an invalidation
signal. The display refreshes from REST on connection/reconnection and does
not create game state, validate words, score a race, or issue radio commands.

The interface remains in French. Expected words, private participant
identities and operator diagnostics are not exposed in its public projection.
Race semantics are documented in [Race](../../docs/Race.md), finale behavior
in [Final Illumination](../../docs/Final-Illumine-Noel.md), and optional sound
in [Audio](AUDIO.md).

## Presentation

The page derives waiting, team discovery, word collective, race and finale
scenes from accepted snapshots. The race display uses official progress,
revealed glyphs, results and standings; it does not reconstruct the private
sequence or calculate points. Finale progress and the climax marker are also
server-projected. Browser animations and optional audio are presentation only.

The display scales to common 16:9, 16:10 and ultrawide viewports. Race/finale
scenes remain centered in a 16:9 composition on ultrawide screens.
`prefers-reduced-motion` reduces or removes decorative movement. Celebrations
are not replayed merely because a page reloads, receives a duplicate snapshot,
or reconnects. A lost backend connection retains the last accepted display
with a connection indication.

## Explore and test

Run the deterministic preview from the repository root:

```powershell
node tools\Preview-ControlCenter.cjs 8790
```

Open `http://127.0.0.1:8790/control-center/`. The preview uses local synthetic
scenarios; it does not connect to PocketBase, Gateway or radio hardware and is
not an event-scale or projector-legibility qualification.

Run the focused browser-module tests:

```powershell
node --test test\web\control-center.test.mjs test\web\control-center-final.test.mjs test\web\public-interfaces.test.mjs
```

For static image build, reverse proxy, runtime configuration and HTTPS/CORS
checks, see [Web Deployment](../DEPLOYMENT.md). For optional media rights and
replacement paths, see [Audio Assets](assets/audio/README.md).
