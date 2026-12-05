import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const sessionId = "00000000-0000-4000-8000-000000000001";

class Element {
  children = [];
  get hidden() { return !!this.isHidden; }
  set hidden(value) { this.isHidden = !!value; }
  textContent = "";
  value = "";
  className = "";
  classList = { toggle: (name, enabled) => { this.className = enabled ? name : ""; } };
  attributes = {};
  setAttribute(name, value) { this.attributes[name] = value; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  listeners = {};
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  async dispatch(type, event = { preventDefault() {} }) {
    for (const handler of this.listeners[type] || []) await handler(event);
  }
  focused = false;
  focus() { this.focused = true; }
}

async function loadTeamPage({
  publicSession = true, validated = true, phase, teamStatus, storage = new Map(), teams, race = null, startChapter,
  publicError,
} = {}) {
  const currentPhase = phase || (validated ? "SEQUENCE" : "WORD");
  const currentState = teamStatus || (validated ? "WORD_VALIDATED" : "WORD_OPEN");
  const elements = new Map([...read("web/team/index.html").matchAll(/id="([^"]+)"/g)]
    .map((match) => [match[1], new Element()]));
  const state = {
    session: publicSession ? { session_id: sessionId,
      phase: currentPhase, phase_rev: 5, ...(startChapter ? { start_chapter: startChapter } : {}) } : null,
    teams: teams || [{ team_id: "T01", team_name: "Équipe Rouge", color: "FF0000", team_shape: "circle",
      word_validated: validated, rank: 1 }],
    race,
  };
  const states = new Map(state.teams.map((team) => [team.color,
    team.color === "FF0000" && !teams ? currentState : team.word_validated ? "WORD_VALIDATED" : "WORD_OPEN"]));
  const tokenFor = (color) => color === "FF0000" ? "team-capability" : `cap-${color}`;
  const calls = { submit: [], access: [] };
  const polling = [];
  let invalidate;
  let uuid = 0;
  const api = {
    failPublic: publicError,
    publicSnapshot: async () => {
      if (api.failPublic) throw api.failPublic;
      return state;
    },
    teamSnapshot: async (token) => {
      const team = state.teams.find((t) => tokenFor(t.color) === token);
      assert.ok(team, `unknown capability ${token}`);
      const phaseNow = state.session?.phase || "ARCHIVED";
      if (!team.word_validated && !["WORD", "SEQUENCE"].includes(phaseNow)) {
        throw Object.assign(new Error("INVALID_PHASE"), { status: 409, code: "INVALID_PHASE" });
      }
      return { session_id: sessionId, phase: phaseNow, phase_rev: 5,
        team: { ...team, state: states.get(team.color) } };
    },
    teamAccess: async (_session, color) => {
      calls.access.push(color);
      return { token: tokenFor(color), expires_at: "later" };
    },
    submitWord: async (token, _session, _rev, word, key) => {
      calls.submit.push({ token, word, key });
      if (api.failSubmit) throw Object.assign(new Error("network"), { status: 0 });
      const team = state.teams.find((t) => tokenFor(t.color) === token);
      team.word_validated = true;
      states.set(team.color, "WORD_VALIDATED");
      return { accepted: true, state: "WORD_VALIDATED" };
    },
    subscribe: (onUpdate) => { invalidate = onUpdate; return () => {}; },
  };
  const source = read("web/admin/team-identity.mjs").replace(/^export /gm, "") +
    read("web/team/app.mjs").replace(/^import .+\r?\n/gm, "");
  const controls = runInNewContext(`${source}\n({ refresh });`, {
    document: {
      createElementNS: () => new Element(),
      getElementById: (id) => { assert.ok(elements.has(id), `missing ${id}`); return elements.get(id); },
    },
    window: { setInterval(callback, delay) { polling.push({ callback, delay }); }, addEventListener() {} },
    sessionStorage: {
      getItem: (key) => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}` },
    QuestApi: class { constructor() { return api; } },
    loadPocketBaseUrl: async () => "https://pb.invalid",
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return { elements, state, storage, refresh: controls.refresh, api, calls, polling, invalidate };
}

test("no active session is a synchronized waiting state, not an error", async () => {
  const page = await loadTeamPage({ publicSession: false, teams: [] });
  assert.deepEqual(visible(page), ["team-picker"]);
  assert.equal(page.elements.get("phase").textContent, "🎄 La quête n'a pas encore commencé !");
  assert.equal(page.elements.get("waiting-message").hidden, false);
  assert.match(read("web/team/index.html"),
    /Reviens sur cette page lorsque l'animateur lancera le jeu\./);
  assert.equal(page.elements.get("team-select").disabled, true);
  assert.equal(page.elements.get("team-select").children[0].text, "En attente du lancement…");
  assert.equal(page.elements.get("join").disabled, true);
  assert.equal(page.elements.get("join").textContent, "Rejoindre l’équipe");
  assert.equal(page.elements.get("connection").textContent, "Synchronisé avec PocketBase");
  assert.equal(page.calls.access.length, 0);
});

test("polling moves from waiting to Step 1 and preserves selection and registration", async () => {
  const page = await loadTeamPage({ publicSession: false, teams: [] });
  assert.equal(page.polling.length, 1);
  assert.equal(page.polling[0].delay, 15000);
  page.state.session = { session_id: sessionId, phase: "WORD", phase_rev: 5 };
  page.state.teams = fresh();
  await page.polling[0].callback();
  assert.deepEqual(visible(page), ["team-picker"]);
  assert.equal(page.elements.get("waiting-message").hidden, true);
  assert.equal(page.elements.get("phase").textContent, "Les mots sont ouverts");
  assert.equal(page.elements.get("team-select").disabled, false);
  assert.equal(page.elements.get("team-select").children[0].text, "Choisis ta couleur…");
  assert.equal(page.elements.get("join").disabled, true);
  page.elements.get("team-select").value = "FF0000";
  await page.elements.get("team-select").dispatch("change");
  await page.invalidate();
  assert.equal(page.elements.get("team-select").value, "FF0000");
  await join(page, "FF0000");
  assert.deepEqual(page.calls.access, ["FF0000"]);
  assert.deepEqual(visible(page), ["team-nav", "submission-card"]);
});

test("an unavailable backend shows a real error and polling recovers to waiting", async () => {
  const page = await loadTeamPage({
    publicSession: false, teams: [], publicError: new Error("HTTP 503"),
  });
  assert.equal(page.elements.get("connection").textContent, "Synchronisation indisponible : HTTP 503");
  assert.equal(page.elements.get("waiting-message").hidden, true);
  assert.equal(page.elements.get("team-select").disabled, true);
  assert.equal(page.elements.get("join").disabled, true);
  page.api.failPublic = null;
  await page.polling[0].callback();
  assert.equal(page.elements.get("waiting-message").hidden, false);
  assert.equal(page.elements.get("connection").textContent, "Synchronisé avec PocketBase");
  page.api.failPublic = new Error("Failed to fetch");
  await page.polling[0].callback();
  assert.equal(page.elements.get("connection").textContent, "Synchronisation indisponible : Failed to fetch");
});

test("a failed team synchronization keeps an explicit error and the selected capability", async () => {
  const storage = new Map([["enki-team-access", JSON.stringify({
    sessionId, color: "FF0000", token: "team-capability",
  })]]);
  const page = await loadTeamPage({ validated: false, storage });
  page.api.teamSnapshot = async () => { throw new Error("HTTP 503"); };
  await page.invalidate();
  assert.equal(page.elements.get("team-status").textContent, "Impossible de relire l’équipe : HTTP 503");
  assert.equal(page.elements.get("team-status").className, "notice error");
  assert.equal(storage.has("enki-team-access"), true);
  assert.deepEqual(visible(page), ["team-nav", "submission-card"]);
});

test("Team restores the server victory after reload and replaces both forms", async () => {
  const storage = new Map([["enki-team-access", JSON.stringify({
    sessionId, color: "FF0000", token: "team-capability",
  })]]);
  const page = await loadTeamPage({ storage });
  assert.equal(page.elements.get("victory").hidden, false);
  assert.equal(page.elements.get("team-picker").hidden, true);
  assert.equal(page.elements.get("submission-card").hidden, true);
  assert.equal(page.elements.get("victory-team").textContent, "Équipe Rouge");
  const mark = page.elements.get("victory-team").children.at(-1);
  assert.equal(mark.attributes.fill, "#FF0000");
  assert.equal(mark.attributes["aria-label"], "rond");
  assert.match(page.elements.get("team-select").children[1].text, /Rouge · rond/);
  assert.match(read("web/team/index.html"), /BRAVO !/);
  assert.match(read("web/team/index.html"), /LE MOT SECRET EST TROUVÉ/);
  assert.match(read("web/team/index.html"), /Épreuve 1 terminée/i);
  assert.match(read("web/team/index.html"), /Gardez vos sapins près de vous/);
  assert.doesNotMatch(read("web/team/app.mjs"), /Active ta guirlande ! La prochaine étape/);
});

test("a validated team can restore victory from its capability after public session closure", async () => {
  const storage = new Map([["enki-team-access", JSON.stringify({
    sessionId, color: "FF0000", token: "team-capability",
  })]]);
  const page = await loadTeamPage({ publicSession: false, storage });
  assert.equal(page.elements.get("victory").hidden, false);
  assert.equal(page.elements.get("submission-card").hidden, true);
  assert.match(page.elements.get("victory-team").textContent, /Équipe Rouge/);
});

test("an unvalidated team never enters victory from cached browser state", async () => {
  const storage = new Map([["enki-team-access", JSON.stringify({
    sessionId, color: "FF0000", token: "team-capability",
  })]]);
  const page = await loadTeamPage({ validated: false, storage });
  assert.equal(page.elements.get("victory").hidden, true);
  assert.equal(page.elements.get("submission-card").hidden, false);
});

test("an unfinished team sees the official closure message after reload without a victory", async () => {
  const storage = new Map([["enki-team-access", JSON.stringify({
    sessionId, color: "FF0000", token: "team-capability",
  })]]);
  const page = await loadTeamPage({
    validated: false, phase: "SEQUENCE", teamStatus: "WORD_NOT_COMPLETED", storage,
  });
  assert.equal(page.elements.get("victory").hidden, true);
  assert.equal(page.elements.get("submission-card").hidden, true);
  assert.equal(page.elements.get("word-closed-message").hidden, false);
  assert.equal(page.elements.get("word-closed-message").textContent,
    "Le mot secret est terminé. Préparez-vous pour la Course des Traîneaux !");
});

test("a new session clears the previous victory and renders the new server identity", async () => {
  const storage = new Map([["enki-team-access", JSON.stringify({
    sessionId, color: "FF0000", token: "team-capability",
  })]]);
  const page = await loadTeamPage({ storage });
  assert.equal(page.elements.get("victory").hidden, false);
  page.state.session = { session_id: "00000000-0000-4000-8000-000000000002", phase: "WORD" };
  page.state.teams = [{ team_id: "T09", team_name: "Équipe Émeraude", color: "00B060",
    team_shape: "diamond", word_validated: false }];
  await page.refresh();
  assert.equal(page.elements.get("victory").hidden, true);
  assert.equal(page.elements.get("team-picker").hidden, false);
  assert.equal(page.elements.get("submission-card").hidden, true);
  assert.equal(storage.has("enki-team-access"), false);
  assert.match(page.elements.get("team-select").children[1].text, /Émeraude · losange/);
});

const rouge = { team_id: "T01", team_name: "Équipe Rouge", color: "FF0000", team_shape: "circle", word_validated: false };
const bleu = { team_id: "T02", team_name: "Équipe Bleue", color: "0000FF", team_shape: "square", word_validated: true, rank: 1 };
const vert = { team_id: "T03", team_name: "Équipe Verte", color: "00B060", team_shape: "diamond", word_validated: false };
const fresh = () => [rouge, bleu, vert].map((team) => ({ ...team }));
const visible = (page) => ["team-picker", "team-nav", "submission-card", "closed-card", "victory"]
  .filter((id) => !page.elements.get(id).hidden);
async function join(page, color) {
  page.elements.get("team-select").value = color;
  await page.elements.get("team-select").dispatch("change");
  assert.equal(page.elements.get("join").disabled, false, `join ${color} allowed`);
  await page.elements.get("join").dispatch("click");
}
async function changeTeam(page) {
  assert.equal(page.elements.get("change-team").disabled, false);
  await page.elements.get("change-team").dispatch("click");
  assert.deepEqual(visible(page), ["team-picker"]);
  assert.equal(page.elements.get("team-select").value, "");
  assert.equal(page.elements.get("team-select").focused, true);
  assert.equal(page.storage.has("enki-team-access"), false);
}

test("Changer d’équipe: before validation, then a winning team, then back, without touching server results", async () => {
  const page = await loadTeamPage({ phase: "WORD", teams: fresh() });
  assert.deepEqual(visible(page), ["team-picker"]);
  await join(page, "FF0000");
  assert.deepEqual(visible(page), ["team-nav", "submission-card"]);
  assert.match(page.elements.get("nav-team").textContent, /Rouge/);
  page.elements.get("word").value = "sapin";
  await changeTeam(page);
  assert.equal(page.elements.get("word").value, "", "typed word is not carried to another team");
  await join(page, "0000FF");
  assert.deepEqual(visible(page), ["team-nav", "victory"], "winning team shows its victory");
  assert.match(page.elements.get("victory-team").textContent, /Bleue/);
  await changeTeam(page);
  assert.equal(page.state.teams.find((t) => t.color === "0000FF").word_validated, true, "victory preserved");
  await join(page, "00B060");
  assert.deepEqual(visible(page), ["team-nav", "submission-card"], "finished -> unfinished shows the form");
  await changeTeam(page);
  await join(page, "0000FF");
  assert.deepEqual(visible(page), ["team-nav", "victory"], "unfinished -> finished shows victory again");
  assert.deepEqual(page.calls.submit, []);
});

test("Changer d’équipe after a victory, then reload and SSE refresh keep the newly chosen team", async () => {
  const teams = fresh();
  const page = await loadTeamPage({ phase: "WORD", teams });
  await join(page, "FF0000");
  page.elements.get("word").value = "rouge";
  await page.elements.get("word-form").dispatch("submit");
  assert.deepEqual(visible(page), ["team-nav", "victory"]);
  await changeTeam(page);
  await join(page, "00B060");
  assert.deepEqual(visible(page), ["team-nav", "submission-card"]);
  const reloaded = await loadTeamPage({ phase: "WORD", teams, storage: page.storage });
  assert.deepEqual(visible(reloaded), ["team-nav", "submission-card"], "reload restores the chosen team");
  assert.match(reloaded.elements.get("nav-team").textContent, /Verte/);
  await reloaded.refresh();
  await reloaded.refresh();
  assert.deepEqual(visible(reloaded), ["team-nav", "submission-card"], "SSE reconnect refresh keeps it");
  await changeTeam(reloaded);
  await join(reloaded, "FF0000");
  assert.deepEqual(visible(reloaded), ["team-nav", "victory"], "the earlier server victory is still there");
});

test("after early Challenge 1 closure and during the championship: state cards, no form, no late submission", async () => {
  const teams = fresh();
  const page = await loadTeamPage({ phase: "SEQUENCE", teams, race: { state: "OPEN" } });
  await join(page, "FF0000");
  assert.deepEqual(visible(page), ["team-nav", "closed-card"]);
  assert.match(page.elements.get("closed-team").textContent, /Rouge/);
  page.elements.get("word").value = "tard";
  await page.elements.get("word-form").dispatch("submit");
  assert.deepEqual(page.calls.submit, [], "no late WORD submission after closure");
  assert.equal(page.state.teams.find((t) => t.color === "FF0000").word_validated, false);
  await changeTeam(page);
  await join(page, "0000FF");
  assert.deepEqual(visible(page), ["team-nav", "victory"]);
  await changeTeam(page);
  await join(page, "00B060");
  assert.deepEqual(visible(page), ["team-nav", "closed-card"]);
  await page.refresh();
  assert.deepEqual(visible(page), ["team-nav", "closed-card"]);
  const winner = await loadTeamPage({ phase: "SEQUENCE", teams, storage: new Map([["enki-team-access",
    JSON.stringify({ sessionId, color: "0000FF", token: "cap-0000FF" })]]) });
  assert.deepEqual(visible(winner), ["team-nav", "victory"], "victory survives reload during the championship");
});

test("a pending retry key is bound to its team and dropped by Changer d’équipe", async () => {
  const page = await loadTeamPage({ phase: "WORD", teams: fresh() });
  await join(page, "FF0000");
  page.api.failSubmit = true;
  page.elements.get("word").value = "rouge";
  await page.elements.get("word-form").dispatch("submit");
  const pending = JSON.parse(page.storage.get("enki-team-pending-word"));
  assert.equal(pending.token, "team-capability");
  assert.equal(page.elements.get("change-team").disabled, false);
  await changeTeam(page);
  assert.equal(page.storage.has("enki-team-pending-word"), false);
  page.api.failSubmit = false;
  await join(page, "00B060");
  page.elements.get("word").value = "rouge";
  await page.elements.get("word-form").dispatch("submit");
  const [first, second] = page.calls.submit;
  assert.notEqual(first.key, second.key, "a team never replays another team's idempotency key");
  assert.equal(second.token, "cap-00B060");
  assert.equal(page.state.teams.find((t) => t.color === "FF0000").word_validated, false);
});

test("S2 direct championship start: Team never claims the secret word ended", async () => {
  const page = await loadTeamPage({ phase: "SEQUENCE", teams: fresh(), startChapter: "CHALLENGE_2" });
  await join(page, "FF0000");
  assert.deepEqual(visible(page), ["team-nav", "closed-card"]);
  assert.equal(page.elements.get("closed-title").textContent, "Challenge 1 non joué");
  assert.match(page.elements.get("closed-text").textContent, /Challenge 1 n’est pas joué.*Course des Traîneaux/);
  assert.doesNotMatch(page.elements.get("closed-text").textContent, /terminé/);
  page.elements.get("word").value = "tard";
  await page.elements.get("word-form").dispatch("submit");
  assert.deepEqual(page.calls.submit, []);
  assert.doesNotMatch(page.elements.get("word-status").textContent, /mot secret est terminé/);
  await changeTeam(page);
  page.elements.get("team-select").value = "00B060";
  await page.refresh();
  assert.equal(page.elements.get("word-closed-message").hidden, false);
  assert.match(page.elements.get("word-closed-message").textContent, /Challenge 1 n’est pas joué/);
});

test("S2 direct final start: no word closure text, no victory, no secret exposed", async () => {
  const page = await loadTeamPage({ phase: "FINAL", teams: fresh(), startChapter: "FINAL" });
  page.elements.get("team-select").value = "FF0000";
  await page.refresh();
  assert.equal(page.elements.get("victory").hidden, true);
  assert.equal(page.elements.get("word-closed-message").hidden, true);
  assert.doesNotMatch(page.elements.get("word-closed-message").textContent, /terminé/);
  assert.equal(page.elements.get("join").disabled, true);
});

test("normal Challenge 1 start keeps the official closure wording", async () => {
  const page = await loadTeamPage({ phase: "SEQUENCE", teams: fresh(), startChapter: "CHALLENGE_1" });
  await join(page, "FF0000");
  assert.equal(page.elements.get("closed-title").textContent, "Le mot secret est terminé");
  assert.match(page.elements.get("closed-text").textContent, /^Aucune nouvelle proposition/);
});

test("Team page exposes no solution and keeps Changer d’équipe reachable on 360 px", () => {
  const html = read("web/team/index.html"), css = read("web/team/style.css"), app = read("web/team/app.mjs");
  assert.match(html, /<button id="change-team"[^>]*type="button"[^>]*>Changer d’équipe<\/button>/);
  assert.match(html, /<nav id="team-nav"[^>]*aria-label=/);
  assert.match(css, /\.secondary-button \{[^}]*min-height: 48px/);
  assert.match(css, /@media \(max-width: 380px\)/);
  assert.doesNotMatch(app, /expected_word|solution|team\.word\b|words?_json/i);
});