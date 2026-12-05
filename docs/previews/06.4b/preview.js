"use strict";

const $ = (id) => document.getElementById(id);
const sceneSelect = $("scene");
const stage = $("stage");
const escapeText = (value) => String(value).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const mark = (team) => {
  const shape = team.team_shape === "circle" ? '<circle cx="8" cy="8" r="6"/>'
    : team.team_shape === "square" ? '<rect x="2" y="2" width="12" height="12"/>'
      : '<path d="M8 1 15 8 8 15 1 8Z"/>';
  return `<svg class="team-mark" viewBox="0 0 16 16" aria-hidden="true">${shape}</svg>`;
};
const teamTitle = (team) => `<span class="identity" style="--team:#${team.color}">${mark(team)}<span>${escapeText(team.team_name)}</span></span>`;
const sleigh = () => '<svg class="sleigh" viewBox="0 0 220 130" aria-hidden="true"><use href="#sleigh"/></svg>';

function podiumView(standings, teams) {
  const places = standings.filter((row) => row.rank >= 1 && row.rank <= 3);
  if (places.length !== 3 || new Set(places.map((row) => row.rank)).size !== 3 ||
      places.some((row) => !teams.has(row.team_id))) {
    return '<p class="subline">Podium indisponible · classement officiel conservé</p>';
  }
  const medals = ["Or", "Argent", "Bronze"];
  return `<ol class="podium" aria-label="Podium officiel">${places.map((row) =>
    `<li class="podium-place place-${row.rank}" value="${row.rank}" data-team-id="${escapeText(row.team_id)}">
      <span class="medal">${row.rank}<small>${medals[row.rank - 1]}</small></span>
      ${teamTitle(teams.get(row.team_id))}<span class="podium-points">${row.total} pts</span>
    </li>`).join("")}</ol>`;
}

for (const scene of RACE_DESIGN.scenes) {
  const option = document.createElement("option");
  option.value = scene.id;
  option.textContent = scene.label;
  sceneSelect.append(option);
}

function laneView(lane, duel) {
  const started = duel.started_at !== null;
  const slots = lane.revealed.map((id, index) => {
    const validated = started && index < lane.progress;
    const expected = duel.state === "RUNNING" && lane.expected_index === index + 1;
    const state = validated ? "validated" : expected ? "expected" : id === null ? "locked" : "revealed";
    const glyph = id === null ? '<span class="lock" aria-hidden="true">?</span>' : RACE_DESIGN.glyphs[id];
    return `<li class="slot ${state}" aria-label="Case ${index + 1}, ${validated ? "validée" : expected ? "à vous" : id === null ? "masquée" : "révélée"}">
      <span class="slot-index">${index + 1}</span><span class="glyph">${glyph}</span>
      <span class="slot-state">${validated ? "OK" : expected ? "À VOUS" : id === null ? "MASQUÉ" : "ENSUITE"}</span></li>`;
  }).join("");
  return `<article class="lane ${lane.progress >= 8 ? "near" : ""} ${lane.freeze_remaining_ms > 0 ? "frozen" : ""}" style="--team:#${lane.color};--progress:${lane.progress / 10}">
    <header>${teamTitle(lane)}<strong class="progress">${lane.progress}<small>/10</small></strong></header>
    <div class="track" role="progressbar" aria-label="${escapeText(lane.team_name)}" aria-valuemin="0" aria-valuemax="10" aria-valuenow="${lane.progress}">
      <div class="horizon" aria-hidden="true"></div>
      <span class="start-line">DÉPART</span><div class="distance"><div class="traveller">${sleigh()}</div></div>
      <span class="finish-line"><i></i><span>ARRIVÉE</span></span>
    </div>
    <ol class="slots">${slots}</ol>
    <p class="lane-note">${lane.freeze_remaining_ms > 0 ? "Gel temporaire" : duel.state === "RUNNING" ? "Secouez le Buddy du symbole encadré" : "Positions et symboles officiels"}</p>
  </article>`;
}

function show() {
  const selected = RACE_DESIGN.scenes.find((scene) => scene.id === location.hash.slice(1)) || RACE_DESIGN.scenes[0];
  sceneSelect.value = selected.id;
  const { snapshot } = selected;
  const race = snapshot.race;
  document.querySelector(".frame").classList.toggle("running", race?.duel?.state === "RUNNING");
  const arrivalVictory = selected.id !== "standings" && race?.duel?.state === "FINISHED" && race.duel.valid &&
    race.duel.reason === "TEN" && race.duel.lanes.some((lane) => lane.team_id === race.duel.winner && lane.progress === 10);
  document.querySelector(".backdrop").classList.toggle("celebrating", arrivalVictory);
  stage.className = "";
  stage.dataset.scene = selected.id;
  if (!race) {
    stage.innerHTML = '<section class="waiting"><p class="eyebrow">CHALLENGE 1 CLÔTURÉ</p><h1>La course se prépare</h1><p>Le championnat sera ouvert par l’animateur.</p><p>Aucun duel en cours</p></section>';
    return;
  }
  const duel = race.duel;
  const teams = new Map(snapshot.teams.map((team) => [team.team_id, team]));
  const completed = race.calendar.filter((fixture) => fixture.status === "FINISHED").length;
  const current = duel && race.calendar.find((fixture) => fixture.result_duel_id === duel.id ||
    (fixture.status === duel.state && duel.lanes.every((lane) => [fixture.team_a, fixture.team_b].includes(lane.team_id))));
  const encounter = current ? `RENCONTRE ${String(current.ordinal).padStart(2, "0")} / ${race.calendar.length}` : "CHAMPIONNAT";
  const remaining = race.calendar.length - completed;
  const overview = `${encounter} <span>· ${remaining} duel${remaining > 1 ? "s" : ""} à jouer${duel && duel.state !== "FINISHED" ? ", dont celui-ci" : ""}</span>`;
  if (selected.id === "standings" || !duel) {
    const final = race.championship_state === "FINISHED";
    const next = race.calendar.find((fixture) => fixture.status === "SCHEDULED");
    const previousWinner = duel?.valid ? duel.winner : null;
    stage.className = "standings-scene";
    stage.innerHTML = `<section class="ranking">
      <p class="eyebrow">${final ? "CHAMPIONNAT TERMINÉ" : "LE CHAMPIONNAT CONTINUE"}</p><h1>Classement ${final ? "final" : "provisoire"}</h1>
      <p class="subline">Totaux et ordre fournis par le serveur · bonus inclus</p>
      <table><thead><tr><th>Rang</th><th>Équipe</th><th>Points</th><th>Joués</th></tr></thead>
      <tbody>${race.standings.map((row) => `<tr class="${row.team_id === previousWinner ? "previous-winner" : ""}">
        <td>${row.rank}</td><th scope="row">${teamTitle(teams.get(row.team_id))}${row.team_id === previousWinner ? '<small class="winner-label">VICTOIRE PRÉCÉDENTE</small>' : ""}</th>
        <td>${row.total}</td><td>${row.played}</td></tr>`).join("")}</tbody></table>
      </section><aside class="next-duel"><p class="eyebrow">${final ? "BRAVO À TOUTES LES ÉQUIPES" : "PROCHAINE AFFICHE AU CALENDRIER"}</p>
      ${final ? podiumView(race.standings, teams) : next ? `<p class="next-number">Rencontre ${next.ordinal}</p>${teamTitle(teams.get(next.team_a))}<strong class="versus">VS</strong>${teamTitle(teams.get(next.team_b))}` : "<h2>En attente de la suite</h2>"}
      ${final ? "" : `<div class="next-sleigh">${sleigh()}</div>`}<p>${final ? "La suite de l’aventure sera<br>annoncée par l’animateur." : "Le départ sera donné<br>par l’animateur."}</p>
      ${duel?.valid ? `<p class="last-result">Dernier résultat : ${duel.winner ? escapeText(teams.get(duel.winner).team_name) : "match nul"}<br>${duel.lanes.map((lane) => `${lane.progress}/10`).join(" — ")}</p>` : ""}
      </aside>`;
    return;
  }
  const isBefore = ["PREPARING", "READY"].includes(duel.state);
  if (isBefore) {
    stage.className = `faceoff ${duel.state.toLowerCase()}`;
    stage.innerHTML = `<p class="eyebrow encounter">${overview}</p>
      <div class="faceoff-title"><p class="status-pill">${duel.state === "READY" ? "ÉQUIPES PRÊTES" : "PRÉPARATION EN COURS"}</p>
      <h1>${duel.state === "READY" ? "Prêts pour le départ" : "Deux équipes. Un même élan."}</h1>
      <p>${duel.state === "READY" ? "Attendez le signal de départ." : "Les deux équipes se préparent. Encore un instant."}</p></div>
      <div class="opponents">${duel.lanes.map((lane) => `<article class="opponent" style="--team:#${lane.color}">${teamTitle(lane)}<div class="starting-sleigh">${sleigh()}<span>DÉPART</span></div><p>${duel.state === "READY" ? "Sur la ligne de départ" : "En préparation"}</p></article>`).join('<strong class="versus">VS</strong>')}</div>
      <p class="faceoff-note">Dix symboles. Une secousse à la fois. Jouez ensemble.</p>`;
    return;
  }
  const result = duel.state === "FINISHED";
  const winner = duel.winner ? teams.get(duel.winner) : null;
  let title = "À vous de jouer";
  let subtitle = "Dix symboles pour faire avancer votre traîneau.";
  let kicker = overview;
  if (result) {
    if (!duel.valid) {
      title = "Rencontre annulée";
      subtitle = "Résultat non homologué · aucun point attribué · attendez l’animateur.";
      kicker = "TENTATIVE NON HOMOLOGUÉE";
    } else {
      title = winner ? `${winner.team_name} l’emporte !` : "Match nul";
      kicker = duel.reason === "TEN" ? "DIX VALIDATIONS · ARRIVÉE !" : "TEMPS ÉCOULÉ · 90 SECONDES";
      subtitle = `${duel.lanes.map((lane) => `${lane.progress}/10`).join(" — ")} · Résultat officiel${winner && duel.reason === "TIMEOUT" ? " · l’équipe la plus avancée gagne" : ""}`;
    }
  }
  stage.className = `race-scene ${result ? "result-scene" : ""} ${result && duel.valid && winner ? "victory" : ""} ${arrivalVictory ? "arrival-victory" : ""} ${result && !duel.valid ? "cancelled" : ""}`;
  const seconds = Math.max(0, Math.ceil((Date.parse(duel.deadline_at) - Date.parse(race.server_now)) / 1000));
  stage.innerHTML = `<header class="race-head">${result && duel.valid && winner ? '<svg class="result-sparks" viewBox="0 0 1000 100" aria-hidden="true"><use href="#spark" x="540" y="12" width="18" height="18"/><use href="#spark" x="630" y="60" width="12" height="12"/><use href="#spark" x="740" y="5" width="23" height="23"/><circle cx="580" cy="80" r="2"/><circle cx="700" cy="40" r="3"/><circle cx="810" cy="75" r="2"/></svg>' : ""}<div><p class="eyebrow">${kicker}</p><h1>${title}</h1><p class="subline">${subtitle}</p></div>
    ${result ? '<span class="official-seal">RÉSULTAT<br>OFFICIEL</span>' : `<div class="clock" aria-label="Temps restant illustratif">${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}<span>TEMPS RESTANT</span></div>`}</header>
    ${arrivalVictory ? '<div class="victory-snow" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></div>' : ""}
    <div class="lanes">${duel.lanes.map((lane) => laneView(lane, duel)).join("")}</div>
    <div class="race-bottom">${result ? duel.valid ? `<p>Total championnat · ${duel.lanes.map((lane) => {
      const row = race.standings.find((standing) => standing.team_id === lane.team_id);
      return `${escapeText(lane.team_name)} <strong>${row.total} pts</strong>`;
    }).join(" · ")}</p>` : "<p>Positions de la tentative uniquement · aucun ajout au classement</p>" :
    '<p class="legend"><span>OK · validé</span><span>À VOUS · symbole attendu</span><span>? · encore masqué</span></p>'}</div>`;
  if (result && !duel.valid) stage.querySelector(".official-seal").textContent = "NON HOMOLOGUÉ";
}

sceneSelect.addEventListener("change", () => { location.hash = sceneSelect.value; });
window.addEventListener("hashchange", show);
$("network").addEventListener("change", () => {
  const value = $("network").value;
  $("connection").textContent = {
    static: "Aperçu statique · aucun serveur connecté",
    connected: "ILLUSTRATION · En direct",
    sse: "ILLUSTRATION · Liaison en reprise · actualisation régulière",
    rest: "ILLUSTRATION · Liaison interrompue · dernier état connu · attente de synchronisation",
  }[value];
  $("connection").classList.toggle("degraded", value === "sse" || value === "rest");
});
$("present").addEventListener("click", () => {
  document.querySelector(".demo").hidden = true;
  $("restore").hidden = false;
});
$("restore").addEventListener("click", () => {
  document.querySelector(".demo").hidden = false;
  $("restore").hidden = true;
});
show();
