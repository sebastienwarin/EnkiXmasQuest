import { loadPocketBaseUrl, QuestApi } from "./quest-client.mjs";
import { renderTeamIdentity, teamOptionLabel } from "../admin/team-identity.mjs";

const $ = (id) => document.getElementById(id);
const phaseLabels = {
  REGISTRATION: "Inscription des Buddies",
  ASSIGNMENT: "Préparation des équipes",
  STARTED: "Découverte des indices",
  WORD: "Les mots sont ouverts",
  SEQUENCE: "La Course des Traîneaux · préparation",
  FINAL: "Final collectif — à venir",
  CELEBRATION: "Célébration — à venir",
};
let api;
let snapshot;
let capability;
let teamState;
let refreshing = false;
let submitting = false;
let closeRealtime = () => {};

// Public S1 field: a direct start means Challenge 1 never ran, so never claim it ended.
function wordClosedText() {
  const chapter = snapshot?.session?.start_chapter;
  if (chapter === "CHALLENGE_2") return "Le Challenge 1 n’est pas joué dans cette session. Préparez-vous pour la Course des Traîneaux !";
  if (chapter === "FINAL") return "Le Challenge 1 n’est pas joué dans cette session. Le final collectif se prépare !";
  return "Le mot secret est terminé. Préparez-vous pour la Course des Traîneaux !";
}

function message(element, text, kind = "") {
  element.textContent = text;
  element.className = `notice ${kind}`.trim();
}

function savedCapability() {
  try { return JSON.parse(sessionStorage.getItem("enki-team-access") || "null"); }
  catch { return null; }
}

function persistCapability(value) {
  capability = value;
  if (value) sessionStorage.setItem("enki-team-access", JSON.stringify(value));
  else sessionStorage.removeItem("enki-team-access");
}

function renderTeams() {
  const select = $("team-select");
  const previous = capability && capability.sessionId === snapshot?.session?.session_id
    ? capability.color : select.value;
  const teams = snapshot?.session ? snapshot.teams || [] : [];
  const placeholder = snapshot?.session ? "Choisis ta couleur…" :
    snapshot ? "En attente du lancement…" : "Chargement des équipes…";
  select.replaceChildren(new Option(placeholder, ""));
  for (const team of teams) {
    const option = new Option(teamOptionLabel(team), team.color);
    select.append(option);
  }
  select.value = teams.some((team) => team.color === previous) ? previous : "";
  select.disabled = !teams.length;
}

function render() {
  const session = snapshot?.session;
  const phase = session?.phase;
  const waiting = !!snapshot && !session;
  $("phase").textContent = phaseLabels[phase] || (session ? `Phase ${phase}` :
    waiting ? "🎄 La quête n'a pas encore commencé !" : "Connexion au jeu…");
  $("waiting-message").hidden = !waiting;
  renderTeams();
  const wordOpen = phase === "WORD";
  const selectedTeam = (snapshot?.teams || []).find((team) => team.color === $("team-select").value);
  const activeTeam = capability?.sessionId === session?.session_id ? teamState?.team : null;
  const visibleTeam = activeTeam || selectedTeam;
  const wordClosedWithoutValidation = phase === "SEQUENCE" && !!visibleTeam &&
    visibleTeam?.word_validated !== true;
  renderTeamIdentity($("selected-team"), selectedTeam);
  renderTeamIdentity($("active-team"), teamState?.team);
  const mayReconnect = wordOpen || phase === "SEQUENCE" || selectedTeam?.word_validated === true;
  $("join").disabled = !mayReconnect || !selectedTeam || submitting;
  $("join").textContent = selectedTeam?.word_validated && !wordOpen
    ? "Retrouver ma victoire" : wordOpen || !session ? "Rejoindre l’équipe" : "Voir mon équipe";
  $("word-closed-message").hidden = !wordClosedWithoutValidation;
  $("word-closed-message").textContent = wordClosedWithoutValidation ? wordClosedText() : "";

  const activeCapability = !!capability?.sessionId && !!teamState?.team &&
    capability.sessionId === (teamState?.session_id || session?.session_id);
  const won = activeCapability && teamState.team.word_validated === true;
  $("brand").hidden = won;
  $("team-picker").hidden = activeCapability;
  $("team-nav").hidden = !activeCapability;
  $("change-team").disabled = submitting;
  renderTeamIdentity($("nav-team"), activeCapability ? teamState.team : null);
  $("submission-card").hidden = won || !activeCapability || !wordOpen;
  $("closed-card").hidden = won || !activeCapability || wordOpen;
  renderTeamIdentity($("closed-team"), activeCapability && !won ? teamState.team : null);
  const skippedWord = ["CHALLENGE_2", "FINAL"].includes(session?.start_chapter);
  $("closed-title").textContent = skippedWord ? "Challenge 1 non joué" : "Le mot secret est terminé";
  $("closed-text").textContent = skippedWord ? wordClosedText() :
    "Aucune nouvelle proposition n’est acceptée. Préparez-vous pour la Course des Traîneaux !";
  $("victory").hidden = !won;
  $("team-shell").classList.toggle("victorious", won);
  if (won) {
    renderTeamIdentity($("victory-team"), teamState.team);
  } else {
    $("word").disabled = submitting;
    $("submit").disabled = submitting;
  }
}

async function refresh() {
  if (!api || refreshing) return;
  refreshing = true;
  try {
    const next = await api.publicSnapshot();
    const previousSessionId = snapshot?.session?.session_id || teamState?.session_id ||
      capability?.sessionId;
    snapshot = next;
    if (next.session?.session_id && previousSessionId &&
        previousSessionId !== next.session.session_id) {
      persistCapability(null);
      teamState = null;
      $("word").value = "";
    }
    const stored = savedCapability();
    if (!capability && stored && (!next.session ||
        stored.sessionId === next.session.session_id)) capability = stored;
    if (next.session && capability?.sessionId !== next.session.session_id) {
      persistCapability(null);
      teamState = null;
    } else if (capability) {
      const token = capability.token;
      try {
        const state = await api.teamSnapshot(token);
        // The operator may have switched team while this read was in flight.
        if (capability?.token === token) teamState = state;
      } catch (error) {
        if (capability?.token !== token) {
          // Stale answer for a team the user already left.
        } else if (error.status === 401 || error.status === 404) {
          persistCapability(null);
          teamState = null;
          message($("team-status"), "Accès d’équipe expiré. Rejoins à nouveau ton équipe.", "error");
        } else if (error.status === 409) {
          persistCapability(null);
          teamState = null;
        } else {
          message($("team-status"), `Impossible de relire l’équipe : ${error.message}`, "error");
        }
      }
    }
    $("connection").textContent = "Synchronisé avec PocketBase";
    render();
  } catch (error) {
    $("connection").textContent = `Synchronisation indisponible : ${error.message}`;
    render();
  } finally {
    refreshing = false;
  }
}

$("join").addEventListener("click", async () => {
  const color = $("team-select").value;
  const sessionId = snapshot?.session?.session_id;
  const selectedTeam = snapshot?.teams?.find((team) => team.color === color);
  if (!api || !sessionId || !color || (!["WORD", "SEQUENCE"].includes(snapshot.session.phase) &&
      !selectedTeam?.word_validated)) return;
  $("join").disabled = true;
  message($("team-status"), "Connexion à l’équipe…");
  try {
    const result = await api.teamAccess(sessionId, color);
    persistCapability({ sessionId, color, token: result.token, expiresAt: result.expires_at });
    teamState = await api.teamSnapshot(result.token);
    message($("team-status"), `Connecté à l’équipe ${teamState.team.team_id}.`);
    render();
  } catch (error) {
    message($("team-status"), `Accès refusé : ${error.message}`, "error");
    render();
  }
});

$("team-select").addEventListener("change", render);

$("change-team").addEventListener("click", () => {
  if (submitting) return;
  // Local display preference only: server-side team results are never touched.
  persistCapability(null);
  teamState = null;
  sessionStorage.removeItem("enki-team-pending-word");
  $("word").value = "";
  $("team-select").value = "";
  message($("team-status"), "");
  message($("word-status"), "");
  render();
  $("team-select").focus();
});

$("word").addEventListener("input", () => {
  sessionStorage.removeItem("enki-team-pending-word");
});

$("word-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitting || !capability || !teamState) return;
  if (snapshot?.session?.phase !== "WORD" || teamState.team?.word_validated) {
    message($("word-status"), wordClosedText(), "error");
    render();
    return;
  }
  const word = $("word").value.trim().toUpperCase();
  if (!/^[A-Z]{1,7}$/.test(word)) {
    message($("word-status"), "Saisis un mot de 1 à 7 lettres, sans espace.", "error");
    $("word").focus();
    return;
  }
  let pending;
  try { pending = JSON.parse(sessionStorage.getItem("enki-team-pending-word") || "null"); }
  catch { pending = null; }
  if (!pending || pending.word !== word || pending.token !== capability.token) {
    // The retry key is bound to the team capability so a replay never crosses teams.
    pending = { word, key: crypto.randomUUID(), token: capability.token };
    sessionStorage.setItem("enki-team-pending-word", JSON.stringify(pending));
  }
  submitting = true;
  render();
  message($("word-status"), "Validation côté serveur…");
  try {
    const result = await api.submitWord(capability.token, teamState.session_id,
      teamState.phase_rev, word, pending.key);
    sessionStorage.removeItem("enki-team-pending-word");
    teamState = { ...teamState, team: { ...teamState.team,
      word_validated: result.accepted && result.state === "WORD_VALIDATED" } };
    await refresh();
  } catch (error) {
    if (error.status === 422 && error.code === "INVALID_WORD") {
      sessionStorage.removeItem("enki-team-pending-word");
      message($("word-status"),
        `Ce n’est pas le bon mot.${Number.isInteger(error.attemptsRemaining) ? ` Essais restants : ${error.attemptsRemaining}.` : ""}`,
        "error");
    } else if (error.status === 429) {
      message($("word-status"), "Trop d’essais rapprochés. Attends un peu avant de recommencer.", "error");
    } else if (error.status === 409 && error.code === "INVALID_PHASE") {
      message($("word-status"), wordClosedText(), "error");
    } else {
      message($("word-status"), `Validation non confirmée : ${error.message}. Tu peux réessayer sans créer de validation en double.`, "error");
    }
  } finally {
    submitting = false;
    render();
  }
});

$("refresh").addEventListener("click", refresh);

async function start() {
  try {
    api = new QuestApi(await loadPocketBaseUrl());
    closeRealtime = api.subscribe(refresh, (status) => { $("connection").textContent = status; });
    await refresh();
    window.setInterval(refresh, 15000);
  } catch (error) {
    $("connection").textContent = `Configuration indisponible : ${error.message}`;
  }
}

window.addEventListener("pagehide", () => closeRealtime(), { once: true });
start();
