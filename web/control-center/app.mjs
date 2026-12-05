import { loadPocketBaseUrl, QuestApi } from "../team/quest-client.mjs";
import { teamMark } from "../admin/team-identity.mjs";
import { createRacePresentation, renderRace, updateRaceClock } from "./race-view.mjs";
import { createRaceAnimations } from "./race-animations.mjs";
import { createFinalPresentation } from "./final-state.mjs";
import { createFinalScene } from "./final-scene.mjs";
import { audioReady } from "./audio-ui.mjs";
import { createAudioAmbienceAdapter } from "./audio-ambience.mjs";
import { createAudioEventsAdapter, createAudioFinalEventsAdapter, createBuddyRegistrationAudioAdapter } from "./audio-events.mjs";

const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";
const chapterOrder = ["WORD", "SEQUENCE", "FINAL"];
const playingPhases = ["STARTED", "WORD", "SEQUENCE", "FINAL", "CELEBRATION"];
const maxTeams = 10;
const heroLightCount = 70;
const victoryDurationMs = 5000;
const entryDurations = { "launch-entry": 3200, "reveal-entry": 1800, "collective-entry": 4500 };
const PLAY = "À VOUS DE JOUER\u00a0!";
const BRAVO = "BRAVO À TOUTES LES ÉQUIPES\u00a0!";
const idleText = ["La magie de Noël se prépare…", "La partie commencera bientôt."];
const sceneText = {
  REGISTRATION: ["La forêt s’éveille", "Chaque Buddy connecté allume une lumière du grand sapin."],
  ASSIGNMENT: ["La magie de Noël se prépare…", "Toutes les lumières sont prêtes. La partie commence bientôt."],
  STARTED: ["Le mot secret", "Chaque équipe cherche le mot qui la rassemble."],
  WORD: ["Le mot secret", "Chaque équipe cherche le mot qui la rassemble."],
  SEQUENCE: ["La suite de l’aventure approche…", ""],
  FINAL: ["La forêt s’illumine…", ""],
  CELEBRATION: ["La forêt s’illumine…", ""],
};
const chapterKickers = { STARTED: "Chapitre 1", WORD: "Chapitre 1", SEQUENCE: "Chapitre 2", FINAL: "Chapitre 3", CELEBRATION: "Chapitre 3" };

// Deterministic light positions inside the hero tree outline (viewBox 600×760).
const heroPoints = (() => {
  const halfWidth = (y) => y < 270 ? (y - 120) / 150 * 92 : y < 430 ? 52 + (y - 270) / 160 * 100 : 104 + (y - 430) / 190 * 118;
  const rows = [178, 222, 258, 304, 348, 392, 458, 504, 550, 594].map((y) => ({ y, hw: halfWidth(y) * 0.8 }));
  const total = rows.reduce((sum, row) => sum + row.hw, 0);
  let remaining = heroLightCount;
  const points = [];
  rows.forEach((row, index) => {
    const count = index === rows.length - 1 ? remaining : Math.max(1, Math.round(heroLightCount * row.hw / total));
    remaining -= count;
    for (let i = 0; i < count; i += 1) {
      const x = 300 - row.hw + (2 * row.hw) * (i + 0.5) / count;
      points.push([x, row.y + (i % 2 ? 7 : -5)]);
    }
  });
  return points;
})();

let api;
let snapshot;
let destroyed = false;
let refreshing = false;
let refreshPending = false;
let registry;
let snapshotReceivedAt = 0;
let raceClockInterval;
let closeRealtime = () => {};
let refreshInterval;
let activeSessionId;
const audioAmbience = createAudioAmbienceAdapter(audioReady);
const audioEvents = createAudioEventsAdapter(audioReady);
const buddyRegistrationAudio = createBuddyRegistrationAudioAdapter(audioEvents);
const audioFinalEvents = createAudioFinalEventsAdapter(audioReady);
let hasSessionBaseline = false;
let knownValidatedTeams = new Set();
let freshTeams = new Set();
let pendingVictories = [];
let victoryTimer;
let victoryActive = false;
let renderedCardsSignature;
let realtimeConnected = false;
let lastScene;
let lastTeamsRevealed;
let lastCollective;
let pendingEntries = new Set();
const entryTimers = new Map();
const raceNearFinishKeys = new Set();
const entryEventIds = {
  "launch-entry": "quest.started",
  "reveal-entry": "word.teamsRevealed",
  "collective-entry": "word.collectiveVictory",
};
const lastCountText = new Map();
let heroLights = [];
let heroLitCount = -1;
const racePresentation = createRacePresentation();
const raceMotionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
const finalPresentation = createFinalPresentation();
const finalScene = createFinalScene({
  $,
  preference: raceMotionPreference,
  now: () => performance.now(),
  setTimeout: (callback, delay) => window.setTimeout(callback, delay),
  clearTimeout: (timer) => window.clearTimeout(timer),
});
const raceAnimations = createRaceAnimations({
  $,
  preference: raceMotionPreference,
  setTimeout: (callback, delay) => window.setTimeout(callback, delay),
  clearTimeout: (timer) => window.clearTimeout(timer),
  onCelebrationEnd: (key) => {
    const duel = snapshot?.race?.duel;
    if (racePresentation.scene !== "C" || !duel?.valid ||
        key !== JSON.stringify([snapshot.session.session_id, duel.id, duel.result_revision])) return;
    racePresentation.select("D");
    render();
  },
});
const reduceRaceMotion = (event) => {
  if (event.matches) raceAnimations.stopMotion();
  finalPresentation.breakContinuity();
  audioFinalEvents.breakContinuity();
  finalScene.interrupt();
};
raceMotionPreference.addEventListener("change", reduceRaceMotion);

function medal(rank) {
  return rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : "🏁";
}

function ordinal(rank) {
  if (!Number.isInteger(rank) || rank < 1) return "";
  return rank === 1 ? "1re" : `${rank}e`;
}

function teamRankLabel(rank) {
  return ordinal(rank) ? `${medal(rank)} ${ordinal(rank)} place` : "🏁 Arrivée";
}

function teamDisplayName(team) {
  return (team.team_name || `Équipe ${team.team_id}`).replace(/^Équipe\s+/u, "");
}

function teamColor(team) {
  return /^[0-9A-F]{6}$/i.test(team.color) ? team.color.toUpperCase() : "";
}

function makeBadge(team, className) {
  const mark = teamMark(team);
  if (mark) {
    mark.setAttribute("class", `team-mark ${className}`);
    return mark;
  }
  const fallback = document.createElement("span");
  fallback.className = `${className} badge-fallback`;
  return fallback;
}

function makeText(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function makeTeamCard(team, phase, fresh) {
  const done = team.word_validated === true;
  const card = document.createElement("article");
  card.className = `team-card${done ? " complete" : ""}${fresh ? " fresh" : ""}`;
  card.dataset.color = teamColor(team);
  if (done && Number.isInteger(team.rank) && team.rank <= 3) card.dataset.rank = String(team.rank);
  const body = document.createElement("div");
  body.className = "team-body";
  const status = document.createElement("p");
  status.className = `team-status${done ? " complete" : ""}`;
  if (done) {
    status.append(makeText("span", "status-medal", medal(team.rank)));
    if (ordinal(team.rank)) status.append(makeText("span", "status-rank", ordinal(team.rank)));
    status.append(makeText("span", ordinal(team.rank) ? "status-label" : "status-text", "Terminée"));
  } else {
    status.append(makeText("span", "status-text", team.state === "WORD_NOT_COMPLETED" ?
      "Non terminé" : ["STARTED", "WORD"].includes(phase) ? "En cours" : "En attente"));
  }
  body.append(makeText("p", "team-kicker", "Équipe"), makeText("h3", "team-name", teamDisplayName(team)), status);
  card.append(makeBadge(team, "team-badge"), body);
  return card;
}

function sceneFor(value) {
  const session = value?.session;
  if (session?.phase === "FINAL") return value.final?.stage === "PODIUM" ? "race" : "final";
  if (session?.phase === "SEQUENCE") return "race";
  if (session?.teams_revealed === true) return "revealed";
  if (playingPhases.includes(session?.phase)) return "mystery";
  return "waiting";
}

function deriveView(value) {
  const session = value?.session || null;
  const teamsRevealed = session?.teams_revealed === true;
  const teams = teamsRevealed && Array.isArray(value?.teams)
    ? value.teams.slice().sort((first, second) => {
      if (Number.isInteger(first.rank) && Number.isInteger(second.rank)) return first.rank - second.rank;
      if (Number.isInteger(first.rank)) return -1;
      if (Number.isInteger(second.rank)) return 1;
      return 0;
    })
    : [];
  const validated = teams.filter((team) => team.word_validated === true).length;
  return {
    session,
    teamsRevealed,
    qrVisible: teamsRevealed && session?.qr_visible === true,
    scene: sceneFor(value),
    teams,
    validated,
    collective: teams.length > 0 && validated === teams.length && ["STARTED", "WORD"].includes(session?.phase),
  };
}

function setEntry(name, enabled) {
  const wasActive = entryTimers.has(name);
  if (entryTimers.has(name)) window.clearTimeout(entryTimers.get(name));
  entryTimers.delete(name);
  $("screen").classList.toggle(name, enabled);
  if (enabled) {
    entryTimers.set(name, window.setTimeout(() => {
      entryTimers.delete(name);
      $("screen").classList.toggle(name, false);
    }, entryDurations[name]));
    if (!wasActive) {
      if (name === "collective-entry") audioEvents.cancel("word.teamVictory");
      if (entryEventIds[name]) audioEvents.emit(entryEventIds[name]);
    }
  } else if (wasActive && entryEventIds[name]) {
    audioEvents.cancel(entryEventIds[name]);
  }
}

function clearEntries() {
  pendingEntries = new Set();
  for (const name of Object.keys(entryDurations)) setEntry(name, false);
}

function clearVictoryPresentation() {
  audioEvents.cancel("word.teamVictory");
  if (victoryTimer !== undefined) window.clearTimeout(victoryTimer);
  victoryTimer = undefined;
  victoryActive = false;
  pendingVictories = [];
  $("victory-spotlight").hidden = true;
  $("victory-spotlight").replaceChildren();
  $("screen").classList.toggle("celebrating", false);
}

function particles(className, count) {
  const container = document.createElement("div");
  container.className = className;
  for (let i = 0; i < count; i += 1) container.append(document.createElement("i"));
  return container;
}

function announceVictoryGroup(teams) {
  const card = document.createElement("div");
  card.className = `spotlight-card${teams.length > 1 ? " group" : ""}`;
  const list = document.createElement("div");
  list.className = "spotlight-teams";
  for (const team of teams) {
    const item = document.createElement("div");
    item.className = "spotlight-team";
    item.dataset.color = teamColor(team);
    item.append(makeBadge(team, "spotlight-badge"), makeText("p", "spotlight-kicker", "Équipe"),
      makeText("strong", "spotlight-name", teamDisplayName(team)),
      makeText("span", "spotlight-rank", teamRankLabel(team.rank)));
    list.append(item);
  }
  card.append(particles("spotlight-burst", 24),
    makeText("p", "spotlight-heading", teams.length === 1 ? "Mot secret trouvé !" : "Mots secrets trouvés !"),
    list, particles("spotlight-confetti", 28));
  $("victory-spotlight").replaceChildren(card);
  $("victory-spotlight").hidden = false;
  $("screen").classList.toggle("celebrating", true);
}

function showNextVictory() {
  if (victoryActive || !pendingVictories.length || document.hidden) return;
  const group = pendingVictories.splice(0, pendingVictories.length);
  victoryActive = true;
  announceVictoryGroup(group);
  if (!pendingEntries.has("collective-entry")) audioEvents.emit("word.teamVictory");
  victoryTimer = window.setTimeout(() => {
    $("victory-spotlight").hidden = true;
    $("victory-spotlight").replaceChildren();
    $("screen").classList.toggle("celebrating", false);
    victoryActive = false;
    victoryTimer = undefined;
    showNextVictory();
  }, victoryDurationMs);
}

function observeSnapshot(nextSnapshot) {
  const view = deriveView(nextSnapshot);
  const sessionId = view.session?.session_id;
  if (sessionId !== activeSessionId) {
    activeSessionId = sessionId;
    clearVictoryPresentation();
    clearEntries();
    knownValidatedTeams = new Set();
    freshTeams = new Set();
    hasSessionBaseline = false;
    lastScene = undefined;
    lastTeamsRevealed = undefined;
    lastCollective = undefined;
    raceNearFinishKeys.clear();
  }
  if (["SEQUENCE", "FINAL"].includes(view.session?.phase)) {
    clearVictoryPresentation();
    clearEntries();
    return;
  }
  if (!document.hidden) {
    if (lastScene === "waiting" && view.scene === "mystery") pendingEntries.add("launch-entry");
    if (lastTeamsRevealed === false && view.teamsRevealed) pendingEntries.add("reveal-entry");
    if (lastCollective === false && view.collective) pendingEntries.add("collective-entry");
  }
  lastScene = view.scene;
  lastTeamsRevealed = view.teamsRevealed;
  lastCollective = view.collective;
  if (!view.teamsRevealed || !sessionId) return;
  const validated = view.teams.filter((team) => team.word_validated === true);
  if (!hasSessionBaseline) {
    knownValidatedTeams = new Set(validated.map((team) => team.team_id));
    hasSessionBaseline = true;
    return;
  }
  const newVictories = validated.filter((team) => !knownValidatedTeams.has(team.team_id));
  for (const team of validated) knownValidatedTeams.add(team.team_id);
  if (!document.hidden && newVictories.length) {
    for (const team of newVictories) freshTeams.add(team.team_id);
    const capacity = Math.max(0, maxTeams - pendingVictories.length);
    pendingVictories.push(...newVictories.slice(0, capacity));
    showNextVictory();
  }
}

function setCount(id, value) {
  const text = Number.isFinite(value) ? String(value) : "—";
  if (lastCountText.get(id) === text) return;
  const changed = lastCountText.has(id);
  lastCountText.set(id, text);
  $(id).replaceChildren(makeText("span", changed ? "count-value changed" : "count-value", text));
}

function updateHeroLights(lit) {
  if (!heroLights.length) {
    heroLights = heroPoints.map(([x, y]) => {
      const light = document.createElementNS(SVG_NS, "circle");
      light.setAttribute("cx", x.toFixed(1));
      light.setAttribute("cy", y.toFixed(1));
      light.setAttribute("r", "15");
      return light;
    });
    $("hero-lights").append(...heroLights);
  }
  if (lit === heroLitCount) return;
  heroLitCount = lit;
  heroLights.forEach((light, index) => {
    const order = (index * 37) % heroLightCount;
    light.setAttribute("class", `bulb d${index % 6}${order < lit ? " on" : ""}`);
  });
}

function render(includeRace = true, raceUpdate = null) {
  const { session, teamsRevealed, qrVisible, scene, teams, validated, collective } = deriveView(snapshot);
  const finalMode = session?.phase === "FINAL";
  const finalPodium = finalMode && snapshot.final?.stage === "PODIUM";
  const screen = $("screen");
  screen.dataset.scene = scene;
  screen.classList.toggle("qr-visible", qrVisible && scene !== "race" && !finalMode);
  screen.classList.toggle("collective", collective);
  for (const name of pendingEntries) setEntry(name, true);
  pendingEntries = new Set();
  $("qr-panel").hidden = !qrVisible || scene === "race" || finalMode;
  $("teams-section").hidden = !teamsRevealed || scene === "race" || finalMode;
  $("phase-nav").hidden = !teamsRevealed || finalMode;
  $("validated-metric").hidden = !teamsRevealed || scene === "race" || finalMode;
  $("live-stats").hidden = !session || scene === "race" || finalMode;
  $("final-section").hidden = !finalMode;
  setCount("registered", session ? snapshot.counts?.registered : undefined);
  setCount("online", session ? snapshot.counts?.online : undefined);
  $("validated").textContent = teamsRevealed ? `${validated}/${teams.length}` : "—";

  let kicker = "";
  let heading;
  let caption;
  if (scene === "race") {
    kicker = "Chapitre 2";
    heading = "La Course des Traîneaux";
    caption = "";
  } else if (collective) {
    kicker = "Chapitre 1 terminé";
    heading = BRAVO;
    caption = "La prochaine épreuve approche…";
  } else if (scene === "mystery") {
    heading = PLAY;
    caption = "";
  } else if (scene === "waiting") {
    [heading, caption] = session ? sceneText[session.phase] || sceneText.ASSIGNMENT : idleText;
  } else {
    [heading, caption] = sceneText[session.phase] || sceneText.WORD;
    kicker = chapterKickers[session.phase] || "";
  }
  $("phase-heading").textContent = heading;
  $("stage-caption").textContent = caption;
  $("stage-caption").hidden = !caption;
  $("stage-kicker").textContent = kicker;
  $("stage-kicker").hidden = !kicker;
  updateHeroLights(scene === "waiting" ? Math.min(heroLightCount, session ? Number(snapshot.counts?.registered) || 0 : 0) : heroLightCount);

  const plural = (count, word) => `${word}${count > 1 ? "s" : ""}`;
  $("team-summary").textContent = teams.length
    ? `${validated} ${plural(validated, "mot")} ${plural(validated, "validé")} sur ${teams.length} ${plural(teams.length, "équipe")}`
    : "";
  const chapterPhase = session?.phase === "STARTED" ? "WORD" : session?.phase;
  const activeChapter = chapterOrder.indexOf(chapterPhase);
  // A direct start (public start_chapter) skips earlier chapters: never show them as completed.
  const firstChapter = Math.max(0, chapterOrder.indexOf({ CHALLENGE_2: "SEQUENCE", FINAL: "FINAL" }[session?.start_chapter]));
  document.querySelectorAll(".chapters [data-phase]").forEach((item) => {
    const index = chapterOrder.indexOf(item.dataset.phase);
    const skipped = index < firstChapter;
    item.classList.toggle("active", !collective && item.dataset.phase === chapterPhase);
    item.classList.toggle("complete", !skipped && ((activeChapter >= 0 && index < activeChapter) || (collective && index === 0)));
    item.classList.toggle("skipped", skipped);
  });

  const cardsSignature = JSON.stringify([session?.phase, teams.map((team) => [
    team.team_id, team.team_name, team.color, team.team_shape, team.word_validated === true,
    team.state, team.rank,
  ])]);
  if (!finalMode && cardsSignature !== renderedCardsSignature) {
    renderedCardsSignature = cardsSignature;
    const grid = $("teams");
    grid.dataset.count = String(teams.length);
    grid.replaceChildren(...teams.map((team) => makeTeamCard(team, session?.phase, freshTeams.has(team.team_id))));
    freshTeams = new Set();
  }
  if (scene === "race" || finalMode) $("teams").replaceChildren();
  if (includeRace) {
    renderRace(snapshot, registry, { $, makeText, makeBadge, teamColor }, finalPodium ? "D" : racePresentation.scene,
      raceAnimations, finalPodium ? null : raceUpdate, {
        finalPodium,
        onProgress: (teamId, progress, previousProgress) => {
          audioEvents.emit("race.progress");
          const threshold = progress >= 9 && previousProgress < 9 ? 9
            : progress >= 8 && previousProgress < 8 ? 8 : null;
          if (threshold === null) return;
          const key = JSON.stringify([
            snapshot.session.session_id, snapshot.race.duel.id, teamId, threshold,
          ]);
          if (raceNearFinishKeys.has(key)) return;
          raceNearFinishKeys.add(key);
          audioEvents.emit("race.nearFinish");
        },
      });
    if (updateRaceClock(snapshot, snapshotReceivedAt, performance.now(), { $ }) === 0) raceAnimations.stopMotion();
    audioAmbience.accept(snapshot, { raceScene: $("race-section").dataset.view });
  }
}

function interruptRacePresentation() {
  audioEvents.cancelRace();
  racePresentation.breakContinuity();
  const wasCelebrating = raceAnimations.cancel();
  if (wasCelebrating && snapshot?.race?.duel?.state === "FINISHED" && snapshot.race.duel.valid) {
    racePresentation.select("D");
    render();
  }
}

function updateConnection(status) {
  const connected = status.startsWith("Connecte");
  if (connected !== realtimeConnected) buddyRegistrationAudio.breakContinuity();
  realtimeConnected = connected;
  interruptRacePresentation();
  finalPresentation.breakContinuity();
  audioFinalEvents.breakContinuity();
  finalScene.interrupt();
  $("connection").textContent = realtimeConnected
    ? "En direct"
    : snapshot ? "Connexion dégradée · reprise automatique" : "Synchronisation…";
}

async function refresh() {
  if (!api || destroyed) return;
  if (refreshing) { refreshPending = true; return; }
  refreshing = true;
  let nextSnapshot;
  try {
    nextSnapshot = await api.publicSnapshot();
    if (destroyed) return;
    const receivedAt = performance.now();
    const finalUpdate = finalPresentation.accept(nextSnapshot, receivedAt,
      { visible: !document.hidden, connected: realtimeConnected });
    const raceUpdate = racePresentation.accept(nextSnapshot, receivedAt,
      { visible: !document.hidden, connected: realtimeConnected });
    const duel = raceUpdate.projection?.duel;
    const resultSignature = duel?.state === "FINISHED"
      ? JSON.stringify([duel.valid, duel.reason, duel.winner, duel.lanes.map((lane) => [lane.team_id, lane.progress])])
      : undefined;
    const sceneFrame = raceUpdate.sceneChange ? raceAnimations.captureScene(raceUpdate.sceneChange) : null;
    if (raceUpdate.reconcile || (raceAnimations.celebrationKey !== undefined &&
        (raceAnimations.celebrationKey !== raceUpdate.resultKey ||
          raceAnimations.celebrationSignature !== resultSignature))) {
      audioEvents.cancelRace();
      const wasCelebrating = raceAnimations.cancel();
      if (wasCelebrating && raceUpdate.scene === "C" && raceUpdate.projection?.duel?.valid && !raceUpdate.transition) {
        racePresentation.select("D");
      }
    }
    observeSnapshot(nextSnapshot);
    const sameClockReference = snapshot?.session?.session_id === nextSnapshot?.session?.session_id &&
      snapshot?.race?.duel?.id === nextSnapshot?.race?.duel?.id &&
      snapshot?.race?.server_now === nextSnapshot?.race?.server_now;
    snapshot = nextSnapshot;
    buddyRegistrationAudio.accept(nextSnapshot, { visible: !document.hidden });
    if (!sameClockReference) snapshotReceivedAt = receivedAt;
    finalScene.update(finalUpdate.final, finalUpdate);
    audioFinalEvents.accept(finalUpdate);
    $("connection").textContent = realtimeConnected ? "En direct" : "À jour · reprise automatique";
    $("error").textContent = "";
    $("race-notice").textContent = "";
    if (raceUpdate.wrongAnswer) audioEvents.emit("race.wrongAnswer");
    render(true, raceUpdate);
    raceAnimations.crossfade(sceneFrame);
    if (raceUpdate.start) {
      raceAnimations.start();
      audioEvents.emit("race.started");
    }
    if (raceUpdate.transition && raceUpdate.projection?.duel?.valid && racePresentation.scene === "C") {
      const outcome = $("race-section").dataset.outcome;
      if (raceAnimations.celebrate(raceUpdate.transition.resultKey, outcome, resultSignature)) {
        audioEvents.emit(outcome === "ten" ? "race.victory"
          : outcome === "timeout" ? "race.timeout" : "race.tie");
      }
    }
  } catch (error) {
    interruptRacePresentation();
    buddyRegistrationAudio.breakContinuity();
    finalPresentation.breakContinuity();
    audioFinalEvents.breakContinuity();
    finalScene.interrupt();
    $("connection").textContent = "Connexion dégradée · dernier état conservé";
    $("error").textContent = snapshot
      ? snapshot.session?.phase === "SEQUENCE"
        ? "La liaison est momentanément indisponible. Le dernier état connu est conservé."
        : "PocketBase est temporairement indisponible. Le dernier état connu est conservé."
      : "Connexion indisponible. Une nouvelle tentative est en cours.";
    $("race-notice").textContent = snapshot?.session?.phase === "SEQUENCE"
      ? "Liaison interrompue · dernier état connu · attente de synchronisation" : "";
    if (error.name === "RaceSnapshotStale") {
      console.warn("Control Center : mise à jour de la course refusée.", error);
      $("connection").textContent = "Synchronisation…";
      $("error").textContent = "Synchronisation en cours · dernier état fiable conservé.";
      $("race-notice").textContent = $("error").textContent;
    }
    if (error.name === "FinalSnapshotStale" || error.name === "FinalSnapshotInvalid") {
      $("connection").textContent = "Final indisponible · synchronisation";
      $("error").textContent = error.message;
    }
    if (error.message.startsWith("Championnat indisponible") || error.message.startsWith("Course indisponible")) {
      console.warn("Control Center : données du championnat indisponibles.", error);
      const message = error.message.includes("registre des glyphes")
        ? "Les symboles de la course sont momentanément indisponibles."
        : error.message.startsWith("Course indisponible")
          ? "La course est momentanément indisponible."
          : "Le championnat est momentanément indisponible.";
      if (nextSnapshot?.session?.phase === "SEQUENCE") {
        observeSnapshot(nextSnapshot);
        snapshot = nextSnapshot;
        snapshotReceivedAt = performance.now();
        render(false);
      }
      $("error").textContent = message;
      $("race-section").hidden = false;
      $("race-section").dataset.state = "UNAVAILABLE";
      $("race-section").dataset.view = "UNAVAILABLE";
      $("race-section").dataset.duelId = "";
      $("race-summary").textContent = "";
      $("race-status").textContent = message;
      $("race-clock").hidden = true;
      $("race-result").textContent = "";
      $("race-lanes").hidden = true;
      $("race-overview").hidden = true;
      $("race-lanes").replaceChildren();
      $("race-calendar").replaceChildren();
      $("race-standings").replaceChildren();
      $("race-podium").replaceChildren();
      $("race-recap").textContent = "";
      $("race-last-result").hidden = true;
      $("race-show-standings").hidden = true;
      $("race-notice").textContent = "Une nouvelle tentative est en cours.";
    }
    if (snapshot?.session?.phase === "FINAL" || nextSnapshot?.session?.phase === "FINAL") {
      console.warn("Control Center : mise à jour du final refusée.", error);
      $("error").textContent = snapshot
        ? "Impossible d’actualiser le final. Le dernier affichage reste visible."
        : "Le final est momentanément indisponible. Une nouvelle tentative est en cours.";
      if ($("race-notice").textContent) $("race-notice").textContent = "Le classement est momentanément indisponible.";
      if ($("race-section").dataset.state === "UNAVAILABLE") {
        $("race-status").textContent = "Le classement est momentanément indisponible.";
      }
    }
  } finally {
    refreshing = false;
    if (refreshPending) {
      refreshPending = false;
      void refresh();
    }
  }
}

$("refresh").addEventListener("click", refresh);
$("race-last-result").addEventListener("click", () => {
  racePresentation.select("C");
  render();
});
$("race-show-standings").addEventListener("click", () => {
  audioEvents.cancelRace();
  const sceneFrame = raceAnimations.captureScene("C");
  raceAnimations.cancel();
  racePresentation.select("D");
  render();
  raceAnimations.crossfade(sceneFrame);
});
$("team-qr").addEventListener("error", () => {
  $("qr-error").textContent = "Image QR indisponible. Utilisez l’URL ci-dessus.";
});
$("team-qr").addEventListener("load", () => { $("qr-error").textContent = ""; });

document.addEventListener("visibilitychange", () => {
  buddyRegistrationAudio.breakContinuity();
  interruptRacePresentation();
  finalPresentation.breakContinuity();
  audioFinalEvents.breakContinuity();
  finalScene.interrupt();
  $("screen").classList.toggle("page-hidden", document.hidden);
  document.body?.classList.toggle("page-hidden", document.hidden);
  if (document.hidden) {
    audioEvents.cancel("buddy.registered");
    clearVictoryPresentation();
    clearEntries();
  }
});

async function start() {
  try {
    const response = await fetch(new URL("./symbol-registry-v2.json", import.meta.url), {
      cache: "no-store", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`Registre SVG indisponible : HTTP ${response.status}`);
    registry = await response.json();
    api = new QuestApi(await loadPocketBaseUrl());
    closeRealtime = api.subscribe(refresh, updateConnection);
    await refresh();
    refreshInterval = window.setInterval(refresh, 10000);
    raceClockInterval = window.setInterval(() => {
      if (updateRaceClock(snapshot, snapshotReceivedAt, performance.now(), { $ }) === 0) {
        raceAnimations.stopMotion();
        audioEvents.cancel("race.wrongAnswer");
      }
      finalScene.tick();
    }, 100);
  } catch (error) {
    $("connection").textContent = "Connexion indisponible";
    $("error").textContent = `Connexion impossible. Vérifiez la configuration et réessayez. ${error.message}`;
  }
}

window.addEventListener("pagehide", () => {
  destroyed = true;
  racePresentation.breakContinuity();
  audioEvents.cancelRace();
  raceAnimations.cancel();
  finalPresentation.breakContinuity();
  audioFinalEvents.dispose();
  finalScene.reset();
  raceMotionPreference.removeEventListener("change", reduceRaceMotion);
  closeRealtime();
  window.clearInterval(refreshInterval);
  window.clearInterval(raceClockInterval);
  clearVictoryPresentation();
  clearEntries();
}, { once: true });
start();
