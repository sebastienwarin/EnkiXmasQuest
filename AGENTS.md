# Contributor guide

## Project references

- Read [GAME_SPEC.md](GAME_SPEC.md) for intended game behavior and
  [TECHNICAL_CONTRACTS.md](TECHNICAL_CONTRACTS.md) for shared wire/API contracts.
- The code and shared fixtures in `test/fixtures/` define implemented behavior.
  Keep design intent, implementation status, and hardware qualification distinct.
- Use the relevant component README and thematic guide under `docs/`; avoid
  duplicating protocol definitions or operational procedures.

## Engineering practices

- Keep changes scoped, reuse existing PlatformIO projects and test runners,
  and preserve portable C++ game/session logic outside hardware adapters.
- Match existing message schemas and fixtures. Do not treat a send, radio-driver
  status, simulation, or Hub identity as proof of server acceptance or physical
  qualification.
- Keep server-side validation authoritative; do not expose expected answers,
  private identities, credentials, or secrets in public browser code or Git.
- Firmware callbacks should remain short; defer work to the main loop, avoid
  continuous IMU streaming, and preserve non-blocking animation and brightness
  limits.
- Pixel Buddies share one firmware build. Keep stable hardware identity and
  assign team/game attributes dynamically.
- Production uses PlatformIO/Arduino. The separate BLE GATT test utility is
  disabled in the production profile and is not ENKI eSDK provisioning.
- UI strings remain French. Maintained technical documentation is written in
  English.
- Never flash hardware, deploy services, or change credentials as part of
  routine software validation. Run focused tests and report limitations.
