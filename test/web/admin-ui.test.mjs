import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Bridge } from "../../web/admin/bridge.mjs";
import { BAUD_RATES, CLOSE_RECOVERY, WebSerialTransport } from "../../web/admin/serial.mjs";
import { ApiError, baseUrl, diagnosticUrl } from "../../web/admin/api.mjs";
import fixtures from "../fixtures/control-center-race.cjs";

class Element {
  children = [];
  textContent = "";
  value = "";
  hidden = false;
  dataset = {};
  elements = { identity: {}, remember: {}, password: {} };
  attributes = {};
  classList = { toggle() {} };
  scrollTop = 0;
  scrollIntoView() { this.scrolled = true; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = value; }
}

async function app({ sessionStorage = new Map(), confirmResult = false, mutateResult,
  catalog = { entries: [], history: [], max_entries: 100 }, context = {} } = {}) {
  const elements = new Map([...readFileSync(new URL("../../web/admin/index.html", import.meta.url), "utf8")
    .matchAll(/id="([^"]+)"/g)].map((match) => [match[1], new Element()]));
  const listeners = new Map(), intervals = [];
  let selected = false, copied = "", requests = 0;
  const confirmations = [];
  const session = { session_id: "00000000-0000-4000-8000-000000000001", phase: "WORD",
    phase_rev: 4, assignment_rev: 1 };
  const snapshot = { ...session, devices: [], teams: [{ team_id: "T01", word: "NOEL",
    team_name: "Équipe Rouge", color: "FF0000", team_shape: "circle",
    state: "ASSIGNED", progress: 0, word_validated: false }], assignments: [] };
  const source = ["team-identity.mjs", "race.mjs", "app.mjs"].map((name) =>
    readFileSync(new URL(`../../web/admin/${name}`, import.meta.url), "utf8")
      .replace(/^export /gm, "").replace(/^import [\s\S]*?;\r?\n/gm, "")).join("\n");
  const mutations = [];
  const controls = await runInNewContext(`(async () => { ${source}
    return { render, refresh, login: () => { api.tokens.set("quest_admin", "test-memory"); },
      snapshot: () => admin,
      setup: (data = {}) => {
        api.tokens.set("quest_admin", "test-memory");
        api.tokens.set("quest_bridge", "test-bridge");
        admin = data.admin ?? admin;
        publicState = data.publicState ?? publicState;
        snapshotAt = data.stale ? 1 : Date.now();
        Object.assign(bridge.state, { connected: true, synced: true, lastHeartbeat: Date.now(), backendAt: Date.now() }, data.state);
        if (data.realtime) realtimeState = data.realtime;
        if (data.error) log("error", data.error);
        if (data.mutation) mutation = data.mutation;
        if (data.mutating !== undefined) mutating = data.mutating;
        if (data.diagnostics) bridge.snapshot = { diagnostics: data.diagnostics };
        if (data.catalog) catalog = data.catalog;
        if (data.lease) Object.assign(bridge.lease, data.lease);
        if (data.bridgeError) bridge.log("error", data.bridgeError);
        render();
      } };
  })()`, {
    document: {
      getElementById: (id) => { assert.ok(elements.has(id), id); return elements.get(id); },
      getSelection: () => ({ isCollapsed: !selected }),
      createElement: () => new Element(), createTextNode: (text) => text,
      createElementNS: () => new Element(),
      querySelectorAll: () => [],
      addEventListener: (name, handler) => listeners.set(name, handler),
    },
    window: { addEventListener() {}, localStorage: { getItem: () => null },
      sessionStorage: { getItem: (key) => sessionStorage.get(key), setItem: (key, value) => sessionStorage.set(key, value),
        removeItem: (key) => sessionStorage.delete(key) } },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    isSecureContext: true, console: { info() {}, error() {} }, fetch() {},
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000099" }, ApiError,
    confirm: (message) => { confirmations.push(message); return confirmResult; },
    setInterval: (callback) => intervals.push(callback),
    baseUrl, diagnosticUrl, Bridge, URL_KEY: "test-url",
    PocketBase: class {
      constructor(url) { this.url = url; this.tokens = new Map(); }
      logout() { this.tokens.clear(); }
      async request(path) {
        requests++;
        if (path.includes("/firmware-catalog")) return typeof catalog === "function" ? catalog() : catalog;
        return path.includes("/public/") ? { session } : snapshot;
      }
      async mutate(path, body, key) {
        mutations.push(JSON.parse(JSON.stringify({ path, body, key })));
        if (mutateResult) return mutateResult(path, body, key);
        return { session_id: body.session_id, phase: "SEQUENCE", phase_rev: 5, championship_rev: 2, duel_id: null };
      }
    },
    Realtime: class { close() {} },
    Access: class { accounts = {}; async restore() {} expire() {} },
    DurableQueue: { open: async () => ({ all: async () => [] }) },
    loadConfig: async () => "http://localhost:8090",
    configuredUrl: (url) => url,
    ...context,
  });
  return { controls, elements, listeners, intervals, snapshot, copied: () => copied, confirmations,
    requests: () => requests, select: (value) => { selected = value; }, mutations };
}

test("single start action and lifecycle status preserve maintenance guards", async () => {
  const h = await app();
  assert.equal(h.elements.has("open-word"), false);
  assert.equal(typeof h.elements.get("start").onclick, "function");
  assert.equal(typeof h.elements.get("toggle-qr").onclick, "function");
  h.controls.login();
  await h.controls.refresh();
  assert.equal(h.elements.get("reboot-buddies").disabled, false);
  h.snapshot.phase = "ENDING";
  h.snapshot.lifecycle = { end_id: "end", acknowledged: ["buddy1"], targets: ["buddy1", "buddy2"],
    deadline: "2026-10-23T15:00:20Z" };
  h.controls.render();
  assert.equal(h.elements.get("reboot-buddies").disabled, true);
  assert.equal(h.elements.get("toggle-qr").disabled, true);
  assert.equal(h.elements.get("archive").disabled, true);
  assert.match(h.elements.get("archive-status").textContent, /1\/2 ACK/);
  h.snapshot.phase = "ARCHIVED";
  h.snapshot.lifecycle.completed_at = "2026-10-23T15:00:20Z";
  h.snapshot.lifecycle.missing = ["buddy2"];
  h.controls.render();
  assert.equal(h.elements.get("reboot-buddies").disabled, true);
  assert.match(h.elements.get("archive-status").textContent, /1 absent/);
});

test("a failed USB close keeps the port, the Web Lock and the retry action until confirmed", async () => {
  let failClose = true, closeCalls = 0, lockReleased = 0;
  const port = { open: async () => {}, readable: new ReadableStream(), writable: new WritableStream(),
    async close() {
      closeCalls++;
      if (port.readable.locked || port.writable.locked) throw new Error("InvalidStateError: locked stream");
      if (failClose) throw new Error("Cannot close a busy port");
      await Promise.all([port.readable.cancel(), port.writable.abort()]);
    } };
  const locks = { async request(name, options, action) { await action({ name }); lockReleased++; } };
  const h = await app({ context: { WebSerialTransport, CLOSE_RECOVERY, BAUD_RATES,
    navigator: { clipboard: { writeText: async () => {} }, locks,
      serial: { requestPort: async () => port, getPorts: async () => [port] } } } });
  h.elements.get("baud-rate").value = "921600";
  await h.elements.get("connect").onclick();
  assert.equal(h.elements.get("disconnect").disabled, false);
  await h.elements.get("disconnect").onclick();
  await new Promise((done) => setImmediate(done));
  assert.equal(closeCalls, 1);
  assert.equal(lockReleased, 0, "the single-tab Web Lock is kept while the OS may hold the port");
  assert.match(h.elements.get("usb-close-status").textContent, /Échec de fermeture USB.*débrancher/);
  assert.equal(h.elements.get("disconnect").disabled, false, "close can be retried");
  assert.equal(h.elements.get("connect").disabled, true);
  await h.elements.get("reconnect").onclick();
  assert.equal(closeCalls, 1, "no reopen over an unconfirmed close");
  failClose = false;
  await h.elements.get("disconnect").onclick();
  await new Promise((done) => setImmediate(done));
  assert.equal(closeCalls, 2);
  assert.equal(lockReleased, 1);
  assert.equal(h.elements.get("usb-close-status").textContent, "");
  assert.equal(h.elements.get("disconnect").disabled, true);
});

test("maintenance and safe export are wired immediately, without archiving a session", async () => {
  const h = await app();
  assert.equal(typeof h.elements.get("reboot-buddies").onclick, "function");
  assert.equal(h.elements.get("reboot-buddies").disabled, true);
  assert.equal(typeof h.listeners.get("selectionchange"), "function");
  await h.elements.get("export-diagnostics").onclick();
  assert.equal(JSON.parse(h.copied()).version, 1);
  assert.equal(h.elements.get("diagnostic-export").hidden, false);
  assert.doesNotMatch(h.copied(), /test-memory|password|token|NOEL/);
});

test("selection pauses DOM replacement, not REST supervision; collapsing resumes rendering", async () => {
  const h = await app();
  h.controls.login();
  h.select(true);
  const previous = h.elements.get("diagnostics").children;
  h.intervals[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests(), 3, "public + private snapshots + rate-limited firmware catalog");
  assert.equal(h.elements.get("diagnostics").children, previous);
  assert.ok(h.controls.snapshot());
  h.select(false);
  h.listeners.get("selectionchange")();
  assert.equal(h.elements.get("diagnostics").children, previous, "unchanged diagnostics keep their DOM nodes");
  assert.match(h.elements.get("team-details").children[0].children[1].textContent, /EN ATTENTE/);
  assert.equal(h.elements.get("team-details").children[0].children[0].children.length, 1);
  assert.equal(h.elements.get("team-details").children[0].children[0].children[0].attributes.fill, "#FF0000");
  h.snapshot.teams[0].word_validated = true;
  h.controls.render();
  assert.match(h.elements.get("team-details").children[0].children[1].textContent, /TERMINÉ.*validé par le serveur/);
});

test("cockpit guides registration, preview and freezing through existing handlers", async () => {
  const h = await app();
  h.controls.setup({ admin: { ...h.snapshot, phase: "REGISTRATION", assignment_rev: 0 },
    publicState: { session: { ...h.snapshot, phase: "REGISTRATION" }, counts: { registered: 3, online: 3 } } });
  assert.match(h.elements.get("next-title").textContent, /Clôturer les inscriptions/);
  assert.equal(h.elements.get("next-action").disabled, true);
  assert.equal(h.elements.get("access-panel").open, false);
  h.elements.get("access-panel").open = true;
  h.controls.render();
  assert.equal(h.elements.get("access-panel").open, true, "operator can reopen authenticated access");
  h.controls.setup({ publicState: { session: h.snapshot, counts: { registered: 4, online: 4 } } });
  assert.equal(h.elements.get("next-action").disabled, false);
  let invoked = 0;
  h.elements.get("close").onclick = async () => { invoked++; };
  await h.elements.get("next-action").onclick();
  assert.equal(invoked, 1, "recommendation reuses the existing transition handler");
  h.controls.setup({ admin: { ...h.snapshot, phase: "ASSIGNMENT", assignment_rev: 0 } });
  assert.match(h.elements.get("next-title").textContent, /Prévisualiser/);
  h.elements.get("preview-result").textContent = "Plan privé serveur";
  h.controls.render();
  assert.match(h.elements.get("next-title").textContent, /Envoyer les affectations/);
});

test("missing ACK, offline Buddy and stale gateway are visible and never enable start", async () => {
  const h = await app();
  const devices = [{ hardware_id: "0123456789abcdef", enrolled: true, retained: true, online: false,
    assignment_ack_rev: 0, game_start_ack_rev: 0 }];
  const snapshot = { ...h.snapshot, phase: "ASSIGNMENT", devices };
  h.controls.setup({ admin: snapshot, publicState: { session: snapshot, counts: { registered: 1, online: 0 } } });
  assert.match(h.elements.get("next-title").textContent, /Attendre les ACK/);
  assert.equal(h.elements.get("next-action").disabled, true);
  assert.equal(h.elements.get("attention-panel").hidden, false);
  assert.match(h.elements.get("buddy-incidents").children[0].textContent, /hors ligne.*ACK affectation manquant/);
  devices[0].assignment_ack_rev = 1;
  devices[0].online = true;
  h.controls.setup();
  assert.equal(h.elements.get("next-action").disabled, false);
  h.controls.setup({ state: { lastHeartbeat: 1 } });
  assert.equal(h.elements.get("next-action").disabled, true);
  assert.match(h.elements.get("status-gateway").textContent, /périmé/);
  h.controls.setup({ stale: true });
  assert.match(h.elements.get("next-title").textContent, /snapshot serveur/);
  assert.match(h.elements.get("buddy-incidents").children[0].textContent, /présence inconnue/);
});

test("QR remains manual, SSE uses the actual client status and completed lifecycle allows create", async () => {
  const h = await app();
  h.controls.setup({ admin: h.snapshot, publicState: { session: h.snapshot }, realtime: "connecte" });
  let toggles = 0;
  h.elements.get("toggle-qr").onclick = async () => { toggles++; };
  h.controls.render();
  assert.equal(toggles, 0);
  assert.match(h.elements.get("next-title").textContent, /Afficher le QR/);
  assert.equal(h.elements.get("status-sse").dataset.health, "ok");
  await h.elements.get("next-action").onclick();
  assert.equal(toggles, 1);
  h.controls.setup({ admin: { ...h.snapshot, qr_visible: false }, publicState: { session: { ...h.snapshot, teams_revealed: true } } });
  assert.match(h.elements.get("next-title").textContent, /Surveiller/);
  h.controls.setup({ admin: { ...h.snapshot, phase: "ENDING" } });
  assert.match(h.elements.get("next-title").textContent, /clôture/);
  assert.equal(h.elements.get("archive").disabled, true);
  h.controls.setup({ admin: { ...h.snapshot, phase: "ARCHIVED" }, publicState: {} });
  assert.match(h.elements.get("next-title").textContent, /Créer/);
  assert.equal(h.elements.get("next-action").disabled, false);
});

test("unchanged lists retain scroll and uncertain mutation takes priority", async () => {
  const h = await app();
  h.controls.setup({ admin: h.snapshot, publicState: { session: h.snapshot } });
  const previous = h.elements.get("counts").children;
  h.elements.get("diagnostics").scrollTop = 100;
  h.controls.render();
  assert.equal(h.elements.get("counts").children, previous);
  h.controls.setup({ state: { pending: 3, rejected: 1 }, mutation: { path: "pending" } });
  assert.equal(h.elements.get("diagnostics").scrollTop, 100);
  assert.match(h.elements.get("next-title").textContent, /Reprendre/);
  assert.match(h.elements.get("alert").textContent, /3 événement/);
  await h.elements.get("copy-journal").onclick();
  assert.match(h.copied(), /PocketBase/);
  assert.doesNotMatch(h.copied(), /test-memory|test-bridge|NOEL/);
});

test("journal can be frozen without stopping snapshots; acknowledging clears only the last error", async () => {
  const h = await app();
  const previous = h.elements.get("journal").children;
  h.elements.get("pause-journal").checked = true;
  h.controls.setup({ admin: h.snapshot, publicState: { session: h.snapshot }, error: "Erreur USB de recette",
    realtime: "SSE GET https://example.invalid/api/realtime interrompu : verifier CSP/CORS/reseau; snapshots periodiques actifs" });
  assert.equal(h.elements.get("journal").children, previous);
  assert.match(h.elements.get("status-sse").textContent, /interrompu · REST actif/);
  assert.equal(h.elements.get("status-sse").dataset.health, "attention");
  await h.elements.get("acknowledge-error").onclick();
  assert.doesNotMatch(h.elements.get("alert").textContent, /Erreur USB de recette/);
  h.elements.get("pause-journal").checked = false;
  h.elements.get("pause-journal").onchange();
  assert.match(h.elements.get("journal").children[0].textContent, /Erreur USB de recette/);
  h.controls.login();
  await h.controls.refresh();
  assert.ok(h.requests() > 0);
});

test("pending mutation is not called uncertain; frozen snapshots remove provisional preview", async () => {
  const h = await app();
  h.controls.setup({ admin: h.snapshot, publicState: { session: h.snapshot },
    mutation: { path: "pending" }, mutating: true });
  assert.equal(h.elements.get("next-title").textContent, "Opération en cours");
  assert.equal(h.elements.get("next-action").disabled, true);
  h.controls.setup({ mutating: false });
  assert.match(h.elements.get("next-title").textContent, /Reprendre/);
  h.elements.get("preview-result").textContent = "Plan provisoire non figé";
  await h.controls.refresh();
  assert.equal(h.elements.get("preview-result").textContent, "");
});

test("aged transport outbox is an incident, not a fabricated business failure", async () => {
  const h = await app();
  h.controls.setup({ admin: h.snapshot, publicState: { session: h.snapshot },
    diagnostics: { oldest_pending_age_ms: 31000, unique_waiting_transport: 2 } });
  assert.equal(h.elements.get("attention-panel").hidden, false);
  assert.match(h.elements.get("alert").textContent, /Outbox : 2 commande.*attente transport/);
  assert.equal(h.elements.get("counts").children[3].children[0].textContent, 0);
});

for (const count of [3, 7, 10]) {
  test(`championship cockpit ${count} teams: server states, ACTIVE, IDLE, calendar and immutable results`, async () => {
    const h = await app();
    const admin = fixtures.adminRaceFixture({ count, phase: "PREPARING" });
    const setup = () => h.controls.setup({ admin, publicState: { session: admin } });
    setup();
    assert.equal(h.elements.get("race-calendar").children.length, count);
    assert.equal(h.elements.get("race-standings").children.length, count);
    assert.match(h.elements.get("next-title").textContent, /Attendre les confirmations/);
    assert.match(h.elements.get("race-summary").textContent, /ACK ACTIVE 0\/10/);
    assert.equal(h.elements.get("race-start").disabled, true);
    assert.match(h.elements.get("race-targeting").textContent, new RegExp(`${(count - 2) * 5} Buddies spectateurs`));
    for (const p of admin.race.private.duels[0].participants) p.acknowledged = true;
    setup();
    assert.equal(h.elements.get("race-start").disabled, true, "complete ACKs are not a local READY verdict");
    admin.race.private.duels[0].state = admin.race.duel.state = "READY";
    admin.race.private.readiness = null;
    setup();
    assert.match(h.elements.get("next-title").textContent, /Lancer la course/);
    assert.equal(h.elements.get("next-action").disabled, false);
    admin.race.private.readiness = "TRANSPORT_NOT_READY";
    setup();
    assert.equal(h.elements.get("next-action").disabled, true, "READY rechecks the current server readiness");
    const running = fixtures.adminRaceFixture({ count, phase: "RUNNING", progress: 7 });
    h.controls.setup({ admin: running, publicState: { session: running } });
    assert.match(h.elements.get("next-title").textContent, /Surveiller le duel/);
    assert.match(h.elements.get("race-timer").textContent, /90 s \/ 90/);
    assert.equal(h.elements.get("race-lanes").children[0].children[1].value, 7);
    const finished = fixtures.adminRaceFixture({ count, phase: "FINISHED" });
    h.controls.setup({ admin: finished, publicState: { session: finished } });
    assert.match(h.elements.get("next-title").textContent, /Attendre les IDLE/);
    assert.equal(h.elements.get("next-action").disabled, true);
    assert.equal(h.elements.get("race-cancel").disabled, true);
    assert.match(h.elements.get("race-result").textContent, /officiel.*\+3 pt/);
    for (const p of finished.race.private.duels[0].idle) p.acknowledged = true;
    h.controls.render();
    assert.match(h.elements.get("next-title").textContent, /Préparer la rencontre suivante/);
    finished.race.championship_state = "FINISHED";
    h.controls.render();
    assert.match(h.elements.get("next-title").textContent, /classement final/);
    assert.equal(h.elements.get("race-prepare").disabled, true);
  });
}

test("FINAL Admin starts only from a finished championship and resolves selected missing Buddies explicitly", async () => {
  const html = readFileSync(new URL("../../web/admin/index.html", import.meta.url), "utf8");
  assert.match(html, /<button id="final-begin">Démarrer le final<\/button>/);
  assert.doesNotMatch(html, /Démarrer le Lot 7/);
  assert.doesNotMatch(html, /Actions non livrées : final|pause\/reprise, final/);
  const finished = fixtures.adminRaceFixture({ count: 3, phase: "FINISHED" });
  finished.phase = "SEQUENCE";
  finished.phase_rev = 9;
  finished.race.championship_state = "FINISHED";
  const begin = await app({ confirmResult: true, mutateResult: (path, body) => ({
    session_id: body.session_id, phase: "FINAL", phase_rev: 10, final: { final_rev: 1 },
  }) });
  begin.controls.setup({ admin: finished, publicState: { session: finished } });
  assert.equal(begin.elements.get("final-panel").hidden, false);
  assert.equal(begin.elements.get("final-begin").disabled, false);
  assert.equal(begin.elements.get("final-reason-label").hidden, true);
  await begin.elements.get("final-begin").onclick();
  assert.match(begin.confirmations[0], /^Démarrer le final \?/);
  assert.deepEqual(begin.mutations[0].body, {
    session_id: finished.session_id, expected_phase_rev: 9, action: "begin_final",
  });

  const finalAdmin = { ...finished, phase: "FINAL", phase_rev: 10, final: {
    stage: "ORIENTATION", final_rev: 3, stage_started_at: new Date().toISOString(),
    deadline_at: null, validated: 0, expected: 2, resolved_count: 0, bulbs: 0,
    buddy_mode: "ORIENT", cc_replay_rev: 0, assignment_rev: 1, complete: false,
    operations: [{ at: "2026-11-05T12:00:00.000Z", action: "final_force_stage", actor_id: "admin",
      result: { audit: { reason: "Avance contrôlée en recette" } } }], participants: [
      { hardware_id: "0011223344556677", status: "MISSING" },
      { hardware_id: "1111222233334444", status: "MISSING" },
    ],
  } };
  const resolve = await app({ confirmResult: true, mutateResult: (path, body) => ({
    session_id: body.session_id, phase: "FINAL", phase_rev: 11, final: { final_rev: 4 },
  }) });
  resolve.controls.setup({ admin: finalAdmin, publicState: { session: finalAdmin } });
  assert.match(resolve.elements.get("final-operations").children[0].textContent, /Avance contrôlée en recette/);
  assert.equal(resolve.elements.get("final-tree").hidden, false);
  assert.equal(resolve.elements.get("final-tree").disabled, true, "reason and confirmation are still required");
  const checkbox = resolve.elements.get("final-participants").children[0].children[0];
  checkbox.checked = true;
  checkbox.onchange();
  resolve.elements.get("final-reason").value = "Buddy absent confirmé";
  resolve.elements.get("final-reason").oninput();
  resolve.elements.get("final-confirmed").checked = true;
  resolve.elements.get("final-confirmed").onchange();
  assert.equal(resolve.elements.get("final-resolve").disabled, false);
  await resolve.elements.get("final-resolve").onclick();
  assert.deepEqual(resolve.mutations[0].body, {
    session_id: finalAdmin.session_id, expected_phase_rev: 10, expected_final_rev: 3,
    action: "resolve_missing", hardware_ids: ["0011223344556677"],
    reason: "Buddy absent confirmé", confirmed: true,
  });
});

test("start handler sends exact revisions without GAME_START; duplicate clicks are locked", async () => {
  let resolve;
  const h = await app({ confirmResult: true, mutateResult: (_, body) => new Promise((done) => {
    resolve = () => done({ session_id: body.session_id, phase: "SEQUENCE", phase_rev: 6, championship_rev: 3, duel_id: null });
  }) });
  const admin = fixtures.adminRaceFixture({ count: 3, phase: "READY" });
  h.controls.setup({ admin, publicState: { session: admin } });
  const first = h.elements.get("next-action").onclick();
  await h.elements.get("race-start").onclick();
  assert.equal(h.mutations.length, 1);
  assert.deepEqual(h.mutations[0].body, { session_id: admin.session_id, expected_phase_rev: 5,
    expected_championship_rev: 1, expected_duel_rev: 1, action: "start", duel_id: admin.race.duel.id });
  resolve(); await first;
  assert.doesNotMatch(JSON.stringify(h.mutations), /GAME_START|start_game/);
});

test("opening, cancellation and replay use the existing handlers, confirmations and server calendar", async () => {
  const h = await app({ confirmResult: true });
  const word = fixtures.adminRaceFixture({ count: 3, phase: "READY" });
  word.phase = "WORD"; word.race = null;
  h.controls.setup({ admin: word, publicState: { session: word } });
  assert.match(h.elements.get("next-title").textContent, /Ouvrir le championnat/);
  await h.elements.get("next-action").onclick();
  assert.equal(h.mutations[0].path, "/api/quest/race/admin/championship");
  assert.deepEqual(h.mutations[0].body, { session_id: word.session_id, expected_phase_rev: 5, action: "open" });
  assert.equal(h.elements.get("race-calendar-panel").open, true);
  const active = fixtures.adminRaceFixture({ count: 3, phase: "PREPARING" });
  active.race.private.preparation_timed_out = true;
  h.controls.setup({ admin: active, publicState: { session: active } });
  assert.match(h.elements.get("alert").textContent, /timeout de préparation/);
  h.elements.get("race-cancel-reason").value = "Preparation incomplete";
  await h.elements.get("race-cancel").onclick();
  assert.equal(h.mutations.length, 1, "no cancellation without explicit checkbox");
  h.elements.get("race-cancel-confirmed").checked = true;
  await h.elements.get("race-cancel").onclick();
  assert.equal(h.mutations[1].body.action, "cancel");
  assert.equal(h.mutations[1].body.reason, "Preparation incomplete");
  assert.equal(h.mutations[1].body.confirmed, true);
  const cancelled = fixtures.adminRaceFixture({ count: 3, phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" });
  cancelled.race.private.duels[0].idle.forEach((p) => { p.acknowledged = true; });
  h.controls.setup({ admin: cancelled, publicState: { session: cancelled } });
  await h.elements.get("next-action").onclick();
  assert.equal(h.mutations[2].body.action, "replay");
  assert.equal(h.mutations[2].body.expected_duel_rev, 0);
  assert.equal(h.mutations[2].body.fixture_id, cancelled.race.calendar[0].fixture_id);
  assert.equal(Object.hasOwn(h.mutations[2].body, "duel_id"), false);
});

test("early Challenge 1 closure requires a reason and confirmation before its separate open action", async () => {
  const h = await app({ confirmResult: true });
  const admin = fixtures.adminRaceFixture({ count: 3, phase: "WORD" });
  Object.assign(admin, { phase: "WORD", active: true, registration_open: false,
    started_at: "2026-10-30T12:00:00.000Z", race: null, word_closure: null });
  admin.teams.forEach((team, index) => {
    team.word_validated = index === 0;
    team.rank = index === 0 ? 1 : null;
  });
  h.controls.setup({ admin, publicState: { session: admin } });
  assert.equal(h.elements.get("word-close-panel").hidden, false);
  assert.match(h.elements.get("word-close-preview").textContent, /1 validée.*2 non terminée/);
  assert.equal(h.elements.get("word-close").disabled, true);
  h.elements.get("word-close-reason").value = "Équipe bloquée après accompagnement";
  h.controls.render();
  assert.equal(h.elements.get("word-close").disabled, true, "confirmation is independently required");
  h.elements.get("word-close-confirmed").checked = true;
  h.controls.render();
  assert.equal(h.elements.get("word-close").disabled, false);
  await h.elements.get("word-close").onclick();
  assert.equal(h.mutations.length, 1);
  assert.equal(h.mutations[0].path, "/api/quest/race/admin/championship");
  assert.deepEqual(h.mutations[0].body, { session_id: admin.session_id, expected_phase_rev: 5,
    action: "close_word", reason: "Équipe bloquée après accompagnement", confirmed: true });
  assert.equal(h.elements.get("race-open").disabled, true, "closure does not implicitly open the championship");
});

test("prepare refusal stays visible next to the action despite repeated bridge errors", async () => {
  const h = await app({ confirmResult: true, mutateResult: () => {
    throw new ApiError(503, "RACE_NOT_READY : Préconditions", { serverCode: "RACE_NOT_READY", definitive: true });
  } });
  const admin = fixtures.adminRaceFixture({ count: 3, phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" });
  admin.race.private.duels[0].idle.forEach((p) => { p.acknowledged = true; });
  h.controls.setup({ admin, publicState: { session: admin }, lease: { state: "connected" } });
  assert.equal(h.elements.get("race-prepare").disabled, false);
  assert.match(h.elements.get("race-transport-status").textContent, /Transport opérationnel/);
  await h.elements.get("race-prepare").onclick();
  h.controls.setup({ bridgeError: "Contrôle activation non qualifié : BRIDGE_LEASE_CONFLICT" });
  h.controls.setup({ bridgeError: "Sante transport non renouvelee" });
  assert.match(h.elements.get("race-action-result").textContent, /Préparation du duel : refusée — RACE_NOT_READY/);
  assert.equal(h.elements.get("race-action-result").dataset.level, "error");
  assert.match(h.elements.get("alert").textContent, /Dernière erreur : RACE_NOT_READY/);
  assert.match(h.elements.get("next-result").textContent, /refusée — RACE_NOT_READY/);
  assert.equal(h.elements.get("next-result").hidden, false);
});

test("prepare is explained before the click: expired lease, automatic recovery or manual intervention", async () => {
  const h = await app({ confirmResult: true });
  const admin = fixtures.adminRaceFixture({ count: 3, phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" });
  admin.race.private.duels[0].idle.forEach((p) => { p.acknowledged = true; });
  admin.race.private.prepare_transport = "LEASE_EXPIRED";
  h.controls.setup({ admin, publicState: { session: admin },
    lease: { state: "recovering", code: "BRIDGE_LEASE_CONFLICT", attempts: 2, next: Date.now() + 4000 } });
  assert.equal(h.elements.get("race-prepare").disabled, true);
  assert.match(h.elements.get("race-prepare-reason").textContent, /bail Bridge expiré côté serveur/);
  assert.match(h.elements.get("next-description").textContent, /Indisponible : transport : bail Bridge expiré/);
  assert.match(h.elements.get("race-transport-status").textContent, /Récupération automatique en cours \(BRIDGE_LEASE_CONFLICT, essai 2\)/);
  assert.match(h.elements.get("alert").textContent, /Récupération automatique/);
  await h.elements.get("race-prepare").onclick();
  assert.equal(h.mutations.length, 0, "no request while the server verdict refuses the transport");
  assert.match(h.elements.get("race-action-result").textContent, /refusée — indisponible : transport : bail Bridge expiré/);
  h.controls.setup({ lease: { state: "blocked", code: "EPOCH_REUSE_FORBIDDEN" } });
  assert.match(h.elements.get("race-transport-status").textContent, /Intervention requise \(EPOCH_REUSE_FORBIDDEN\) : epoch détenue par une autre instance/);
  admin.race.private.prepare_transport = null;
  h.controls.setup({ admin, lease: { state: "connected", code: null } });
  assert.equal(h.elements.get("race-prepare").disabled, false, "automatic recovery re-enables prepare without reset");
  assert.equal(h.elements.get("race-prepare-reason").textContent, "");
  await h.elements.get("race-prepare").onclick();
  assert.equal(h.mutations.length, 1);
  assert.match(h.elements.get("race-action-result").textContent, /Préparation du duel : acceptée par le serveur/);
});

test("HTTP ambiguity is not a success; definitive server refusal unlocks only after refreshed revisions", async () => {
  for (const malformed of [true, false]) {
    const sessionStorage = new Map();
    const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => {
      if (malformed) return {};
      throw new ApiError(409, "STALE_REVISION", { serverCode: "STALE_REVISION", definitive: true });
    } });
    const admin = fixtures.adminRaceFixture({ count: 3, phase: "READY" });
    h.controls.setup({ admin, publicState: { session: admin } });
    await h.elements.get("race-start").onclick();
    assert.equal(sessionStorage.size, malformed ? 1 : 0);
    assert.match(h.elements.get("alert").textContent, malformed ? /ambiguë/ : /STALE_REVISION/);
  }
});

test("ambiguous race mutation survives reload and reuses the exact key and body, without automatic transmission", async () => {
  const sessionStorage = new Map();
  const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => { throw new ApiError(0, "Timeout"); } });
  const admin = fixtures.adminRaceFixture({ count: 3, phase: "READY" });
  h.controls.setup({ admin, publicState: { session: admin } });
  await h.elements.get("race-start").onclick();
  assert.equal(sessionStorage.size, 1);
  assert.match(h.elements.get("next-title").textContent, /Reprendre/);
  const reloaded = await app({ sessionStorage });
  assert.equal(reloaded.mutations.length, 0);
  reloaded.controls.setup({ admin, publicState: { session: admin } });
  await reloaded.elements.get("retry-mutation").onclick();
  assert.deepEqual(reloaded.mutations[0], h.mutations[0]);
  assert.equal(sessionStorage.size, 0);
});

test("ambiguous FINAL_GO survives reload and resumes with the same key, revisions and confirmation", async () => {
  const sessionStorage = new Map();
  const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => { throw new ApiError(0, "Timeout"); } });
  const admin = fixtures.adminRaceFixture({ count: 3, phase: "FINISHED" });
  admin.phase = "FINAL";
  admin.phase_rev = 10;
  admin.final = { stage: "COUNTDOWN", final_rev: 4, stage_started_at: new Date().toISOString(),
    deadline_at: new Date(Date.now() + 10000).toISOString(), validated: 2, expected: 2,
    resolved_count: 0, bulbs: 70, buddy_mode: "ORIENT", cc_replay_rev: 0, assignment_rev: 1,
    complete: true, participants: [], operations: [] };
  h.controls.setup({ admin, publicState: { session: admin } });
  h.elements.get("final-reason").value = "Départ manuel en recette";
  h.elements.get("final-reason").oninput();
  h.elements.get("final-confirmed").checked = true;
  h.elements.get("final-confirmed").onchange();
  await h.elements.get("final-go").onclick();
  assert.equal(sessionStorage.size, 1);
  assert.equal(h.elements.get("uncertain").hidden, false);
  assert.match(h.elements.get("next-title").textContent, /Reprendre/);
  const reloaded = await app({ sessionStorage, mutateResult: (_, body) => ({
    session_id: body.session_id, phase: "FINAL", phase_rev: 11, final: { final_rev: 5 },
  }) });
  assert.equal(reloaded.mutations.length, 0);
  reloaded.controls.setup({ admin, publicState: { session: admin } });
  await reloaded.elements.get("retry-mutation").onclick();
  assert.deepEqual(reloaded.mutations[0], h.mutations[0]);
  assert.equal(sessionStorage.size, 0);
});

function firmwareAdmin(phase = "PREPARING") {
  const admin = fixtures.adminRaceFixture({ phase, duelId: "1234567890abcdef" });
  admin.firmware_qualification = { allowlist: [], config_valid: true,
    observed: [{ firmware: "release-a", hardware_ids: admin.devices.slice(0, 2).map((d) => d.hardware_id) },
      { firmware: "release-b", hardware_ids: [admin.devices[2].hardware_id] },
      { firmware: "", hardware_ids: [admin.devices[3].hardware_id] }],
    championship_rev: 8, duel_id: admin.race.duel.id, duel_rev: 3, editable: true };
  return admin;
}

function firmwareResult(body, phase = "SEQUENCE") {
  return { session_id: body.session_id, phase, phase_rev: body.expected_phase_rev,
    championship_rev: body.expected_championship_rev + 1, duel_id: body.duel_id,
    qualification: { previous_allowlist: [], allowlist: body.allowlist, reason: body.reason,
      confirmed_at: new Date().toISOString(), observed: [] } };
}

function selectFirmware(h, version, checked = true) {
  const label = h.elements.get("firmware-versions").children.find((node) =>
    node.children[1].textContent.startsWith(`${version} —`));
  assert.ok(label, version);
  const input = label.children[0];
  input.checked = checked;
  input.onchange();
}

function confirmFirmware(h, reason = "Recette materielle validee") {
  h.elements.get("firmware-reason").value = reason;
  h.elements.get("firmware-reason").oninput();
  h.elements.get("firmware-confirmed").checked = true;
  h.elements.get("firmware-confirmed").onchange();
}

test("Admin firmware flow shows HELLO without auto selection, requires reason and explicit confirmations, and mutates PREPARING config revisions only", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => firmwareResult(body) });
  const admin = firmwareAdmin();
  h.controls.setup({ admin, publicState: { session: admin } });
  assert.equal(h.elements.get("firmware-qualification-panel").hidden, false);
  assert.equal(h.elements.get("firmware-versions").children.length, 2);
  assert.ok(h.elements.get("firmware-versions").children.every((node) => !node.children[0].checked));
  assert.match(h.elements.get("firmware-current").textContent, /aucune — blocage firmware/);
  assert.match(h.elements.get("firmware-missing").children[0].textContent, /HELLO manquant.*non sélectionnable/);
  selectFirmware(h, "release-a");
  assert.equal(h.mutations.length, 0, "selection alone sends nothing");
  await h.elements.get("firmware-apply").onclick();
  assert.equal(h.mutations.length, 0, "confirmation and reason required");
  confirmFirmware(h, "court");
  assert.equal(h.elements.get("firmware-apply").disabled, true);
  confirmFirmware(h, "  Recette materielle validee  ");
  const requests = h.requests();
  await h.elements.get("firmware-apply").onclick();
  assert.deepEqual(h.mutations[0], { path: "/api/quest/race/admin/firmware",
    key: "00000000-0000-4000-8000-000000000099", body: {
      session_id: admin.session_id, expected_phase_rev: 5, expected_championship_rev: 8,
      expected_duel_rev: 3, duel_id: admin.race.duel.id, allowlist: ["release-a"],
      reason: "Recette materielle validee", confirmed: true,
    } });
  assert.ok(h.requests() > requests, "success refetches the authoritative snapshot");
  assert.equal(admin.race.duel.state, "PREPARING");
  assert.equal(h.elements.get("race-start").disabled, true);
  assert.equal(h.elements.get("firmware-confirmed").checked, false);
  assert.doesNotMatch(JSON.stringify(h.mutations), /GAME_START|RACE_SET|action/);
});

test("qualification is available before championship in WORD; recap cancellation sends nothing", async () => {
  const h = await app({ confirmResult: false });
  const admin = firmwareAdmin();
  admin.phase = "WORD"; admin.race = null;
  Object.assign(admin.firmware_qualification, { duel_id: null, duel_rev: 0, championship_rev: 0 });
  h.controls.setup({ admin, publicState: { session: admin } });
  selectFirmware(h, "release-a");
  confirmFirmware(h);
  assert.equal(h.elements.get("firmware-apply").disabled, false);
  await h.elements.get("firmware-apply").onclick();
  assert.equal(h.mutations.length, 0);
  const success = await app({ confirmResult: true, mutateResult: (_, body) => firmwareResult(body, "WORD") });
  success.controls.setup({ admin, publicState: { session: admin } });
  confirmFirmware(success, "Revocation de qualification");
  await success.elements.get("firmware-apply").onclick();
  assert.equal(success.mutations[0].body.expected_championship_rev, 0);
  assert.equal(success.mutations[0].body.expected_duel_rev, 0);
  assert.equal(success.mutations[0].body.duel_id, null);
  assert.equal(success.elements.get("uncertain").hidden, true, "WORD success is not an ambiguous SEQUENCE response");
});

test("unknown allowlist remains checked and visible until explicit deselection; full revocation uses an empty list", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => firmwareResult(body) });
  const admin = firmwareAdmin();
  admin.firmware_qualification.allowlist = ["release-a", "retired-release"];
  h.controls.setup({ admin, publicState: { session: admin } });
  const unknown = h.elements.get("firmware-versions").children[2];
  assert.equal(unknown.children[0].checked, true);
  assert.equal(unknown.children[0].disabled, false, "operator must be able to revoke the unknown version");
  assert.match(unknown.children[1].textContent, /NON détectée/);
  confirmFirmware(h);
  assert.equal(h.elements.get("firmware-apply").disabled, true, "unknown selection cannot be silently discarded");
  selectFirmware(h, "retired-release", false);
  assert.equal(h.elements.get("firmware-confirmed").checked, false, "changing selection invalidates confirmation");
  assert.equal(h.elements.get("firmware-versions").children[2].children[0].disabled, true);
  await h.elements.get("firmware-revoke").onclick();
  assert.equal(h.mutations.length, 0);
  assert.ok(h.elements.get("firmware-versions").children.every((node) => !node.children[0].checked));
  confirmFirmware(h, "Revocation de qualification");
  await h.elements.get("firmware-apply").onclick();
  assert.deepEqual(h.mutations[0].body.allowlist, []);
});

test("qualification controls fail closed for locked, stale, unauthenticated and invalid/missing configuration snapshots", async () => {
  const h = await app({ confirmResult: true });
  for (const phase of ["RUNNING", "READY", "PREPARING"]) {
    const admin = firmwareAdmin(phase);
    admin.firmware_qualification.editable = false;
    h.controls.setup({ admin, publicState: { session: admin } });
    assert.equal(h.elements.get("firmware-revoke").disabled, true);
    assert.ok(h.elements.get("firmware-versions").children.every((node) => node.children[0].disabled));
    confirmFirmware(h);
    await h.elements.get("firmware-apply").onclick();
    assert.equal(h.mutations.length, 0);
  }
  const admin = firmwareAdmin();
  h.controls.setup({ admin, publicState: { session: admin }, stale: true });
  assert.equal(h.elements.get("firmware-reason").disabled, true);
  Object.assign(admin.firmware_qualification, { config_valid: false, allowlist: null });
  h.controls.setup({ admin, publicState: { session: admin } });
  assert.match(h.elements.get("firmware-current").textContent, /invalide/);
  assert.equal(h.elements.get("firmware-revoke").disabled, true);
  delete admin.firmware_qualification;
  h.controls.setup({ admin, publicState: { session: admin } });
  assert.match(h.elements.get("firmware-current").textContent, /indisponible/);
  assert.equal(h.elements.get("firmware-revoke").disabled, true);
  await h.elements.get("logout").onclick();
  assert.equal(h.elements.get("firmware-qualification-panel").hidden, true);
});

test("firmware HTTP timeout or malformed success retains exact operation across reload, never retransmits automatically", async () => {
  for (const malformed of [false, true]) {
    const sessionStorage = new Map();
    const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => {
      if (malformed) return {};
      throw new ApiError(0, "Timeout");
    } });
    const admin = firmwareAdmin();
    h.controls.setup({ admin, publicState: { session: admin } });
    selectFirmware(h, "release-a");
    confirmFirmware(h);
    await h.elements.get("firmware-apply").onclick();
    assert.equal(sessionStorage.size, 1);
    assert.equal(h.elements.get("firmware-revoke").disabled, true, "uncertain intention locks new selections");
    const reloaded = await app({ sessionStorage, mutateResult: (_, body) => firmwareResult(body) });
    assert.equal(reloaded.mutations.length, 0);
    reloaded.controls.setup({ admin, publicState: { session: admin } });
    await reloaded.elements.get("retry-mutation").onclick();
    assert.deepEqual(reloaded.mutations[0], h.mutations[0]);
    assert.equal(sessionStorage.size, 0);
  }
});

test("firmware definitive revision/key conflicts clear the pending intention, show the error and require fresh review", async () => {
  for (const code of ["STALE_REVISION", "IDEMPOTENCY_CONFLICT"]) {
    const sessionStorage = new Map();
    const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => {
      throw new ApiError(409, code, { serverCode: code, definitive: true });
    } });
    const admin = firmwareAdmin();
    h.controls.setup({ admin, publicState: { session: admin } });
    selectFirmware(h, "release-a"); confirmFirmware(h);
    await h.elements.get("firmware-apply").onclick();
    assert.equal(sessionStorage.size, 0);
    assert.match(h.elements.get("alert").textContent, new RegExp(code));
    assert.equal(h.elements.get("firmware-confirmed").checked, false);
    admin.firmware_qualification.championship_rev++;
    admin.firmware_qualification.allowlist = ["release-b"];
    h.controls.setup({ admin, publicState: { session: admin } });
    assert.equal(h.elements.get("firmware-confirmed").checked, false);
    assert.equal(h.elements.get("firmware-apply").disabled, true);
    assert.equal(h.elements.get("firmware-versions").children[1].children[0].checked, true);
  }
});

test("HELLO refresh does not auto-qualify new versions or silently discard a staged version that disappears", async () => {
  const h = await app();
  const admin = firmwareAdmin();
  h.controls.setup({ admin, publicState: { session: admin } });
  selectFirmware(h, "release-a");
  admin.firmware_qualification.observed = [{ firmware: "new-release", hardware_ids: ["new-buddy"] }];
  h.controls.render();
  const versions = h.elements.get("firmware-versions").children;
  assert.equal(versions[0].children[0].checked, false);
  assert.equal(versions[1].children[0].checked, true);
  assert.match(versions[1].children[1].textContent, /sélection conservée.*NON détectée/);
  confirmFirmware(h);
  assert.equal(h.elements.get("firmware-apply").disabled, true);
  selectFirmware(h, "release-a", false);
  assert.equal(h.mutations.length, 0);
});

test("private diagnostics retain every participant during transport failure and show effective late ACK without exporting details", async () => {
  const h = await app();
  const admin = firmwareAdmin();
  admin.race.private.readiness = "TRANSPORT_NOT_READY";
  admin.race.private.duels[0].participants.forEach((p) => { p.assignment_confirmed = false; });
  admin.race.private.readiness_details = { reason: "TRANSPORT_NOT_READY", transport_reason: "CLOCK_UNQUALIFIED",
    configuration_blockers: ["INVALID_FIRMWARE_ALLOWLIST"],
    participants: admin.race.private.duels[0].participants.map((p, index) => ({
      hardware_id: p.hardware_id, team_id: p.team_id, symbol: p.symbol,
      firmware: index ? "release-a" : null, firmware_qualified: index > 0,
      expected_boot_id: p.boot_id, boot_id: p.boot_id,
      expected_assignment_rev: 1, assignment_rev: 1, assignment_ack_rev: 1,
      assignment_confirmed: true, activation_acknowledged: true, last_seen_at: admin.devices[0].last_seen_at,
      blockers: index ? [] : ["FIRMWARE_NOT_QUALIFIED"],
    })) };
  h.controls.setup({ admin, publicState: { session: admin } });
  assert.match(h.elements.get("race-transport-reason").textContent, /CLOCK_UNQUALIFIED/);
  assert.match(h.elements.get("race-configuration-blockers").children[0].textContent, /INVALID_FIRMWARE_ALLOWLIST/);
  const rows = h.elements.get("race-members").children;
  assert.equal(rows.length, 10);
  assert.match(rows[0].children[3].textContent, /FIRMWARE_NOT_QUALIFIED/);
  assert.match(rows[0].children[4].textContent, /HELLO manquant.*NON qualifié/);
  assert.match(rows[1].children[3].textContent, /Aucun blocage/);
  assert.match(rows[1].children[5].textContent, /ACK 1.*confirmée \(preuve serveur actuelle\)/s);
  assert.doesNotMatch(rows[1].children[3].textContent, /affectation non confirmée/);
  assert.equal(h.elements.get("race-start").disabled, true);
  await h.elements.get("export-diagnostics").onclick();
  assert.doesNotMatch(h.copied(), /readiness_details|release-a|hardware_id|expected_boot_id|sequence|NOEL|ABCDE/);
});

function catalogAdmin({ allowlist = [], profile = null, conflicts = [] } = {}) {
  const admin = firmwareAdmin();
  Object.assign(admin.firmware_qualification, { allowlist, profile, applicable: true,
    catalog_eligible: {
      physical_event: [{ firmware: "release-a", usage: "physical", rev: 1 }, { firmware: "release-b", usage: "physical", rev: 1 }],
      virtual_rehearsal: [{ firmware: "release-a", usage: "physical", rev: 1 }, { firmware: "release-b", usage: "physical", rev: 1 },
        { firmware: "vhub-1", usage: "virtual_test", rev: 1 }],
    },
    catalog_status: allowlist.map((firmware) => ({ firmware, catalog: conflicts.includes(firmware) ? "REVOKED" : "QUALIFIED", usage: "physical" })),
    catalog_conflicts: conflicts.map((firmware) => ({ firmware, catalog: "REVOKED", usage: "physical" })) });
  return admin;
}
const catalogFixture = { max_entries: 100, history: [], entries: [
  { firmware: "release-a", usage: "physical", status: "qualified", reason: "Recette atelier", qualified_by: "u1", qualified_at: "2026-11-01", rev: 1 },
  { firmware: "release-b", usage: "physical", status: "qualified", reason: "Recette atelier", qualified_by: "u1", qualified_at: "2026-11-01", rev: 1 },
  { firmware: "vhub-1", usage: "virtual_test", status: "qualified", reason: "Recette hub", qualified_by: "u1", qualified_at: "2026-11-01", rev: 1 },
] };
const applyResult = (body) => ({ session_id: body.session_id, phase: "SEQUENCE", phase_rev: body.expected_phase_rev,
  championship_rev: body.expected_championship_rev + 1, duel_id: body.duel_id, application: { profile: body.profile,
    previous_profile: null, previous_allowlist: [], allowlist: body.allowlist, replaced: body.replace_existing,
    reason: body.reason, confirmed_at: new Date().toISOString(), catalog: [] } });
const htmlSource = readFileSync(new URL("../../web/admin/index.html", import.meta.url), "utf8");
const optionLabels = (h, id) => h.elements.get(id).children.map((node) => node.children[1].textContent);

test("firmware management lives in a collapsed advanced section; cockpit keeps only a compact state and direct links", () => {
  const panel = htmlSource.match(/<details id="firmware-panel" class="tool-panel">[\s\S]*?\n    <\/details>/)?.[0];
  assert.ok(panel, "advanced section exists and has no open attribute");
  for (const id of ["firmware-qualification-panel", "firmware-catalog", "apply-firmware", "firmware-apply", "firmware-history"]) {
    assert.match(panel, new RegExp(`id="${id}"`));
  }
  const cockpit = htmlSource.slice(htmlSource.indexOf('id="cockpit"'), htmlSource.indexOf('id="race-panel"'));
  assert.doesNotMatch(cockpit, /firmware-reason|firmware-versions|apply-firmware/);
  assert.match(cockpit, /id="firmware-summary"[\s\S]*href="#firmware-panel"/);
  const attention = htmlSource.slice(htmlSource.indexOf('id="attention-panel"'), htmlSource.indexOf('id="supervision"'));
  assert.match(attention, /href="#firmware-panel"/);
  assert.ok(htmlSource.indexOf('id="firmware-panel"') > htmlSource.indexOf("Outils techniques"));
});

test("unqualified HELLO versions raise a cockpit incident; a fully qualified session shows only the compact state", async () => {
  const h = await app();
  const blocked = catalogAdmin({ allowlist: ["release-a"], profile: "physical_event" });
  blocked.race.private.readiness_details = { participants: [{ hardware_id: "buddy-x", blockers: ["FIRMWARE_NOT_QUALIFIED"] }] };
  h.controls.setup({ admin: blocked, publicState: { session: blocked }, catalog: catalogFixture });
  assert.equal(h.elements.get("attention-panel").hidden, false);
  assert.match(h.elements.get("alert").textContent, /READY bloqué pour 1 participant.*buddy-x/);
  assert.match(h.elements.get("alert").textContent, /release-b \(1 Buddy/);
  assert.equal(h.elements.get("firmware-summary").hidden, false);
  assert.equal(h.elements.get("firmware-summary").dataset.health, "attention");
  assert.match(h.elements.get("alert").textContent, /version absente \(1 Buddy/, "missing HELLO stays a visible blocker");
  const ok = catalogAdmin({ allowlist: ["release-a", "release-b"], profile: "physical_event" });
  ok.firmware_qualification.observed = ok.firmware_qualification.observed.filter((item) => item.firmware);
  h.controls.setup({ admin: ok, publicState: { session: ok } });
  assert.doesNotMatch(h.elements.get("alert").textContent, /Firmware/);
  assert.match(h.elements.get("firmware-summary-text").textContent, /^Firmwares qualifiés · Événement physique · 2 version/);
  assert.equal(h.elements.get("firmware-summary").dataset.health, "ok");
  const revoked = catalogAdmin({ allowlist: ["release-a", "release-b"], profile: "physical_event", conflicts: ["release-b"] });
  h.controls.setup({ admin: revoked, publicState: { session: revoked } });
  assert.match(h.elements.get("alert").textContent, /release-b révoquée.*Liste de session inchangée/);
});

test("catalog qualification and revocation send exact audited bodies only after explicit confirmation", async () => {
  const h = await app({ confirmResult: true, catalog: catalogFixture, mutateResult: (path, body) => ({ at: "now", reason: body.reason, previous: null,
    entry: { firmware: body.firmware, usage: body.usage ?? "physical", status: body.action === "qualify" ? "qualified" : "revoked", rev: body.expected_rev + 1 },
    affected_sessions: body.action === "revoke" ? [{ session_id: "00000000-0000-4000-8000-000000000001", phase: "SEQUENCE" }] : [] }) });
  const admin = catalogAdmin();
  h.controls.setup({ admin, publicState: { session: admin }, catalog: catalogFixture });
  const field = (id, value) => { h.elements.get(id).value = value; (h.elements.get(id).oninput || h.elements.get(id).onchange)(); };
  field("catalog-firmware", "release-c");
  field("catalog-reason", "Recette materielle 5 Buddies");
  assert.equal(h.elements.get("catalog-qualify").disabled, true, "usage and confirmation required");
  field("catalog-usage", "physical");
  h.elements.get("catalog-confirmed").checked = true; h.elements.get("catalog-confirmed").onchange();
  assert.equal(h.elements.get("catalog-revoke").disabled, true, "unknown version cannot be revoked");
  await h.elements.get("catalog-qualify").onclick();
  assert.deepEqual(h.mutations[0], { path: "/api/quest/admin/firmware-catalog", key: "00000000-0000-4000-8000-000000000099",
    body: { action: "qualify", firmware: "release-c", expected_rev: 0, usage: "physical", reason: "Recette materielle 5 Buddies", confirmed: true } });
  assert.equal(h.elements.get("catalog-confirmed").checked, false);
  field("catalog-firmware", "release-a");
  field("catalog-reason", "Defaut detecte en recette");
  h.elements.get("catalog-confirmed").checked = true; h.elements.get("catalog-confirmed").onchange();
  assert.equal(h.elements.get("catalog-qualify").disabled, true, "already qualified");
  await h.elements.get("catalog-revoke").onclick();
  assert.deepEqual(h.mutations[1].body, { action: "revoke", firmware: "release-a", expected_rev: 1, reason: "Defaut detecte en recette", confirmed: true });
  assert.match(h.elements.get("firmware-catalog-state").textContent, /INCHANGÉE.*00000000 \(SEQUENCE\)/);
});

test("applying qualified firmwares requires an explicit profile, never proposes virtual versions for the physical event and resumes exactly", async () => {
  const sessionStorage = new Map();
  const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => { throw new ApiError(0, "Timeout"); } });
  const admin = catalogAdmin();
  h.controls.setup({ admin, publicState: { session: admin }, catalog: catalogFixture });
  assert.equal(h.elements.get("firmware-profile").value, "", "no profile is ever preselected");
  assert.equal(h.elements.get("apply-firmware").disabled, true);
  h.elements.get("firmware-profile").value = "physical_event"; h.elements.get("firmware-profile").onchange();
  assert.deepEqual(optionLabels(h, "apply-versions").map((text) => text.split(" — ")[0]), ["release-a", "release-b"]);
  h.elements.get("firmware-profile").value = "virtual_rehearsal"; h.elements.get("firmware-profile").onchange();
  assert.ok(optionLabels(h, "apply-versions").some((text) => text.startsWith("vhub-1 — Virtual")));
  assert.match(h.elements.get("apply-status").textContent, /Ne jamais utiliser pour l'événement réel/);
  h.elements.get("firmware-profile").value = "physical_event"; h.elements.get("firmware-profile").onchange();
  h.elements.get("apply-reason").value = "Catalogue recette du 1er novembre"; h.elements.get("apply-reason").oninput();
  h.elements.get("apply-confirmed").checked = true; h.elements.get("apply-confirmed").onchange();
  assert.equal(h.elements.get("apply-firmware").disabled, false);
  await h.elements.get("apply-firmware").onclick();
  assert.deepEqual(h.mutations[0].body, { session_id: admin.session_id, expected_phase_rev: 5, expected_championship_rev: 8,
    expected_duel_rev: 3, duel_id: admin.race.duel.id, profile: "physical_event", allowlist: ["release-a", "release-b"],
    replace_existing: false, reason: "Catalogue recette du 1er novembre", confirmed: true });
  assert.equal(sessionStorage.size, 1, "uncertain application is retained for exact resume");
  const reloaded = await app({ sessionStorage, mutateResult: (_, body) => applyResult(body) });
  reloaded.controls.setup({ admin, publicState: { session: admin }, catalog: catalogFixture });
  await reloaded.elements.get("retry-mutation").onclick();
  assert.deepEqual(reloaded.mutations[0], h.mutations[0]);
  assert.equal(sessionStorage.size, 0);
  assert.equal(reloaded.elements.get("uncertain").hidden, true);
});

test("replacing an existing qualified list needs a dedicated confirmation; drafts survive SSE/REST refreshes", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => applyResult(body) });
  const admin = catalogAdmin({ allowlist: ["release-a"], profile: "physical_event" });
  h.controls.setup({ admin, publicState: { session: admin }, catalog: catalogFixture });
  assert.equal(h.elements.get("firmware-profile").value, "physical_event", "applied profile is visible");
  assert.equal(h.elements.get("apply-replace-label").hidden, true);
  const labels = h.elements.get("apply-versions").children;
  labels[1].children[0].checked = true; labels[1].children[0].onchange();
  assert.equal(h.elements.get("apply-replace-label").hidden, false);
  h.elements.get("apply-reason").value = "Ajout release-b qualifiee"; h.elements.get("apply-reason").oninput();
  h.elements.get("apply-confirmed").checked = true; h.elements.get("apply-confirmed").onchange();
  h.elements.get("catalog-firmware").value = "draft-version"; h.elements.get("catalog-firmware").oninput();
  const refreshed = catalogAdmin({ allowlist: ["release-a"], profile: "physical_event" });
  refreshed.devices[0].last_seen_at = new Date().toISOString();
  h.controls.setup({ admin: refreshed, publicState: { session: refreshed }, catalog: { ...catalogFixture } });
  assert.equal(h.elements.get("apply-reason").value, "Ajout release-b qualifiee");
  assert.equal(h.elements.get("apply-confirmed").checked, true);
  assert.equal(h.elements.get("catalog-firmware").value, "draft-version");
  assert.equal(h.elements.get("apply-versions").children[1].children[0].checked, true);
  assert.equal(h.elements.get("apply-firmware").disabled, true, "replacement not yet confirmed");
  h.elements.get("apply-replace").checked = true; h.elements.get("apply-replace").onchange();
  await h.elements.get("apply-firmware").onclick();
  assert.equal(h.mutations[0].body.replace_existing, true);
  assert.deepEqual(h.mutations[0].body.allowlist, ["release-a", "release-b"]);
});

test("catalog model helpers refuse virtual versions on physical sessions and invalid resume bodies", async () => {
  const race = await import("../../web/admin/race.mjs");
  const admin = catalogAdmin();
  assert.throws(() => race.catalogApplicationCommand(admin, "physical_event", ["vhub-1"], false, "Recette du hub", true), /absente ou révoquée/);
  assert.throws(() => race.catalogApplicationCommand(admin, "", ["release-a"], false, "Recette du hub", true), /profil/);
  assert.equal(race.catalogApplicationCommand(admin, "virtual_rehearsal", ["vhub-1"], false, "Recette du hub", true).body.profile, "virtual_rehearsal");
  admin.firmware_qualification.applicable = false;
  assert.throws(() => race.catalogApplicationCommand(admin, "physical_event", ["release-a"], false, "Recette atelier", true), /verrouillée/);
  assert.throws(() => race.catalogMutationCommand({ entries: [] }, "qualify", "fw*", "physical", "Recette atelier", true), /wildcard/);
  assert.throws(() => race.catalogMutationCommand({ entries: [] }, "qualify", "fw-1", "", "Recette atelier", true), /Usage/);
  const store = new Map(), storage = { getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) };
  const body = { session_id: admin.session_id, expected_phase_rev: 5, expected_championship_rev: 8, expected_duel_rev: 3,
    duel_id: admin.race.duel.id, profile: "physical_event", replace_existing: false, allowlist: ["release-a"], reason: "Recette atelier", confirmed: true };
  const operation = { path: "/api/quest/race/admin/firmware-catalog", key: "00000000-0000-4000-8000-000000000099", body };
  race.saveRaceOperation(storage, "u", operation);
  assert.deepEqual(race.loadRaceOperation(storage, "u"), operation);
  race.saveRaceOperation(storage, "u", { ...operation, body: { ...body, profile: "anything" } });
  assert.throws(() => race.loadRaceOperation(storage, "u"), /reprise invalide/);
});

// S2 — session profile at creation and server-frozen start chapter.
const S2_SESSION = "00000000-0000-4000-8000-000000000001";
function assignmentAdmin(buddies, { acked = buddies, teams: teamCount = Math.max(1, Math.floor(buddies / 5)) } = {}) {
  const teams = Array.from({ length: teamCount }, (_, i) => ({ team_id: `T${String(i + 1).padStart(2, "0")}`,
    team_name: `Équipe ${i + 1}`, color: (0x100000 + i * 4099).toString(16).toUpperCase(), team_shape: "circle",
    state: "ASSIGNED", progress: 0, word_validated: false, word: "SECRET" }));
  const assignments = Array.from({ length: buddies }, (_, i) => ({ hardware_id: (i + 1).toString(16).padStart(16, "0"),
    team_id: teams[i % teamCount].team_id, active: true, revision: 1, position: Math.floor(i / teamCount) + 1,
    size: 5, symbol: 1, letter: "A" }));
  const devices = assignments.map((item, i) => ({ hardware_id: item.hardware_id, boot_id: "1111111111111111",
    enrolled: true, retained: true, online: true, assignment_ack_rev: i < acked ? 1 : 0, game_start_ack_rev: 0,
    last_seen_at: new Date().toISOString() }));
  return { session_id: S2_SESSION, phase: "ASSIGNMENT", phase_rev: 3, assignment_rev: 1, active: true,
    registration_open: false, started_at: null, teams, devices, assignments, race: null, final: null,
    firmware_profile: "physical_event", firmware_qualification: { profile: "physical_event", allowlist: ["release-a"],
      catalog_status: [{ firmware: "release-a", catalog: "QUALIFIED" }], observed: [], config_valid: true } };
}
const s2Setup = (h, admin, extra = {}) => h.controls.setup({ admin, publicState: { session: admin }, ...extra });
const choose = (h, id) => {
  for (const other of ["chapter-challenge-1", "chapter-challenge-2", "chapter-final"]) h.elements.get(other).checked = other === id;
  h.elements.get(id).onchange();
};
const fillDirect = (h, reason = "Recette atelier du chapitre direct") => {
  h.elements.get("chapter-reason").value = reason;
  h.elements.get("chapter-reason").oninput();
  h.elements.get("chapter-confirmed").checked = true;
  h.elements.get("chapter-confirmed").onchange();
};
const championshipResult = (body) => ({ session_id: body.session_id, phase: "SEQUENCE", phase_rev: body.expected_phase_rev + 1,
  championship_rev: 1, duel_id: null, championship_entry: { at: "2026-11-05T12:00:00.000Z", actor_id: "admin",
    reason: body.reason, skipped: ["CHALLENGE_1"], sync_queued: 15,
    teams: [1, 2, 3].map((i) => ({ team_id: `T0${i}`, word_validated: false, bonus: 0, state: "ASSIGNED" })) } });
const finalResult = (body) => ({ session_id: body.session_id, phase: "FINAL", phase_rev: body.expected_phase_rev + 1,
  final: { stage: "REVEAL", final_rev: 1, entry: "DIRECT", validated: 0, expected: 5 }, audit: { at: "now", reason: body.reason } });

test("S2 creation sends the selected firmware profile without reason and displays the server snapshot profile", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => ({ session_id: "00000000-0000-4000-8000-000000000002",
    phase: "REGISTRATION", phase_rev: 0, firmware_application: { profile: body.firmware_profile,
      allowlist: body.firmware_profile === "virtual_rehearsal" ? ["release-a", "virtual-hub-1"] : ["release-a"], warning: null } }) });
  h.controls.setup({ admin: { ...h.snapshot, phase: "ARCHIVED" }, publicState: { session: null } });
  assert.match(h.elements.get("next-title").textContent, /Créer une session/);
  assert.match(h.elements.get("next-description").textContent, /Événement physique/);
  assert.equal(h.elements.get("workflow-panel").open, true, "canal and profile are visible before creation");
  h.elements.get("channel").value = "6";
  Object.assign(h.snapshot, { phase: "REGISTRATION", firmware_profile: "physical_event",
    firmware_qualification: { profile: "physical_event", allowlist: ["release-a"], catalog_status: [{ firmware: "release-a", catalog: "QUALIFIED" }] } });
  await h.elements.get("create").onclick();
  assert.deepEqual(h.mutations[0].body, { channel: 6, firmware_profile: "physical_event" });
  assert.equal("reason" in h.mutations[0].body || "confirmed" in h.mutations[0].body, false);
  assert.equal(h.elements.get("session-profile").hidden, false);
  assert.match(h.elements.get("session-profile").textContent, /Profil appliqué : Événement physique.*1 firmware\(s\) qualifié\(s\)/);
  assert.equal(h.elements.get("session-profile").dataset.health, "ok");

  h.elements.get("profile-virtual").checked = true;
  Object.assign(h.snapshot, { firmware_profile: "virtual_rehearsal",
    firmware_qualification: { profile: "virtual_rehearsal", allowlist: ["release-a", "virtual-hub-1"], catalog_status: [] } });
  await h.elements.get("create").onclick();
  assert.deepEqual(h.mutations[1].body, { channel: 6, firmware_profile: "virtual_rehearsal" });
  assert.match(h.elements.get("session-profile").textContent, /Recette avec Hub virtuel.*2 firmware\(s\) qualifié\(s\)/);
});

test("S2 empty or revoked session versions are explicit warnings, never auto-replaced", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => ({ session_id: S2_SESSION, phase: "REGISTRATION",
    phase_rev: 0, firmware_application: { profile: body.firmware_profile, allowlist: [], warning: "NO_QUALIFIED_FIRMWARE" } }) });
  const admin = assignmentAdmin(5);
  admin.firmware_qualification = { profile: "physical_event", allowlist: [], catalog_status: [] };
  s2Setup(h, admin);
  assert.match(h.elements.get("session-profile").textContent, /0 firmware\(s\).*AUCUNE version compatible/);
  assert.equal(h.elements.get("session-profile").dataset.health, "attention");
  admin.firmware_qualification = { profile: "physical_event", allowlist: ["release-a"],
    catalog_status: [{ firmware: "release-a", catalog: "REVOKED" }] };
  s2Setup(h, admin);
  assert.match(h.elements.get("session-profile").textContent, /1 firmware\(s\).*1 version\(s\) de la session révoquée.*liste inchangée/);
  assert.equal(h.mutations.length, 0, "a catalog change never triggers an automatic application");
  h.elements.get("channel").value = "3";
  await h.elements.get("create").onclick();
  assert.equal(h.mutations.length, 1, "creation with an empty catalog is still allowed, with a warning");
});

test("S2 ACK incomplete: the three choices are shown, direct starts unavailable with a reason", async () => {
  const h = await app();
  s2Setup(h, assignmentAdmin(15, { acked: 14 }));
  assert.equal(h.elements.get("start-chapter-panel").hidden, false);
  assert.match(h.elements.get("next-title").textContent, /Attendre les ACK/);
  for (const id of ["chapter-challenge-1", "chapter-challenge-2", "chapter-final"]) {
    assert.equal(h.elements.get(id).disabled, true);
    assert.match(h.elements.get(`${id}-info`).textContent, /ACK d’affectation incomplets : 14\/15/);
  }
  assert.equal(h.elements.get("chapter-start").disabled, true);
});

test("S2 N=4 and N=5: championship unavailable with roster reason, final available", async () => {
  for (const buddies of [4, 5]) {
    const h = await app();
    s2Setup(h, assignmentAdmin(buddies));
    assert.match(h.elements.get("next-title").textContent, /Choisir le chapitre à démarrer/);
    assert.equal(h.elements.get("next-action").hidden, true, "a single primary action is visible");
    assert.equal(h.elements.get("chapter-challenge-1").disabled, false);
    assert.equal(h.elements.get("chapter-challenge-2").disabled, true);
    assert.match(h.elements.get("chapter-challenge-2-info").textContent, /Trois équipes minimum/);
    assert.equal(h.elements.get("chapter-final").disabled, false);
    assert.equal(h.elements.get("chapter-start").disabled, false, "Challenge 1 is the default choice");
    assert.equal(h.elements.get("chapter-direct").hidden, true, "no reason for the normal route");
  }
  const three = await app();
  s2Setup(three, assignmentAdmin(3));
  assert.equal(three.elements.get("chapter-final").disabled, true);
  assert.match(three.elements.get("chapter-final-info").textContent, /Quatre Buddies réellement affectés minimum : 3/);
});

test("S2 N=15 and N=70: championship and final available; reason and confirmation are mandatory", async () => {
  for (const buddies of [15, 70]) {
    const h = await app({ confirmResult: true, mutateResult: (path, body) => path.includes("/race/") ? championshipResult(body) : finalResult(body) });
    s2Setup(h, assignmentAdmin(buddies));
    assert.equal(h.elements.get("chapter-challenge-2").disabled, false);
    assert.equal(h.elements.get("chapter-final").disabled, false);
    choose(h, "chapter-challenge-2");
    assert.equal(h.elements.get("chapter-direct").hidden, false);
    assert.equal(h.elements.get("chapter-start").textContent, "Accéder au championnat");
    assert.equal(h.elements.get("chapter-start").disabled, true);
    assert.match(h.elements.get("chapter-status").textContent, /motif/);
    h.elements.get("chapter-reason").value = "Recette";
    h.elements.get("chapter-reason").oninput();
    assert.equal(h.elements.get("chapter-start").disabled, true, "short reason refused");
    fillDirect(h);
    assert.equal(h.elements.get("chapter-start").disabled, false);
    h.elements.get("chapter-reason").value = "Recette atelier modifiée après coche";
    h.elements.get("chapter-reason").oninput();
    assert.equal(h.elements.get("chapter-confirmed").checked, false, "changing the reason resets the confirmation");
    assert.equal(h.elements.get("chapter-start").disabled, true);
    choose(h, "chapter-final");
    fillDirect(h);
    assert.equal(h.elements.get("chapter-start").textContent, "Préparer le final");
    assert.equal(h.mutations.length, 0);
  }
});

test("S2 route A reuses exactly the existing start_game transition", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => ({ session_id: body.session_id, phase: "STARTED", phase_rev: 4 }) });
  s2Setup(h, assignmentAdmin(15));
  assert.equal(h.elements.get("chapter-start").textContent, "Démarrer le Challenge 1");
  await h.elements.get("chapter-start").onclick();
  assert.deepEqual(h.mutations, [{ path: "/api/quest/admin/transition",
    body: { session_id: S2_SESSION, expected_phase_rev: 3, action: "start_game" }, key: h.mutations[0].key }]);
});

test("S2 route B enters the championship, then proposes opening without claiming SYNC_STATE reception", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => championshipResult(body) });
  const admin = assignmentAdmin(15);
  s2Setup(h, admin);
  choose(h, "chapter-challenge-2");
  fillDirect(h);
  Object.assign(h.snapshot, { ...admin, phase: "SEQUENCE", phase_rev: 4, start_chapter: "CHALLENGE_2", skipped_chapters: ["CHALLENGE_1"],
    championship_entry: championshipResult({ session_id: S2_SESSION, expected_phase_rev: 3, reason: "Recette atelier du chapitre direct" }).championship_entry });
  await h.elements.get("chapter-start").onclick();
  assert.equal(h.mutations.length, 1);
  assert.equal(h.mutations[0].path, "/api/quest/race/admin/championship");
  assert.deepEqual(h.mutations[0].body, { session_id: S2_SESSION, expected_phase_rev: 3, action: "enter_championship",
    reason: "Recette atelier du chapitre direct", confirmed: true });
  assert.equal(h.elements.get("chapter-reason").value, "");
  assert.equal(h.elements.get("start-chapter-panel").hidden, true, "no second start choice");
  assert.match(h.elements.get("phase-label").textContent, /Championnat/);
  assert.match(h.elements.get("next-title").textContent, /Ouvrir le championnat/);
  assert.match(h.elements.get("next-description").textContent, /SYNC_STATE mis en file : aucune réception Buddy n’en est déduite/);
  assert.match(h.elements.get("next-description").textContent, /RACE_ACK ACTIVE/);
  assert.match(h.elements.get("start-chapter-label").textContent, /Challenge 2.*ignoré\(s\) : Challenge 1/);
  assert.equal(h.elements.get("race-actions").scrolled, true, "focus moves to the championship controls");
  assert.equal(h.elements.get("race-start").disabled, true, "opening is distinct from starting duels");
});

test("S2 route C prepares the direct final: REVEAL, no podium, orientation not claimed", async () => {
  const h = await app({ confirmResult: true, mutateResult: (_, body) => finalResult(body) });
  const admin = assignmentAdmin(5);
  s2Setup(h, admin);
  choose(h, "chapter-final");
  fillDirect(h);
  Object.assign(h.snapshot, { ...admin, phase: "FINAL", phase_rev: 4, start_chapter: "FINAL", skipped_chapters: ["CHALLENGE_1", "CHALLENGE_2"],
    final: { stage: "REVEAL", final_rev: 1, entry: "DIRECT", stage_started_at: new Date().toISOString(),
      deadline_at: new Date(Date.now() + 10000).toISOString(), validated: 0, expected: 5, resolved_count: 0, bulbs: 0,
      buddy_mode: null, cc_replay_rev: 0, assignment_rev: 1, complete: false, participants: [], operations: [] } });
  await h.elements.get("chapter-start").onclick();
  assert.equal(h.mutations[0].path, "/api/quest/final/admin/command");
  assert.deepEqual(h.mutations[0].body, { session_id: S2_SESSION, expected_phase_rev: 3, action: "begin_final_direct",
    reason: "Recette atelier du chapitre direct", confirmed: true });
  assert.equal(h.elements.get("start-chapter-panel").hidden, true);
  assert.match(h.elements.get("phase-label").textContent, /Final/);
  assert.match(h.elements.get("next-title").textContent, /REVEAL/);
  assert.match(h.elements.get("next-description").textContent, /Entrée REVEAL : aucune orientation n’est encore demandée/);
  assert.doesNotMatch(h.elements.get("next-description").textContent, /classement final|orientations? confirmée|victoire/i);
  assert.match(h.elements.get("start-chapter-label").textContent, /Chapitre 3.*Challenge 1, Championnat/);
  assert.equal(h.elements.get("final-panel").scrolled, true);
});

test("S2 double click sends a single direct start request", async () => {
  let release;
  const h = await app({ confirmResult: true, mutateResult: (_, body) => new Promise((resolve) => { release = () => resolve(championshipResult(body)); }) });
  s2Setup(h, assignmentAdmin(15));
  choose(h, "chapter-challenge-2");
  fillDirect(h);
  const first = h.elements.get("chapter-start").onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.elements.get("chapter-start").disabled, true, "disabled while the request is in flight");
  await h.elements.get("chapter-start").onclick();
  release();
  await first;
  assert.equal(h.mutations.length, 1);
});

test("S2 stale revision is definitive; ambiguous HTTP survives reload and resumes with the same key", async () => {
  const stale = await app({ confirmResult: true, mutateResult: () => {
    throw new ApiError(409, "STALE_REVISION", { serverCode: "STALE_REVISION", definitive: true });
  } });
  s2Setup(stale, assignmentAdmin(15));
  choose(stale, "chapter-final");
  fillDirect(stale);
  await stale.elements.get("chapter-start").onclick();
  assert.match(stale.elements.get("alert").textContent, /STALE_REVISION/);
  assert.equal(stale.elements.get("uncertain").hidden, true, "a definitive refusal is not resumable");

  const sessionStorage = new Map();
  const h = await app({ sessionStorage, confirmResult: true, mutateResult: () => { throw new ApiError(0, "Timeout"); } });
  const admin = assignmentAdmin(15);
  s2Setup(h, admin);
  choose(h, "chapter-challenge-2");
  fillDirect(h);
  await h.elements.get("chapter-start").onclick();
  assert.equal(sessionStorage.size, 1);
  assert.equal(h.elements.get("uncertain").hidden, false);
  assert.match(h.elements.get("next-title").textContent, /Reprendre/);
  assert.equal(h.elements.get("chapter-start").disabled, true, "no new choice while an operation is uncertain");
  const reloaded = await app({ sessionStorage, mutateResult: (_, body) => championshipResult(body) });
  assert.equal(reloaded.mutations.length, 0, "nothing is retransmitted automatically after reload");
  s2Setup(reloaded, admin);
  await reloaded.elements.get("retry-mutation").onclick();
  assert.deepEqual(reloaded.mutations[0], h.mutations[0]);
  assert.equal(sessionStorage.size, 0);
});

test("S2 a frozen start chapter is never offered again after reload or SSE refresh", async () => {
  const h = await app();
  const admin = { ...assignmentAdmin(15), phase: "SEQUENCE", start_chapter: "CHALLENGE_2", skipped_chapters: ["CHALLENGE_1"] };
  s2Setup(h, admin, { realtime: "interrompu" });
  assert.equal(h.elements.get("start-chapter-panel").hidden, true);
  assert.equal(h.elements.get("start-chapter-label").hidden, false);
  const back = { ...assignmentAdmin(15), start_chapter: "FINAL" };
  s2Setup(h, back);
  assert.equal(h.elements.get("start-chapter-panel").hidden, true, "a chosen chapter hides the choice even in ASSIGNMENT");
  const race = await import("../../web/admin/race.mjs");
  assert.throws(() => race.startChapterCommand(back, "CHALLENGE_1"), /Départ indisponible/);
  s2Setup(h, assignmentAdmin(15), { stale: true });
  assert.equal(h.elements.get("chapter-start").disabled, true, "stale snapshot blocks every start");
  assert.match(h.elements.get("chapter-status").textContent, /snapshot frais/);
});

test("S2 skipped Challenge 1 never reports missing start ACK in the cockpit", async () => {
  const h = await app();
  const admin = { ...assignmentAdmin(5), phase: "FINAL", start_chapter: "FINAL", skipped_chapters: ["CHALLENGE_1", "CHALLENGE_2"],
    final: { stage: "ORIENTATION", final_rev: 2, entry: "DIRECT", validated: 2, expected: 5, resolved_count: 0, bulbs: 28,
      buddy_mode: "ORIENT", cc_replay_rev: 0, assignment_rev: 1, complete: false, participants: [], operations: [],
      stage_started_at: new Date().toISOString(), deadline_at: null } };
  s2Setup(h, admin);
  assert.equal(h.elements.get("buddy-incidents").children.length, 0);
  assert.match(h.elements.get("next-description").textContent, /2\/5 ORIENTATION_LOCKED/);
  assert.match(h.elements.get("start-condition").textContent, /Challenge 1 ignoré/);
});
