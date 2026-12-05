const finalAmbiences = {
  PODIUM: "final.podium",
  REVEAL: "final.reveal",
  ORIENTATION: "final.orientation",
  COUNTDOWN: "final.countdown",
  PHOTO: "final.photo",
  TREE: "final.tree",
};

export function ambienceForSnapshot(value, { raceScene } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(value, "session")) return null;

  const session = value.session;
  if (session === null) return "quest.waiting";
  if (!session || typeof session !== "object") return null;

  if (["REGISTRATION", "ASSIGNMENT"].includes(session.phase)) return "quest.waiting";
  if (["STARTED", "WORD"].includes(session.phase)) {
    const teams = session.teams_revealed === true && Array.isArray(value.teams)
      ? value.teams
      : [];
    const collective = teams.length > 0 && teams.every((team) => team?.word_validated === true);
    return collective ? "word.collective" : "word.playing";
  }
  if (session.phase === "SEQUENCE") {
    const race = value.race;
    if (race === null) return "race.preparing";
    if (!race || typeof race !== "object") return null;
    if (race.championship_state === "FINISHED") return "race.podium";
    const previousDuelFinished = Array.isArray(race.calendar) &&
      race.calendar.some((fixture) => fixture?.status === "FINISHED");
    const preparing = previousDuelFinished ? "race.interlude" : "race.preparing";
    if (race.duel === null) return preparing;
    if (!race.duel || typeof race.duel !== "object") return null;
    if (["PREPARING", "READY"].includes(race.duel.state)) return preparing;
    if (race.duel.state === "RUNNING") return "race.running";
    if (race.duel.state === "FINISHED") {
      if (raceScene === "C" || race.duel.valid !== true) return "race.result";
      return raceScene === "D" || raceScene === undefined ? "race.standings" : null;
    }
    return null;
  }
  if (session.phase === "FINAL") return finalAmbiences[value.final?.stage] ?? null;
  return null;
}

export function createAudioAmbienceAdapter(audioReady, {
  report = (error) => console.warn("[audio]", error),
} = {}) {
  let audio;
  let latest;
  let previous;

  function apply(selection) {
    if (!audio || !selection) return;
    try {
      Promise.resolve(audio.setAmbience(selection.ambience, { restore: selection.restore }))
        .catch((error) => report({ status: "ambience-failed", error: error.message }));
    } catch (error) {
      report({ status: "ambience-failed", error: error.message });
    }
  }

  Promise.resolve(audioReady).then((readyAudio) => {
    audio = readyAudio;
    apply(latest);
  }).catch((error) => report({ status: "initialization-failed", error: error.message }));

  return {
    accept(snapshot, options) {
      const ambience = ambienceForSnapshot(snapshot, options);
      if (!ambience) {
        latest = undefined;
        previous = undefined;
        return false;
      }
      const sessionId = snapshot.session?.session_id ?? null;
      if (previous?.ambience === ambience && previous.sessionId === sessionId) return true;
      const restore = !previous || previous.sessionId !== sessionId;
      previous = { ambience, sessionId };
      latest = { ambience, restore };
      apply(latest);
      return true;
    },
  };
}
