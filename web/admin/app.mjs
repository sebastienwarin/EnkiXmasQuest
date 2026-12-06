import { PocketBase, ApiError, Realtime, baseUrl, diagnosticUrl } from "./api.mjs";
import { Bridge } from "./bridge.mjs";
import { DurableQueue } from "./queue.mjs";
import { BAUD_RATES, CLOSE_RECOVERY, WebSerialTransport } from "./serial.mjs";
const BAUD_KEY = "quest-gateway-baud";
import { GatewaySimulator } from "./simulator.mjs";
import { Access, URL_KEY } from "./access.mjs";
import { loadConfig, configuredUrl } from "./config.mjs";
import { teamMark, teamOptionLabel } from "./team-identity.mjs";
import { raceModel, raceRecommendation, raceCommand, RACE_ERRORS,
  firmwareQualificationModel, firmwareQualificationCommand, firmwareQualificationResultMatches, readinessLabel,
  wordClosureCommand, saveRaceOperation, loadRaceOperation, clearRaceOperation, FIRMWARE_PROFILES, FIRMWARE_USAGES,
  firmwareSummary, catalogMutationCommand, catalogMutationResultMatches, catalogReplacementRequired,
  catalogApplicationCommand, catalogApplicationResultMatches, startChapterModel, startChapterCommand,
  START_CHAPTERS, SKIPPED_LABELS, raceTransport, racePrepareBlockers, lossText, transportDetailText } from "./race.mjs";

const $ = (id) => document.getElementById(id);
let api, bridge, queue, realtime, transport, releaseLock, admin, publicState;
let snapshotAt = 0, nextRefresh = 0, refreshing = false, mutation = null, mutating = false;
let lastError = "", realtimeState = "non connecté", simulated = false, connecting = false;
// Bridge errors repeat every tick; they must not hide the outcome of the operator's last action.
let lastBridgeError = "", raceNotice = null, prepareBlockers = [], transportStatus = null, persistedAt = 0;
let updating = false;
let loginBusy = false, clientVersion = 0, devicesKey = "";
let finalSessionId = null;
let access, storage;
let runtimeUrl = "";
let authenticatedBefore = false, recommendation;
let operationStorage;
let firmwareDraftKey = "", firmwareSelection = new Set();
const CATALOG_PATH = "/api/quest/admin/firmware-catalog", APPLY_PATH = "/api/quest/race/admin/firmware-catalog";
let catalog = null, catalogError = "", catalogNext = 0, catalogNotice = "";
let applyDraftKey = "", applyProfile = "", applySelection = new Set();
const finalSelected = new Set();
const renderedLists = new Map();
function replaceChanged(id, key, build) {
  if (selectingText() || renderedLists.get(id) === key) return;
  const element = $(id), scroll = element.scrollTop;
  element.replaceChildren(...build());
  element.scrollTop = scroll;
  renderedLists.set(id, key);
}
function networkDiagnostic(level, message) {
  log(level, message);
  if (level === "error") console.error(`[PocketBase] ${message}`);
  else console.info(`[PocketBase] ${message}`);
}
document.addEventListener("securitypolicyviolation", (event) => {
  if (event.effectiveDirective !== "connect-src" || !/^https?:/.test(event.blockedURI)) return;
  const reportOnly = event.disposition === "report";
  networkDiagnostic(reportOnly ? "info" : "error",
    `CSP ${event.disposition} connect-src : ${diagnosticUrl(event.blockedURI)} ${reportOnly ? "signale (non bloquant)" : "bloque"}; verifier aussi les headers du reverse proxy`);
});
const logs = [];
const yes = (value) => value ? "oui" : "non";
const seconds = (time) => time ? `${Math.max(0, Math.round((Date.now() - time) / 1000))} s` : "jamais";
const fresh = () => Date.now() - snapshotAt < 8000;
const retained = () => (admin?.devices || []).filter((device) => device.enrolled && device.retained);
const confirmed = () => retained().filter((device) => admin.assignment_rev > 0 &&
  device.assignment_ack_rev === admin.assignment_rev);
const CHAPTER_INPUTS = { CHALLENGE_1: "chapter-challenge-1", CHALLENGE_2: "chapter-challenge-2", FINAL: "chapter-final" };
const chapterChoice = () => $("chapter-final").checked ? "FINAL" : $("chapter-challenge-2").checked ? "CHALLENGE_2" : "CHALLENGE_1";
const skippedChallengeOne = () => (admin?.skipped_chapters || []).includes("CHALLENGE_1");
const selectedProfile = () => $("profile-virtual").checked ? "virtual_rehearsal" : "physical_event";
let focusAfter = "", creatableBefore = false;

function log(level, message, source = "operator") {
  const at = new Date().toLocaleTimeString();
  if (logs[0]?.level === level && logs[0]?.message === message) {
    logs[0].at = at;
    logs[0].count = (logs[0].count || 1) + 1;
  } else logs.unshift({ at, level, message });
  logs.length = Math.min(logs.length, 300);
  if (level === "error") {
    if (source === "bridge") lastBridgeError = `${at} · ${message}`;
    else lastError = message;
  }
  renderJournal();
}
function renderJournal() {
  if (selectingText() || $("pause-journal").checked) return;
  const filter = $("filter").value;
  const entries = logs.filter((item) => !filter || item.level === filter);
  replaceChanged("journal", JSON.stringify(entries), () => entries.map((item) => {
    const li = document.createElement("li");
    li.dataset.level = item.level;
    li.textContent = `${item.at} [${item.level}] ${item.message}${item.count ? ` (x${item.count})` : ""}`;
    return li;
  }));
}
function action(handler) {
  return async (event) => {
    event?.preventDefault();
    try { await handler(event); }
    catch (error) { log("error", error.message); }
    finally { render(); }
  };
}
function cell(row, text) {
  const td = document.createElement("td");
  td.textContent = text;
  row.append(td);
  return td;
}
function list(id, rows) {
  replaceChanged(id, JSON.stringify(rows), () => rows.map((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  }));
}

function selectingText() {
  const selection = document.getSelection();
  return selection && !selection.isCollapsed;
}

function renderDevices() {
  const key = JSON.stringify([admin, fresh(), !!mutation, api?.tokens.has("quest_admin")]);
  if (key === devicesKey) return;
  devicesKey = key;
  renderTeams();
  $("devices").replaceChildren(...(admin?.devices || []).map((device) => {
    const assignment = admin.assignments.find((item) => item.active && item.hardware_id === device.hardware_id);
    const assignedTeam = assignment && admin.teams.find((team) => team.team_id === assignment.team_id);
    const row = document.createElement("tr");
    cell(row, `${device.hardware_id}\n${device.boot_id}`);
    cell(row, `${yes(device.enrolled)} / ${yes(device.retained)} / ${yes(device.online && fresh())}`);
    const teamCell = cell(row, assignment ? `${assignedTeam?.team_name || `Équipe ${assignment.team_id}`} (${assignment.team_id}) — ${assignment.position}/${assignment.size}\n#${assignment.color}` : "—");
    const mark = teamMark(assignedTeam);
    if (mark) teamCell.append(mark);
    cell(row, assignment ? `${assignment.letter} / symbole ${assignment.symbol} / ${assignment.direction}` : "—");
    cell(row, `${device.assignment_ack_rev} / ${device.game_start_ack_rev} (rev attendue ${admin.assignment_rev})`);
    cell(row, `${device.last_seen_at}\n${device.state}`);
    const button = document.createElement("button");
    button.textContent = "Réémettre ASSIGN";
    button.className = "secondary";
    button.disabled = !assignment || !fresh() || !api.tokens.has("quest_admin") || !!mutation;
    button.onclick = action(() => mutate("/api/quest/admin/command", {
      session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
      action: "resend_assignment", hardware_id: device.hardware_id,
    }));
    cell(row, "").append(button);
    return row;
  }));
}

function renderTeams() {
  $("private-teams").hidden = !api?.tokens.has("quest_admin") || !admin || admin.phase === "SEQUENCE";
  const expanded = new Set([...document.querySelectorAll("#team-details details[open]")].map((item) => item.dataset.team));
  $("team-details").replaceChildren(...(admin?.teams || []).map((team) => {
    const card = document.createElement("article");
    const heading = document.createElement("h3");
    heading.textContent = `${team.team_name || `Équipe ${team.team_id}`} · ${team.team_id} · mot attendu : ${team.word}`;
    const mark = teamMark(team);
    if (mark) heading.append(mark);
    const progress = document.createElement("p");
    const rank = team.rank === 1 ? "🥇 1re place" : team.rank === 2 ? "🥈 2e place" :
      team.rank === 3 ? "🥉 3e place" : team.rank > 3 ? `🏁 ${team.rank}e place` : "";
    progress.textContent = `Mot : ${team.word_validated ? `TERMINÉ · ${rank || "validé par le serveur"}` :
      skippedChallengeOne() ? "Challenge 1 ignoré (départ direct)" :
      team.state === "WORD_NOT_COMPLETED" ? "NON TERMINÉ" :
      admin.phase === "WORD" ? "EN ATTENTE de validation" : "validation non ouverte"} · ${team.state} · progression ${team.progress}`;
    card.dataset.complete = String(!!team.word_validated);
    const table = document.createElement("table");
    const caption = document.createElement("caption");
    caption.textContent = "Position / lettre / symbole · Buddy · présence · ACK affectation / départ · dernier contact";
    table.append(caption);
    const body = document.createElement("tbody");
    let onlineCount = 0, assignmentCount = 0, startCount = 0;
    for (let position = 1; position <= team.word.length; position += 1) {
      const assignment = admin.assignments.find((item) => item.active &&
        item.revision === admin.assignment_rev && item.team_id === team.team_id && item.position === position);
      const device = admin.devices.find((item) => item.hardware_id === assignment?.hardware_id);
      const online = !!device?.online && fresh();
      const ack = !!device && device.assignment_ack_rev === admin.assignment_rev;
      if (online) onlineCount++;
      if (ack) assignmentCount++;
      if (device?.game_start_ack_rev === admin.assignment_rev) startCount++;
      const row = document.createElement("tr");
      row.classList.toggle("missing-clue", !assignment || !online || !ack);
      cell(row, `${position} / ${assignment?.letter || team.word[position - 1]} / symbole ${assignment?.symbol ?? "absent"}`);
      const identity = cell(row, device ? `…${device.hardware_id.slice(-8)}` : "Buddy manquant");
      if (device) identity.title = device.hardware_id;
      cell(row, `${online ? "online" : "offline"}${!assignment || !online || !ack ? " — lettre à dépanner" : ""}`);
      cell(row, `${ack ? "reçu" : "MANQUANT"} / ${device?.game_start_ack_rev === admin.assignment_rev ? "reçu" : "manquant"}`);
      cell(row, device?.last_seen_at || "jamais");
      body.append(row);
    }
    table.append(body);
    const scroll = document.createElement("div");
    scroll.className = "table-scroll";
    scroll.append(table);
    const health = document.createElement("p");
    health.className = "team-health";
    health.textContent = `${team.word.length} Buddies · ${fresh() ? onlineCount : "?"} en ligne · ACK affectation ${assignmentCount}/${team.word.length} · ${skippedChallengeOne() ? "départ C1 sans objet" : `départ ${startCount}/${team.word.length}`}`;
    health.dataset.attention = String(onlineCount !== team.word.length || assignmentCount !== team.word.length ||
      !skippedChallengeOne() && ["STARTED", "WORD", "SEQUENCE", "FINAL", "CELEBRATION"].includes(admin.phase) && startCount !== team.word.length);
    const details = document.createElement("details");
    details.dataset.team = team.team_id;
    details.open = expanded.has(team.team_id);
    const summary = document.createElement("summary");
    summary.textContent = "Buddies & indices de secours";
    details.append(summary, scroll);
    card.append(heading, progress, health, details);
    return card;
  }));
  $("forced-start-audit").textContent = admin?.forced_start ?
    `Départ forcé le ${admin.forced_start.at} par ${admin.forced_start.actor_id} : ${admin.forced_start.reason}. ACK manquants au départ : ${admin.forced_start.missing_assignment_ack_ids.join(", ") || "aucun"}.` : "";
}

function nextOperation(phase, state, adminAuth, bridgeAuth) {
  if (mutating) return { target: "retry-mutation", title: "Opération en cours", description: "Attendez la confirmation du serveur avant une nouvelle action." };
  if (mutation) return { target: "retry-mutation", title: "Reprendre l’opération en cours", description: "La réponse est incertaine. Réutilisez la même intention, sans créer de doublon." };
  if (!adminAuth || !bridgeAuth) return { panel: "access-panel", title: "Connecter les comptes", description: "Admin pilote la session ; Bridge acquiert les événements radio. Les deux accès sont distincts." };
  if (!fresh()) return { target: "refresh", title: "Rétablir le snapshot serveur", description: "Les données sont périmées. Actualisez avant toute transition." };
  if (!phase || phase === "ARCHIVED") return { target: "create", title: "Créer une session", description: `Préparez les inscriptions sur le canal ${$("channel").value || 1}, profil « ${FIRMWARE_PROFILES[selectedProfile()].label} ». Vérifiez le canal matériel avant confirmation.`, secondary: [["workflow-panel", "Régler canal et profil"]] };
  if (phase === "REGISTRATION") return { target: "close", title: "Clôturer les inscriptions", description: `${publicState?.counts?.registered ?? 0} Buddies inscrits. Le serveur exige entre 4 et 70 participants avant l’affectation.`, secondary: [["hardware-panel", "Connecter / vérifier la Gateway"]] };
  if (phase === "ASSIGNMENT" && !admin.assignment_rev) return $("preview-result").textContent ?
    { target: "assign", title: "Envoyer les affectations", description: "Le plan serveur est prévisualisé. Figez-le pour envoyer les indices aux Buddies.", secondary: [["preview", "Revoir la prévisualisation"]] } :
    { target: "preview", title: "Prévisualiser les équipes", description: "Vérifiez la distribution privée avant de figer les affectations." };
  if (phase === "ASSIGNMENT") {
    const missing = retained().length - confirmed().length;
    const chapter = chapterChoice();
    return { target: "chapter-start", title: missing ? "Attendre les ACK d’affectation" : "Choisir le chapitre à démarrer", description: missing ?
      `${missing} ACK manquant(s). Vérifiez les Buddies signalés ; aucun envoi radio ne remplace un ACK serveur. Les départs directs restent indisponibles.` :
      state?.connected && state?.synced && Date.now() - state.lastHeartbeat <= 6000 ?
        `Affectations confirmées. Choix actuel : ${START_CHAPTERS[chapter].title}. Ce choix sera définitif côté serveur.` :
        "Affectations confirmées. Reconnectez et synchronisez la Gateway avant le départ.", secondary: [["fleet-panel", "Vérifier les Buddies"], [missing ? "force-panel" : "hardware-panel", missing ? "Secours départ forcé" : "Vérifier la Gateway"]] };
  }
  if (phase === "ENDING") return { panel: "archive-panel", title: "Suivre la clôture", description: "Laissez le bridge connecté. Le serveur attend les ACK de libération, au maximum 20 secondes." };
  if (phase === "SEQUENCE") {
    if (admin.championship_entry && !admin.race) return {
      target: "race-open", title: "Ouvrir le championnat",
      description: `Départ direct au championnat : Challenge 1 ignoré, bonus à zéro. ${admin.championship_entry.sync_queued} SYNC_STATE mis en file : aucune réception Buddy n’en est déduite. L’ouverture fige le calendrier sans lancer de duel; READY exigera les RACE_ACK ACTIVE.`,
      secondary: [["race-panel", "Bilan d’entrée"]],
    };
    if (admin.word_closure && !admin.race) return {
      target: "race-open", title: "Ouvrir le championnat",
      description: "Challenge 1 clôturé et Buddies synchronisés vers SEQUENCE/WAIT. Ouvrez maintenant le championnat; aucun duel ne sera lancé automatiquement.",
      secondary: [["race-panel", "Bilan de clôture"]],
    };
    const model = raceModel(admin, snapshotAt), operation = raceRecommendation(model);
    const fixture = model.fixtures.find((f) => f.fixture_id === $("race-fixture").value);
    if (operation.target === "race-prepare" && !model.active && !model.pendingIdle.length && fixture) {
      const names = [fixture.team_a, fixture.team_b].map((id) => admin.teams.find((t) => t.team_id === id)?.team_name || id);
      operation.description = `Rencontre #${fixture.ordinal} : ${names.join(" / ")}. ${operation.description}`;
    }
    return operation;
  }
  if (phase === "FINAL" && admin?.final) {
    const final = admin.final, direct = final.entry === "DIRECT";
    const descriptions = {
      PODIUM: "Podium officiel du championnat affiché par le Control Center.",
      REVEAL: `${direct ? "Départ direct : Challenge 1 et championnat ignorés, aucun podium. " : ""}Entrée REVEAL : aucune orientation n’est encore demandée; ORIENTATION suivra.`,
      ORIENTATION: `Orientation en cours : ${final.validated}/${final.expected} ORIENTATION_LOCKED réellement reçus par le serveur. Le passage en FINAL ne confirme aucune orientation.`,
      COUNTDOWN: "Compte à rebours : FINAL_GO uniquement après validation ou résolution explicite de tous les Buddies.",
      PHOTO: "Photo collective en cours; aucune réception individuelle n’est présumée.",
      TREE: "Sapin final affiché.",
    };
    return { panel: "final-panel", title: `Final · ${final.stage}`, description: descriptions[final.stage] || "État fourni par le serveur.",
      secondary: [["final-missing-panel", "Validations & manquants"], ["archive-panel", "Clôturer la session"]] };
  }
  if (phase === "WORD" && admin.teams.length && admin.teams.every((team) => team.word_validated)) {
    return { target: "race-open", title: "Ouvrir le championnat",
      description: `${admin.teams.length} équipes ont terminé le Challenge 1. Le serveur vérifie le contrat V2 et les effectifs, puis fige calendrier et bonus.`,
      secondary: [["race-panel", "Préconditions championnat"]] };
  }
  if (["STARTED", "WORD"].includes(phase) && !admin.qr_visible && !publicState?.session?.teams_revealed) return { target: "toggle-qr", title: "Afficher le QR code", description: "Le jeu est lancé : bille, indices puis mot. Révélez le QR uniquement au moment choisi par l’animateur.", secondary: [["supervision", "Suivre les équipes"], ["archive-panel", "Clôturer la session"]] };
  return { panel: "supervision", title: "Surveiller la progression", description: ["STARTED", "WORD"].includes(phase) ?
    `${(admin?.teams || []).filter((team) => team.word_validated).length}/${admin?.teams?.length || 0} mots validés. Le championnat sera proposé après validation de toutes les équipes.` :
    "État fourni par le serveur. Aucune transition de final n’est simulée par la régie.", secondary: [["toggle-qr", $("toggle-qr").textContent], ["archive-panel", "Clôturer la session"]] };
}

function renderFirmwareQualification(canMutate) {
  const model = firmwareQualificationModel(admin), qualification = model.qualification;
  $("firmware-qualification-panel").hidden = !admin ||
    (!qualification && !["WORD", "SEQUENCE"].includes(admin.phase));
  const key = JSON.stringify([admin?.session_id, qualification?.config_valid, qualification?.allowlist]);
  if (key !== firmwareDraftKey) {
    firmwareDraftKey = key;
    firmwareSelection = new Set(model.allowlist);
    $("firmware-confirmed").checked = false;
    $("firmware-reason").value = "";
  }
  const editable = canMutate && model.editable;
  const unknown = [...firmwareSelection].filter((firmware) =>
    !model.versions.some((item) => item.firmware === firmware && item.observed));
  const versions = [...model.versions, ...unknown.filter((firmware) =>
    !model.versions.some((item) => item.firmware === firmware)).map((firmware) => ({
      firmware, qualified: false, observed: false, hardware_ids: [],
    }))];
  $("firmware-current").textContent = qualification ?
    qualification.config_valid ? `Versions qualifiées par l'opérateur (serveur) : ${model.allowlist.length ? model.allowlist.join(" · ") : "aucune — blocage firmware"}.` :
      "Configuration firmware stockée invalide : qualification bloquée. Intervention serveur nécessaire." :
    "Qualification firmware indisponible : aucune version automatiquement autorisée.";
  $("firmware-status").textContent = [
    qualification?.editable ? "Modification autorisée, y compris PREPARING/READY. Aucun passage immédiat à READY." :
      "Qualification verrouillée par le serveur dans cette phase ou cet état de duel.",
    `Sélection non appliquée : ${firmwareSelection.size} version(s)${!firmwareSelection.size ? " — révocation de toutes les qualifications" : ""}.`,
    unknown.length ? `Versions sélectionnées non détectées : ${unknown.join(" · ")}. Désélectionner explicitement avant confirmation.` : "",
  ].filter(Boolean).join(" ");
  list("firmware-missing", model.observed.filter((item) => !item.firmware).map((item) =>
    `Firmware HELLO manquant (non sélectionnable) : ${item.hardware_ids.join(" · ")}`));
  replaceChanged("firmware-versions", JSON.stringify([versions, [...firmwareSelection], editable]), () =>
    versions.map((item) => {
      const label = document.createElement("label"), input = document.createElement("input"),
        text = document.createElement("span");
      input.type = "checkbox";
      input.checked = firmwareSelection.has(item.firmware);
      input.disabled = !editable || (!item.observed && !input.checked);
      input.onchange = () => {
        if (input.checked) firmwareSelection.add(item.firmware);
        else firmwareSelection.delete(item.firmware);
        $("firmware-confirmed").checked = false;
        render();
      };
      text.textContent = `${item.firmware} — ${item.observed ? `détecté par HELLO sur ${item.hardware_ids.length} Buddy(s) : ${item.hardware_ids.join(" · ")}` :
        `${item.qualified ? "qualification existante" : "sélection conservée"}, version NON détectée : retrait explicite nécessaire`} — ${item.qualified ? "qualifié côté serveur" : "non qualifié côté serveur"}`;
      label.append(input, text);
      return label;
    }));
  $("firmware-reason").disabled = !editable;
  $("firmware-confirmed").disabled = !editable;
  $("firmware-revoke").disabled = !editable;
  const reasonLength = $("firmware-reason").value.trim().length;
  $("firmware-apply").disabled = !editable || !!unknown.length || firmwareSelection.size > 70 ||
    reasonLength < 8 || reasonLength > 240 || !$("firmware-confirmed").checked;
}

const CATALOG_STATES = {
  QUALIFIED: "qualifiée au catalogue",
  ABSENT: "absente du catalogue (qualification de secours propre à la session)",
  REVOKED: "RÉVOQUÉE au catalogue — liste de session inchangée, action opérateur requise",
  PROFILE_MISMATCH: "usage incompatible avec le profil de la session — action opérateur requise",
};
const reasonReady = (id) => { const length = $(id).value.trim().length; return length >= 8 && length <= 240; };
const eligibleFor = (profile) => admin?.firmware_qualification?.catalog_eligible?.[profile] || [];

function renderFirmwareCatalog(adminAuth, canMutate, warnings) {
  const qualification = admin?.firmware_qualification;
  const summary = adminAuth ? firmwareSummary(admin) : null;
  warnings.push(...(summary?.issues || []));
  if (qualification?.profile === "virtual_rehearsal") warnings.push("Firmware : session en profil « Recette avec Hub virtuel ». Ne jamais l'utiliser pour l'événement réel.");
  $("firmware-summary").hidden = !summary;
  $("firmware-summary").dataset.health = summary?.ok ? "ok" : "attention";
  $("firmware-summary-text").textContent = summary?.text || "";
  const entries = catalog?.entries || [], qualified = entries.filter((entry) => entry.status === "qualified");
  $("firmware-panel-summary").textContent = !adminAuth ? "Admin requis" : summary?.text ||
    (catalog ? `${qualified.length} version(s) qualifiée(s) au catalogue` : "");
  $("firmware-catalog-section").hidden = !adminAuth;
  $("firmware-catalog-state").textContent = [catalogError ? `Catalogue indisponible : ${catalogError}. Aucune version n'est autorisée par défaut.` :
    !catalog ? "Chargement du catalogue…" : `${qualified.length} version(s) qualifiée(s) · ${entries.length - qualified.length} révoquée(s).`,
  catalogNotice].filter(Boolean).join(" ");
  replaceChanged("firmware-catalog", JSON.stringify(entries), () => entries.map((entry) => {
    const row = document.createElement("tr");
    for (const text of [entry.firmware, FIRMWARE_USAGES[entry.usage] || entry.usage,
      entry.status === "qualified" ? "QUALIFIÉE" : "RÉVOQUÉE",
      entry.status === "qualified" ? `${entry.qualified_at || "?"} · ${entry.reason}` :
        `révoquée ${entry.revoked_at || "?"} · ${entry.revoke_reason || ""}`, entry.rev]) cell(row, text);
    return row;
  }));
  const observed = (qualification?.observed || []).map((item) => item.firmware).filter(Boolean);
  replaceChanged("catalog-observed", JSON.stringify(observed), () => observed.map((firmware) => {
    const option = document.createElement("option");
    option.value = firmware;
    return option;
  }));
  const catalogLocked = !adminAuth || !catalog || !!mutation || mutating;
  for (const id of ["catalog-firmware", "catalog-usage", "catalog-reason", "catalog-confirmed"]) $(id).disabled = catalogLocked;
  const typed = $("catalog-firmware").value, existing = entries.find((entry) => entry.firmware === typed);
  const catalogReady = !catalogLocked && !!typed && reasonReady("catalog-reason") && $("catalog-confirmed").checked;
  $("catalog-qualify").disabled = !catalogReady || !$("catalog-usage").value || existing?.status === "qualified";
  $("catalog-revoke").disabled = !catalogReady || existing?.status !== "qualified";
  list("firmware-history", (catalog?.history || []).map((item) => `${item.at} · ${item.action === "firmware_catalog_revoke" ? "révocation" : "qualification"} ${item.firmware}${item.usage ? ` (${item.usage})` : ""} · ${item.reason}${item.affected_sessions?.length ? ` · ${item.affected_sessions.length} session(s) signalée(s)` : ""}`));

  list("firmware-catalog-status", qualification ? [
    `Profil appliqué : ${FIRMWARE_PROFILES[qualification.profile]?.label || "aucun (qualification de session ou ancienne session)"}.`,
    ...(qualification.catalog_status || []).map((item) => `${item.firmware} : ${CATALOG_STATES[item.catalog] || item.catalog}`),
  ] : []);
  const key = JSON.stringify([admin?.session_id, qualification?.profile, qualification?.allowlist]);
  if (key !== applyDraftKey) {
    applyDraftKey = key;
    applyProfile = FIRMWARE_PROFILES[qualification?.profile] ? qualification.profile : "";
    applySelection = new Set(qualification?.allowlist?.length ? qualification.allowlist :
      eligibleFor(applyProfile).map((entry) => entry.firmware));
    $("apply-confirmed").checked = false;
    $("apply-replace").checked = false;
  }
  if ($("firmware-profile").value !== applyProfile) $("firmware-profile").value = applyProfile;
  const eligible = eligibleFor(applyProfile);
  const ineligible = [...applySelection].filter((firmware) => !eligible.some((entry) => entry.firmware === firmware));
  const editable = canMutate && qualification?.config_valid === true && qualification.applicable === true && !!qualification.catalog_eligible;
  const counts = new Map((qualification?.observed || []).map((item) => [item.firmware, item.hardware_ids.length]));
  const options = [...eligible, ...ineligible.map((firmware) => ({ firmware, usage: null }))];
  replaceChanged("apply-versions", JSON.stringify([options, [...applySelection], editable]), () => options.map((entry) => {
    const label = document.createElement("label"), input = document.createElement("input"), text = document.createElement("span");
    input.type = "checkbox";
    input.checked = applySelection.has(entry.firmware);
    input.disabled = !editable || (!entry.usage && !input.checked);
    input.onchange = () => {
      if (input.checked) applySelection.add(entry.firmware);
      else applySelection.delete(entry.firmware);
      $("apply-confirmed").checked = false;
      render();
    };
    text.textContent = `${entry.firmware} — ${entry.usage ? FIRMWARE_USAGES[entry.usage] : "NON éligible pour ce profil (absente, révoquée ou incompatible) : retirer"} — ${counts.has(entry.firmware) ? `détectée sur ${counts.get(entry.firmware)} Buddy(s)` : "non détectée par HELLO"}`;
    label.append(input, text);
    return label;
  }));
  const replacing = catalogReplacementRequired(admin, applyProfile, [...applySelection]);
  $("apply-replace-label").hidden = !replacing;
  for (const id of ["firmware-profile", "apply-reason", "apply-confirmed", "apply-replace"]) $(id).disabled = !editable;
  $("apply-firmware").disabled = !editable || !applyProfile || !applySelection.size || !!ineligible.length ||
    !reasonReady("apply-reason") || !$("apply-confirmed").checked || (replacing && !$("apply-replace").checked);
  $("apply-status").textContent = !qualification ? "Snapshot de session indisponible." : [
    qualification.applicable ? "" : "Application verrouillée par le serveur dans cette phase ou cet état de duel.",
    !applyProfile ? "Choisir explicitement le profil." : applyProfile === "virtual_rehearsal" ?
      "Profil de recette : firmwares virtuels admis. Ne jamais utiliser pour l'événement réel." :
      "Profil événement : seuls les firmwares physiques qualifiés sont proposés.",
    applyProfile && !eligible.length ? "Aucune version éligible au catalogue pour ce profil : qualifier d'abord." : "",
    replacing ? "Une liste qualifiée existe déjà : son remplacement exige une confirmation dédiée." : "",
  ].filter(Boolean).join(" ");
}

function renderRace(canMutate, phase, warnings) {
  const model = raceModel(admin, snapshotAt);
  const { race, duel, active, members, pendingIdle } = model;
  const visible = !!admin && ["WORD", "SEQUENCE"].includes(phase);
  $("race-panel").hidden = !visible;
  $("race-live").hidden = !race || !visible;
  $("race-open").hidden = !!race;
  const allWordsValidated = !!admin?.teams.length && admin.teams.every((team) => team.word_validated);
  const canOpenDirectly = phase === "WORD" && allWordsValidated;
  const canOpenAfterClosure = phase === "SEQUENCE" && (!!admin?.word_closure || !!admin?.championship_entry);
  $("race-open").disabled = !canMutate || !(canOpenDirectly || canOpenAfterClosure);
  const entry = admin?.championship_entry;
  $("race-opening").textContent = race ? "" : entry ?
    `Départ direct au championnat le ${entry.at} par ${entry.actor_id} · motif : ${entry.reason}. Challenge 1 ignoré : aucun mot validé, bonus initiaux à zéro pour ${entry.teams.length} équipe(s). ${entry.sync_queued} SYNC_STATE mis en file : aucune réception Buddy n’en est déduite. L’ouverture fige calendrier et bonus, sans lancer de duel.` :
    admin?.word_closure ?
    `Challenge 1 clôturé : ${admin.word_closure.validated_count} validée(s), ${admin.word_closure.not_completed_count} non terminée(s). Calendrier et bonus figés lors de l’ouverture, sans démarrage automatique.` :
    `${admin?.teams?.length || 0} équipes · ${admin?.teams?.filter((team) => team.word_validated).length || 0} mots validés. Ouverture directe disponible lorsque tout le monde a validé; la clôture anticipée reste une action distincte.`;
  $("word-close-panel").hidden = phase !== "WORD" || !!admin?.word_closure;
  $("word-close-result").hidden = !admin?.word_closure;
  if (admin?.word_closure) {
    const closure = admin.word_closure;
    $("word-close-result").textContent =
      `Challenge 1 terminé le ${closure.at} par ${closure.actor_id} · ${closure.validated_count} validée(s), ` +
      `${closure.not_completed_count} non terminée(s) · motif : ${closure.reason}. ` +
      `Bonus figés : ${closure.teams.map((team) =>
        `${team.team_name} ${team.rank ? `rang ${team.rank}` : "sans rang"} · +${team.bonus}`).join(" ; ")}. ` +
      `${closure.sync_queued} SYNC_STATE en attente transport; aucune confirmation Buddy n’est déduite d’un envoi.`;
  } else {
    const teams = admin?.teams || [];
    const validated = teams.filter((team) => team.word_validated);
    const unfinished = teams.filter((team) => !team.word_validated);
    const bonus = (team) => team.rank === 1 ? 2 : team.rank === 2 || team.rank === 3 ? 1 : 0;
    $("word-close-preview").textContent =
      `${validated.length} validée(s) : ${validated.map((team) =>
        `${team.team_name} (rang ${team.rank || "non classé"}, bonus +${bonus(team)})`).join(" ; ") || "aucune"}. ` +
      `${unfinished.length} non terminée(s), bonus 0 : ${unfinished.map((team) => team.team_name).join(" ; ") || "aucune"}.`;
  }
  $("word-close").disabled = !canMutate || phase !== "WORD" || admin?.active !== true ||
    admin?.registration_open !== false || !(admin?.assignment_rev > 0) || !admin?.started_at ||
    !!admin?.race || !!admin?.word_closure || $("word-close-reason").value.trim().length < 8 ||
    $("word-close-reason").value.trim().length > 240 || !$("word-close-confirmed").checked;
  const teamName = (id) => admin?.teams.find((t) => t.team_id === id)?.team_name || id;
  const options = model.fixtures.map((fixture) => ({
    id: fixture.fixture_id, text: `#${fixture.ordinal} · ${teamName(fixture.team_a)} / ${teamName(fixture.team_b)}${race.private?.duels.some((d) => d.fixture_id === fixture.fixture_id) ? " · rejeu" : ""}`,
  }));
  const selected = $("race-fixture").value;
  replaceChanged("race-fixture", JSON.stringify(options), () => options.map((item) => {
    const option = document.createElement("option");
    option.value = item.id; option.textContent = item.text;
    return option;
  }));
  $("race-fixture").value = options.some((item) => item.id === selected) ? selected : options[0]?.id || "";
  $("race-fixture").disabled = !canMutate || !!active || !!pendingIdle.length;
  const prepareTransport = race?.private?.prepare_transport || null;
  prepareBlockers = race ? racePrepareBlockers({ canMutate, phase, model, optionsCount: options.length, prepareTransport }) : [];
  $("race-prepare").disabled = !!prepareBlockers.length || !race;
  const prepareDetail = transportDetailText(race?.private?.prepare_transport_detail);
  $("race-prepare-reason").textContent = race && !active && prepareBlockers.length ?
    `« Préparer le duel » indisponible : ${prepareBlockers.join(" · ")}${prepareDetail ? ` · détail serveur ${prepareDetail}` : ""}.` : "";
  transportStatus = race ? raceTransport({ attached: !!bridge?.state.connected,
    lease: bridge?.lease, prepareTransport }) : null;
  $("race-transport-status").textContent = transportStatus ? `Transport : ${transportStatus.text}` : "";
  $("race-transport-status").dataset.level = transportStatus?.level || "";
  $("race-action-result").textContent = raceNotice ? `${raceNotice.at} · ${raceNotice.text}` : "";
  $("race-action-result").dataset.level = raceNotice?.ok === false ? "error" : "";
  $("race-start").disabled = !canMutate || phase !== "SEQUENCE" || active?.state !== "READY" ||
    race?.private?.readiness !== null || !model.targeting;
  $("race-cancel").disabled = !canMutate || phase !== "SEQUENCE" || !active;
  $("race-reissue").disabled = !canMutate || phase !== "SEQUENCE" || !!active || !pendingIdle.length;
  $("race-summary").textContent = race ? `${race.championship_state} · révision ${race.snapshot_revision} · ${duel ? `tentative ${duel.attempt} · ${duel.id} · ${duel.state} · ACK ACTIVE ${model.acknowledged}/${members.length}` : "aucun duel préparé"} · IDLE manquants ${pendingIdle.length}` : "";
  $("race-timer").textContent = model.remaining === null ? "" : `${model.remaining} s / 90`;
  const ingress = race?.private?.ingress;
  $("race-stream").textContent = ingress ? `SHAKE RX acquis ${ingress.last_r}/${ingress.high_r} · ${lossText(ingress)} · Gateway ordered_rx=${ingress.ordered_rx === true} · voie ordonnée ${ingress.compatible === true ? "compatible" : "non compatible"}${ingress.incident ? ` · incident ${ingress.incident.reason}` : ""}` :
    race ? "Bridge / epoch : attendre la qualification serveur." : "";
  const lanes = race?.duel?.lanes || [];
  replaceChanged("race-lanes", JSON.stringify(lanes.map((l) => [l.team_id, l.progress, l.team_name, l.color, l.team_shape])), () =>
    lanes.map((lane) => {
      const card = document.createElement("article"), name = document.createElement("strong");
      name.textContent = `${teamName(lane.team_id)} · ${lane.progress}/10`;
      const mark = teamMark(lane), progress = document.createElement("progress");
      progress.max = 10; progress.value = lane.progress;
      progress.setAttribute("aria-label", `Progression officielle ${teamName(lane.team_id)}`);
      card.append(name, progress);
      if (mark) card.append(mark);
      return card;
    }));
  $("race-result").textContent = duel?.state === "FINISHED" ? duel.valid ?
    `Résultat officiel : ${duel.winner ? `${teamName(duel.winner)} gagne` : "nul"} · ${duel.reason} · ${lanes.map((l) => `${teamName(l.team_id)} +${!duel.winner ? 1 : duel.winner === l.team_id ? 3 : 0} pt`).join(" / ")}. Résultat immuable.` :
    `Tentative invalide : ${duel.reason}${duel.audit_reason ? ` · ${duel.audit_reason}` : ""}. Aucun point ; rejeu après les IDLE.` : "";
  const readiness = race?.private?.readiness;
  $("race-readiness").textContent = race ? `${readiness ? `${readiness} : ${RACE_ERRORS[readiness] || "Refus serveur"}` :
    active?.state === "READY" ? "READY confirmé par le serveur" : "Aucun verdict READY confirmé"} · ${model.acknowledged}/${members.length} ACK ACTIVE${race.private?.preparation_timed_out ? " · TIMEOUT DE PRÉPARATION (30 s)" : ""}` : "";
  $("race-transport-reason").textContent = model.details ?
    `Diagnostic serveur : ${model.details.reason || "aucun blocage"} · Transport : ${model.details.transport_reason || "aucun blocage transport"}${model.details.transport_detail ? ` (${transportDetailText(model.details.transport_detail)})` : ""}. Les participants restent diagnostiqués même si le transport est indisponible.` : "";
  list("race-configuration-blockers", (model.details?.configuration_blockers || []).map(readinessLabel));
  $("race-targeting").textContent = duel ? `${model.targeting ? "Ciblage serveur : uniquement les deux équipes du duel" : "CIBLAGE INCOHÉRENT : ne pas lancer"} · ${model.spectators.length} Buddies spectateurs, sans intention ACTIVE dans cette tentative. L'état radio individuel des spectateurs n'est pas exposé.` : "";
  replaceChanged("race-health", JSON.stringify(model.health), () => model.health.flatMap(([key, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = key; dd.textContent = value;
    return [dt, dd];
  }));
  replaceChanged("race-members", JSON.stringify(members), () => members.map((p) => {
    const row = document.createElement("tr");
    cell(row, `${teamName(p.team_id)} · ${p.position || "?"}`);
    cell(row, `${p.hardware_id}\n${p.boot_id} · n=${p.n}`);
    cell(row, p.acknowledged ? "ACK ACTIVE confirmé" : "NON confirmé");
    cell(row, p.reasons.length ? p.reasons.join(" · ") : p.diagnostic ?
      "Aucun blocage participant selon les preuves serveur" : "Présence / boot / affectation cohérents ; firmware vérifié seulement par le serveur");
    cell(row, p.diagnostic ? `${p.diagnostic.firmware || "HELLO manquant"} · ${p.diagnostic.firmware_qualified ?
      "qualifié par l'opérateur" : "NON qualifié"}` : "Non exposé");
    const proof = p.diagnostic;
    cell(row, proof ? `Boot attendu ${proof.expected_boot_id} / observé ${proof.boot_id ?? "absent"}\nAffectation attendue ${proof.expected_assignment_rev} / observée ${proof.assignment_rev ?? "absente"} / ACK ${proof.assignment_ack_rev ?? "absent"} · ${proof.assignment_confirmed ? "confirmée (preuve serveur actuelle)" : "NON confirmée"}\nDernière présence ${proof.last_seen_at ?? "absente"}` : "Non exposées");
    return row;
  }));
  list("race-idle", (race?.private?.duels || []).flatMap((d) => (d.idle || []).map((p) =>
    `${d.id} · ${p.to} · n=${p.n} · ${p.acknowledged ? "ACK IDLE confirmé" : "IDLE NON confirmé"}`)));
  const incidents = [race?.private?.ingress?.incident?.reason, duel?.reason,
    ...(duel?.watchdog_gaps || []).map((gap) => `WATCHDOG_GAP ${gap.from} → ${gap.to}`)].filter(Boolean);
  list("race-incidents", incidents);
  $("race-calendar-summary").textContent = race ? `${admin.teams.length} équipes · ${race.calendar.length} duels officiels · deux adversaires par équipe · ${race.championship_state}. Bonus Challenge 1 figés, classement fourni par PocketBase.` : "Calendrier disponible après ouverture serveur.";
  list("race-calendar", (race?.calendar || []).map((f) =>
    `#${f.ordinal} · ${teamName(f.team_a)} / ${teamName(f.team_b)} · ${f.status}${f.result_duel_id ? ` · résultat ${f.result_duel_id}` : ""}`));
  replaceChanged("race-standings", JSON.stringify(race?.standings || []), () => (race?.standings || []).map((s) => {
    const row = document.createElement("tr");
    for (const text of [s.rank, teamName(s.team_id), s.bonus, s.played, s.duel_points, s.progress_sum, s.total]) cell(row, text);
    return row;
  }));
  if (active && readiness) warnings.push(`Course : ${readiness} · ACK ACTIVE ${model.acknowledged}/${members.length}. Ouvrir les preuves READY.`);
  if (race?.private?.preparation_timed_out) warnings.push("Course : timeout de préparation serveur (30 s). Aucun passage forcé à READY.");
  if (pendingIdle.length) warnings.push(`Course : ${pendingIdle.length} ACK IDLE manquant(s), duel suivant bloqué.`);
  if (visible && transportStatus?.level === "manual") warnings.push(`Course — ${transportStatus.text}`);
  else if (visible && transportStatus?.level === "auto" && bridge?.lease.state !== "connected") warnings.push(`Course — ${transportStatus.text}`);
}

const FINAL_STAGES = ["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"];
function renderFinal(canMutate, phase, adminAuth) {
  const final = admin?.final, race = admin?.race;
  const visible = adminAuth && (phase === "FINAL" ||
    (phase === "SEQUENCE" && race?.championship_state === "FINISHED"));
  $("final-panel").hidden = !visible;
  if (!visible) return;
  const stage = final?.stage || "";
  const stageIndex = FINAL_STAGES.indexOf(stage);
  const next = FINAL_STAGES[stageIndex + 1] || "";
  const complete = final?.complete === true;
  const sensitiveReady = reasonReady("final-reason") && $("final-confirmed").checked;
  const direct = final?.entry === "DIRECT";
  const stageNote = { REVEAL: "Entrée REVEAL : aucune orientation n’est encore demandée.",
    ORIENTATION: `Orientation en cours : ${final?.validated}/${final?.expected} ORIENTATION_LOCKED réellement reçus.` }[stage] || "";
  $("final-revision").textContent = final ? `${direct ? `Départ direct · étape ${stageIndex}/5` : `Étape ${stageIndex + 1}/6`} · phase_rev ${admin.phase_rev} · final_rev ${final.final_rev}` : "Championnat terminé";
  $("final-summary").textContent = final ? [
    direct ? "Départ direct au Chapitre 3 : Challenge 1 et championnat ignorés, aucun podium ni classement." : "",
    `${stage} · ${final.validated}/${final.expected} validés · ${final.resolved_count} résolus · ${final.bulbs}/70 boules · mode Buddy ${final.buddy_mode || "en attente"} · début ${final.stage_started_at}${final.deadline_at ? ` · échéance ${final.deadline_at}` : ""}.`,
    stageNote].filter(Boolean).join(" ") :
    "Le championnat est terminé. Le lancement fige les affectations et l’effectif; les standings restent inchangés.";
  $("final-begin").hidden = !!final;
  $("final-begin").disabled = !canMutate || phase !== "SEQUENCE" || race?.championship_state !== "FINISHED";
  $("final-advance").hidden = !final;
  $("final-advance").disabled = !canMutate || !next || (["COUNTDOWN", "PHOTO"].includes(next) && !complete);
  $("final-target").hidden = !final;
  $("final-target-label").hidden = !final;
  $("final-target").disabled = !canMutate || !next;
  $("final-force").hidden = !final;
  $("final-force").disabled = !canMutate || !next || $("final-target").value !== next ||
    !sensitiveReady || (["COUNTDOWN", "PHOTO"].includes(next) && !complete);
  $("final-replay").hidden = !final;
  $("final-replay").disabled = !canMutate || !final;
  $("final-orient-reemit").hidden = !final || stage !== "ORIENTATION";
  $("final-orient-reemit").disabled = !canMutate || stage !== "ORIENTATION";
  $("final-go").hidden = !final || stage !== "COUNTDOWN";
  $("final-go").disabled = !canMutate || stage !== "COUNTDOWN" || !complete || !sensitiveReady;
  $("final-go-reemit").hidden = !final || stage !== "PHOTO";
  $("final-go-reemit").disabled = !canMutate || stage !== "PHOTO";
  $("final-tree").hidden = !final || stage === "TREE";
  $("final-tree").disabled = !canMutate || !stage || stage === "TREE" || !sensitiveReady;
  $("final-reason").hidden = !final;
  $("final-confirmed").hidden = !final;
  $("final-reason-label").hidden = !final;
  $("final-confirmed-label").hidden = !final;
  $("final-missing-panel").hidden = !final || stage !== "ORIENTATION";
  $("final-roster-summary").textContent = final ?
    `V=${final.validated}, N=${final.expected}, B=${final.bulbs}/70 · résolus ${final.resolved_count} · révision d’affectation ${final.assignment_rev}. Les résolutions ne sont pas des validations.` : "";
  const participants = final?.participants || [];
  replaceChanged("final-participants", JSON.stringify([participants, [...finalSelected]]), () => participants.map((participant) => {
    const label = document.createElement("label"), input = document.createElement("input");
    input.type = "checkbox";
    input.checked = finalSelected.has(participant.hardware_id);
    input.disabled = !canMutate || participant.status !== "MISSING";
    input.onchange = () => {
      if (input.checked) finalSelected.add(participant.hardware_id);
      else finalSelected.delete(participant.hardware_id);
      render();
    };
    label.append(input, document.createTextNode(`${participant.hardware_id} · ${participant.status}`));
    return label;
  }));
  $("final-resolve").disabled = !canMutate || stage !== "ORIENTATION" || !finalSelected.size ||
    !sensitiveReady || [...finalSelected].some((id) => !participants.some((item) => item.hardware_id === id && item.status === "MISSING"));
  list("final-operations", final?.operations?.map((item) =>
    `${item.at || "date inconnue"} · ${item.action} · ${item.actor_id}${item.result?.audit?.reason ? ` · ${item.result.audit.reason}` : ""}`) || []);
}

function openPanel(id) {
  const element = $(id);
  element.open = true;
  element.scrollIntoView({ behavior: "smooth", block: "start" });
}

const CHAPTER_SHORT = {
  CHALLENGE_1: "Parcours normal, sélectionné par défaut.",
  CHALLENGE_2: "Challenge 1 ignoré · bonus à zéro · trois équipes minimum.",
  FINAL: "Challenge 1 et championnat ignorés · dès quatre Buddies affectés.",
};
function renderStartChapter(canMutate, state) {
  const model = startChapterModel(admin);
  $("start-chapter-panel").hidden = !model.visible;
  for (const [chapter, id] of Object.entries(CHAPTER_INPUTS)) {
    const option = model.options[chapter];
    $(id).disabled = !option.available || !canMutate;
    if (!option.available && $(id).checked && chapter !== "CHALLENGE_1") {
      $(id).checked = false;
      $("chapter-challenge-1").checked = true;
    }
    $(`${id}-info`).textContent = option.available ? CHAPTER_SHORT[chapter] : `Indisponible : ${option.reason}`;
  }
  const chapter = chapterChoice(), option = model.options[chapter], direct = chapter !== "CHALLENGE_1";
  const gatewayReady = !!state?.connected && !!state?.synced && Date.now() - state.lastHeartbeat <= 6000;
  $("chapter-direct").hidden = !direct;
  $("chapter-reason").disabled = !direct || !option.available || !canMutate;
  $("chapter-confirmed").disabled = $("chapter-reason").disabled;
  $("chapter-confirm-text").textContent = chapter === "FINAL" ?
    "Je confirme ignorer le Challenge 1 et le championnat. Ce choix est définitif." :
    "Je confirme ignorer le Challenge 1. Ce choix est définitif.";
  list("chapter-effects", START_CHAPTERS[chapter].effects);
  $("chapter-start").textContent = START_CHAPTERS[chapter].button;
  const blocker = !option.available ? option.reason :
    !canMutate ? "snapshot frais requis, aucune opération en cours." :
    !gatewayReady ? "Gateway non connectée, non synchronisée ou heartbeat périmé." :
    chapter === "CHALLENGE_1" ? ($("start").disabled ? "préconditions de départ non réunies." : "") :
    !reasonReady("chapter-reason") ? "saisir un motif (8 à 240 caractères)." :
    !$("chapter-confirmed").checked ? "cocher la confirmation du départ direct." : "";
  $("chapter-start").disabled = !model.visible || !!blocker;
  $("chapter-start").className = direct ? "danger" : "";
  $("chapter-status").textContent = !model.visible ? "" : blocker ? `En attente : ${blocker}` : direct ?
    "Prêt. Le serveur revérifiera ACK, roster et révision; un refus laisse la session en affectation." :
    "Prêt : action « Démarrer le jeu » existante (start_game), inchangée.";
  const chosen = admin?.start_chapter;
  $("start-chapter-label").hidden = !chosen;
  $("start-chapter-label").textContent = chosen ? `Départ : ${START_CHAPTERS[chosen]?.title || chosen}${model.skipped.length ?
    ` · ignoré(s) : ${model.skipped.map((item) => SKIPPED_LABELS[item] || item).join(", ")}` : ""}` : "";
}

function renderSessionProfile(adminAuth) {
  const qualification = admin?.firmware_qualification;
  const element = $("session-profile");
  element.hidden = !adminAuth || !admin || !qualification || ["ENDING", "ARCHIVED"].includes(admin.phase);
  if (element.hidden) return;
  const profile = admin.firmware_profile ?? qualification.profile;
  const allowlist = Array.isArray(qualification.allowlist) ? qualification.allowlist : [];
  const revoked = (qualification.catalog_status || []).filter((item) => item.catalog !== "QUALIFIED");
  element.dataset.health = allowlist.length && !revoked.length ? "ok" : "attention";
  element.textContent = [
    `Profil appliqué : ${FIRMWARE_PROFILES[profile]?.label || "aucun (ancienne session ou qualification manuelle)"}`,
    `${allowlist.length} firmware(s) qualifié(s) figé(s) pour la session`,
    !allowlist.length ? "AUCUNE version compatible : READY sera bloqué. Qualifier une version dans Outils techniques › Firmwares." : "",
    revoked.length ? `${revoked.length} version(s) de la session révoquée(s) ou incompatible(s) au catalogue : liste inchangée, action opérateur requise` : "",
  ].filter(Boolean).join(" · ");
}

function renderCockpit(phase, state, adminAuth, bridgeAuth, warnings) {
  const statuses = [
    ["admin", adminAuth, adminAuth ? "connecté" : "déconnecté"],
    ["bridge", bridgeAuth, bridgeAuth ? "connecté" : "déconnecté"],
    ["usb", !!state?.connected, connecting ? "connexion…" : state?.connected ? "ouvert" : "fermé"],
    ["gateway", !!state?.synced && !!state?.connected && Date.now() - state.lastHeartbeat <= 6000,
      !state?.connected ? "absente" : Date.now() - state.lastHeartbeat > 6000 ? "heartbeat périmé" : state.synced ? "synchronisée" : "synchronisation…"],
    ["backend", !!snapshotAt && fresh(), !snapshotAt ? "en attente" : fresh() ? "snapshot frais" : "snapshot périmé"],
    ["sse", realtimeState === "connecte", realtimeState === "connecte" ? "connecté" :
      realtimeState === "non connecté" ? "non connecté" : "interrompu · REST actif"],
  ];
  for (const [id, healthy, label] of statuses) {
    $("status-" + id).textContent = `${id === "backend" ? "PocketBase" : id === "usb" || id === "sse" ? id.toUpperCase() : id[0].toUpperCase() + id.slice(1)} · ${label}`;
    $("status-" + id).dataset.health = healthy ? "ok" : "attention";
  }
  $("status-sse").title = realtimeState;
  const authenticated = adminAuth && bridgeAuth;
  if (authenticated !== authenticatedBefore) $("access-panel").open = !authenticated;
  authenticatedBefore = authenticated;
  // Expose canal and profile choice once when a new session can be created.
  const creatable = authenticated && fresh() && (!phase || phase === "ARCHIVED");
  if (creatable && !creatableBefore) $("workflow-panel").open = true;
  creatableBefore = creatable;
  $("access-summary").textContent = authenticated ? "Admin + Bridge connectés" : "Connexion requise";
  const labels = { REGISTRATION: "Inscriptions", ASSIGNMENT: "Affectation", STARTED: "Challenge 1", WORD: "Challenge 1 · mots", SEQUENCE: "Championnat", FINAL: "Final", CELEBRATION: "Célébration", ENDING: "Clôture en cours", ARCHIVED: "Session archivée" };
  $("phase-label").textContent = labels[phase] || phase || "Aucune session";
  const sessionId = admin?.session_id || publicState?.session?.session_id;
  $("session-short").textContent = sessionId ? `Session ${sessionId.slice(0, 8)}` : "Pas de session active";
  $("session-short").title = sessionId || "";
  const incidents = [];
  for (const device of admin?.devices || []) {
    if (!device.enrolled) continue;
    const reasons = [];
    if (!fresh()) reasons.push("présence inconnue : snapshot périmé");
    else if (!device.online) reasons.push("hors ligne");
    if (device.retained && admin.assignment_rev > 0) {
      if (device.assignment_ack_rev !== admin.assignment_rev) reasons.push("ACK affectation manquant");
      if (!skippedChallengeOne() && ["STARTED", "WORD", "FINAL", "CELEBRATION"].includes(phase) && device.game_start_ack_rev !== admin.assignment_rev) reasons.push("ACK départ manquant");
    }
    if (reasons.length) incidents.push(`${device.hardware_id} : ${reasons.join(" · ")}`);
  }
  if (admin?.forced_start) warnings.push("Départ forcé : des ACK étaient manquants au départ. Voir le bilan audité en supervision.");
  const diagnostics = bridge?.snapshot?.diagnostics;
  if (diagnostics?.oldest_pending_age_ms > 30000 && diagnostics?.unique_waiting_transport > 0) warnings.push(`Outbox : ${diagnostics.unique_waiting_transport} commande(s) en attente transport depuis plus de 30 s. Vérifier le bridge avant de rejouer.`);
  $("attention-panel").hidden = !warnings.length && !incidents.length;
  $("incident-count").textContent = `${warnings.length} alerte(s) · ${incidents.length} Buddy(s) à vérifier`;
  const alertText = warnings.join("\n");
  if ($("alert").textContent !== alertText) $("alert").textContent = alertText;
  $("alert").hidden = !warnings.length;
  $("acknowledge-error").hidden = !lastError && !lastBridgeError;
  list("buddy-incidents", incidents);
  recommendation = nextOperation(phase, state, adminAuth, bridgeAuth);
  $("next-title").textContent = recommendation.title;
  $("next-description").textContent = recommendation.target === "race-prepare" && $("race-prepare").disabled && prepareBlockers.length ?
    `${recommendation.description} Indisponible : ${prepareBlockers.join(" · ")}.` : recommendation.description;
  const showResult = !!raceNotice && String(recommendation.target || "").startsWith("race-");
  $("next-result").hidden = !showResult;
  $("next-result").textContent = showResult ? `Dernière action course : ${raceNotice.at} · ${raceNotice.text}` : "";
  const chapterTarget = recommendation.target === "chapter-start";
  $("next-action").textContent = chapterTarget ? `${START_CHAPTERS[chapterChoice()].button}${$("chapter-start").disabled ? " · en attente" : ""}` : recommendation.title;
  $("next-action").disabled = !!recommendation.target && $(recommendation.target).disabled;
  // The chapter block owns the single primary start button while it is visible.
  $("next-action").hidden = chapterTarget && !$("start-chapter-panel").hidden;
  replaceChanged("next-secondary", JSON.stringify((recommendation.secondary || []).map(([id, title]) =>
    [id, title, !!$(id).disabled])), () => (recommendation.secondary || []).map(([id, title]) => {
    const button = document.createElement("button");
    button.textContent = title;
    button.className = "secondary";
    button.disabled = !!$(id).disabled;
    button.onclick = action(async (event) => {
      const target = $(id);
      if (target.onclick) { if (!target.disabled) await target.onclick(event); }
      else openPanel(id);
    });
    return button;
  }));
}

function render() {
  if (selectingText()) return;
  const state = bridge?.state;
  const adminAuth = !!api?.tokens.has("quest_admin");
  const bridgeAuth = !!api?.tokens.has("quest_bridge");
  if (!adminAuth) {
    admin = null;
    $("preview-result").textContent = "";
  }
  $("admin-auth").textContent = adminAuth ? "connecté" : "déconnecté";
  $("bridge-auth").textContent = bridgeAuth ? "connecté" : "déconnecté";
  $("url").disabled = adminAuth || bridgeAuth || connecting || loginBusy;
  $("logout").disabled = connecting || loginBusy || mutating;
  $("forget").disabled = $("logout").disabled;
  document.querySelectorAll("#admin-login button, #bridge-login button").forEach((button) => { button.disabled = loginBusy; });
  document.querySelectorAll("#admin-login input, #bridge-login input").forEach((input) => { input.disabled = loginBusy; });
  $("mode").textContent = simulated && state?.connected ? "SIMULATEUR — TEST" : "MATÉRIEL";
  const warnings = [];
  if (!adminAuth) warnings.push("Admin déconnecté : actions de régie indisponibles.");
  if (!bridgeAuth) warnings.push("Bridge non authentifié : aucune acquisition serveur garantie.");
  else if (Date.now() - (state?.backendAt || 0) > 10000) warnings.push("PocketBase indisponible ou aucune synchronisation récente.");
  if (!state?.connected) warnings.push("Gateway déconnectée : bridge radio interrompu.");
  else if (Date.now() - state.lastHeartbeat > 6000) warnings.push("Heartbeat absent/périmé : émissions suspendues.");
  else if (!state.synced) warnings.push("Gateway non synchronisée : attendre HOST_SYNC_RESULT.");
  if (state?.connected && document.hidden) warnings.push("Onglet masqué : risque de suspension. Garder la régie visible.");
  if (state?.pending) warnings.push(`${state.pending} événement(s)/statut(s) locaux non acquis, dont ${state.rejected} bloqué(s).`);
  if (state?.foreign) warnings.push(`${state.foreign} entrée(s) appartiennent à une autre URL PocketBase : jamais envoyées ici.`);
  if (adminAuth && !fresh()) warnings.push("Snapshot privé périmé : transitions désactivées.");
  if (lastError) warnings.push(`Dernière erreur : ${lastError}`);
  if (lastBridgeError && transportStatus?.level !== "ok") warnings.push(`Dernier incident bridge (automatique) : ${lastBridgeError}`);
  const heartbeat = state?.heartbeat;
  const diagnostics = [
    ["WebSerial", connecting ? "connexion en cours" : state?.connected ? "ouvert (propriétaire unique)" : "libéré"],
    ["Synchronisation", state?.synced ? "HOST_SYNC confirmé" : "non confirmée"],
    ["Heartbeat Gateway", seconds(state?.lastHeartbeat)],
    ["PocketBase / SSE", `${seconds(state?.backendAt)} / ${realtimeState}`],
    ["Latence dernier échange", state?.latency === null || !state ? "—" : `${state.latency} ms (USB ou HTTP, pas latence RF)`],
    ["Compteurs radio", heartbeat ? `RX ${heartbeat.rx} / TX ${heartbeat.tx} / doublons ${heartbeat.duplicates} / erreurs ${heartbeat.errors}` : "—"],
    ["Pertes de files Gateway", heartbeat ? `RX ${heartbeat.rx_dropped} / TX ${heartbeat.tx_dropped} / USB ${heartbeat.output_dropped}` +
      (heartbeat.fw === undefined ? " (ancien firmware Gateway)" : ` / télémétrie ${heartbeat.telemetry_dropped}`) : "—"],
    ["Santé Gateway", heartbeat?.fw === undefined ? "—" :
      `${heartbeat.fw || "?"} · heap ${heartbeat.heap_free} o (min ${heartbeat.heap_min}) · pic USB ${heartbeat.out_peak} o · pic file RX ${heartbeat.rxq_peak}`],
    ["Commandes locales à transmettre", String(state?.commands || 0)],
    ["Outbox serveur (UUID USB uniques)", bridge?.snapshot?.diagnostics ?
      `${bridge.snapshot.diagnostics.unique_waiting_transport} en attente transport / ${bridge.snapshot.diagnostics.unique_total} historiques ; ${bridge.snapshot.diagnostics.logical_unique_total} intentions/réponses distinctes ; ${bridge.snapshot.diagnostics.business_waiting} en attente métier` : "—"],
    ["Offres / réoffres serveur", bridge?.snapshot?.diagnostics ?
      `${bridge.snapshot.diagnostics.offers_total} / ${bridge.snapshot.diagnostics.reoffers_total} ; plus ancienne attente ${bridge.snapshot.diagnostics.oldest_pending_age_ms ?? "inconnue"} ms` : "—"],
    ["Événements refusés par le serveur", String(state?.refused || 0)],
    ["PRESENCE (reçues / envoyées / acceptées / expirées / échecs)", bridge ?
      ["received", "sent", "accepted", "expired", "failed"].map((key) => bridge.presenceMetrics[key]).join(" / ") : "—"],
    ["HTTP bridge en vol", bridge ?
      Object.entries(bridge.http).map(([key, metric]) => `${key}: ${metric.inFlight} (pic ${metric.peak})`).join(" ; ") : "—"],
  ];
  replaceChanged("diagnostics", JSON.stringify(diagnostics), () => diagnostics.flatMap(([key, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = key; dd.textContent = value;
    return [dt, dd];
  }));
  $("connect").disabled = !bridgeAuth || connecting || !!state?.connected || !!transport?.closeState || !navigator.serial || !queue;
  $("reconnect").disabled = $("connect").disabled;
  $("simulate").disabled = !bridgeAuth || connecting || !!state?.connected || !!transport?.closeState || !queue;
  $("baud-rate").disabled = connecting || !!state?.connected;
  const closeState = transport?.closeState;
  $("usb-close-status").textContent = closeState ?
    `${closeState === "close_pending" ? "Fermeture USB en attente" : closeState === "close_failed" ? "Échec de fermeture USB" : "Fermeture USB en cours"} — ${CLOSE_RECOVERY}.` : "";
  const stale = bridge?.staleEpoch;
  $("epoch-archive-status").textContent = stale ?
    `${stale.rows} ligne(s) SHAKE locale(s) d’une autre epoch (${stale.epochs.join(", ")})${stale.conflicts ? `, dont ${stale.conflicts} en RX_CONFLICT` : ""} bloquent la voie ordonnée.` :
    "Aucune ligne d’ancienne epoch détectée.";
  $("epoch-archive").disabled = !bridgeAuth || !stale || !state?.synced;
  $("disconnect").disabled = !state?.connected && !closeState;
  $("status").disabled = !state?.connected;
  $("resume").disabled = !bridgeAuth;
  $("replay").disabled = !bridgeAuth || !state?.synced;
  $("export-diagnostics").disabled = !bridge;
  const canMutate = adminAuth && fresh() && !mutation && !mutating;
  const phase = admin?.phase || publicState?.session?.phase;
  $("create").disabled = !adminAuth || !!publicState?.session || !!mutation || mutating || !fresh();
  $("close").disabled = !canMutate || phase !== "REGISTRATION" ||
    !(publicState?.counts?.registered >= 4 && publicState.counts.registered <= 70);
  $("preview").disabled = !canMutate || phase !== "ASSIGNMENT" || admin.assignment_rev > 0;
  $("assign").disabled = !canMutate || phase !== "ASSIGNMENT" || admin.assignment_rev > 0;
  $("start").disabled = !canMutate || phase !== "ASSIGNMENT" || !retained().length ||
    confirmed().length !== retained().length || !state?.synced || !state.connected ||
    Date.now() - state.lastHeartbeat > 6000;
  $("force-start").disabled = !canMutate || phase !== "ASSIGNMENT" || admin.assignment_rev < 1 ||
    confirmed().length === retained().length;
  renderStartChapter(canMutate, state);
  renderSessionProfile(adminAuth);
  const sessionMutable = admin && !["ENDING", "ARCHIVED"].includes(phase);
  $("toggle-qr").disabled = !canMutate || !sessionMutable;
  $("toggle-qr").textContent = admin?.qr_visible ? "Masquer le QR code" : "Afficher le QR code";
  $("archive").disabled = !canMutate || !sessionMutable;
  $("reboot-buddies").disabled = !canMutate || !sessionMutable;
  $("archive-status").textContent = admin?.lifecycle?.end_id ?
    `Clôture : ${admin.lifecycle.acknowledged.length}/${admin.lifecycle.targets.length} ACK. ${admin.lifecycle.completed_at ? `Terminée, ${admin.lifecycle.missing.length} absent(s), récupération automatique prévue.` : `Délai maximal : ${admin.lifecycle.deadline}. Laisser le bridge connecté.`}` : "";
  const reboot = admin?.reboot;
  $("reboot-status").textContent = reboot ?
    `Opération ${reboot.operation_id} — transport ${reboot.transport_status}. Nouveaux boots observés : ${reboot.targets.filter((d) => d.returned).length}/${reboot.targets.length}. Ce n'est pas un ACK de reboot individuel.` : "Aucun redémarrage demandé.";
  list("reboot-devices", (reboot?.targets || []).map((device) =>
    `${device.hardware_id} : ${device.returned ? "nouveau boot observé" : "retour NON confirmé"} — ${device.online ? "en ligne" : "hors ligne"}`));
  $("uncertain").hidden = !mutation || mutating;
  $("retry-mutation").disabled = mutating || !adminAuth;
  $("session").textContent = publicState?.session ?
    `${publicState.session.session_id} — ${phase} — phase_rev ${admin?.phase_rev ?? publicState.session.phase_rev} / assignment_rev ${admin?.assignment_rev ?? publicState.session.assignment_rev} — snapshot ${seconds(snapshotAt)}` :
    `Aucune session active — snapshot ${seconds(snapshotAt)}`;
  const skipped = admin?.skipped_chapters || [];
  document.querySelectorAll("#phases li").forEach((li) => {
    const active = li.dataset.phase.split(" ").includes(phase) && (!li.dataset.local || phase === "STARTED");
    const ignored = skipped.includes(li.dataset.chapter);
    li.classList.toggle("active", active);
    li.classList.toggle("skipped", ignored);
    li.setAttribute("aria-current", active ? "step" : "false");
    if (ignored) li.title = "Chapitre ignoré : départ direct figé par le serveur.";
    else if (li.dataset.local) li.title = "Bille et indices locaux : aucune télémétrie de réussite individuelle.";
    else li.title = "";
  });
  const devices = admin?.devices || [];
  const counts = [
    ["Inscrits", publicState?.counts?.registered ?? "—"],
    ["En ligne (15 s)", fresh() ? publicState?.counts?.online ?? "—" : "—"],
    ["Affectés", admin ? admin.assignments.filter((item) => item.active).length : "—"],
    ["ACK affectation", admin ? confirmed().length : "—"],
    ["ACK départ", !admin ? "—" : skippedChallengeOne() ? "C1 ignoré" : retained().filter((d) => admin.assignment_rev > 0 && d.game_start_ack_rev === admin.assignment_rev).length],
  ];
  if (["WORD", "SEQUENCE", "FINAL", "CELEBRATION"].includes(phase) && !skippedChallengeOne()) counts.push(["Mots validés", admin ? `${admin.teams.filter((team) => team.word_validated).length}/${admin.teams.length}` : "—"]);
  if (phase === "SEQUENCE") {
    const race = raceModel(admin, snapshotAt);
    counts[4] = ["ACK ACTIVE", `${race.acknowledged}/${race.members.length}`];
  }
  replaceChanged("counts", JSON.stringify(counts), () => counts.map(([name, value]) => {
    const span = document.createElement("span"), strong = document.createElement("strong");
    strong.textContent = value;
    span.append(strong, document.createTextNode(name));
    return span;
  }));
  $("start-condition").hidden = phase === "SEQUENCE";
  $("start-condition").textContent = admin ? skippedChallengeOne() ?
    "Challenge 1 ignoré : aucun ACK de départ Challenge 1 n’est attendu. Le backend reste autoritaire." :
    `Démarrage : ${confirmed().length}/${retained().length} affectations retenues confirmées. Le backend décide en dernier ressort. ${devices.length ? "« En ligne » dépend des événements radio, pas du heartbeat Gateway." : ""}` : "Connecter Admin pour inspecter les confirmations.";
  $("teams").textContent = admin ? admin.teams.length ?
    `${admin.teams.length} équipe(s) · ${admin.teams.filter((team) => team.word_validated).length} mot(s) validé(s)` :
    "Aucune équipe figée pour cette session." : "Connectez Admin pour consulter les équipes et leurs indices privés.";
  $("queue-state").textContent = `File durable : ${state?.pending || 0}/512 ; bloqués : ${state?.rejected || 0}. Journal : ${logs.length}/300. Aucun jeton dans IndexedDB.`;
  list("commands", (bridge?.history || []).map((command) => `${command.type} ${command.id} : ${command.result} (transport uniquement)`));
  renderRace(canMutate, phase, warnings);
  renderFinal(canMutate, phase, adminAuth);
  renderFirmwareQualification(canMutate);
  renderFirmwareCatalog(adminAuth, canMutate, warnings);
  $("teams").hidden = phase === "SEQUENCE";
  renderCockpit(phase, state, adminAuth, bridgeAuth, warnings);
  renderDevices();
}

async function refresh() {
  if (!api || refreshing || (!api.tokens.size)) return;
  refreshing = true;
  const client = api, version = clientVersion;
  try {
    const snapshot = await api.request("/api/quest/public/snapshot");
    const sessionId = snapshot.session?.session_id ||
      (["ENDING", "ARCHIVED"].includes(admin?.phase) ? admin.session_id : null);
    const privateState = api.tokens.has("quest_admin") && sessionId ?
      await api.request(`/api/quest/admin/snapshot?session_id=${encodeURIComponent(sessionId)}`,
        { role: "quest_admin" }) : null;
    if (client !== api || version !== clientVersion || !api.tokens.size) return;
    const activeSessionId = snapshot.session?.session_id || privateState?.session_id || null;
    if (activeSessionId !== finalSessionId) {
      finalSessionId = activeSessionId;
      finalSelected.clear();
      $("final-reason").value = "";
      $("final-confirmed").checked = false;
      $("chapter-reason").value = "";
      $("chapter-confirmed").checked = false;
      $("chapter-challenge-2").checked = false;
      $("chapter-final").checked = false;
      $("chapter-challenge-1").checked = true;
    }
    if (publicState?.session?.session_id !== snapshot.session?.session_id || privateState?.assignment_rev > 0 ||
      privateState?.phase !== "ASSIGNMENT") $("preview-result").textContent = "";
    if (api.tokens.has("quest_admin") && Date.now() >= catalogNext) {
      catalogNext = Date.now() + 10000;
      try {
        const loaded = await api.request(CATALOG_PATH, { role: "quest_admin" });
        if (!Array.isArray(loaded?.entries)) throw new Error("réponse catalogue invalide");
        catalog = loaded;
        catalogError = "";
      } catch (error) { catalogError = error.message; }
      if (client !== api || version !== clientVersion || !api.tokens.size) return;
    }
    publicState = snapshot;
    admin = privateState;
    snapshotAt = Date.now();
    nextRefresh = Date.now() + (privateState?.race ? 1000 : 3000);
  } finally { refreshing = false; render(); }
}

async function mutate(path, body) {
  if (mutation || mutating) throw new Error("Reprendre d'abord l'operation incertaine");
  const operation = { path, body, key: crypto.randomUUID() };
  if (path.startsWith("/api/quest/race/admin/") || path === "/api/quest/final/admin/command") {
    saveRaceOperation(operationStorage, api.url, operation);
  }
  mutation = operation;
  await performMutation();
}
async function performMutation() {
  if (mutating || !mutation) return;
  mutating = true;
  render();
  try {
    const result = await api.mutate(mutation.path, mutation.body, mutation.key);
    if (mutation.path.startsWith("/api/quest/race/admin/")) {
      const firmware = mutation.path.endsWith("/firmware"), applying = mutation.path === APPLY_PATH;
      const closure = mutation.body.action === "close_word" ? result?.word_closure : null;
      if (applying ? !catalogApplicationResultMatches(result, mutation.body) :
          firmware ? !firmwareQualificationResultMatches(result, mutation.body) :
          result?.session_id !== mutation.body.session_id || result.phase !== "SEQUENCE" ||
          !Number.isInteger(result.phase_rev) || result.phase_rev < 0 ||
          !Number.isInteger(result.championship_rev) || result.championship_rev < 0 ||
          (result.duel_id !== null && !/^[0-9a-f]{16}$/.test(result.duel_id)) ||
          (mutation.body.action === "enter_championship" &&
            (!result.championship_entry || !Array.isArray(result.championship_entry.teams) ||
              !(result.championship_entry.skipped || []).includes("CHALLENGE_1") ||
              result.championship_entry.teams.some((team) => team.word_validated !== false || team.bonus !== 0))) ||
          (mutation.body.action === "close_word" &&
            (!closure || !Array.isArray(closure.teams) ||
              closure.teams.some((team) => !team.word_validated && (team.rank !== null || team.bonus !== 0 ||
                team.state !== "WORD_NOT_COMPLETED"))))) {
        throw new ApiError(502, "Réponse de course ambiguë : reprendre la même clé");
      }
      clearRaceOperation(operationStorage, api.url);
      if (applying) {
        catalogNotice = `Appliqué (${FIRMWARE_PROFILES[result.application.profile].label}) : ${result.application.allowlist.join(" · ") || "aucune version"}${result.application.replaced ? " — liste précédente remplacée" : ""}.`;
        applyDraftKey = "";
        $("apply-confirmed").checked = false;
        $("apply-replace").checked = false;
        $("apply-reason").value = "";
      }
      if (mutation.body.action === "open") $("race-calendar-panel").open = true;
      if (mutation.body.action === "close_word") {
        $("word-close-confirmed").checked = false;
        $("word-close-reason").value = "";
      }
      if (mutation.body.action === "enter_championship") {
        $("chapter-confirmed").checked = false;
        $("chapter-reason").value = "";
        focusAfter = "race-actions";
      }
    } else if (mutation.path === "/api/quest/final/admin/command") {
      if (result?.session_id !== mutation.body.session_id || !["FINAL", "SEQUENCE"].includes(result.phase) ||
          !Number.isInteger(result.phase_rev) || (result.phase === "FINAL" &&
            (!result.final || !Number.isInteger(result.final.final_rev))) ||
          (mutation.body.action === "begin_final_direct" && (result.phase !== "FINAL" ||
            result.final.entry !== "DIRECT" || result.final.stage === "PODIUM"))) {
        throw new ApiError(502, "Réponse FINAL ambiguë : reprendre la même clé");
      }
      if (mutation.body.action === "begin_final_direct") {
        $("chapter-confirmed").checked = false;
        $("chapter-reason").value = "";
        focusAfter = "final-panel";
      }
      clearRaceOperation(operationStorage, api.url);
      if (mutation.body.action === "resolve_missing") {
        for (const id of mutation.body.hardware_ids) finalSelected.delete(id);
      }
      if (["force_stage", "resolve_missing", "send_final_go", "final_tree"].includes(mutation.body.action)) {
        $("final-confirmed").checked = false;
        $("final-reason").value = "";
      }
    } else if (mutation.path === CATALOG_PATH) {
      if (!catalogMutationResultMatches(result, mutation.body)) throw new Error("Réponse catalogue ambiguë : actualiser avant toute nouvelle opération");
      catalogNotice = `${result.entry.firmware} ${result.entry.status === "qualified" ? `qualifiée (${FIRMWARE_USAGES[result.entry.usage]})` : "révoquée"}.${result.affected_sessions.length ?
        ` Session(s) active(s) contenant cette version, INCHANGÉE(S) : ${result.affected_sessions.map((s) => `${String(s.session_id ?? s).slice(0, 8)} (${s.phase ?? "?"})`).join(" · ")}. Action opérateur requise dans « Appliquer les firmwares qualifiés ».` : ""}`;
      $("catalog-confirmed").checked = false;
      $("catalog-reason").value = "";
    } else if (mutation.path === "/api/quest/admin/session") {
      const application = result?.firmware_application;
      if (typeof result?.session_id !== "string" || result.phase !== "REGISTRATION" ||
          (mutation.body.firmware_profile && (application?.profile !== mutation.body.firmware_profile ||
            !Array.isArray(application.allowlist)))) {
        throw new ApiError(502, "Réponse de création ambiguë : reprendre la même clé");
      }
      if (application) log("info",
        `Profil appliqué : ${FIRMWARE_PROFILES[application.profile].label} · ${application.allowlist.length} firmware(s) qualifié(s)${application.warning ? " · AUCUNE version compatible : READY sera bloqué" : ""}`);
    }
    if (mutation.path === CATALOG_PATH || mutation.path === APPLY_PATH || mutation.path.endsWith("/firmware")) catalogNext = 0;
    log("info", `Opération persistée : ${mutation.path.endsWith("/firmware") ? "qualification firmware confirmée" :
      mutation.path === APPLY_PATH ? "firmwares qualifiés appliqués à la session" :
      mutation.path === CATALOG_PATH ? `catalogue firmware ${mutation.body.action}` : mutation.body.action || "create_session"}`);
    mutation = null;
    lastError = "";
    persistedAt++;
    nextRefresh = 0;
    if (bridge) bridge.nextSnapshot = 0;
    await refresh();
    if (focusAfter) {
      const target = focusAfter;
      focusAfter = "";
      openPanel(target);
    }
  } catch (error) {
    focusAfter = "";
    const uncertainRace = (mutation?.path.startsWith("/api/quest/race/admin/") ||
      mutation?.path === "/api/quest/final/admin/command") &&
      !(error instanceof ApiError);
    if (!uncertainRace && (!(error instanceof ApiError) || !error.retryable)) {
      if (mutation?.path.endsWith("/firmware")) $("firmware-confirmed").checked = false;
      if (mutation?.path === APPLY_PATH) $("apply-confirmed").checked = false;
      if (mutation?.path === CATALOG_PATH) $("catalog-confirmed").checked = false;
        if (mutation?.path.startsWith("/api/quest/race/admin/") ||
          mutation?.path === "/api/quest/final/admin/command") clearRaceOperation(operationStorage, api.url);
      mutation = null;
      nextRefresh = 0;
    }
    throw error;
  } finally { mutating = false; render(); }
}

async function claimPort() {
  if (!navigator.locks) throw new Error("Web Locks requis pour garantir un seul onglet bridge");
  await new Promise((resolve, reject) => {
    navigator.locks.request("enki-quest-gateway", { ifAvailable: true }, async (lock) => {
      if (!lock) { reject(new Error("Un autre onglet possède déjà le bridge")); return; }
      await new Promise((release) => { releaseLock = release; resolve(); });
    }).catch(reject);
  });
}
async function disconnect() {
  if (transport && await transport.close() === false) {
    // Lock and handle stay held: the OS may still own the port.
    render();
    throw new Error(CLOSE_RECOVERY);
  }
  transport = null;
  releaseLock?.();
  releaseLock = null;
  render();
}
async function connect(kind) {
  if (transport || connecting) throw new Error("Gateway déjà ouverte");
  if (kind === "simulator" && !$("test-session").checked) throw new Error("Confirmer une session jetable");
  const count = Number($("sim-count").value);
  if (kind === "simulator" && (!Number.isInteger(count) || count < 1 || count > 70)) {
    throw new Error("Effectif simulateur : entier 1..70");
  }
  connecting = true;
  render();
  try {
    await claimPort();
    simulated = kind === "simulator";
    const received = (message) => bridge.receive(message);
    const failed = (error) => log("error", `USB : ${error.message}`);
    const closed = (confirmed = true) => {
      if (bridge.transport || bridge.state.connected) bridge.detached();
      if (confirmed) { transport = null; releaseLock?.(); releaseLock = null; }
      render();
    };
    transport = simulated ? new GatewaySimulator(received, failed, closed, { count }) :
      new WebSerialTransport(navigator.serial, received, failed, closed, { baudRate: Number($("baud-rate").value) });
    bridge.attach(transport);
    await transport.open(kind === "reconnect");
    lastError = "";
  } catch (error) {
    try { await disconnect(); }
    catch (closeError) { log("error", `USB : ${closeError.message}`); }
    bridge.detached();
    throw error;
  } finally { connecting = false; render(); }
}

function configureClient(url) {
  api = new PocketBase(url, fetch, { diagnostic: networkDiagnostic });
  networkDiagnostic("info", `URL PocketBase effective : ${api.url}`);
  clientVersion++;
  mutation = loadRaceOperation(operationStorage, api.url);
  if (mutation) log("info", "Intention de course restaurée : reprendre explicitement la même clé, jamais une nouvelle commande");
  try { access = new Access(api, storage, (message) => log("info", message)); }
  catch (error) {
    log("error", `Accès locaux indisponibles : ${error.message}. Connexion en mémoire uniquement.`);
    access = new Access(api, null, (message) => log("info", message));
  }
  bridge = new Bridge(api, queue, { log: (level, message) => log(level, message, "bridge"), changed: render });
  realtime?.close();
  realtime = new Realtime(api, () => { nextRefresh = 0; }, (status) => { realtimeState = status; render(); });
  for (const [formId, role] of [["admin-login", "quest_admin"], ["bridge-login", "quest_bridge"]]) {
    const form = $(formId), account = access.accounts[role];
    form.elements.identity.value = account?.email || "";
    form.elements.remember.checked = account?.remember || false;
  }
}

function ensureRealtime() {
  if (!realtime) realtime = new Realtime(api, () => { nextRefresh = 0; },
    (status) => { realtimeState = status; render(); });
}

for (const [formId, role] of [["admin-login", "quest_admin"], ["bridge-login", "quest_bridge"]]) {
  $(formId).elements.remember.onchange = action(() =>
    access?.setRemember(role, $(formId).elements.remember.checked));
  $(formId).onsubmit = action(async () => {
    if (loginBusy) return;
    loginBusy = true;
    render();
    const form = $(formId);
    const identity = form.elements.identity.value;
    const password = form.elements.password.value;
    const remember = form.elements.remember.checked;
    form.elements.password.value = "";
    try {
      if (!queue) throw new Error("IndexedDB indisponible : bridge durable requis");
      const url = baseUrl($("url").value);
      if (!api || api.url !== url) {
        if (api?.tokens.size || transport) throw new Error("Déconnecter avant de changer de serveur");
        configureClient(url);
      }
      form.elements.identity.value = identity;
      form.elements.remember.checked = remember;
      storage?.setItem(URL_KEY, url);
      await access.login(role, identity, password, remember);
      form.elements.remember.checked = remember;
      ensureRealtime();
      lastError = "";
      log("info", `${role} authentifié`);
      await refresh();
    } finally { form.elements.password.value = ""; loginBusy = false; }
  });
}
async function logout(forget = false) {
  if (mutation && !confirm("Une opération est incertaine. Une intention de course sera conservée pour ce serveur et cet onglet. Continuer ?")) return;
  if (forget && !confirm("Effacer emails, jetons et URL mémorisés pour tous les serveurs ? Les événements radio IndexedDB sont conservés et nécessiteront une reconnexion à leur serveur d'origine.")) return;
  await disconnect();
  if (forget) {
    access?.forget();
    for (const formId of ["admin-login", "bridge-login"]) {
      $(formId).reset();
      $(formId).elements.identity.value = "";
      $(formId).elements.password.value = "";
    }
    $("url").value = runtimeUrl;
  } else api?.logout();
  clientVersion++;
  realtime?.close();
  realtime = null;
  realtimeState = "non connecté";
  admin = null; publicState = null;
  if (!mutation?.path.startsWith("/api/quest/race/admin/") &&
      mutation?.path !== "/api/quest/final/admin/command") mutation = null;
  snapshotAt = 0;
  logs.length = 0;
  lastError = "";
  $("preview-result").textContent = "";
  $("devices").replaceChildren();
  log("info", "Comptes déconnectés ; événements locaux conservés pour la même URL");
}
$("logout").onclick = action(() => logout());
$("forget").onclick = action(() => logout(true));
$("connect").onclick = action(() => connect("serial"));
$("reconnect").onclick = action(() => connect("reconnect"));
$("simulate").onclick = action(() => connect("simulator"));
$("baud-rate").onchange = () => { try { storage?.setItem(BAUD_KEY, $("baud-rate").value); } catch { /* memory only */ } };
$("epoch-archive").onclick = action(async () => {
  render();
  if ($("epoch-archive").disabled) throw new Error("Aucune ancienne epoch à archiver ou Gateway non synchronisée");
  const reason = $("epoch-archive-reason").value.trim();
  if (reason.length < 8 || reason.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (!$("epoch-archive-confirmed").checked) throw new Error("Confirmer explicitement l'archivage");
  if (!confirm("Archiver les lignes SHAKE de l'ancienne epoch ? Elles ne seront jamais acquises par le serveur.")) return;
  const count = await bridge.ordered.archiveStale(reason);
  log("info", `Ancienne epoch archivée : ${count} ligne(s) locale(s)`);
  $("epoch-archive-confirmed").checked = false;
  $("epoch-archive-reason").value = "";
});
$("disconnect").onclick = action(disconnect);
$("status").onclick = action(() => transport.send({ v: 1, t: "HOST_STATUS" }));
$("resume").onclick = action(() => bridge.resume());
$("replay").onclick = action(() => {
  if (confirm("Réémettre les commandes sans ACK métier, avec leurs IDs existants ?")) bridge.replayOutbox();
});
$("refresh").onclick = action(refresh);
$("next-action").onclick = action(async (event) => {
  render();
  if (recommendation.target) {
    const target = $(recommendation.target);
    if (!target.disabled) await target.onclick(event);
  } else openPanel(recommendation.panel);
});
$("copy-journal").onclick = action(async () => {
  const filter = $("filter").value;
  await navigator.clipboard.writeText(logs.filter((entry) => !filter || entry.level === filter)
    .map((entry) => `${entry.at} [${entry.level}] ${entry.message}${entry.count ? ` (x${entry.count})` : ""}`).join("\n"));
});
document.querySelectorAll('a[href^="#"]').forEach((link) => {
  link.onclick = (event) => { event.preventDefault(); openPanel(link.getAttribute("href").slice(1)); };
});
$("filter").onchange = renderJournal;
$("pause-journal").onchange = renderJournal;
$("acknowledge-error").onclick = action(() => { lastError = ""; lastBridgeError = ""; });
$("retry-mutation").onclick = async (event) => {
  const name = mutation?.path.startsWith("/api/quest/race/admin/") ?
    mutation.body.action === "replay" ? "prepare" : mutation.body.action : null;
  return (RACE_ACTION_LABELS[name] ? raceAction(name, performMutation) : action(performMutation))(event);
};
$("firmware-reason").oninput = () => { $("firmware-confirmed").checked = false; render(); };
$("firmware-confirmed").onchange = render;
$("firmware-revoke").onclick = action(() => {
  render();
  if ($("firmware-revoke").disabled) throw new Error("Qualification indisponible");
  firmwareSelection.clear();
  $("firmware-confirmed").checked = false;
});
$("firmware-apply").onclick = action(async () => {
  render();
  if ($("firmware-apply").disabled) throw new Error("Sélection, motif et confirmation explicite requis ; vérifier les preuves serveur");
  const command = firmwareQualificationCommand(admin, [...firmwareSelection],
    $("firmware-reason").value, $("firmware-confirmed").checked);
  if (confirm(`${command.body.allowlist.length ? `Qualifier uniquement : ${command.body.allowlist.join(" · ")}` :
    "Révoquer TOUTES les qualifications firmware"} ?\nMotif : ${command.body.reason}\nAucune qualification matérielle n'est déduite de HELLO, aucun passage forcé à READY.`)) {
    await mutate(command.path, command.body);
    $("firmware-confirmed").checked = false;
    $("firmware-reason").value = "";
  }
});
$("firmware-profile").onchange = () => {
  applyProfile = $("firmware-profile").value;
  applySelection = new Set(eligibleFor(applyProfile).map((entry) => entry.firmware));
  $("apply-confirmed").checked = false;
  $("apply-replace").checked = false;
  render();
};
for (const id of ["apply-reason", "catalog-firmware", "catalog-reason"]) {
  $(id).oninput = () => { $(id.startsWith("apply") ? "apply-confirmed" : "catalog-confirmed").checked = false; render(); };
}
$("catalog-usage").onchange = () => { $("catalog-confirmed").checked = false; render(); };
for (const id of ["apply-confirmed", "apply-replace", "catalog-confirmed"]) $(id).onchange = render;
$("apply-firmware").onclick = action(async () => {
  render();
  if ($("apply-firmware").disabled) throw new Error("Profil, sélection, motif et confirmations explicites requis");
  const command = catalogApplicationCommand(admin, applyProfile, [...applySelection], $("apply-replace").checked,
    $("apply-reason").value, $("apply-confirmed").checked);
  const previous = admin.firmware_qualification.allowlist || [];
  if (confirm(`Appliquer à la session ${admin.session_id.slice(0, 8)} le profil « ${FIRMWARE_PROFILES[command.body.profile].label} » :\n${command.body.allowlist.join(" · ")}\n${command.body.replace_existing ? `REMPLACE la liste actuelle : ${previous.join(" · ")}\n` : ""}Motif : ${command.body.reason}\nAucun ACK, preuve radio ni READY n'est écrit.`)) {
    await mutate(command.path, command.body);
  }
});
for (const [id, name] of [["catalog-qualify", "qualify"], ["catalog-revoke", "revoke"]]) {
  $(id).onclick = action(async () => {
    render();
    if ($(id).disabled) throw new Error("Version exacte, usage, motif et confirmation explicite requis");
    const command = catalogMutationCommand(catalog, name, $("catalog-firmware").value, $("catalog-usage").value,
      $("catalog-reason").value, $("catalog-confirmed").checked);
    if (confirm(name === "qualify" ?
      `Qualifier « ${command.body.firmware} » (${FIRMWARE_USAGES[command.body.usage]}) dans le catalogue global ?\nMotif : ${command.body.reason}\nAucune session n'est modifiée : appliquer ensuite explicitement.` :
      `Révoquer « ${command.body.firmware} » du catalogue global ?\nMotif : ${command.body.reason}\nLes sessions en cours ne sont PAS réécrites : elles seront signalées.`)) {
      await mutate(command.path, command.body);
    }
  });
}
const RACE_ACTION_LABELS = { open: "Ouverture du championnat", prepare: "Préparation du duel",
  start: "Lancement de la course", cancel: "Annulation de la tentative", reissue_idle: "Réémission des IDLE" };
// Result of the operator's own race command, shown next to the buttons whatever the bridge logs.
function raceAction(name, handler) {
  return action(async (event) => {
    const label = RACE_ACTION_LABELS[name];
    const at = () => new Date().toLocaleTimeString();
    const persistedBefore = persistedAt;
    try {
      const sent = await handler(event);
      raceNotice = sent === false ? { at: at(), ok: null, text: `${label} : annulée par l'opérateur, aucune requête envoyée.` } :
        { at: at(), ok: true, text: `${label} : acceptée par le serveur.${name === "prepare" ? " Attendre les ACK ACTIVE puis le verdict READY." : ""}` };
    } catch (error) {
      raceNotice = { at: at(), ok: false, text: persistedAt !== persistedBefore ?
        `${label} : acceptée par le serveur, mais actualisation échouée (${error.message}). Ne pas relancer : attendre le snapshot.` :
        mutation ?
        `${label} : résultat incertain (${error.message}). Utiliser « Reprendre » (même clé) ; ne pas relancer une nouvelle action.` :
        `${label} : refusée — ${error.message}` };
      throw error;
    }
  });
}
for (const [id, name, question] of [
  ["race-open", "open", "Ouvrir le championnat et figer les bonus Challenge 1 ? Aucun duel ne sera lancé automatiquement."],
  ["race-prepare", "prepare", "Préparer cette rencontre officielle ? Seuls ses participants recevront RACE_SET ACTIVE."],
  ["race-start", "start", "Lancer la course READY pour 90 secondes officielles ? Aucun GAME_START ne sera envoyé."],
]) {
  $(id).onclick = raceAction(name, async () => {
    render();
    if ($(id).disabled) {
      throw new Error(id === "race-prepare" && prepareBlockers.length ? `indisponible : ${prepareBlockers.join(" · ")}` :
        "Action indisponible : vérifier le snapshot et les preuves serveur");
    }
    const command = raceCommand(admin, name, $("race-fixture").value);
    const fixture = admin.race?.calendar.find((f) => f.fixture_id === command.body.fixture_id);
    const teams = fixture ? [fixture.team_a, fixture.team_b] :
      admin.race?.duel?.lanes.map((l) => l.team_id) || [];
    const context = teams.map((id) => admin.teams.find((t) => t.team_id === id)?.team_name || id).join(" / ");
    const text = name === "open" && admin.championship_entry ?
      "Ouvrir le championnat ? Challenge 1 ignoré : bonus initiaux à zéro. Aucun duel ne sera lancé automatiquement." : question;
    if (confirm(`${text}${context ? `\n${context}${command.body.action === "replay" ? " · nouvelle tentative de rejeu" : ""}` : ""}`)) {
      await mutate(command.path, command.body);
      return true;
    }
    return false;
  });
}
$("word-close-reason").oninput = () => { $("word-close-confirmed").checked = false; render(); };
$("word-close-confirmed").onchange = render;
$("word-close").onclick = action(async () => {
  render();
  if ($("word-close").disabled) throw new Error("Clôture indisponible : motif, confirmation et snapshot frais requis");
  const command = wordClosureCommand(admin, $("word-close-reason").value,
    $("word-close-confirmed").checked);
  const validated = admin.teams.filter((team) => team.word_validated).length;
  const notCompleted = admin.teams.filter((team) => !team.word_validated).length;
  if (confirm(`Terminer le Challenge 1 maintenant ?\n${validated} équipe(s) validée(s), ${notCompleted} non terminée(s).\nLes équipes non terminées restent au championnat avec 0 bonus. Les validations tardives seront refusées.\nMotif : ${command.body.reason}\nLe championnat ne sera pas ouvert et aucun duel ne démarrera automatiquement.`)) {
    await mutate(command.path, command.body);
  }
});
$("race-fixture").onchange = render;
$("final-reason").oninput = () => { $("final-confirmed").checked = false; render(); };
$("final-confirmed").onchange = render;
$("final-target").onchange = render;
const finalBody = (actionName, extra = {}) => ({
  session_id: admin.session_id,
  expected_phase_rev: admin.phase_rev,
  expected_final_rev: admin.final.final_rev,
  action: actionName,
  ...extra,
});
$("final-begin").onclick = action(async () => {
  render();
  if ($("final-begin").disabled) throw new Error("Championnat terminé et snapshot frais requis");
  if (confirm("Démarrer le final ? Les affectations sont figées et les résultats du championnat restent inchangés.")) {
    await mutate("/api/quest/final/admin/command", {
      session_id: admin.session_id, expected_phase_rev: admin.phase_rev, action: "begin_final",
    });
  }
});
$("final-advance").onclick = action(async () => {
  render();
  if ($("final-advance").disabled) throw new Error("Étape suivante non autorisée ou participants manquants");
  if (confirm(`Avancer vers ${FINAL_STAGES[FINAL_STAGES.indexOf(admin.final.stage) + 1]} ?`)) {
    await mutate("/api/quest/final/admin/command", finalBody("advance_stage"));
  }
});
$("final-force").onclick = action(async () => {
  render();
  if ($("final-force").disabled) throw new Error("Étape suivante, motif et confirmation explicite requis");
  const reason = $("final-reason").value.trim(), stage = $("final-target").value;
  if (confirm(`Forcer ${stage} ? Motif : ${reason}`)) await mutate("/api/quest/final/admin/command",
    finalBody("force_stage", { stage, reason, confirmed: true }));
});
$("final-replay").onclick = action(async () => {
  if (confirm("Rejouer uniquement l’effet visuel CC, sans modifier la progression ?")) {
    await mutate("/api/quest/final/admin/command", finalBody("replay_cc_effect"));
  }
});
$("final-orient-reemit").onclick = action(async () => {
  if (confirm("Réémettre FINAL_ORIENT ? Cela ne confirme aucune validation Buddy.")) {
    await mutate("/api/quest/final/admin/command", finalBody("reemit_final_orient"));
  }
});
$("final-go").onclick = action(async () => {
  render();
  if ($("final-go").disabled) throw new Error("Finaliser le compte à rebours, saisir un motif et confirmer");
  const reason = $("final-reason").value.trim();
  if (confirm(`Déclencher FINAL_GO maintenant ? Motif : ${reason}`)) await mutate(
    "/api/quest/final/admin/command", finalBody("send_final_go", { reason, confirmed: true }));
});
$("final-go-reemit").onclick = action(async () => {
  if (confirm("Réémettre le même FINAL_GO et la même révision ? Aucune réception individuelle n’est présumée.")) {
    await mutate("/api/quest/final/admin/command", finalBody("reemit_final_go"));
  }
});
$("final-tree").onclick = action(async () => {
  render();
  if ($("final-tree").disabled) throw new Error("Passage au sapin indisponible : étape finale, motif et confirmation requis");
  const reason = $("final-reason").value.trim();
  if (confirm(`Diffuser FINAL_TREE ? Motif : ${reason}`)) await mutate(
    "/api/quest/final/admin/command", finalBody("final_tree", { reason, confirmed: true }));
});
$("final-resolve").onclick = action(async () => {
  render();
  if ($("final-resolve").disabled) throw new Error("Sélectionner les manquants, saisir un motif et confirmer");
  const reason = $("final-reason").value.trim(), hardware_ids = [...finalSelected];
  if (confirm(`Résoudre ${hardware_ids.length} Buddy(s) comme manquants ? Aucun événement ne sera créé et V ne changera pas. Motif : ${reason}`)) {
    await mutate("/api/quest/final/admin/command", finalBody("resolve_missing", {
      hardware_ids, reason, confirmed: true,
    }));
  }
});
$("race-cancel").onclick = raceAction("cancel", async () => {
  render();
  if ($("race-cancel").disabled) throw new Error("Aucune tentative active annulable");
  const reason = $("race-cancel-reason").value.trim();
  if (reason.length < 8 || reason.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (!$("race-cancel-confirmed").checked) throw new Error("Confirmer explicitement l'annulation");
  const command = raceCommand(admin, "cancel");
  if (!confirm("Annuler cette tentative sans points ? Rejeu uniquement après tous les ACK IDLE.")) return false;
  await mutate(command.path, { ...command.body, reason, confirmed: true });
  $("race-cancel-confirmed").checked = false;
  $("race-cancel-reason").value = "";
  return true;
});
$("race-reissue").onclick = raceAction("reissue_idle", async () => {
  render();
  if ($("race-reissue").disabled) throw new Error("Aucun IDLE manquant hors tentative active");
  const reason = $("race-reissue-reason").value.trim();
  if (reason.length < 8 || reason.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (!$("race-reissue-confirmed").checked) throw new Error("Confirmer explicitement la réémission");
  const command = raceCommand(admin, "reissue_idle");
  if (!confirm("Remplacer les commandes IDLE non confirmées par de nouvelles commandes ? Les anciens ACK ne compteront plus.")) return false;
  await mutate(command.path, { ...command.body, reason, confirmed: true });
  $("race-reissue-confirmed").checked = false;
  $("race-reissue-reason").value = "";
  return true;
});
$("create").onclick = action(async () => {
  const channel = Number($("channel").value);
  if (!Number.isInteger(channel) || channel < 1 || channel > 11) throw new Error("Canal 1..11 requis");
  const firmware_profile = selectedProfile();
  if (confirm(`Créer une session sur le canal ${channel}, profil « ${FIRMWARE_PROFILES[firmware_profile].label} » ?`)) {
    await mutate("/api/quest/admin/session", { channel, firmware_profile });
  }
});
for (const id of ["profile-physical", "profile-virtual"]) $(id).onchange = render;
for (const id of Object.values(CHAPTER_INPUTS)) $(id).onchange = () => { $("chapter-confirmed").checked = false; render(); };
$("chapter-reason").oninput = () => { $("chapter-confirmed").checked = false; render(); };
$("chapter-confirmed").onchange = render;
$("chapter-start").onclick = action(async (event) => {
  render();
  if ($("chapter-start").disabled) throw new Error(`Départ indisponible : ${$("chapter-status").textContent}`);
  const chapter = chapterChoice();
  if (chapter === "CHALLENGE_1") return $("start").onclick(event);
  const command = startChapterCommand(admin, chapter, $("chapter-reason").value, $("chapter-confirmed").checked);
  const question = chapter === "FINAL" ?
    `Préparer le final maintenant ? Challenge 1 et championnat seront ignorés définitivement, sans podium ni classement. Motif : ${command.body.reason}` :
    `Accéder au championnat maintenant ? Le Challenge 1 sera ignoré définitivement : aucun mot validé, bonus à zéro. Motif : ${command.body.reason}`;
  if (confirm(question)) await mutate(command.path, command.body);
});
for (const [id, name, question] of [
  ["close", "close_registration", "Clôturer et retenir tous les appareils inscrits ? Minimum 4, maximum 70 participants."],
  ["assign", "create_assignments", "Figer définitivement le plan serveur et envoyer les affectations ?"],
  ["start", "start_game", "Démarrer le jeu pour tous les appareils retenus et confirmés ?"],
]) {
  $(id).onclick = action(async () => {
    if (confirm(question)) await mutate("/api/quest/admin/transition", {
      session_id: admin.session_id, expected_phase_rev: admin.phase_rev, action: name,
    });
  });
}
$("force-start").onclick = action(async () => {
  const reason = $("force-reason").value.trim();
  if (reason.length < 8 || reason.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (!$("force-confirmed").checked) throw new Error("Confirmer explicitement les ACK manquants");
  if (confirm(`Démarrer avec ${retained().length - confirmed().length} ACK manquant(s) ? Aucun ACK ne sera fabriqué. Les affectations restent figées.`)) {
    await mutate("/api/quest/admin/transition", {
      session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
      action: "force_start_game", reason, confirmed: true,
    });
    $("force-confirmed").checked = false;
    $("force-reason").value = "";
  }
});
$("toggle-qr").onclick = action(async () => {
  await mutate("/api/quest/admin/transition", {
    session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
    action: "set_qr_visibility", visible: !admin.qr_visible,
  });
});
$("preview").onclick = action(async () => {
  const plan = await api.request(`/api/quest/admin/assignment-preview?session_id=${admin.session_id}`, { role: "quest_admin" });
  $("preview-result").textContent = plan.teams.map((team) =>
    `${teamOptionLabel(team)} (${team.team_id}) #${team.color} : ${team.size} membres — ${team.word}`).join(" | ") + " — prévisualisation privée serveur, non figée.";
});
$("archive").onclick = action(async () => {
  const reason = $("archive-reason").value.trim();
  if (reason.length < 8 || reason.length > 240) throw new Error("Motif : 8 à 240 caractères");
  if (confirm("Clôturer cette session et libérer les Buddies ? Attente des ACK, au maximum 20 secondes. Les absents seront récupérés automatiquement.")) {
    await mutate("/api/quest/admin/transition", {
      session_id: admin.session_id, expected_phase_rev: admin.phase_rev, action: "archive_session", reason,
    });
  }
});
$("reboot-buddies").onclick = action(async () => {
  const hardware = $("reboot-target").value.trim();
  if (hardware !== "*" && !/^[0-9a-f]{16}$/.test(hardware)) throw new Error("Cible : * ou identité hexadécimale de 16 caractères");
  if (confirm(`Redémarrer ${hardware === "*" ? "TOUS les Buddies" : hardware} de cette session ? L'état local en RAM sera perdu, la synchronisation serveur reprendra automatiquement.`)) {
    await mutate("/api/quest/admin/command", {
      session_id: admin.session_id, expected_phase_rev: admin.phase_rev,
      action: "reboot_buddies", hardware_id: hardware, confirmed: true,
    });
  }
});
$("export-diagnostics").onclick = action(async () => {
  if (!bridge) throw new Error("Diagnostic indisponible : initialisation du bridge en cours");
  const race = raceModel(admin, snapshotAt);
  const report = JSON.stringify({
    ...bridge.diagnostics(),
    observed: { session_id: publicState?.session?.session_id ?? null,
      registered: publicState?.counts?.registered ?? null,
      online: publicState?.counts?.online ?? null,
      snapshot_age_ms: snapshotAt ? Math.max(0, Date.now() - snapshotAt) : null },
    business: admin ? {
      assignment_expected: retained().length, assignment_received: confirmed().length,
      start_expected: retained().length,
      start_received: retained().filter((device) => admin.assignment_rev > 0 &&
        device.game_start_ack_rev === admin.assignment_rev).length,
    } : null,
    race: admin?.race ? {
      championship_revision: admin.race.snapshot_revision,
      championship_state: admin.race.championship_state,
      duel_id: admin.race.duel?.id ?? null, duel_state: admin.race.duel?.state ?? null,
      readiness: admin.race.private?.readiness ?? null,
      active_acknowledged: race.acknowledged,
      active_expected: race.members.length,
      idle_pending: race.pendingIdle.length,
      prepare_transport: admin.race.private?.prepare_transport ?? null,
      prepare_transport_detail: admin.race.private?.prepare_transport_detail ?? null,
      ingress: admin.race.private?.ingress ? (({ gb, lease_until, health_at, compatible, lost, lost_baseline, baseline_at, last_r, high_r, rearm, incident }) => ({
        gb, lease_remaining_ms: lease_until - Date.parse(admin.race.server_now),
        health_age_ms: Date.parse(admin.race.server_now) - health_at, compatible, lost,
        lost_baseline: lost_baseline ?? 0, baseline_at: baseline_at ?? null, last_r, high_r,
        rearm: rearm ?? null, incident: incident ?? null }))(admin.race.private.ingress) : null,
      transport_status: transportStatus,
      last_action: raceNotice,
    } : null,
    browser: {
      user_agent: navigator.userAgent, online: navigator.onLine, visibility: document.visibilityState,
      // h2/h3 vs http/1.1 matters: HTTP/1.1 shares 6 connections per host between SSE, presence and bridge lanes.
      protocols: [...new Set((globalThis.performance?.getEntriesByType?.("resource") || [])
        .filter((entry) => (api?.url || runtimeUrl) && entry.name.startsWith(api?.url || runtimeUrl)).map((entry) => entry.nextHopProtocol || "?"))],
    },
    last_bridge_error: lastBridgeError || null,
  }, null, 2);
  $("diagnostic-export").hidden = false;
  $("diagnostic-export").value = report;
  await navigator.clipboard.writeText(report);
  log("info", "Diagnostic copié, sans jetons, mots attendus ni contenu des affectations");
});
document.addEventListener("selectionchange", () => {
  if (!selectingText()) { render(); renderJournal(); }
});
window.addEventListener("beforeunload", (event) => {
  if (transport || mutation || bridge?.state.pending) { event.preventDefault(); event.returnValue = ""; }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && transport) log("error", "Onglet masqué : risque de suspension navigateur, garder la régie visible");
  if (!document.hidden) {
    nextRefresh = 0;
    bridge?.requalify("retour au premier plan");
  }
});
// Timers may have been frozen (background, sleep, captive portal): requalify against the server.
window.addEventListener("online", () => { nextRefresh = 0; bridge?.requalify("reprise réseau"); });
window.addEventListener("pageshow", (event) => { if (event.persisted) { nextRefresh = 0; bridge?.requalify("page restaurée"); } });

try {
  runtimeUrl = await loadConfig();
  $("url").value = runtimeUrl;
  networkDiagnostic("info", `Configuration runtime PocketBase : ${runtimeUrl}`);
} catch (error) {
  networkDiagnostic("error", `${error.message}. Aucun serveur de secours implicite.`);
}
try {
  storage = window.localStorage;
  $("url").value = configuredUrl(runtimeUrl, storage.getItem(URL_KEY), (message) => log("info", message));
  const baud = storage.getItem(BAUD_KEY);
  if (BAUD_RATES.includes(Number(baud))) $("baud-rate").value = baud;
} catch (error) {
  storage = null;
  $("url").value = runtimeUrl;
  log("error", `Stockage des accès indisponible : ${error.message}. Connexion en mémoire uniquement.`);
}
try {
  queue = await DurableQueue.open();
  const items = await queue.all();
  list("queue-items", items.slice(0, 100).map((item) => `${item.body.t} : ${item.error || "en attente"} — ${item.target}`));
} catch (error) { log("error", `Stockage local indisponible : ${error.message}`); }
try {
  operationStorage = window.sessionStorage;
} catch (error) {
  log("error", `Stockage de reprise course indisponible : ${error.message}`);
}
try {
  loginBusy = true;
  configureClient(baseUrl($("url").value));
  render();
  if (!queue) throw new Error("IndexedDB indisponible : reprise des comptes suspendue");
  await access.restore();
  await refresh();
} catch (error) { log("error", `Reprise des accès : ${error.message}`); }
finally { loginBusy = false; }
$("capabilities").textContent = !isSecureContext ? "Contexte non sécurisé : ouvrir en HTTPS ou sur localhost." :
  navigator.serial ? "WebSerial disponible. Un geste utilisateur peut être requis pour reconnecter. Fermer moniteur série / PlatformIO avant connexion." :
    "WebSerial indisponible : utiliser Chrome / Edge desktop. Le simulateur reste accessible.";
render();
setInterval(() => {
  access?.expire();
  bridge?.tick().catch((error) => { log("error", error.message); render(); });
  const update = async () => {
    if (updating) return;
    updating = true;
    try {
      if (Date.now() >= nextRefresh) {
        nextRefresh = Date.now() + (admin?.race ? 1000 : 3000);
        await refresh();
        if (queue) list("queue-items", (await queue.all()).slice(0, 100).map((item) =>
          `${item.body.t} ${item.body.frame?.h || item.body.id} — ${item.blocked ? "BLOQUÉ" : "en attente"} #${item.attempts} : ${item.error || "en attente de POST serveur (pas un échec)"} (${item.target})`));
      }
      render();
    } finally { updating = false; }
  };
  update().catch((error) => { log("error", error.message); render(); });
}, 100);
