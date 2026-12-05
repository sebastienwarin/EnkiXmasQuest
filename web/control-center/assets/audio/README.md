# Control Center audio assets

The MP3 files are not included in this repository. Supply your own recordings
and confirm that you have the rights required to use and distribute them.
Keep each replacement at the exact path below; `audio.json` is intentionally
retained and its paths must not be changed merely because files are absent.

| Expected file | Path under `web/control-center/` | Configured role |
| --- | --- | --- |
| `1-welcome-whvle.mp3` | `assets/audio/1-welcome-whvle.mp3` | Waiting/registration ambience (`quest.waiting`). |
| `2-word-lnplusmusic.mp3` | `assets/audio/2-word-lnplusmusic.mp3` | Word-challenge ambience (`word.playing`). |
| `2b-ivantraveso-competition-music.mp3` | `assets/audio/2b-ivantraveso-competition-music.mp3` | Collective word success and championship podium (`word.collective`, `race.podium`). |
| `3a-grand_project-magic-christmas.mp3` | `assets/audio/3a-grand_project-magic-christmas.mp3` | Initial race preparation (`race.preparing`). |
| `3b-race-waiting-hot_dope-christmas.mp3` | `assets/audio/3b-race-waiting-hot_dope-christmas.mp3` | Race interludes and standings (`race.interlude`, `race.standings`). |
| `3-race-slimeyfox.mp3` | `assets/audio/3-race-slimeyfox.mp3` | Active sleigh-race ambience (`race.running`). |
| `4-finale-atlasaudio.mp3` | `assets/audio/4-finale-atlasaudio.mp3` | Finale podium ambience, retained through reveal and orientation (`final.podium`). |
| `5-climax-openmindaudio-christmas-happy-ending.mp3` | `assets/audio/5-climax-openmindaudio-christmas-happy-ending.mp3` | Finale countdown and completion music (`final.countdown`, `final.completed`). |
| `result-fx-pw23check.mp3` | `assets/audio/sfx/result-fx-pw23check.mp3` | Team, collective, and race-victory effects. |
| `qrcodefx-christmas-outro.mp3` | `assets/audio/sfx/qrcodefx-christmas-outro.mp3` | Team/QR reveal effect (`word.teamsRevealed`). |
| `gamestart.mp3` | `assets/audio/sfx/gamestart.mp3` | Configured race-start effect asset; no active event currently references it. |
| `welcome-notification.mp3` | `assets/audio/sfx/welcome-notification.mp3` | Buddy registration notification (`buddy.registered`). |
| `sfx-magic.mp3` | `assets/audio/sfx/sfx-magic.mp3` | Accepted finale-progress effect (`final.progress`). |
| `wrong-answer-beep.mp3` | `assets/audio/sfx/wrong-answer-beep.mp3` | Wrong-answer effect (`race.wrongAnswer`). |

Without these files, the Control Center still starts and renders authoritative
game state. Audio downloads fail as optional media and are reported in browser
diagnostics; they do not gate state transitions, reconnection, or the finale.
The repository ignores MP3 files in this directory to prevent accidental
redistribution. Locally supplied files can still be included in a Docker build
when its build context is prepared intentionally.
