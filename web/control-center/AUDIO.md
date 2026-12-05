# Control Center Audio

Audio is an optional presentation layer. It consumes snapshots already accepted
by the Control Center, plays configured ambience and effects, and never
changes game state or delays a visual transition. PocketBase REST/SSE access,
business persistence and radio delivery are outside the audio core.

MP3 files are not included in this repository. Supply audio you have rights to
use under `assets/audio/`, or leave the files absent; the Control Center still
starts and renders authoritative game state. Preserve the paths in
[audio.json](audio.json), or change the manifest and increment its `version`.
Review [Audio Assets](assets/audio/README.md) for attribution and redistribution
notes before supplying files.

## Configuration

The production manifest is schema version 1 (`christmas-2026-07`), with default
900 ms fades and at most two simultaneous effects. It contains named assets,
logical ambience mappings and event-to-effect mappings. The manifest itself
does not bundle the MP3 files.

The validator rejects the entire manifest if it is invalid; unknown fields are
not ignored. Important bounds:

- Up to 32 assets; each path must remain under same-origin `assets/audio/`,
  end in `.mp3`, and contain no query, fragment or path traversal.
- Asset volume is from 0 to 1; each MP3 is limited to 20 MiB and the total
  downloaded media to 100 MiB. The decoded PCM budget is separately bounded
  at 128 MiB.
- Fade values are 0–10,000 ms; `maxEffects` is 1–8.
- Effects are non-looping, priority 0–100; optional cooldown is 0–60,000 ms.
  An event may define a bounded list of 1–8 effects with offsets up to 6,000 ms.

The live manifest is authoritative for the current asset names and mappings.
For example, `raceStartFx` remains configured but no active event references
it. `race.wrongAnswer` has no reliable active trigger because the public
projection's freeze field does not prove a newly accepted wrong answer. Do not
infer such an event from animation or a transient timer.

The following illustrative configuration shows the supported event mappings;
it is not the production manifest. The same optional local effect is used for
each event here, and events not configured in the live manifest remain silent.

```json
{
  "schemaVersion": 1,
  "version": "example-1",
  "defaults": { "fadeInMs": 900, "fadeOutMs": 900, "maxEffects": 2 },
  "assets": {
    "effect": { "path": "assets/audio/example.mp3", "volume": 0.5, "loop": false }
  },
  "ambiences": {},
  "events": {
    "quest.started": { "effect": { "asset": "effect", "priority": 20 } },
    "word.teamsRevealed": { "effect": { "asset": "effect", "priority": 20 } },
    "word.teamVictory": { "effect": { "asset": "effect", "priority": 20 } },
    "word.collectiveVictory": { "effect": { "asset": "effect", "priority": 20 } },
    "race.started": { "effect": { "asset": "effect", "priority": 20 } },
    "race.progress": { "effect": { "asset": "effect", "priority": 20 } },
    "race.wrongAnswer": { "effect": { "asset": "effect", "priority": 20 } },
    "race.nearFinish": { "effect": { "asset": "effect", "priority": 20 } },
    "race.victory": { "effect": { "asset": "effect", "priority": 20 } },
    "race.timeout": { "effect": { "asset": "effect", "priority": 20 } },
    "race.tie": { "effect": { "asset": "effect", "priority": 20 } },
    "buddy.registered": { "effect": { "asset": "effect", "priority": 20 } },
    "final.progress": { "effect": { "asset": "effect", "priority": 20 } },
    "final.countdown": { "effect": { "asset": "effect", "priority": 20 } },
    "final.climax": { "effect": { "asset": "effect", "priority": 20 } },
    "final.completed": { "effect": { "asset": "effect", "priority": 20 } }
  }
}
```

## Playback behavior

The audio core requires explicit user activation to create/resume browser audio.
Mute stops active voices while retaining the desired ambience. Snapshots select
logical ambience IDs; reload/reconnect restores the configured ambience but
does not replay historical one-shot effects. A missing file, rejected autoplay
or decoding failure is diagnosed in the browser and does not block the game.

Finale audio follows the official stage and climax timestamps. The visual
Control Center remains independent: audio is neither a prerequisite for PHOTO
nor evidence that the finale reached that stage. Event effects are optional,
bounded by the configured voice limit, and not queued indefinitely when audio
is unavailable.

The core API is implemented in [audio-core.mjs](audio-core.mjs);
configuration validation is in [audio-config.mjs](audio-config.mjs), media
loading/cache behavior in [audio-media.mjs](audio-media.mjs), and snapshot
adapters in [audio-ambience.mjs](audio-ambience.mjs) and
[audio-events.mjs](audio-events.mjs).

## Tests

```powershell
node --test test\web\control-center-audio.test.mjs test\web\control-center-final-audio.test.mjs test\web\control-center-ambience.test.mjs test\web\control-center-final.test.mjs test\web\control-center.test.mjs
```

Tests use injected browser/audio facilities and do not verify speakers, room
acoustics, projector synchronization, or the rights to locally supplied audio.
