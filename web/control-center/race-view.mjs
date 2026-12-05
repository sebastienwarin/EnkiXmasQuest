import { symbolElement } from "./symbols.mjs";

const raceMessages = {
  PREPARING: "Les équipes se préparent !",
  READY: "Prêts pour le départ !",
  RUNNING: "À vous de jouer !",
  FINISHED: "La course est terminée !",
};
const raceReasons = {
  TEN: "Dix symboles validés",
  TIMEOUT: "Temps écoulé · 90 secondes",
  ADMIN_CANCELLED: "Décision de l’animateur",
  PARTICIPANT_REBOOT: "Un Buddy a redémarré",
  CLOCK_INVALID: "Chronomètre indisponible",
  TRANSPORT_INCIDENT: "La liaison a été interrompue",
  SERVER_CLOCK_ANOMALY: "Le chronomètre a rencontré un problème",
  SESSION_END: "Fin de la partie",
};
const shortPoints = (total) => `${total} pt${total === 1 ? "" : "s"}`;
const points = (total) => `${total} point${total === 1 ? "" : "s"}`;

export function raceProjection(value, { finalPodium = false } = {}) {
  const podium = finalPodium && value?.session?.phase === "FINAL" && value.final?.stage === "PODIUM";
  if (value?.session?.phase !== "SEQUENCE" && !podium) return null;
  const race = value.race;
  if (race === null || race === undefined) return { race: null, duel: null };
  if (typeof race !== "object" || !Array.isArray(value.teams)) {
    throw new Error("Championnat indisponible : snapshot public V2 attendu.");
  }
  const teams = new Map((value.teams || []).map((team) => [team.team_id, team]));
  const identity = (id) => {
    const team = teams.get(id);
    return team && typeof team.team_name === "string" && team.team_name.trim() &&
      /^[0-9a-f]{6}$/i.test(team.color) && ["circle", "square", "diamond"].includes(team.team_shape);
  };
  if (typeof value.session.session_id !== "string" || !value.session.session_id ||
      race.contract !== 2 || !Number.isSafeInteger(race.snapshot_revision) || race.snapshot_revision < 0 ||
      Array.from(teams.keys()).some((id) => !identity(id)) ||
      !Number.isFinite(Date.parse(race.server_now)) ||
      !["IN_PROGRESS", "FINISHED"].includes(race.championship_state) ||
      (podium && race.championship_state !== "FINISHED") ||
      !Array.isArray(race.calendar) || !Array.isArray(race.standings) || !race.standings.length ||
      race.duel === undefined || (race.duel !== null && typeof race.duel !== "object") ||
      race.calendar.some((fixture) => !fixture || typeof fixture.fixture_id !== "string" ||
        !Number.isInteger(fixture.ordinal) || fixture.ordinal < 1 ||
        typeof fixture.team_a !== "string" || typeof fixture.team_b !== "string" || fixture.team_a === fixture.team_b ||
        !["SCHEDULED", ...Object.keys(raceMessages)].includes(fixture.status) ||
        (fixture.result_duel_id !== null && typeof fixture.result_duel_id !== "string") ||
        (fixture.status === "FINISHED" && !fixture.result_duel_id)) ||
      race.standings.some((row) => !row || typeof row.team_id !== "string" || !row.team_id ||
        [row.rank, row.total, row.duel_points, row.bonus, row.played].some((n) => !Number.isInteger(n) || n < 0) ||
        row.rank < 1) ||
      new Set(race.standings.map((row) => row.team_id)).size !== race.standings.length ||
      (race.championship_state === "FINISHED" &&
        (!race.calendar.length || race.calendar.some((fixture) => fixture.status !== "FINISHED")))) {
    throw new Error("Championnat indisponible : snapshot public V2 attendu.");
  }
  const duel = race.duel;
  if (duel && (typeof duel.id !== "string" || !duel.id ||
      !Number.isSafeInteger(duel.rev) || duel.rev < 0 ||
      !Number.isSafeInteger(duel.result_revision) || duel.result_revision < 0 ||
      !raceMessages[duel.state] || !Array.isArray(duel.lanes) || duel.lanes.length !== 2 ||
      duel.lanes[0].team_id === duel.lanes[1].team_id ||
      duel.lanes.some((lane) => !identity(lane.team_id) || !Number.isInteger(lane.progress) || lane.progress < 0 || lane.progress > 10 ||
        !Array.isArray(lane.revealed) || lane.revealed.length !== 10 ||
        lane.revealed.some((id) => id !== null && (!Number.isInteger(id) || id < 1 || id > 7)) ||
        (lane.expected_index !== null && (!Number.isInteger(lane.expected_index) || lane.expected_index < 1 || lane.expected_index > 10)) ||
        !Number.isFinite(lane.freeze_remaining_ms) || lane.freeze_remaining_ms < 0 || lane.freeze_remaining_ms > 1000 ||
        (["PREPARING", "READY"].includes(duel.state) &&
          (lane.progress !== 0 || lane.expected_index !== null || lane.revealed.some((id) => id !== null)))) ||
      (duel.state === "FINISHED" && (typeof duel.valid !== "boolean" || typeof duel.reason !== "string" ||
        (duel.winner !== null && !duel.lanes.some((lane) => lane.team_id === duel.winner)))) ||
      (duel.state === "FINISHED" && duel.valid &&
        race.calendar.filter((fixture) => fixture.status === "FINISHED" && fixture.result_duel_id === duel.id).length !== 1) ||
      (race.championship_state === "FINISHED" && duel.state !== "FINISHED") ||
      (duel.state === "RUNNING" && (!Number.isFinite(Date.parse(duel.deadline_at)) ||
        !Number.isFinite(Date.parse(duel.started_at)))))) {
    throw new Error("Course indisponible : projection publique incomplète.");
  }
  return { race, duel };
}

// Presentation history only: no score, reveal, phase or transport is produced here.
export function createRacePresentation() {
  let previous;
  let scene;
  let continuous = false;
  const resultKeys = new Set();
  const wrongAnswerMarkers = new Map();
  return {
    get scene() { return scene; },
    breakContinuity() { continuous = false; },
    select(next) {
      if (previous?.duel?.state !== "FINISHED" || !previous.duel.valid) return;
      scene = next === "C" ? "C" : "D";
    },
    accept(value, now, { visible = true, connected = true } = {}) {
      const previousScene = scene;
      const projection = raceProjection(value);
      const sessionId = value?.session?.session_id;
      const { race, duel } = projection || {};
      const sameSession = previous?.sessionId === sessionId;
      const sameDuel = Boolean(sameSession && duel && previous?.duel?.id === duel.id);
      if (sameSession && previous?.race && projection &&
          (!race || race.snapshot_revision < previous.race.snapshot_revision ||
            (race.snapshot_revision === previous.race.snapshot_revision &&
              Date.parse(race.server_now) < Date.parse(previous.race.server_now)) ||
            (sameDuel && (duel.rev < previous.duel.rev ||
              duel.result_revision < previous.duel.result_revision ||
              Object.keys(raceMessages).indexOf(duel.state) < Object.keys(raceMessages).indexOf(previous.duel.state) ||
              duel.lanes.some((lane) => lane.progress <
                previous.duel.lanes.find((old) => old.team_id === lane.team_id)?.progress))))) {
        continuous = false;
        const error = new Error("Synchronisation en cours · snapshot périmé ou incohérent écarté.");
        error.name = "RaceSnapshotStale";
        throw error;
      }
      const healthy = sameSession && continuous && now >= previous.receivedAt &&
        now - previous.receivedAt <= 12000 && visible && connected;
      const sameOrder = sameDuel && duel.lanes.every((lane, index) =>
        lane.team_id === previous.duel.lanes[index].team_id);
      const start = healthy && sameOrder && previous.duel.state === "READY" && duel.state === "RUNNING";
      const moving = healthy && sameOrder && previous.duel.state === "RUNNING" && duel.state === "RUNNING" &&
        Date.parse(duel.deadline_at) > Date.parse(race.server_now);
      if (!sameDuel) wrongAnswerMarkers.clear();
      let wrongAnswer = false;
      for (const lane of duel?.lanes || []) {
        const marker = lane.last_wrong_answer_ms;
        if (marker !== null && (!Number.isSafeInteger(marker) || marker < 0 || marker > 0xffffffff)) {
          wrongAnswerMarkers.delete(lane.team_id);
          continue;
        }
        const current = marker === null ? -1 : marker;
        const old = wrongAnswerMarkers.get(lane.team_id);
        if (moving && old !== undefined && current > old) wrongAnswer = true;
        wrongAnswerMarkers.set(lane.team_id, sameDuel && old !== undefined
          ? Math.max(old, current) : current);
      }
      const terminalTransition = healthy && sameDuel && previous.duel.state !== "FINISHED" && duel.state === "FINISHED";
      const key = duel?.state === "FINISHED" ? JSON.stringify([sessionId, duel.id, duel.result_revision]) : undefined;
      if (!sameSession) resultKeys.clear();
      const transition = terminalTransition && !resultKeys.has(key) ? { resultKey: key } : null;
      if (key) resultKeys.add(key);
      if (!projection) scene = undefined;
      else if (!race) scene = "WAITING";
      else if (!duel) scene = "D";
      else if (["PREPARING", "READY"].includes(duel.state)) scene = "A";
      else if (duel.state === "RUNNING") scene = "B";
      else if (!duel.valid) scene = "C";
      else if (transition) scene = "C";
      else if (!sameDuel || previous.duel.state !== "FINISHED" || !healthy) scene = "D";
      const sceneChange = healthy && (
        (previousScene === "D" && ["A", "B"].includes(scene) && !sameDuel) ||
        (sameDuel && previousScene === "A" && scene === "A" &&
          previous.duel.state === "PREPARING" && duel.state === "READY") ||
        (sameDuel && previousScene === "A" && scene === "B") ||
        (sameDuel && previousScene === "B" && scene === "C") ||
        (previousScene === "C" && scene === "D" && !duel)
      ) ? previousScene : null;
      const previousDuel = moving ? previous.duel : null;
      const reconcile = !healthy || !sameOrder || previous?.duel?.state !== duel?.state;
      previous = { sessionId, race, duel, receivedAt: now };
      continuous = visible && connected;
      return { projection, scene, sceneChange, transition, start, previousDuel, resultKey: key, reconcile, wrongAnswer };
    },
  };
}

// Same validated 06.4b.0 sleigh for every team; the inline symbol lives in index.html (CSP-safe).
function sleighElement() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 220 130");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "race-sleigh");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", "#race-sleigh");
  svg.append(use);
  return svg;
}

function createRaceLane(lane, team, { makeText, makeBadge, teamColor }) {
  const card = document.createElement("article");
  card.className = "race-lane";
  card.dataset.color = teamColor(team);
  card.dataset.teamId = lane.team_id;
  const title = document.createElement("header");
  title.className = "race-team";
  title.append(makeBadge(team, "race-badge"), makeText("h3", "", team.team_name),
    makeText("strong", "race-progress", ""));
  const track = document.createElement("div");
  track.className = "race-track";
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "10");
  const traveller = document.createElement("span");
  traveller.className = "race-traveller";
  const trail = document.createElement("span");
  trail.className = "race-trail";
  trail.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 3; i += 1) trail.append(makeText("i", "race-flake", ""));
  const confetti = document.createElement("span");
  confetti.className = "race-confetti";
  confetti.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 8; i += 1) confetti.append(makeText("i", "", ""));
  traveller.append(sleighElement(), trail, confetti);
  const start = makeText("span", "race-start", "Départ");
  const finish = document.createElement("span");
  finish.className = "race-finish";
  finish.append(makeText("i", "race-flag", ""), makeText("span", "race-finish-label", "Arrivée"));
  track.append(traveller, start, finish);
  const slots = document.createElement("ol");
  slots.className = "race-slots";
  for (let i = 0; i < 10; i += 1) {
    const slot = document.createElement("li");
    slot.className = "race-slot";
    slot.append(makeText("span", "race-slot-number", String(i + 1)),
      makeText("span", "race-locked", "?"), makeText("span", "race-slot-label", ""));
    slots.append(slot);
  }
  card.append(title, track, slots, makeText("p", "race-freeze", ""));
  return card;
}

function updateRaceLane(card, lane, team, duel, race, scene, registry, helpers, effects, previousLane, onProgress) {
  const { makeText, makeBadge, teamColor } = helpers;
  const title = card.children[0];
  const track = card.children[1];
  const traveller = track.children[0];
  const slots = card.children[2];
  const identity = JSON.stringify([team.team_id, team.team_name, team.color, team.team_shape]);
  if (card.dataset.identity && card.dataset.identity !== identity) {
    title.replaceChildren(makeBadge(team, "race-badge"), ...Array.from(title.children).slice(1));
  }
  card.dataset.identity = identity;
  card.dataset.color = teamColor(team);
  title.children[1].textContent = team.team_name;
  title.children[1].setAttribute("title", team.team_name);
  title.children[2].textContent = `${lane.progress}/10`;
  track.setAttribute("aria-label", `Validations de ${team.team_name}`);
  track.setAttribute("aria-valuenow", lane.progress);
  const advanced = previousLane && lane.progress > previousLane.progress;
  if (effects) effects.position(traveller, lane.progress, Boolean(advanced));
  else traveller.style.left = `${lane.progress * 10}%`;
  if (advanced) onProgress?.(lane.team_id, lane.progress, previousLane.progress);
  card.dataset.progress = String(lane.progress);
  card.classList.toggle("arrived", lane.progress === 10);
  card.classList.toggle("near", duel.state === "RUNNING" && [8, 9].includes(lane.progress));
  card.classList.toggle("winner", scene === "C" && duel.valid === true && duel.winner === lane.team_id &&
    ["TEN", "TIMEOUT"].includes(duel.reason) && (duel.reason !== "TEN" || lane.progress === 10));
  if (advanced && [8, 9].includes(lane.progress)) effects?.nearFinish(track.children[2]);

  const started = ["RUNNING", "FINISHED"].includes(duel.state) && duel.started_at !== null;
  lane.revealed.forEach((id, index) => {
    const slot = slots.children[index];
    const validated = started && index < lane.progress;
    const expected = duel.state === "RUNNING" && lane.expected_index === index + 1;
    const glyphId = started && id !== null ? String(id) : "";
    const wasValidated = slot.classList.contains("validated");
    if ((slot.dataset.glyphId || "") !== glyphId) {
      let glyph;
      if (glyphId) {
        glyph = document.createElement("span");
        glyph.className = "race-glyph";
        const symbol = registry.symbols.find((symbol) => symbol.id === id);
        glyph.append(symbolElement(symbol, "FFF4D6"));
      } else {
        glyph = makeText("span", "race-locked", "?");
      }
      slot.replaceChildren(slot.children[0], glyph, slot.children[2]);
      if (previousLane && previousLane.revealed[index] === null && glyphId) effects?.reveal(glyph);
    }
    slot.dataset.glyphId = glyphId;
    slot.classList.toggle("validated", validated);
    slot.classList.toggle("expected", expected);
    slot.classList.toggle("masked", !glyphId);
    slot.classList.toggle("revealed", Boolean(glyphId) && !validated && !expected);
    slot.children[2].textContent = validated ? "OK" : expected ? "À VOUS" : glyphId ? "ENSUITE" : "MASQUÉ";
    slot.setAttribute("aria-label", `Case ${index + 1}${validated ? " validée" : expected ? " attendue" : ""}`);
    if (advanced && validated && !wasValidated) effects?.confirm(slot);
  });

  if (scene === "C" && duel.valid) {
    const standing = race.standings.find((row) => row.team_id === lane.team_id);
    const text = standing ? `Points au classement : ${shortPoints(standing.total)}` : "Points au classement indisponibles";
    if (title.children.length === 3) title.append(makeText("span", "race-total", text));
    else title.children[3].textContent = text;
  } else if (title.children.length > 3) {
    title.replaceChildren(...Array.from(title.children).slice(0, 3));
  }
}

export function renderRace(value, registry, helpers, scene, effects, update, { finalPodium = false, onProgress } = {}) {
  const { $, makeText, makeBadge, teamColor } = helpers;
  const projection = raceProjection(value, { finalPodium });
  if (projection?.duel) {
    try {
      if (!Array.isArray(registry?.symbols) || registry.symbols.length !== 7 ||
          registry.symbols.some((symbol, index) => symbol?.id !== index + 1)) {
        throw new TypeError("Invalid symbol registry");
      }
      registry.symbols.forEach((symbol) => symbolElement(symbol, "FFF4D6"));
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new Error("Course indisponible : registre des glyphes indisponible.");
    }
  }
  $("race-section").hidden = !projection;
  $("race-tag").textContent = "";
  $("race-caption").textContent = "";
  $("race-section").dataset.outcome = "";
  if (!projection) {
    $("race-section").dataset.sessionId = "";
    $("race-section").dataset.duelId = "";
    $("race-lanes").replaceChildren();
    $("race-calendar").replaceChildren();
    $("race-standings").replaceChildren();
    $("race-podium").replaceChildren();
    $("race-recap").textContent = "";
    $("race-result").textContent = "";
    $("race-last-result").hidden = true;
    $("race-show-standings").hidden = true;
    return;
  }
  const { race, duel } = projection;
  const sameRace = $("race-section").dataset.sessionId === value.session.session_id &&
    $("race-section").dataset.duelId === duel?.id;
  $("race-section").dataset.sessionId = value.session.session_id;
  $("race-section").dataset.view = scene || "WAITING";
  $("race-overview").hidden = scene !== "D" &&
    !(scene === "C" && $("race-section").dataset.fading === "true");
  $("race-lanes").hidden = !["A", "B", "C"].includes(scene);
  $("race-last-result").hidden = scene !== "D" || duel?.state !== "FINISHED" || !duel.valid;
  $("race-show-standings").hidden = scene !== "C" || !duel?.valid;
  $("race-podium").replaceChildren();
  $("race-next-title").textContent = "La suite du championnat";
  if (!race) {
    const validated = (value.teams || []).filter((team) => team.word_validated === true).length;
    const total = (value.teams || []).length;
    $("race-summary").textContent = finalPodium ? "" :
      value.session.start_chapter === "CHALLENGE_2" ? "Première épreuve non jouée · place au championnat" :
      total ? `${validated}/${total} mots trouvés · première épreuve terminée` : "Première épreuve terminée";
    $("race-status").textContent = finalPodium ? "Podium indisponible · classement officiel en attente" :
      "Le championnat se prépare !";
    $("race-result").textContent = "";
    $("race-section").dataset.state = "WAITING";
    $("race-section").dataset.duelId = "";
    $("race-clock").hidden = true;
    $("race-lanes").replaceChildren();
    $("race-calendar").replaceChildren();
    $("race-standings").replaceChildren();
    $("race-recap").textContent = "";
    return;
  }
  const teams = new Map((value.teams || []).map((team) => [team.team_id, team]));
  const name = (id) => teams.get(id)?.team_name || "Identité d’équipe indisponible";
  if (race.standings.some((row) => !teams.has(row.team_id))) {
    $("race-notice").textContent = "Identité d’équipe indisponible · reprise en cours";
  }
  const finished = race.calendar.filter((fixture) => fixture.status === "FINISHED").length;
  const matches = duel ? race.calendar.filter((fixture) => duel.state === "FINISHED"
    ? fixture.result_duel_id === duel.id
    : fixture.status === duel.state && duel.lanes.every((lane) => [fixture.team_a, fixture.team_b].includes(lane.team_id))) : [];
  $("race-summary").textContent = scene === "B" || scene === "C"
    ? matches.length === 1 ? `Course ${matches[0].ordinal}` : "La Course des Traîneaux"
    : `${finished}/${race.calendar.length} courses terminées · ${race.calendar.length - finished} à jouer${scene === "A" ? " · dont celle-ci" : ""}`;
  $("race-status").textContent = duel ? raceMessages[duel.state]
    : race.championship_state === "FINISHED" ? "Le championnat est terminé !"
      : "Le championnat continue !";
  if (scene === "D") $("race-status").textContent = race.championship_state === "FINISHED"
    ? "Le championnat est terminé !" : "Le championnat continue !";
  $("race-result").textContent = "";
  $("race-tag").textContent = scene === "A" ? duel.state === "READY" ? "Équipes prêtes" : "En préparation" : "";
  $("race-caption").textContent = scene === "A" ? duel.state === "READY"
    ? "Le départ est imminent !" : "La magie du duel se prépare."
    : scene === "B" ? "Dix symboles pour faire avancer votre traîneau."
      : scene === "D" ? race.championship_state === "FINISHED"
        ? "Bravo à toutes les équipes !" : "Chaque victoire vous rapproche du sommet !" : "";
  $("race-section").dataset.outcome = "";
  if (duel?.state === "FINISHED") {
    const result = duel.valid === true
      ? duel.winner === null ? "Match nul" : `${name(duel.winner)} l’emporte`
      : "Course annulée · résultat non retenu · aucun point attribué";
    $("race-result").textContent = `${result} · ${raceReasons[duel.reason] || "Motif à vérifier"}`;
    if (duel.valid && (!["TEN", "TIMEOUT"].includes(duel.reason) ||
        (duel.reason === "TEN" && !duel.lanes.some((lane) => lane.team_id === duel.winner && lane.progress === 10)))) {
      $("race-result").textContent += " · Résultat à confirmer par l’animateur";
    }
    if (scene === "C") {
      const confirmed = !$("race-result").textContent.includes("Résultat à confirmer");
      $("race-status").textContent = !duel.valid ? "Course annulée" : !confirmed ? "Résultat à confirmer"
        : duel.winner === null ? "Match nul !" : `${name(duel.winner)} l’emporte !`;
      $("race-tag").textContent = !duel.valid ? "Course annulée" : !confirmed ? "À confirmer"
        : duel.winner === null ? "Égalité" : "Bravo !";
      $("race-caption").textContent = duel.lanes.map((lane) => `${lane.progress}/10`).join(" — ");
      $("race-section").dataset.outcome = !duel.valid ? "cancel" : !confirmed ? "pending"
        : duel.winner === null ? "tie" : duel.reason === "TEN" ? "ten" : "timeout";
    }
  }
  $("race-result").hidden = scene !== "C";
  $("race-recap").textContent = scene === "D" && duel?.state === "FINISHED"
    ? `Dernier résultat : ${$("race-result").textContent} · ${duel.lanes.map((lane) => `${name(lane.team_id)} ${lane.progress}/10`).join(" / ")}`
    : "";
  $("race-section").dataset.state = duel?.state || "WAITING";
  $("race-section").dataset.duelId = duel?.id || "";
  $("race-clock").hidden = duel?.state !== "RUNNING";
  const oldLanes = Array.from($("race-lanes").children);
  const lanes = (duel?.lanes || []).map((lane) => {
    const team = teams.get(lane.team_id) || lane;
    const card = sameRace && oldLanes.find((old) => old.dataset.teamId === lane.team_id) ||
      createRaceLane(lane, team, helpers);
    const previousLane = update?.previousDuel?.lanes.find((old) => old.team_id === lane.team_id);
    updateRaceLane(card, lane, team, duel, race, scene, registry, helpers, effects, previousLane, onProgress);
    return card;
  });
  if (oldLanes.length !== lanes.length || oldLanes.some((card, index) => card !== lanes[index])) {
    $("race-lanes").replaceChildren(...lanes);
  }
  const scheduled = race.calendar.filter((fixture) => fixture.status === "SCHEDULED").sort((a, b) => a.ordinal - b.ordinal);
  const next = scheduled[0];
  const overviewAvailable = scene === "D" || (scene === "C" && duel?.valid);
  const identity = (id) => {
    const element = makeText("span", "race-identity", "");
    const team = teams.get(id);
    element.dataset.color = team ? teamColor(team) : "";
    element.append(team ? makeBadge(team, "standing-badge") : makeText("span", "standing-badge", "?"),
      makeText("strong", "", name(id)));
    return element;
  };
  const upcoming = () => {
    const card = makeText("div", "race-next", "");
    card.append(makeText("p", "race-next-ordinal", `Course ${next.ordinal}`), identity(next.team_a),
      makeText("span", "race-vs", "VS"), identity(next.team_b), sleighElement(),
      makeText("p", "race-next-note", "Le départ sera donné par l’animateur."));
    return card;
  };
  $("race-calendar").replaceChildren(...(overviewAvailable ? [race.championship_state === "FINISHED"
    ? makeText("p", "race-next", "La suite de l’aventure sera annoncée par l’animateur.")
    : next ? upcoming() : makeText("p", "race-next", "En attente de la suite")] : []));
  if (race.championship_state !== "FINISHED" && next) $("race-next-title").textContent = "À suivre : le prochain duel !";
  $("race-standing-title").textContent = race.championship_state === "FINISHED"
    ? "Classement final" : "Classement provisoire";
  $("race-standings").replaceChildren(...(overviewAvailable ? race.standings : []).map((standing) => {
    const row = makeText("p", "race-standing", "");
    const team = teams.get(standing.team_id);
    const previousWinner = duel?.valid === true && duel.winner === standing.team_id;
    row.dataset.teamId = standing.team_id;
    row.dataset.rank = String(standing.rank);
    row.classList.toggle("previous-winner", previousWinner);
    const label = makeText("span", "race-standing-team", "");
    label.append(team ? makeBadge(team, "standing-badge") : makeText("span", "standing-badge", "?"),
      makeText("strong", "", name(standing.team_id)));
    if (previousWinner) label.append(makeText("em", "", "victoire précédente"));
    row.append(makeText("span", "race-standing-rank", String(standing.rank)), label,
      makeText("span", "race-standing-total", shortPoints(standing.total)),
      makeText("span", "race-standing-played", String(standing.played)),
      makeText("small", "", `${standing.played} course${standing.played === 1 ? "" : "s"} terminée${standing.played === 1 ? "" : "s"} · ${points(standing.duel_points)} en course · ${points(standing.bonus)} bonus de la première épreuve`));
    return row;
  }));
  if (overviewAvailable && race.championship_state === "FINISHED") {
    $("race-next-title").textContent = "Podium · bravo à toutes les équipes !";
    const podium = [1, 2, 3].map((rank) => race.standings.filter((row) => row.rank === rank));
    if (podium.some((rows) => rows.length !== 1 || !teams.has(rows[0].team_id))) {
      $("race-podium").append(makeText("p", "", "Podium indisponible"));
    } else {
      $("race-podium").append(...podium.map(([standing]) => {
        const row = makeText("article", "race-podium-place", "");
        row.dataset.rank = String(standing.rank);
        row.dataset.teamId = standing.team_id;
        const medal = makeText("span", "race-medal", "");
        medal.append(makeText("strong", "", String(standing.rank)),
          makeText("small", "", ["Or", "Argent", "Bronze"][standing.rank - 1]));
        row.append(medal, identity(standing.team_id), makeText("b", "", shortPoints(standing.total)));
        return row;
      }));
    }
  }
}

export function updateRaceClock(value, receivedAt, now, { $ }) {
  const duel = value?.session?.phase === "SEQUENCE" ? value.race?.duel : null;
  if (duel?.state !== "RUNNING" || $("race-section").dataset.state !== "RUNNING") return;
  if ($("race-notice").textContent) {
    $("race-clock").textContent = "Synchronisation en cours";
    $("race-clock").classList.toggle("awaiting-result", true);
    Array.from($("race-lanes").children).forEach((card) => {
      card.classList.toggle("frozen", false);
      card.children[3].textContent = "";
    });
    return;
  }
  const elapsed = Math.max(0, now - receivedAt);
  const remaining = Math.max(0, Date.parse(duel.deadline_at) - Date.parse(value.race.server_now) - elapsed);
  const seconds = Math.ceil(remaining / 1000);
  $("race-clock").classList.toggle("awaiting-result", remaining === 0);
  $("race-clock").textContent = remaining > 0
    ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
    : "0:00 · résultat en attente";
  Array.from($("race-lanes").children).forEach((card, index) => {
    const frozen = duel.lanes[index].freeze_remaining_ms > elapsed;
    card.classList.toggle("frozen", frozen);
    card.children[3].textContent = frozen ? "Petite pause givrée !" : " ";
  });
  return remaining;
}
