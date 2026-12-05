import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import raceFixtures from "../fixtures/control-center-race.cjs";
import finalFixtures from "../fixtures/control-center-final.cjs";
import { createRacePresentation, raceProjection, updateRaceClock } from "../../web/control-center/race-view.mjs";
import { createAudioAmbienceAdapter } from "../../web/control-center/audio-ambience.mjs";
import { symbolSvg } from "../../web/control-center/symbols.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const sessionId = "00000000-0000-4000-8000-000000000001";
const identities = [
  ["T01", "Rouge", "FF0000", "circle"], ["T02", "Orange", "FF3200", "square"],
  ["T03", "Jaune", "FF9600", "diamond"], ["T04", "Verte", "00FF00", "circle"],
  ["T05", "Turquoise", "00FFFF", "square"], ["T06", "Bleue", "0000FF", "diamond"],
  ["T07", "Violette", "C000FF", "circle"], ["T08", "Rose", "FF006F", "square"],
  ["T09", "Émeraude", "00B060", "diamond"], ["T10", "Grise", "8E8E93", "circle"],
];

class Element {
  constructor() {
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.textContent = "";
    this.isHidden = false;
    this.classes = new Set();
    this.listeners = new Map();
    this.animations = [];
    this.visualLeft = undefined;
    this.classList = {
      toggle: (name, force) => {
        const enabled = force === undefined ? !this.classes.has(name) : force;
        if (enabled) this.classes.add(name);
        else this.classes.delete(name);
        return enabled;
      },
      contains: (name) => this.classes.has(name),
    };
  }
  get hidden() { return this.isHidden; }
  set hidden(value) { this.isHidden = !!value; }
  get className() { return [...this.classes].join(" "); }
  set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  getBoundingClientRect() {
    const moving = this.animations.some((animation) => !animation.cancelled &&
      animation.keyframes[0].transform?.startsWith("translateX"));
    const left = moving && this.visualLeft !== undefined ? this.visualLeft : (parseFloat(this.style.left) || 0) * 10;
    return { left, top: 0, width: 500, height: 200 };
  }
  animate(keyframes, options) {
    const animation = {
      keyframes, options, cancelled: false,
      cancel() { this.cancelled = true; this.oncancel?.(); },
      finish() { this.onfinish?.(); },
    };
    this.animations.push(animation);
    return animation;
  }
}

function team(index, validated = false, rank = null) {
  const [team_id, name, color, team_shape] = identities[index];
  return { team_id, team_name: `Équipe ${name}`, color, team_shape, members: 7, word_validated: validated, rank };
}

function snapshot({ id = sessionId, phase = "WORD", revealed = true, qr = false, teams = [], registered = 65, online = 64 } = {}) {
  return {
    session: { session_id: id, phase, teams_revealed: revealed, qr_visible: qr },
    counts: { registered, online, assigned: registered },
    teams,
  };
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

async function loadPage(initialSnapshot, {
  hidden = false, reducedMotion = false, symbolRegistry, storage, eventAdapter,
} = {}) {
  const html = read("web/control-center/index.html");
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map((match) => [match[1], new Element()]));
  const chapters = [...html.matchAll(/<span data-phase="([^"]+)">/g)].map((match) => {
    const element = new Element();
    element.dataset.phase = match[1];
    return element;
  });
  const timers = new Map();
  const intervals = new Map();
  let nextTimer = 1;
  let current = initialSnapshot;
  let invalidation;
  let connectionStatus;
  let fail = false;
  let pendingRead;
  let monotoneNow = 100;
  const documentListeners = new Map();
  const windowListeners = new Map();
  const mediaListeners = new Set();
  const warnings = [];
  const eventCalls = [];
  const ambienceCalls = [];
  const events = eventAdapter || {
    emit: (id) => eventCalls.push(["emit", id]),
    cancel: (id) => eventCalls.push(["cancel", id]),
    cancelRace: () => eventCalls.push(["cancelRace"]),
  };
  const media = {
    matches: reducedMotion,
    addEventListener: (name, callback) => { if (name === "change") mediaListeners.add(callback); },
    removeEventListener: (name, callback) => { if (name === "change") mediaListeners.delete(callback); },
  };
  const api = {
    publicSnapshot: async () => {
      if (fail) throw new Error("offline");
      const result = structuredClone(current);
      if (pendingRead) await pendingRead;
      return result;
    },
    subscribe: (update, status) => {
      invalidation = update;
      connectionStatus = status;
      status("Connecte; reprise par snapshot REST active.");
      return () => {};
    },
  };
  const document = {
    hidden,
    body: new Element(),
    addEventListener: (name, callback) => documentListeners.set(name, callback),
    createElement: () => new Element(),
    createElementNS: () => new Element(),
    getElementById: (id) => {
      assert.ok(elements.has(id), `missing element #${id}`);
      return elements.get(id);
    },
    querySelectorAll: (selector) => selector === ".chapters [data-phase]" ? chapters : [],
  };
  const window = {
    addEventListener: (name, callback) => windowListeners.set(name, callback),
    matchMedia: () => media,
    setInterval: (callback, delay) => { intervals.set(delay, callback); return delay; },
    clearInterval() {},
    setTimeout: (callback, delay) => {
      const id = nextTimer++;
      timers.set(id, { callback, delay, due: monotoneNow + delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    sessionStorage: storage || memoryStorage(),
  };
  const source = ["web/admin/team-identity.mjs", "web/control-center/symbols.mjs",
    "web/control-center/race-view.mjs", "web/control-center/race-animations.mjs",
    "web/control-center/final-state.mjs", "web/control-center/final-scene.mjs", "web/control-center/app.mjs"]
    .map((file) => read(file).replace(/^import .+\r?\n/gm, "").replace(/^export /gm, "")
      .replaceAll("import.meta.url", '"https://preview.invalid/control-center/app.mjs"')).join("\n");
  const controls = runInNewContext(`${source}\n({ refresh, tickClock: () => { updateRaceClock(snapshot, snapshotReceivedAt, performance.now(), { $ }); finalScene.tick(); } });`, {
    document, window, URL, AbortSignal, performance: { now: () => monotoneNow },
    console: { warn: (...args) => warnings.push(args) },
    fetch: async () => ({ ok: true, json: async () => symbolRegistry ||
      JSON.parse(read("web/control-center/symbol-registry-v2.json")) }),
    QuestApi: class { constructor() { return api; } },
    loadPocketBaseUrl: async () => "https://pb.invalid",
    audioReady: Promise.resolve({
      setAmbience(id, { restore }) {
        ambienceCalls.push({ id, restore, scene: elements.get("race-section").dataset.view });
        return true;
      },
    }),
    createAudioAmbienceAdapter,
    createAudioEventsAdapter: () => events,
    createBuddyRegistrationAudioAdapter: () => ({ accept() {}, breakContinuity() {} }),
    createAudioFinalEventsAdapter: () => ({ accept() {}, breakContinuity() {}, dispose() {} }),
  });
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const $ = (id) => elements.get(id);
  return {
    $,
    chapters,
    timers,
    eventCalls,
    ambienceCalls,
    warnings,
    async show(value) { current = value; await controls.refresh(); },
    async invalidate(value) { current = value; await invalidation(); },
    status: (value) => connectionStatus(value),
    fail: (value) => { fail = value; },
    hold: (value) => { pendingRead = value; },
    timersWithDelay: (delay) => [...timers.values()].filter((timer) => timer.delay === delay).length,
    fire(delay) {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `no timer with delay ${delay}`);
      timers.delete(entry[0]);
      entry[1].callback();
    },
    hasClass: (name) => $("screen").classList.contains(name),
    click: (id) => $(id).listeners.get("click")(),
    advance(ms) { monotoneNow += ms; controls.tickClock(); },
    tickRaceInterval() { intervals.get(100)(); },
    advanceTimers(ms) {
      const target = monotoneNow + ms;
      while (true) {
        const due = [...timers.entries()].filter(([, timer]) => timer.due <= target)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!due) break;
        monotoneNow = due[1].due;
        timers.delete(due[0]);
        due[1].callback();
      }
      monotoneNow = target;
      controls.tickClock();
    },
    visibility(value) {
      document.hidden = value;
      documentListeners.get("visibilitychange")();
    },
    reducedMotion(value) {
      media.matches = value;
      for (const listener of mediaListeners) listener({ matches: value });
    },
    pagehide: () => windowListeners.get("pagehide")(),
  };
}

function textOf(element) {
  return [element.textContent || "", ...element.children.map(textOf)].join(" ").replace(/\s+/g, " ");
}

const victoryDelay = 5000;

test("A separates preparation and readiness without a timer or personal revelation", async () => {
  const page = await loadPage(raceFixtures.raceSceneFixture("preparing"));
  assert.equal(page.$("race-status").textContent, "Les équipes se préparent !");
  assert.doesNotMatch(page.$("race-caption").textContent, /imminent/);
  assert.equal(page.$("race-section").dataset.view, "A");
  await page.show(raceFixtures.raceSceneFixture("ready"));
  assert.match(page.$("race-status").textContent, /Prêts pour le départ/);
  assert.equal(page.$("race-caption").textContent, "Le départ est imminent !");
  assert.equal(page.$("race-clock").hidden, true);
  assert.equal(page.$("race-overview").hidden, true);
  assert.doesNotMatch(textOf(page.$("race-lanes")), /Points au classement/);
});

test("public race wording follows the official scene, outcome and calendar", async () => {
  for (const scene of ["waiting", "preparing", "ready", "running", "ten", "timeout", "tie", "cancel", "final"]) {
    const value = raceFixtures.raceSceneFixture(scene);
    const page = await loadPage(value);
    if (["ten", "timeout", "tie"].includes(scene)) page.click("race-last-result");
    const visible = ["race-summary", "race-status", "race-caption", "race-result", "race-next-title"]
      .map((id) => page.$(id).textContent).join(" ");
    assert.equal(visible.includes("Le départ est imminent !"), scene === "ready", scene);
    assert.doesNotMatch(visible, /homologuées|fournis par le serveur|départ opérateur|Prochaine affiche/);
    if (scene === "waiting") {
      assert.equal(page.$("race-status").textContent, "Le championnat continue !");
      assert.match(page.$("race-summary").textContent, /0\/10 courses terminées · 10 à jouer/);
      assert.equal(page.$("race-next-title").textContent, "À suivre : le prochain duel !");
    }
    if (scene === "final") {
      assert.equal(page.$("race-status").textContent, "Le championnat est terminé !");
      assert.equal(page.$("race-standing-title").textContent, "Classement final");
      assert.equal(page.$("race-podium").children.length, 3);
    }
    if (["ten", "timeout"].includes(scene)) {
      assert.match(page.$("race-result").textContent, /Équipe Rouge l’emporte/);
      assert.match(textOf(page.$("race-lanes")), /Points au classement : \d+ pts?/);
    }
    if (scene === "tie") assert.match(page.$("race-status").textContent, /Match nul/);
    if (scene === "cancel") assert.match(page.$("race-result").textContent, /aucun point attribué/);
  }
  const noNext = raceFixtures.raceSceneFixture("waiting");
  noNext.race.calendar = [];
  const page = await loadPage(noNext);
  assert.equal(page.$("race-next-title").textContent, "La suite du championnat");
});

test("public race details use natural point counts and explain unknown results without protocol codes", async () => {
  const waiting = raceFixtures.raceSceneFixture("waiting");
  Object.assign(waiting.race.standings[0], { total: 1, played: 1, duel_points: 1, bonus: 1 });
  const page = await loadPage(waiting);
  const standing = page.$("race-standings").children[0];
  assert.equal(standing.children[2].textContent, "1 pt");
  assert.equal(standing.children[4].textContent,
    "1 course terminée · 1 point en course · 1 point bonus de la première épreuve");

  const unknown = raceFixtures.raceSceneFixture("ten");
  unknown.race.duel.reason = "FUTURE_REASON";
  await page.show(unknown);
  page.click("race-last-result");
  assert.match(page.$("race-result").textContent, /Motif à vérifier.*Résultat à confirmer/);
  assert.doesNotMatch(page.$("race-result").textContent, /FUTURE_REASON/);
  assert.equal(page.$("race-section").dataset.outcome, "pending");
});

test("observed scene changes crossfade without delaying official values or extending the six seconds", async () => {
  const page = await loadPage(raceFixtures.raceSceneFixture("waiting"));
  const layer = page.$("race-transition-layer");
  const checkFade = (from) => {
    assert.equal(layer.hidden, false);
    assert.equal(layer.dataset.from, from);
    const animation = layer.animations.at(-1);
    assert.equal(animation.options.duration, 450);
    assert.equal(page.$("race-heading").animations.at(-1).keyframes[0].opacity, 0.86);
    return animation;
  };
  await page.show(raceFixtures.raceFixture({ phase: "PREPARING", revision: 2 }));
  assert.equal(page.$("race-section").dataset.state, "PREPARING");
  checkFade("D").finish();
  assert.equal(layer.hidden, true);

  await page.show(raceFixtures.raceFixture({ phase: "READY", revision: 3 }));
  assert.equal(page.$("race-caption").textContent, "Le départ est imminent !");
  checkFade("A").finish();

  await page.show(raceFixtures.raceFixture({ progress: 0, otherProgress: 3, revision: 4 }));
  const runningFade = checkFade("A");
  const firstLane = page.$("race-lanes").children[0];
  assert.equal(page.$("race-section").dataset.view, "B");
  await page.show(raceFixtures.raceFixture({ progress: 1, otherProgress: 3, revision: 5 }));
  assert.equal(page.$("race-lanes").children[0], firstLane);
  assert.equal(firstLane.children[0].children[2].textContent, "1/10");
  assert.equal(layer.animations.at(-1), runningFade, "a score update never restarts the scene fade");

  const result = raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, otherProgress: 7, revision: 6 });
  await page.show(result);
  assert.equal(runningFade.cancelled, true);
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(firstLane.children[0].children[2].textContent, "10/10");
  assert.equal(firstLane.children[1].children[0].style.left, "100%");
  checkFade("B").finish();
  assert.equal(page.$("race-overview").hidden, true);
  page.advanceTimers(5650);
  assert.equal(page.$("race-section").dataset.fading, "true");
  assert.equal(page.$("race-overview").hidden, false);
  assert.equal(page.$("race-standings").children.length, 10);
  const updated = structuredClone(result);
  updated.race.snapshot_revision = 7;
  updated.race.standings[0].total = 17;
  await page.show(updated);
  assert.equal(page.$("race-section").dataset.fading, "true");
  assert.match(textOf(page.$("race-standings")), /17 pts/);
  page.advanceTimers(349);
  assert.equal(page.$("race-section").dataset.view, "C");
  page.advanceTimers(1);
  assert.equal(page.$("race-section").dataset.view, "D");
  assert.equal(page.timers.size, 0);

  const next = raceFixtures.raceNextFixture();
  next.race.snapshot_revision = 8;
  next.race.standings = structuredClone(updated.race.standings);
  assert.deepEqual(next.race.standings, updated.race.standings);
  assert.deepEqual(next.race.duel.lanes.map((lane) => lane.team_id),
    [result.race.calendar[1].team_a, result.race.calendar[1].team_b]);
  await page.show(next);
  assert.equal(page.$("race-section").dataset.duelId, "next-duel");
  assert.match(page.$("race-summary").textContent, /1\/10 courses terminées/);
  checkFade("D").finish();
  assert.equal(layer.hidden, true);
  page.pagehide();
  assert.equal(page.timers.size, 0);
});

test("FINISHED, replacement duels, sessions and reconnects preempt an unfinished crossfade", async () => {
  for (const interrupt of ["finished", "duel", "session", "disconnect", "hidden"]) {
    const page = await loadPage(raceFixtures.raceFixture({ phase: "READY", revision: 1 }));
    await page.show(raceFixtures.raceFixture({ progress: 1, revision: 2 }));
    const layer = page.$("race-transition-layer");
    const old = layer.animations.at(-1);
    assert.equal(layer.hidden, false, interrupt);
    if (interrupt === "finished") {
      await page.show(raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 3 }));
      assert.equal(page.$("race-section").dataset.view, "C");
      assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "10/10");
      assert.equal(page.$("race-section").dataset.celebrating, "ten");
      assert.equal(layer.dataset.from, "B");
      assert.notEqual(layer.animations.at(-1), old);
    } else if (interrupt === "duel" || interrupt === "session") {
      await page.show(raceFixtures.raceFixture({ phase: "PREPARING", revision: 3,
        duelId: interrupt === "duel" ? "next-duel" : "fixture-duel",
        sessionId: interrupt === "session" ? "next-session" : undefined }));
      assert.equal(page.$("race-section").dataset.view, "A");
      assert.equal(layer.hidden, true);
      assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "0/10");
    } else {
      if (interrupt === "disconnect") page.status("Connexion SSE interrompue");
      else page.visibility(true);
      assert.equal(layer.hidden, true);
      if (interrupt === "disconnect") page.status("Connecte");
      else page.visibility(false);
      await page.show(raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 3 }));
      assert.equal(page.$("race-section").dataset.view, "D");
      assert.equal(page.$("race-section").dataset.celebrating, "");
      assert.equal(layer.hidden, true);
      assert.equal(page.timers.size, 0);
    }
    assert.equal(old.cancelled, true, interrupt);
    page.pagehide();
    assert.equal(layer.hidden, true);
    assert.equal(page.timers.size, 0);
  }
});

test("replacement during the final crossfade and reduced motion cleanly cancel the preview", async () => {
  for (const interrupt of ["duel", "reduced"]) {
    const page = await loadPage(raceFixtures.raceFixture({ progress: 9, revision: 1 }));
    await page.show(raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 2 }));
    page.advanceTimers(5650);
    assert.equal(page.$("race-overview").hidden, false);
    if (interrupt === "duel") {
      await page.show(raceFixtures.raceFixture({ phase: "PREPARING", duelId: "next-duel", revision: 3 }));
      assert.equal(page.$("race-section").dataset.view, "A");
      assert.equal(page.$("race-overview").hidden, true);
      page.advanceTimers(6000);
      assert.equal(page.$("race-section").dataset.view, "A");
      assert.equal(page.timers.size, 0);
    } else {
      page.reducedMotion(true);
      assert.equal(page.$("race-section").dataset.fading, "");
      assert.equal(page.$("race-overview").hidden, true);
      assert.equal(page.$("race-section").dataset.view, "C");
      page.advanceTimers(350);
      assert.equal(page.$("race-section").dataset.view, "D");
      assert.equal(page.timers.size, 0);
    }
  }
});

test("B restores 0/0, 7/5, 9/8 and reload 6/4 with twenty fixed slots and no overview", async () => {
  for (const scene of ["start", "running", "near", "reload"]) {
    const value = raceFixtures.raceSceneFixture(scene);
    const page = await loadPage(value);
    assert.equal(page.$("race-section").dataset.view, "B");
    assert.equal(page.$("race-overview").hidden, true);
    assert.equal(page.$("race-calendar").children.length, 0);
    assert.equal(page.$("race-standings").children.length, 0);
    assert.equal(page.$("live-stats").hidden, true);
    let count = 0;
    value.race.duel.lanes.forEach((lane, index) => {
      const card = page.$("race-lanes").children[index];
      assert.equal(card.children[1].attributes["aria-valuenow"], String(lane.progress));
      assert.equal(card.children[1].children[0].style.left, `${lane.progress * 10}%`);
      count += card.children[2].children.length;
    });
    assert.equal(count, 20);
    assert.equal(page.timers.size, 0);
  }
});

test("observed result celebrates once for six seconds; reload or unseen terminal duel goes directly to D", async () => {
  const page = await loadPage(raceFixtures.raceSceneFixture("running"));
  const result = raceFixtures.raceSceneFixture("ten");
  await page.show(result);
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(page.$("race-section").dataset.celebrating, "ten");
  assert.equal(page.$("race-result").hidden, false);
  assert.equal(page.$("race-overview").hidden, true);
  assert.equal(page.timersWithDelay(6000), 1);
  await page.invalidate(result);
  assert.equal(page.timersWithDelay(6000), 1, "duplicate invalidation does not restart the result");
  page.advanceTimers(5999);
  assert.equal(page.$("race-section").dataset.view, "C");
  page.advanceTimers(1);
  assert.equal(page.$("race-section").dataset.view, "D");
  await page.invalidate(result);
  assert.equal(page.$("race-section").dataset.view, "D");
  page.click("race-last-result");
  assert.equal(page.$("race-section").dataset.view, "C");
  await page.invalidate(result);
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(page.timers.size, 0);
  const reloaded = await loadPage(result);
  assert.equal(reloaded.$("race-section").dataset.view, "D");
  assert.match(reloaded.$("race-recap").textContent, /10\/10.*7\/10/);
  await page.show(raceFixtures.raceFixture({ phase: "FINISHED", duelId: "unseen-terminal" }));
  assert.equal(page.$("race-section").dataset.view, "D");
});

test("TIMEOUT 1/0, draw and cancellation preserve official positions and neutral cancellation", async () => {
  for (const scene of ["timeout", "tie", "cancel"]) {
    const value = raceFixtures.raceSceneFixture(scene);
    const page = await loadPage(value);
    if (value.race.duel.valid) page.click("race-last-result");
    assert.equal(page.$("race-section").dataset.view, "C");
    value.race.duel.lanes.forEach((lane, index) => {
      const card = page.$("race-lanes").children[index];
      assert.equal(card.children[1].children[0].style.left, `${lane.progress * 10}%`);
      const revealed = card.children[2].children.filter((slot) => slot.children[1].className === "race-glyph");
      assert.equal(revealed.length, lane.revealed.filter((id) => id !== null).length);
    });
    if (scene === "cancel") {
      assert.match(page.$("race-result").textContent, /résultat non retenu.*aucun point/);
      assert.equal(page.$("race-show-standings").hidden, true);
      assert.doesNotMatch(textOf(page.$("race-lanes")), /Points au classement/);
    }
    assert.equal(page.hasClass("celebrating"), false);
    assert.equal(page.timers.size, 0);
  }
});

test("06.4b.2 sleighs sit at x0 + (x10 - x0) * progress / 10 and only 10/10 reaches the finish", async () => {
  for (const progress of [0, 1, 5, 7, 9, 10]) {
    const page = await loadPage(raceFixtures.raceFixture({ progress, otherProgress: 3 }));
    const [card, other] = page.$("race-lanes").children;
    const traveller = card.children[1].children[0];
    assert.equal(traveller.className, "race-traveller");
    assert.equal(traveller.style.left, `${progress * 10}%`);
    assert.equal(traveller.style.color, undefined, "team colour comes from CSS, not inline style");
    const sleigh = traveller.children[0];
    assert.equal(sleigh.attributes.class, "race-sleigh");
    assert.equal(sleigh.attributes.viewBox, "0 0 220 130");
    assert.equal(sleigh.children[0].attributes.href, "#race-sleigh");
    assert.equal(card.classList.contains("arrived"), progress === 10);
    assert.equal(other.classList.contains("arrived"), false);
    assert.equal(other.children[1].children[0].style.left, "30%");
    assert.deepEqual(card.children[1].children.map((child) => child.className),
      ["race-traveller", "race-start", "race-finish"]);
  }
  const timeout = await loadPage(raceFixtures.raceSceneFixture("timeout"));
  timeout.click("race-last-result");
  const lanes = timeout.$("race-lanes").children;
  assert.deepEqual(lanes.map((card) => card.children[1].children[0].style.left), ["10%", "0%"]);
  assert.equal(lanes.some((card) => card.classList.contains("arrived")), false, "TIMEOUT 1/0 never crosses the finish");
  assert.deepEqual(lanes.map((card) => card.classList.contains("winner")), [true, false]);
  assert.equal(timeout.$("race-section").dataset.outcome, "timeout");
  assert.deepEqual(lanes.map((card) => card.children[0].children[2].textContent), ["1/10", "0/10"]);
});

test("06.4b.2 slot treatments: validated OK, expected À VOUS, revealed ENSUITE, masked ? without glyph", async () => {
  const page = await loadPage(raceFixtures.raceSceneFixture("running"));
  const official = JSON.parse(read("web/control-center/symbol-registry-v2.json"));
  const lanes = raceFixtures.raceSceneFixture("running").race.duel.lanes;
  let total = 0;
  page.$("race-lanes").children.forEach((card, laneIndex) => {
    card.children[2].children.forEach((slot, index) => {
      total += 1;
      const label = slot.children[2].textContent;
      const state = ["validated", "expected", "revealed", "masked"].filter((name) => slot.classList.contains(name));
      assert.equal(state.length, 1, `slot ${index + 1} has exactly one treatment`);
      assert.equal(label, { validated: "OK", expected: "À VOUS", revealed: "ENSUITE", masked: "MASQUÉ" }[state[0]]);
      assert.equal(slot.children[1].className, state[0] === "masked" ? "race-locked" : "race-glyph");
      if (state[0] === "masked") assert.equal(slot.children[1].textContent, "?");
      else {
        const path = slot.children[1].children[0].children[0].attributes.d;
        const id = lanes[laneIndex].revealed[index];
        assert.ok(path && official.symbols.some((symbol) => symbol.id === id), "official glyph only");
      }
    });
    assert.equal(card.children[2].children.filter((slot) => slot.classList.contains("expected")).length, 1);
  });
  assert.equal(total, 20);
  assert.equal(official.symbols.length, 7);
});

test("race visual layer is scoped, CSP-safe and keeps the common shell", () => {
  const css = read("web/control-center/style.css");
  const html = read("web/control-center/index.html");
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((rule) => rule.split("{")[0].trim()).filter(Boolean);
  for (const selector of rules.filter((value) => /race|sleigh/.test(value))) {
    if (selector.startsWith("@keyframes")) continue;
    for (const part of selector.split(",")) {
      assert.match(part.trim(), /^(?:\.screen\[data-scene="race"\]|body:has\(\.screen\[data-scene="race"\])/, part);
    }
  }
  const raceBlocks = css.split("}").filter((rule) => rule.trim().startsWith('.screen[data-scene="race"]'));
  assert.ok(raceBlocks.length > 50);
  assert.ok(raceBlocks.some((rule) => /animation|transition/.test(rule)), "race effects are scoped");
  assert.match(css, /\.race-section \*::after\s*\{\s*transition-property:\s*none\s*!important;\s*animation:\s*none\s*!important/);
  assert.match(css, /\[data-celebrating="ten"\]\s+\.race-sparks,[\s\S]*?\.race-transition-layer\s*\{\s*display:\s*none\s*!important/);
  assert.match(html, /<symbol id="race-sleigh" viewBox="0 0 220 130">/);
  assert.match(html, /id="race-sleigh-body"/);
  assert.doesNotMatch(html, /style="|<script>|<(?:script|link)[^>]+(?:src|href)="https?:/);
  assert.equal((html.match(/class="forest"/g) || []).length, 1, "the common forest is not duplicated");
  assert.match(html, /<header class="masthead">/);
});

test("D shows all ten official ranks; final podium uses ranks only, never local totals", async () => {
  const waiting = raceFixtures.raceSceneFixture("waiting");
  const page = await loadPage(waiting);
  assert.equal(page.$("race-section").dataset.view, "D");
  assert.equal(page.$("race-standings").children.length, 10);
  assert.equal(page.$("race-podium").children.length, 0);
  assert.match(textOf(page.$("race-calendar")), /Rouge.*Orange/);
  const final = raceFixtures.raceSceneFixture("final");
  final.race.standings.reverse();
  final.race.standings.find((row) => row.rank === 10).total = 999;
  await page.show(final);
  assert.equal(page.$("race-section").dataset.view, "D");
  assert.deepEqual(page.$("race-standings").children.map((row) => row.dataset.teamId),
    final.race.standings.map((row) => row.team_id));
  assert.deepEqual(page.$("race-podium").children.map((row) => row.dataset.teamId),
    [1, 2, 3].map((rank) => final.race.standings.find((row) => row.rank === rank).team_id));
  assert.match(textOf(page.$("race-calendar")), /annoncée par l’animateur/);
  assert.equal(page.chapters[1].classList.contains("active"), true);
  assert.equal(page.chapters[2].classList.contains("active"), false);
  final.race.standings.find((row) => row.rank === 2).rank = 1;
  await page.show(final);
  assert.match(textOf(page.$("race-podium")), /Podium indisponible/);
  assert.equal(page.$("race-standings").children.length, 10);
  const missingIdentity = raceFixtures.raceSceneFixture("final");
  missingIdentity.teams = missingIdentity.teams.filter((team) => team.team_id !==
    missingIdentity.race.standings.find((row) => row.rank === 3).team_id);
  await page.show(missingIdentity);
  assert.match(textOf(page.$("race-podium")), /Podium indisponible/);
  assert.match(page.$("race-notice").textContent, /Identité d’équipe indisponible/);
  assert.equal(page.$("race-standings").children.length, 10);
});

test("empty calendar is not a final championship; missing or incoherent contracts are explicit", async () => {
  const empty = raceFixtures.raceSceneFixture("waiting");
  empty.race.calendar = [];
  const page = await loadPage(empty);
  assert.equal(page.$("race-standing-title").textContent, "Classement provisoire");
  assert.match(textOf(page.$("race-calendar")), /En attente de la suite/);
  for (const mutate of [
    (v) => { delete v.race.snapshot_revision; },
    (v) => { delete v.race.championship_state; },
    (v) => { v.race.duel.lanes[1].team_id = v.race.duel.lanes[0].team_id; },
    (v) => { v.race.duel.state = "READY"; },
    (v) => { v.race.championship_state = "FINISHED"; },
    (v) => { v.teams = []; },
    (v) => { v.race.duel = undefined; },
  ]) {
    const value = raceFixtures.raceSceneFixture("running");
    mutate(value);
    assert.throws(() => raceProjection(value), /indisponible/);
    await page.show(value);
    assert.equal(page.$("race-section").dataset.state, "UNAVAILABLE");
    assert.equal(page.$("race-lanes").children.length, 0);
  }
});

test("unavailable or malformed glyph registry clears the race with an explicit error, not substitutes", async () => {
  for (const symbolRegistry of [{}, { symbols: [] },
    { symbols: JSON.parse(read("web/control-center/symbol-registry-v2.json")).symbols.map((symbol) =>
      ({ ...symbol, rows: ["invalid"] })) }]) {
    const page = await loadPage(raceFixtures.raceSceneFixture("running"), { symbolRegistry });
    assert.equal(page.$("race-section").dataset.state, "UNAVAILABLE");
    assert.equal(page.$("race-status").textContent, "Les symboles de la course sont momentanément indisponibles.");
    assert.match(page.warnings.at(-1)[1].message, /registre des glyphes indisponible/);
    assert.equal(page.$("race-lanes").children.length, 0);
  }
});

test("revision and state guards keep previous official values and recover with a fresh snapshot", async () => {
  const initial = raceFixtures.raceFixture({ progress: 7, otherProgress: 5, revision: 10 });
  const page = await loadPage(initial);
  for (const stale of [
    raceFixtures.raceFixture({ progress: 9, revision: 9 }),
    raceFixtures.raceFixture({ progress: 8, revision: 11, duelRevision: 9 }),
    raceFixtures.raceFixture({ progress: 6, revision: 11 }),
    raceFixtures.raceFixture({ phase: "READY", revision: 11 }),
    { ...initial, race: null },
  ]) {
    await page.invalidate(stale);
    assert.match(page.$("race-notice").textContent, /dernier état fiable conservé/);
    assert.match(page.warnings.at(-1)[1].message, /snapshot périmé ou incohérent/);
    assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "7/10");
  }
  await page.show(raceFixtures.raceFixture({ progress: 9, otherProgress: 8, revision: 11 }));
  assert.equal(page.$("race-notice").textContent, "");
  assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "9/10");
  await page.show(raceFixtures.raceFixture({ phase: "READY", duelId: "new-duel", revision: 12 }));
  assert.equal(page.$("race-section").dataset.view, "A");
  await page.show(raceFixtures.raceFixture({ phase: "READY", sessionId: "new-session", revision: 1 }));
  assert.equal(page.$("race-section").dataset.view, "A");
  assert.equal(page.$("race-result").textContent, "");
  assert.equal(page.$("race-podium").children.length, 0);
});

test("ambiguous fixture joins omit the number, and unknown TEN compositions stay explicitly unconfirmed", async () => {
  const running = raceFixtures.raceSceneFixture("running");
  running.race.calendar[1] = { ...running.race.calendar[0], fixture_id: "ambiguous", ordinal: 2 };
  const page = await loadPage(running);
  assert.equal(page.$("race-summary").textContent, "La Course des Traîneaux");
  const wrongTen = raceFixtures.raceFixture({ phase: "FINISHED", progress: 1, otherProgress: 0, duelId: "wrong-ten" });
  await page.show(wrongTen);
  page.click("race-last-result");
  assert.match(page.$("race-result").textContent, /Résultat à confirmer/);
  assert.equal(page.$("race-lanes").children[0].children[1].children[0].style.left, "10%");
  assert.equal(page.timers.size, 0);
});

test("result integration seam is consumed once, rebased after interruption, and bounded to current session", () => {
  const history = createRacePresentation();
  const running = raceFixtures.raceSceneFixture("running");
  const finished = raceFixtures.raceSceneFixture("ten");
  assert.equal(history.accept(running, 0).transition, null);
  assert.ok(history.accept(finished, 1).transition);
  finished.race.duel.result_revision++;
  assert.equal(history.accept(finished, 2).transition, null);
  assert.equal(history.accept(finished, 3).transition, null);
  const other = raceFixtures.raceFixture({ duelId: "other", revision: 2 });
  history.accept(other, 4);
  history.breakContinuity();
  const result = raceFixtures.raceFixture({ duelId: "other", phase: "FINISHED", revision: 3 });
  assert.equal(history.accept(result, 5).scene, "D");
  const hiddenSession = structuredClone(running);
  hiddenSession.session.session_id = "hidden-session";
  assert.equal(history.accept(hiddenSession, 6, { visible: false }).transition, null);
  const slow = createRacePresentation();
  slow.accept(running, 0);
  assert.equal(slow.accept(finished, 12001).scene, "D");
  const hidden = createRacePresentation();
  hidden.accept(running, 0, { visible: false });
  assert.equal(hidden.accept(finished, 1).transition, null);
  const deduplicated = createRacePresentation();
  const firstResult = raceFixtures.raceSceneFixture("ten");
  deduplicated.accept(running, 0);
  assert.ok(deduplicated.accept(firstResult, 1).transition);
  deduplicated.accept(raceFixtures.raceFixture({ duelId: "next", revision: 2 }), 2);
  deduplicated.accept(raceFixtures.raceFixture({ progress: 9, revision: 3 }), 3);
  firstResult.race.snapshot_revision = 4;
  firstResult.race.duel.rev = 4;
  assert.equal(deduplicated.accept(firstResult, 4).transition, null, "consumed result keys persist for the session");
});

test("READY to RUNNING starts once without inventing motion, including a start already in progress", async () => {
  for (const progress of [0, 5]) {
    const page = await loadPage(raceFixtures.raceFixture({ phase: "READY", revision: 1 }));
    const running = raceFixtures.raceFixture({ progress, otherProgress: 0, revision: 2 });
    await page.show(running);
    const lanes = page.$("race-lanes").children;
    assert.equal(page.$("race-start-signal").hidden, false);
    assert.equal(page.timersWithDelay(650), 1);
    assert.equal(lanes[0].children[1].children[0].style.left, `${progress * 10}%`);
    assert.equal(lanes[0].children[1].children[0].animations.length, 0);
    assert.equal(lanes[1].children[1].children[0].animations.length, 0);
    assert.equal(lanes[0].children[1].children[0].children[0].animations.length, 1);
    await page.invalidate(running);
    assert.equal(page.timersWithDelay(650), 1);
    page.advanceTimers(650);
    assert.equal(page.$("race-start-signal").hidden, true);
    await page.invalidate(running);
    assert.equal(page.timersWithDelay(650), 0);
  }
  const reloaded = await loadPage(raceFixtures.raceFixture({ progress: 5 }));
  assert.notEqual(reloaded.$("race-start-signal").hidden, false);
  assert.equal(reloaded.timers.size, 0);
  assert.equal(reloaded.$("race-lanes").children[0].children[1].children[0].animations.length, 0);
});

test("race sounds follow accepted start, animated progress, and near-finish thresholds only", async () => {
  const ready = raceFixtures.raceFixture({ phase: "READY", revision: 1, duelRevision: 1 });
  const running = raceFixtures.raceFixture({ phase: "RUNNING", revision: 2, duelRevision: 2 });
  const started = await loadPage(ready);
  await started.show(running);
  assert.deepEqual(started.eventCalls.filter(([type]) => type === "emit"), [["emit", "race.started"]]);
  await started.invalidate(running);
  assert.equal(started.eventCalls.filter(([type, id]) => type === "emit" && id === "race.started").length, 1);
  started.visibility(true);
  assert.ok(started.eventCalls.some(([type]) => type === "cancelRace"),
    "hiding the tab interrupts the active race effect");
  const alreadyRunning = await loadPage(running);
  assert.deepEqual(alreadyRunning.eventCalls.filter(([type]) => type === "emit"), []);
  const changingDuel = await loadPage(ready);
  await changingDuel.show(running);
  await changingDuel.show(raceFixtures.raceFixture({
    phase: "READY", duelId: "replacement-duel", revision: 3, duelRevision: 1,
  }));
  assert.ok(changingDuel.eventCalls.some(([type]) => type === "cancelRace"),
    "a duel change abandons effects tied to the previous presentation");

  const progressPage = await loadPage(raceFixtures.raceFixture({
    progress: 6, otherProgress: 4, revision: 1, duelRevision: 1,
  }));
  await progressPage.show(raceFixtures.raceFixture({
    progress: 9, otherProgress: 8, revision: 2, duelRevision: 2,
  }));
  assert.equal(progressPage.eventCalls.filter(([type, id]) => type === "emit" && id === "race.progress").length, 2,
    "a multi-position jump sounds once per advancing team");
  assert.equal(progressPage.eventCalls.filter(([type, id]) => type === "emit" && id === "race.nearFinish").length, 2,
    "crossing both approach thresholds in one update produces one effect per team");
  await progressPage.invalidate(raceFixtures.raceFixture({
    progress: 9, otherProgress: 8, revision: 2, duelRevision: 2,
  }));
  assert.equal(progressPage.eventCalls.filter(([type, id]) => type === "emit" && id === "race.nearFinish").length, 2);
});

function wrongAnswerSnapshot(markers, options = {}) {
  const value = raceFixtures.raceFixture(options);
  value.race.duel.lanes.forEach((lane, index) => {
    if (markers[index] === undefined) delete lane.last_wrong_answer_ms;
    else lane.last_wrong_answer_ms = markers[index];
  });
  return value;
}

test("wrong-answer markers aggregate independently of progress and never replay a decrease", () => {
  const history = createRacePresentation();
  let now = 0;
  const accept = (markers) => history.accept(wrongAnswerSnapshot(markers), now++);
  assert.equal(accept([null, null]).wrongAnswer, false);
  assert.equal(accept([10000, null]).wrongAnswer, true);
  assert.equal(accept([10000, null]).wrongAnswer, false);
  assert.equal(accept([14000, 12000]).wrongAnswer, true);
  assert.equal(accept([10000, 12000]).wrongAnswer, false);
  assert.equal(accept([14000, 12000]).wrongAnswer, false);
  assert.equal(accept([15000, 13000]).wrongAnswer, true);
});

test("missing or invalid markers disable the affected lane and restore a silent baseline", () => {
  for (const invalid of [undefined, -1, 1.5, NaN, Infinity, "10000", 0x100000000]) {
    const history = createRacePresentation();
    history.accept(wrongAnswerSnapshot([null, null]), 0);
    assert.equal(history.accept(wrongAnswerSnapshot([invalid, null], { freeze: 1000 }), 1).wrongAnswer, false);
    assert.equal(history.accept(wrongAnswerSnapshot([10000, null]), 2).wrongAnswer, false);
    assert.equal(history.accept(wrongAnswerSnapshot([11000, null]), 3).wrongAnswer, true);
  }
  const history = createRacePresentation();
  history.accept(wrongAnswerSnapshot([null, null]), 0);
  assert.equal(history.accept(wrongAnswerSnapshot([0, null]), 1).wrongAnswer, true);
});

test("wrong-answer baselines suppress reload, interruptions, hidden tabs and disconnections", () => {
  for (const interruption of ["break", "hidden", "disconnected", "slow", "session", "duel"]) {
    const history = createRacePresentation();
    history.accept(wrongAnswerSnapshot([10000, null]), 0);
    if (interruption === "break") history.breakContinuity();
    const options = interruption === "session" ? { sessionId: "new-session" }
      : interruption === "duel" ? { duelId: "new-duel" } : {};
    const flags = interruption === "hidden" ? { visible: false }
      : interruption === "disconnected" ? { connected: false } : {};
    const now = interruption === "slow" ? 12001 : 1;
    assert.equal(history.accept(wrongAnswerSnapshot([11000, null], options), now, flags).wrongAnswer, false);
    assert.equal(history.accept(wrongAnswerSnapshot([11000, null], options), now + 1).wrongAnswer, false);
    assert.equal(history.accept(wrongAnswerSnapshot([12000, null], options), now + 2).wrongAnswer, true);
  }
  const reloaded = createRacePresentation();
  assert.equal(reloaded.accept(wrongAnswerSnapshot([12000, 13000]), 0).wrongAnswer, false);
});

test("wrong-answer audio is suppressed at deadline, on terminal states and on rejected snapshots", () => {
  for (const options of [
    { remaining: 0 }, { phase: "FINISHED" },
    { phase: "FINISHED", valid: false, reason: "ADMIN_CANCELLED" },
  ]) {
    const history = createRacePresentation();
    history.accept(wrongAnswerSnapshot([null, null]), 0);
    assert.equal(history.accept(wrongAnswerSnapshot([10000, null], options), 1).wrongAnswer, false);
  }
  const history = createRacePresentation();
  history.accept(wrongAnswerSnapshot([null, null], { revision: 2 }), 0);
  assert.throws(() => history.accept(wrongAnswerSnapshot([10000, null], { revision: 1 }), 1),
    { name: "RaceSnapshotStale" });
  assert.equal(history.accept(wrongAnswerSnapshot([10000, null], { revision: 3 }), 2).wrongAnswer, false);
});

test("wrong-answer audio consumes muted updates without changing animations or progression", async () => {
  let enabled = false;
  const played = [];
  const page = await loadPage(wrongAnswerSnapshot([null, null]), {
    eventAdapter: {
      emit(id) { if (enabled) played.push(id); },
      cancel() {}, cancelRace() {},
    },
  });
  const track = page.$("race-lanes").children[0].children[1].children[0];
  await page.show(wrongAnswerSnapshot([10000, null]));
  enabled = true;
  await page.show(wrongAnswerSnapshot([10000, null]));
  assert.deepEqual(played, []);
  await page.show(wrongAnswerSnapshot([12000, 11000]));
  assert.deepEqual(played, ["race.wrongAnswer"]);
  assert.equal(track.animations.length, 0);
  assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "0/10");
  assert.equal(page.timers.size, 0);
  page.status("Deconnecte");
  await page.show(wrongAnswerSnapshot([13000, 11000]));
  page.status("Connecte");
  await page.show(wrongAnswerSnapshot([14000, 11000]));
  assert.equal(played.length, 1);
  await page.show(wrongAnswerSnapshot([15000, 11000]));
  assert.equal(played.length, 2);
  page.visibility(true);
  await page.show(wrongAnswerSnapshot([16000, 11000]));
  page.visibility(false);
  await page.show(wrongAnswerSnapshot([17000, 11000]));
  assert.equal(played.length, 2);
});

test("wrong-answer integration preserves progress effects and cancels at the existing clock deadline", async () => {
  const page = await loadPage(wrongAnswerSnapshot([null, null]));
  await page.show(wrongAnswerSnapshot([10000, null], { progress: 1, revision: 2 }));
  assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit"), [
    ["emit", "race.wrongAnswer"], ["emit", "race.progress"],
  ]);
  assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "1/10");
  page.advance(90000);
  page.tickRaceInterval();
  assert.ok(page.eventCalls.some(([type, id]) => type === "cancel" && id === "race.wrongAnswer"));
  await page.show(wrongAnswerSnapshot([11000, null], {
    phase: "FINISHED", progress: 1, valid: false, reason: "ADMIN_CANCELLED", revision: 3,
  }));
  assert.equal(page.eventCalls.filter(([type, id]) => type === "emit" && id === "race.wrongAnswer").length, 1);
  assert.ok(page.eventCalls.some(([type]) => type === "cancelRace"));
});

test("race result effects match accepted celebration outcomes and never replay", async () => {
  const cases = [
    ["TEN", "T01", true, "race.victory"],
    ["TIMEOUT", "T01", true, "race.timeout"],
    ["TIMEOUT", null, true, "race.tie"],
    ["ADMIN_CANCELLED", null, false, null],
  ];
  for (const [reason, winner, valid, eventId] of cases) {
    const page = await loadPage(raceFixtures.raceFixture({
      progress: 6, otherProgress: 5, revision: 1, duelRevision: 1,
    }));
    const result = raceFixtures.raceFixture({
      phase: "FINISHED", progress: reason === "TEN" ? 10 : 6, otherProgress: 5,
      valid, reason, winner, revision: 2, duelRevision: 2,
    });
    await page.show(result);
    const emitted = page.eventCalls.filter(([type]) => type === "emit").map(([, id]) => id);
    assert.deepEqual(emitted, eventId ? [eventId] : [], reason);
    await page.invalidate(result);
    assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit").map(([, id]) => id), emitted,
      "duplicate result_revision does not replay");
    const reloaded = await loadPage(result);
    assert.deepEqual(reloaded.eventCalls.filter(([type]) => type === "emit"), [],
      "initial finished snapshot is historical");
  }
});

test("official 0→1, 5→6 and 9→10 use one bounded movement and immediate scores", async () => {
  for (const [from, to] of [[0, 1], [5, 6], [9, 10]]) {
    const page = await loadPage(raceFixtures.raceFixture({ progress: from, revision: 1 }));
    const card = page.$("race-lanes").children[0];
    const traveller = card.children[1].children[0];
    const glyph = card.children[2].children[0].children[1];
    await page.show(raceFixtures.raceFixture({ progress: to, revision: 2 }));
    assert.equal(page.$("race-lanes").children[0], card);
    assert.equal(card.children[0].children[2].textContent, `${to}/10`);
    assert.equal(card.children[1].attributes["aria-valuenow"], String(to));
    assert.equal(traveller.style.left, `${to * 10}%`);
    assert.equal(card.children[2].children[0].children[1], glyph, "existing glyph stays in place");
    assert.equal(traveller.animations.length, 1);
    const move = traveller.animations[0];
    assert.equal(move.options.duration, 360);
    assert.match(move.options.easing, /^cubic-bezier/);
    assert.match(move.keyframes[0].transform, /-100px/);
    assert.equal(move.keyframes[1].transform, "translateX(-94.1%)");
    assert.equal(card.classList.contains("arrived"), to === 10);
  }
});

test("grouped validations converge once and retarget from the currently drawn position", async () => {
  const page = await loadPage(raceFixtures.raceFixture({ progress: 4, revision: 1 }));
  const card = page.$("race-lanes").children[0];
  const traveller = card.children[1].children[0];
  const originalGlyph = card.children[2].children[4].children[1];
  const seven = raceFixtures.raceFixture({ progress: 7, revision: 2 });
  await page.show(seven);
  assert.equal(traveller.animations.length, 1, "4→7 is one interpolation, not three shakes");
  assert.match(traveller.animations[0].keyframes[0].transform, /-300px/);
  assert.equal(card.children[2].children[4].children[1], originalGlyph);
  assert.equal(card.children[2].children.filter((slot) => slot.classList.contains("validated")).length, 7);
  assert.equal(card.children[2].children[5].children[1].animations[0].options.duration, 180);
  assert.equal(card.children[2].children[4].animations[0].options.duration, 260);
  await page.invalidate(seven);
  assert.equal(traveller.animations.length, 1, "unchanged progress does not restart motion");
  traveller.visualLeft = 550;
  await page.show(raceFixtures.raceFixture({ progress: 9, revision: 3 }));
  assert.equal(traveller.animations[0].cancelled, true);
  assert.equal(traveller.animations.length, 2);
  assert.match(traveller.animations[1].keyframes[0].transform, /-350px/);
  assert.equal(traveller.style.left, "90%");
  assert.equal(card.classList.contains("near"), true);
});

test("stale revision, new duel and new session interrupt motion and reconcile official positions", async () => {
  for (const change of ["stale", "duel", "session"]) {
    const page = await loadPage(raceFixtures.raceFixture({ progress: 5, revision: 10 }));
    await page.show(raceFixtures.raceFixture({ progress: 6, revision: 11 }));
    const old = page.$("race-lanes").children[0].children[1].children[0];
    const animation = old.animations[0];
    if (change === "stale") {
      await page.show(raceFixtures.raceFixture({ progress: 9, revision: 9 }));
      assert.match(page.$("race-notice").textContent, /dernier état fiable conservé/);
      assert.equal(old.style.left, "60%");
    } else {
      await page.show(raceFixtures.raceFixture({ phase: "READY", revision: 12,
        duelId: change === "duel" ? "next-duel" : "fixture-duel",
        sessionId: change === "session" ? "next-session" : undefined }));
      assert.equal(page.$("race-section").dataset.view, "A");
      assert.notEqual(page.$("race-lanes").children[0].children[1].children[0], old);
      assert.equal(page.$("race-lanes").children[0].children[1].children[0].style.left, "0%");
    }
    assert.equal(animation.cancelled, true);
    assert.equal(page.timers.size, 0);
  }
});

test("FINISHED interrupts a moving sleigh and displays TEN, TIMEOUT, tie and cancellation faithfully", async () => {
  const cases = [
    { name: "ten", from: 9, other: 7, result: { progress: 10, otherProgress: 7 }, outcome: "ten", title: /l’emporte/ },
    { name: "timeout", from: 1, other: 0, result: { progress: 1, otherProgress: 0, reason: "TIMEOUT" },
      outcome: "timeout", title: /l’emporte/ },
    { name: "tie", from: 3, other: 4, result: { progress: 4, otherProgress: 4, reason: "TIMEOUT", winner: null },
      outcome: "tie", title: /Match nul/ },
    { name: "cancel", from: 2, other: 2, result: { progress: 3, otherProgress: 2, valid: false, reason: "ADMIN_CANCELLED" },
      outcome: "cancel", title: /Course annulée/ },
  ];
  for (const item of cases) {
    const page = await loadPage(raceFixtures.raceFixture({ progress: item.from - 1,
      otherProgress: item.other, revision: 1 }));
    await page.show(raceFixtures.raceFixture({ progress: item.from, otherProgress: item.other, revision: 2 }));
    const traveller = page.$("race-lanes").children[0].children[1].children[0];
    const move = traveller.animations[0];
    await page.show(raceFixtures.raceFixture({ ...item.result, phase: "FINISHED", revision: 3 }));
    assert.equal(page.$("race-section").dataset.view, "C", item.name);
    assert.equal(page.$("race-section").dataset.outcome, item.outcome);
    assert.match(page.$("race-status").textContent, item.title);
    assert.equal(traveller.style.left, `${item.result.progress * 10}%`);
    if (move) assert.equal(move.cancelled, true);
    if (item.name === "timeout") {
      assert.match(page.$("race-result").textContent, /Temps écoulé/);
      assert.deepEqual(page.$("race-lanes").children.map((card) => card.children[1].children[0].style.left), ["10%", "0%"]);
      assert.equal(page.$("race-lanes").children.some((card) => card.classList.contains("arrived")), false);
    }
    if (item.name === "tie") {
      assert.equal(page.$("race-lanes").children.some((card) => card.classList.contains("winner")), false);
    }
    if (item.name === "cancel") {
      assert.match(page.$("race-result").textContent, /résultat non retenu.*aucun point/);
      assert.equal(page.$("race-section").dataset.celebrating, "");
      assert.equal(page.timers.size, 0);
    } else {
      assert.equal(page.$("race-section").dataset.celebrating, item.outcome);
      assert.equal(page.timersWithDelay(6000), 1);
    }
  }
});

test("result correction, manual selection and new duel cancel the celebration without replay", async () => {
  for (const interruption of ["correction", "manual", "duel", "session"]) {
    const page = await loadPage(raceFixtures.raceFixture({ progress: 9, otherProgress: 7, revision: 1 }));
    const finished = raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, otherProgress: 7, revision: 2 });
    await page.show(finished);
    assert.equal(page.timersWithDelay(6000), 1);
    if (interruption === "correction") {
      const corrected = structuredClone(finished);
      corrected.race.snapshot_revision++;
      corrected.race.duel.rev++;
      corrected.race.duel.result_revision++;
      await page.show(corrected);
      await page.invalidate(corrected);
      assert.equal(page.$("race-section").dataset.view, "D");
    } else if (interruption === "manual") {
      page.click("race-show-standings");
      await page.invalidate(finished);
      assert.equal(page.$("race-section").dataset.view, "D");
    } else {
      await page.show(raceFixtures.raceFixture({ phase: "READY", revision: 3,
        duelId: interruption === "duel" ? "next-duel" : "fixture-duel",
        sessionId: interruption === "session" ? "next-session" : undefined }));
      assert.equal(page.$("race-section").dataset.view, "A");
    }
    assert.equal(page.$("race-section").dataset.celebrating, "");
    assert.equal(page.timers.size, 0);
    page.advanceTimers(7000);
    assert.equal(page.$("race-section").dataset.view, ["duel", "session"].includes(interruption) ? "A" : "D");
  }
});

test("a contradictory terminal update cannot keep a celebration on an invalid result", async () => {
  const page = await loadPage(raceFixtures.raceFixture({ progress: 9, otherProgress: 7, revision: 1 }));
  const finished = raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, otherProgress: 7, revision: 2 });
  await page.show(finished);
  const cancelled = structuredClone(finished);
  cancelled.race.snapshot_revision++;
  cancelled.race.duel.rev++;
  cancelled.race.duel.valid = false;
  cancelled.race.duel.reason = "ADMIN_CANCELLED";
  cancelled.race.duel.winner = null;
  cancelled.race.calendar[0].status = "SCHEDULED";
  cancelled.race.calendar[0].result_duel_id = null;
  await page.show(cancelled);
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(page.$("race-section").dataset.outcome, "cancel");
  assert.equal(page.$("race-section").dataset.celebrating, "");
  assert.equal(page.timers.size, 0);
});

test("the six-second result yields updated official standings and a static result control", async () => {
  const page = await loadPage(raceFixtures.raceFixture({ progress: 9, otherProgress: 7, revision: 1 }));
  const result = raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, otherProgress: 7, revision: 2 });
  result.race.standings[0].total = 123;
  await page.show(result);
  assert.equal(page.ambienceCalls.at(-1).id, "race.result");
  assert.equal(page.timersWithDelay(5650), 1);
  page.advanceTimers(5650);
  assert.equal(page.$("race-section").dataset.fading, "true");
  page.advanceTimers(349);
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(page.ambienceCalls.at(-1).id, "race.result");
  page.advanceTimers(1);
  assert.equal(page.$("race-section").dataset.view, "D");
  assert.deepEqual(page.ambienceCalls.at(-1), { id: "race.standings", restore: false, scene: "D" });
  assert.equal(page.$("race-last-result").hidden, false);
  assert.match(textOf(page.$("race-standings")), /123 pts/);
  page.click("race-last-result");
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(page.$("race-section").dataset.celebrating, "");
  assert.equal(page.timers.size, 0);
});

test("standings music survives reload and reconnect and yields to the next duel or final podium", async () => {
  const result = raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 2 });
  const page = await loadPage(result);
  assert.deepEqual(page.ambienceCalls, [{ id: "race.standings", restore: true, scene: "D" }]);
  assert.equal(page.timersWithDelay(6000), 0);
  page.status("Connexion SSE interrompue");
  page.status("Connecte");
  await page.invalidate(result);
  assert.equal(page.ambienceCalls.length, 1);
  assert.equal(page.$("race-section").dataset.view, "D");

  const next = raceFixtures.raceNextFixture();
  next.race.snapshot_revision = 3;
  await page.show(next);
  assert.equal(page.ambienceCalls.at(-1).id, "race.interlude");
  const ready = structuredClone(next);
  ready.race.snapshot_revision++;
  ready.race.duel.rev++;
  ready.race.duel.state = "READY";
  ready.race.calendar.find((fixture) => fixture.status === "PREPARING").status = "READY";
  await page.show(ready);
  assert.equal(page.ambienceCalls.filter(({ id }) => id === "race.interlude").length, 1);
  const running = structuredClone(ready);
  running.race.snapshot_revision++;
  running.race.duel.rev++;
  running.race.duel.state = "RUNNING";
  running.race.duel.started_at = running.race.server_now;
  running.race.duel.deadline_at = new Date(Date.parse(running.race.server_now) + 90000).toISOString();
  running.race.calendar.find((fixture) => fixture.status === "READY").status = "RUNNING";
  await page.show(running);
  assert.equal(page.ambienceCalls.at(-1).id, "race.running");

  const podium = await loadPage(raceFixtures.raceSceneFixture("final"));
  assert.equal(podium.ambienceCalls.at(-1).id, "race.podium");
  assert.equal(podium.ambienceCalls.some(({ id }) => id === "race.standings"), false);
});

test("cancelled celebrations select standings music only when standings are actually rendered", async () => {
  for (const interruption of ["manual", "disconnect", "hidden", "rest", "correction", "duel"]) {
    const page = await loadPage(raceFixtures.raceFixture({ progress: 9, revision: 1 }));
    const result = raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 2 });
    await page.show(result);
    assert.equal(page.ambienceCalls.at(-1).id, "race.result", interruption);
    if (interruption === "manual") page.click("race-show-standings");
    else if (interruption === "disconnect") page.status("Connexion SSE interrompue");
    else if (interruption === "hidden") page.visibility(true);
    else if (interruption === "rest") {
      page.fail(true);
      await page.show(result);
    } else if (interruption === "correction") {
      const corrected = structuredClone(result);
      corrected.race.snapshot_revision++;
      corrected.race.duel.rev++;
      corrected.race.duel.result_revision++;
      await page.show(corrected);
    } else {
      const next = raceFixtures.raceNextFixture();
      next.race.snapshot_revision = 3;
      await page.show(next);
    }
    assert.equal(page.ambienceCalls.at(-1).id, interruption === "duel" ? "race.interlude" : "race.standings");
    assert.equal(page.$("race-section").dataset.view, interruption === "duel" ? "A" : "D");
    assert.equal(page.timersWithDelay(6000), 0);
    const calls = page.ambienceCalls.length;
    page.advanceTimers(7000);
    assert.equal(page.ambienceCalls.length, calls, "cancelled result timer cannot switch the new music");
  }
});

test("SSE loss, reconnect, hidden page and pagehide cancel effects and require a new baseline", async () => {
  const page = await loadPage(raceFixtures.raceFixture({ progress: 1, revision: 1 }));
  await page.show(raceFixtures.raceFixture({ progress: 2, revision: 2 }));
  const traveller = page.$("race-lanes").children[0].children[1].children[0];
  page.status("Connexion SSE interrompue");
  assert.equal(traveller.animations[0].cancelled, true);
  await page.show(raceFixtures.raceFixture({ progress: 3, revision: 3 }));
  assert.equal(traveller.style.left, "30%");
  assert.equal(traveller.animations.length, 1);
  page.status("Connecte; reprise par snapshot REST active.");
  await page.show(raceFixtures.raceFixture({ progress: 4, revision: 4 }));
  assert.equal(traveller.animations.length, 1);
  await page.show(raceFixtures.raceFixture({ progress: 5, revision: 5 }));
  assert.equal(traveller.animations.length, 2);
  page.visibility(true);
  assert.equal(traveller.animations[1].cancelled, true);
  page.visibility(false);
  await page.show(raceFixtures.raceFixture({ progress: 6, revision: 6 }));
  assert.equal(traveller.animations.length, 2);
  await page.show(raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 7 }));
  assert.equal(page.timersWithDelay(6000), 1);
  page.status("Connexion SSE interrompue");
  assert.equal(page.$("race-section").dataset.view, "D");
  assert.equal(page.timers.size, 0);
  page.status("Connecte; reprise par snapshot REST active.");
  await page.invalidate(raceFixtures.raceFixture({ phase: "FINISHED", progress: 10, revision: 7 }));
  assert.equal(page.$("race-section").dataset.view, "D");
  assert.equal(page.timers.size, 0);
  page.pagehide();
  assert.equal(page.timers.size, 0);
});

test("reduced motion snaps positions, keeps the start message and result window, and cancels active motion", async () => {
  const page = await loadPage(raceFixtures.raceFixture({ phase: "READY", revision: 1 }), { reducedMotion: true });
  await page.show(raceFixtures.raceFixture({ progress: 0, revision: 2 }));
  const traveller = page.$("race-lanes").children[0].children[1].children[0];
  assert.equal(page.$("race-start-signal").hidden, false);
  assert.equal(traveller.children[0].animations.length, 0);
  await page.show(raceFixtures.raceFixture({ progress: 1, revision: 3 }));
  assert.equal(traveller.style.left, "10%");
  assert.equal(traveller.animations.length, 0);
  await page.show(raceFixtures.raceFixture({ phase: "FINISHED", progress: 1, reason: "TIMEOUT", revision: 4 }));
  assert.equal(page.$("race-section").dataset.view, "C");
  assert.equal(page.timersWithDelay(6000), 1);
  page.advanceTimers(6000);
  assert.equal(page.$("race-section").dataset.view, "D");
  const normal = await loadPage(raceFixtures.raceFixture({ progress: 1, revision: 1 }));
  await normal.show(raceFixtures.raceFixture({ progress: 2, revision: 2 }));
  const moving = normal.$("race-lanes").children[0].children[1].children[0];
  normal.reducedMotion(true);
  assert.equal(moving.animations[0].cancelled, true);
  assert.equal(moving.style.left, "20%");
});

test("duplicate SSE reads cannot restart the monotone clock or observed freeze", async () => {
  const value = raceFixtures.raceFixture({ freeze: 1000 });
  const page = await loadPage(value);
  page.advance(1000);
  assert.equal(page.$("race-lanes").children[0].classList.contains("frozen"), false);
  const clock = page.$("race-clock").textContent;
  for (let i = 0; i < 5; i++) await page.invalidate(value);
  assert.equal(page.$("race-clock").textContent, clock);
  assert.equal(page.$("race-lanes").children[0].classList.contains("frozen"), false);
  assert.equal(page.$("race-section").dataset.view, "B");
  assert.equal(page.timers.size, 0);
  const history = createRacePresentation();
  history.accept(value, 0);
  const olderTime = structuredClone(value);
  olderTime.race.server_now = new Date(Date.parse(value.race.server_now) - 1).toISOString();
  assert.throws(() => history.accept(olderTime, 1), /snapshot périmé/);
});

for (const count of [3, 7, 10]) {
  for (const phase of ["PREPARING", "READY", "RUNNING", "FINISHED"]) {
    test(`race projection ${count} teams / ${phase} restores official scene without celebration`, async () => {
      const value = raceFixtures.raceFixture({ count, phase });
      const page = await loadPage(value);
      assert.equal(page.$("screen").dataset.scene, "race");
      assert.equal(page.$("race-section").hidden, false);
      assert.equal(page.$("race-section").dataset.state, phase);
      assert.equal(page.$("race-calendar").children.length, phase === "FINISHED" ? 1 : 0);
      assert.equal(page.$("race-standings").children.length, phase === "FINISHED" ? count : 0);
      assert.equal(page.$("race-section").dataset.view, phase === "FINISHED" ? "D" : phase === "RUNNING" ? "B" : "A");
      assert.equal(page.$("race-lanes").children.length, 2);
      assert.equal(page.$("race-clock").hidden, phase !== "RUNNING");
      assert.equal(page.$("qr-panel").hidden, true);
      assert.equal(page.$("teams").children.length, 0);
      assert.equal(page.$("hero-lights").children.length, 70);
      assert.equal(page.timersWithDelay(victoryDelay), 0);
      if (phase === "PREPARING" || phase === "READY") {
        assert.equal(page.$("race-lanes").children[0].children[2].children.filter((slot) =>
          slot.children.some((child) => child.className === "race-glyph")).length, 0);
      }
      if (phase === "READY") assert.equal(page.$("race-caption").textContent, "Le départ est imminent !");
      if (phase === "FINISHED") assert.match(page.$("race-result").textContent, /l’emporte/);
    });
  }
}

test("race ten fixed slots project exact server revelation, independent progress and expected index", async () => {
  for (const progress of [0, 3, 4, 9, 10]) {
    const value = raceFixtures.raceFixture({ progress, otherProgress: 3 });
    const page = await loadPage(value);
    for (const [index, lane] of value.race.duel.lanes.entries()) {
      const card = page.$("race-lanes").children[index];
      const slots = card.children[2].children;
      assert.equal(slots.length, 10);
      assert.equal(card.children[0].children[2].textContent, `${lane.progress}/10`);
      assert.equal(slots.filter((slot) => slot.classList.contains("validated")).length, lane.progress);
      assert.equal(slots.filter((slot) => slot.classList.contains("expected")).length, lane.progress < 10 ? 1 : 0);
      assert.equal(slots.filter((slot) => slot.children.some((child) => child.className === "race-glyph")).length,
        Math.min(10, 4 + Math.max(0, lane.progress - 3)));
      for (const [slotIndex, slot] of slots.entries()) {
        if (lane.revealed[slotIndex] === null) assert.equal(slot.children[1].className, "race-locked");
      }
    }
    assert.notDeepEqual(value.race.duel.lanes[0].revealed, value.race.duel.lanes[1].revealed);
  }
});

test("visual freeze lasts the exposed remainder and deadline never produces a local result", async () => {
  const value = raceFixtures.raceFixture({ progress: 4, freeze: 1000 });
  const page = await loadPage(value);
  updateRaceClock(value, 0, 999, page);
  assert.equal(page.$("race-lanes").children[0].classList.contains("frozen"), true);
  assert.equal(page.$("race-lanes").children[1].classList.contains("frozen"), false);
  updateRaceClock(value, 0, 1000, page);
  assert.equal(page.$("race-lanes").children[0].classList.contains("frozen"), false);
  updateRaceClock(value, 0, 90000, page);
  assert.match(page.$("race-clock").textContent, /0:00.*résultat en attente/);
  assert.equal(page.$("race-result").textContent, "");
  assert.equal(page.$("race-section").dataset.state, "RUNNING");
  assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "4/10");
});

test("official win, timeout, draw, cancellation and new-ID replay never infer points or winner", async () => {
  const page = await loadPage(raceFixtures.raceFixture());
  for (const [options, label] of [
    [{ progress: 10 }, /l’emporte.*Dix symboles validés/],
    [{ progress: 1, reason: "TIMEOUT" }, /l’emporte.*90 secondes/],
    [{ progress: 4, otherProgress: 4, reason: "TIMEOUT", winner: null }, /Match nul/],
    [{ valid: false, reason: "ADMIN_CANCELLED" }, /Course annulée.*aucun point/],
  ]) {
    const value = raceFixtures.raceFixture({ ...options, phase: "FINISHED", duelId: `result-${label.source}` });
    value.race.standings[0].duel_points = 123;
    value.race.standings[0].total = 456;
    await page.invalidate(value);
    if (value.race.duel.valid) page.click("race-last-result");
    assert.match(page.$("race-result").textContent, label);
    if (value.race.duel.valid) {
      assert.match(textOf(page.$("race-lanes")), /456 pts/);
      page.click("race-show-standings");
      assert.match(textOf(page.$("race-standings")), /456 pts.*123 points en course/);
    }
    assert.equal(page.timersWithDelay(victoryDelay), 0);
  }
  await page.invalidate(raceFixtures.raceFixture({ phase: "READY", duelId: "new-attempt" }));
  assert.equal(page.$("race-section").dataset.duelId, "new-attempt");
  assert.equal(page.$("race-result").textContent, "");
  assert.equal(page.$("race-clock").hidden, true);
});

test("race SSE invalidation, offline recovery, in-flight invalidation and session switch preserve passive state", async () => {
  const page = await loadPage(snapshot({ teams: [team(0), team(1)] }));
  await page.invalidate(raceFixtures.raceFixture({ progress: 3 }));
  page.status("Connexion SSE interrompue");
  assert.match(page.$("connection").textContent, /dégradée/);
  page.fail(true);
  await page.invalidate(raceFixtures.raceFixture({ progress: 4 }));
  assert.equal(page.$("error").textContent,
    "La liaison est momentanément indisponible. Le dernier état connu est conservé.");
  assert.equal(page.$("race-lanes").children[0].children[0].children[2].textContent, "3/10");
  page.fail(false);
  page.status("Connecte");
  await page.invalidate(raceFixtures.raceFixture({ progress: 4 }));
  let release;
  page.hold(new Promise((resolve) => { release = resolve; }));
  const request = page.invalidate(raceFixtures.raceFixture({ progress: 9 }));
  await page.invalidate(raceFixtures.raceFixture({ phase: "READY", duelId: "new", sessionId: "new-session" }));
  page.hold(null);
  release();
  await request;
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.$("race-section").dataset.duelId, "new");
  assert.equal(page.$("race-section").dataset.state, "READY");
  assert.equal(page.$("race-result").textContent, "");
  await page.show(snapshot({ teams: [team(0), team(1)] }));
  assert.equal(page.$("race-section").hidden, true);
  assert.equal(page.$("race-lanes").children.length, 0);
  assert.equal(page.$("teams").children.length, 2);
});

test("missing indispensable public race fields are explicit contract failures", () => {
  assert.throws(() => raceProjection({ session: { phase: "SEQUENCE" }, race: {} }), /snapshot public V2/);
  const value = raceFixtures.raceFixture();
  delete value.race.duel.deadline_at;
  assert.throws(() => raceProjection(value), /projection publique incomplète/);
});

test("closed Challenge 1 displays a waiting championship state before its explicit opening", async () => {
  const value = snapshot({ phase: "SEQUENCE", teams: [team(0, true, 1), team(1), team(2)] });
  value.race = null;
  assert.deepEqual(raceProjection(value), { race: null, duel: null });
  const page = await loadPage(value);
  assert.equal(page.$("race-section").hidden, false);
  assert.equal(page.$("race-section").dataset.state, "WAITING");
  assert.equal(page.$("race-status").textContent, "Le championnat se prépare !");
  assert.match(page.$("race-summary").textContent, /1\/3 mots trouvés/);
  assert.equal(page.$("race-lanes").children.length, 0);
});

test("race uses only public expected index and standings, never private identity or hidden future sequence", async () => {
  const value = raceFixtures.raceFixture({ progress: 4 });
  value.race.duel.lanes[0].expected_index = 3;
  value.race.private = { sequence: ["FUTURE_SECRET"], hardware_id: "HARDWARE_SECRET" };
  value.race.duel.lanes[0].sequence = ["FUTURE_SECRET"];
  const page = await loadPage(value);
  const slots = page.$("race-lanes").children[0].children[2].children;
  assert.equal(slots[2].classList.contains("expected"), true);
  assert.equal(slots[4].classList.contains("expected"), false);
  assert.doesNotMatch(JSON.stringify(page.$("race-section")) + JSON.stringify(page.$("race-lanes")), /FUTURE_SECRET|HARDWARE_SECRET/);
  await page.show(raceFixtures.raceSceneFixture("final"));
  assert.equal(page.$("race-standing-title").textContent, "Classement final");
});

test("unavailable race contract leaves Chapter 1 and clears every stale race presentation", async () => {
  const page = await loadPage(raceFixtures.raceFixture({ progress: 9 }));
  await page.show({ ...snapshot({ phase: "SEQUENCE", teams: [team(0), team(1)] }), race: {} });
  assert.equal(page.$("screen").dataset.scene, "race");
  assert.equal(page.$("race-section").dataset.state, "UNAVAILABLE");
  assert.equal(page.$("race-section").dataset.duelId, "");
  assert.equal(page.$("race-overview").hidden, true);
  assert.equal(page.$("race-status").textContent, "Le championnat est momentanément indisponible.");
  assert.match(page.warnings.at(-1)[1].message, /snapshot public V2/);
  assert.equal(page.$("race-lanes").children.length, 0);
  assert.equal(page.$("race-clock").hidden, true);
  assert.equal(page.$("race-result").textContent, "");
});

test("native SVG nodes reuse all seven registry paths in uniform cream", async () => {
  const value = raceFixtures.raceFixture({ progress: 9 });
  value.race.duel.lanes[0].revealed = [1, 2, 3, 4, 5, 6, 7, 1, 2, 3];
  const page = await loadPage(value);
  const registry = JSON.parse(read("web/control-center/symbol-registry-v2.json"));
  const slots = page.$("race-lanes").children[0].children[2].children;
  for (const [index, symbol] of registry.symbols.entries()) {
    const svg = slots[index].children[1].children[0];
    assert.equal(svg.attributes.viewBox, "0 0 8 8");
    assert.equal(svg.attributes["aria-label"], symbol.name);
    assert.equal(svg.children[0].attributes.fill, "#FFF4D6");
    assert.equal(svg.children[0].attributes.d, symbolSvg(symbol, "FF0000").match(/ d="([^"]+)"/)[1]);
  }
});

test("waiting scene shows connected Buddy counters and lights one hero bulb per registered Buddy", async () => {
  const idle = await loadPage({ session: null });
  assert.equal(idle.$("live-stats").hidden, true);
  assert.equal(idle.$("phase-heading").textContent, "La magie de Noël se prépare…");

  const page = await loadPage(snapshot({ phase: "REGISTRATION", revealed: false, registered: 4, online: 3 }));
  assert.equal(page.$("screen").dataset.scene, "waiting");
  assert.equal(page.$("live-stats").hidden, false);
  assert.equal(textOf(page.$("registered")).trim(), "4");
  assert.equal(textOf(page.$("online")).trim(), "3");
  assert.equal(page.$("validated-metric").hidden, true);
  const bulbs = page.$("hero-lights").children;
  assert.equal(bulbs.length, 70);
  assert.equal(bulbs.filter((bulb) => / on$/.test(bulb.attributes.class)).length, 4);

  await page.show(snapshot({ phase: "REGISTRATION", revealed: false, registered: 65, online: 65 }));
  assert.equal(bulbs.filter((bulb) => / on$/.test(bulb.attributes.class)).length, 65);
  assert.match(page.$("registered").children[0].className, /changed/);
});

test("mystery keeps every team detail out of the DOM, keeps counters, and plays the launch transition live only", async () => {
  const page = await loadPage(snapshot({ phase: "ASSIGNMENT", revealed: false, teams: [team(0, true, 1)] }));
  assert.equal(page.$("screen").dataset.scene, "waiting");
  await page.show(snapshot({ phase: "WORD", revealed: false, teams: [team(0, true, 1)] }));
  assert.equal(page.$("screen").dataset.scene, "mystery");
  assert.match(page.$("phase-heading").textContent, /^À VOUS DE JOUER\s!$/u);
  assert.equal(page.hasClass("launch-entry"), true);
  assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit"), [["emit", "quest.started"]]);
  assert.equal(page.$("live-stats").hidden, false);
  for (const id of ["qr-panel", "teams-section", "phase-nav", "validated-metric", "stage-kicker"]) {
    assert.equal(page.$(id).hidden, true, id);
  }
  assert.equal(page.$("teams").children.length, 0);
  assert.equal(page.$("validated").textContent, "—");
  assert.doesNotMatch(textOf(page.$("screen")) + textOf(page.$("teams")), /Rouge|FF0000|place|équipes/);

  const reloaded = await loadPage(snapshot({ phase: "WORD", revealed: false }));
  assert.equal(reloaded.hasClass("launch-entry"), false);
  assert.deepEqual(reloaded.eventCalls.filter(([type]) => type === "emit"), []);
});

test("first QR reveal animates in, shows graphic badges without technical labels, and survives QR hiding", async () => {
  const page = await loadPage(snapshot({ revealed: false, teams: [team(0), team(1)] }));
  await page.show(snapshot({ qr: true, teams: [team(0), team(1)] }));
  assert.equal(page.hasClass("reveal-entry"), true);
  assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit"), [["emit", "word.teamsRevealed"]]);
  assert.equal(page.$("qr-panel").hidden, false);
  assert.equal(page.$("teams-section").hidden, false);
  assert.equal(page.$("teams").dataset.count, "2");
  const card = page.$("teams").children[0];
  assert.equal(card.dataset.color, "FF0000");
  assert.equal(card.children[0].attributes.fill, "#FF0000");
  assert.equal(card.children[0].attributes["aria-label"], "rond");
  assert.equal(card.children[1].children[1].textContent, "Rouge");
  assert.match(textOf(card), /En cours/);
  assert.doesNotMatch(textOf(page.$("teams")), /RGB|#FF|rond|carré|losange/);
  assert.equal(page.$("stage-kicker").textContent, "Chapitre 1");
  assert.equal(page.chapters.find((chapter) => chapter.dataset.phase === "WORD").classList.contains("active"), true);

  await page.show(snapshot({ qr: false, teams: [team(0), team(1)] }));
  assert.equal(page.$("qr-panel").hidden, true);
  assert.equal(page.$("teams-section").hidden, false);
  assert.equal(page.$("teams").children[0], card, "unchanged snapshot does not rebuild cards");

  await page.show(snapshot({ id: "00000000-0000-4000-8000-000000000002", phase: "STARTED", revealed: false, teams: [team(2)] }));
  assert.equal(page.$("screen").dataset.scene, "mystery");
  assert.equal(page.$("teams-section").hidden, true);
  assert.equal(page.$("teams").children.length, 0);
  assert.equal(page.hasClass("reveal-entry"), false);
});

test("victories celebrate once with rank and medal, queue rapid groups, and never replay after reload", async () => {
  const page = await loadPage(snapshot({ qr: true, teams: [team(0), team(1), team(2), team(3)] }));
  assert.equal(page.$("victory-spotlight").hidden, true);

  await page.show(snapshot({ qr: true, teams: [team(0, true, 1), team(1), team(2), team(3)] }));
  assert.equal(page.$("victory-spotlight").hidden, false);
  assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit"), [["emit", "word.teamVictory"]]);
  assert.equal(page.hasClass("celebrating"), true);
  const spotlight = textOf(page.$("victory-spotlight"));
  assert.match(spotlight, /Mot secret trouvé !/);
  assert.match(spotlight, /Équipe Rouge/);
  assert.match(spotlight, /🥇 1re place/);
  assert.match(page.$("teams").children[0].className, /fresh/);
  assert.equal(page.timersWithDelay(victoryDelay), 1);

  await page.show(snapshot({ qr: true, teams: [team(0, true, 1), team(1), team(2), team(3)] }));
  assert.equal(page.timersWithDelay(victoryDelay), 1, "identical snapshot does not replay");

  await page.show(snapshot({ qr: true, teams: [team(0, true, 1), team(1, true, 2), team(2, true, 3), team(3)] }));
  assert.equal(page.timersWithDelay(victoryDelay), 1, "a running celebration keeps its slot");
  assert.match(textOf(page.$("victory-spotlight")), /Rouge/);
  page.fire(victoryDelay);
  assert.equal(page.eventCalls.filter(([type, id]) => type === "emit" && id === "word.teamVictory").length, 2,
    "the queued group sounds when its own spotlight begins");
  const group = textOf(page.$("victory-spotlight"));
  assert.match(group, /Mots secrets trouvés !/);
  assert.match(group, /Orange.*🥈 2e place/);
  assert.match(group, /Jaune.*🥉 3e place/);
  page.fire(victoryDelay);
  assert.equal(page.$("victory-spotlight").hidden, true);
  assert.equal(page.hasClass("celebrating"), false);
  assert.doesNotMatch(page.$("teams").children[0].className, /fresh/);

  const reloaded = await loadPage(snapshot({ qr: true, teams: [team(0, true, 1), team(1, true, 2), team(2), team(3)] }));
  assert.equal(reloaded.$("victory-spotlight").hidden, true);
  assert.equal(reloaded.timersWithDelay(victoryDelay), 0);
});

test("all teams done opens the collective scene once; reload restores it without replaying entry or victories", async () => {
  const page = await loadPage(snapshot({ qr: true, teams: [team(0, true, 1), team(1, true, 2), team(2)] }));
  assert.equal(page.hasClass("collective"), false);
  await page.show(snapshot({ qr: true, teams: [team(0, true, 1), team(1, true, 2), team(2, true, 3)] }));
  assert.equal(page.hasClass("collective"), true);
  assert.equal(page.hasClass("collective-entry"), true);
  assert.match(page.$("phase-heading").textContent, /^BRAVO À TOUTES LES ÉQUIPES\s!$/u);
  assert.equal(page.$("stage-caption").textContent, "La prochaine épreuve approche…");
  assert.equal(page.$("stage-kicker").textContent, "Chapitre 1 terminé");
  assert.equal(page.$("qr-panel").hidden, false, "QR stays available");
  assert.equal(page.$("teams").children.length, 3, "ranking stays visible");
  assert.equal(page.$("validated").textContent, "3/3");
  assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit"), [
    ["emit", "word.collectiveVictory"],
  ], "the collective celebration wins arbitration over simultaneous team spotlights");
  assert.equal(page.chapters[0].classList.contains("complete"), true);

  const reloaded = await loadPage(snapshot({ teams: [team(0, true, 1), team(1, true, 2), team(2, true, 3)] }));
  assert.equal(reloaded.hasClass("collective"), true);
  assert.equal(reloaded.hasClass("collective-entry"), false);
  assert.equal(reloaded.$("victory-spotlight").hidden, true);

  await reloaded.show(snapshot({ phase: "SEQUENCE", teams: [team(0, true, 1), team(1, true, 2), team(2, true, 3)] }));
  assert.equal(reloaded.hasClass("collective"), false, "only a real phase change leaves the collective scene");
});

test("hidden, reconnected, and changed-session snapshots do not replay Challenge 1 effects", async () => {
  const hidden = await loadPage(snapshot({ phase: "ASSIGNMENT", revealed: false }), { hidden: true });
  const started = snapshot({ phase: "WORD", revealed: false });
  await hidden.show(started);
  hidden.visibility(false);
  await hidden.show(started);
  assert.deepEqual(hidden.eventCalls.filter(([type]) => type === "emit"), []);

  const page = await loadPage(snapshot({ phase: "ASSIGNMENT", revealed: false }));
  await page.show(started);
  page.status("Connexion interrompue; reprise par snapshot REST active.");
  page.status("Connecte; reprise par snapshot REST active.");
  await page.invalidate(started);
  await page.show(snapshot({ id: "00000000-0000-4000-8000-000000000002", phase: "WORD", revealed: false }));
  assert.equal(page.eventCalls.filter(([type, id]) => type === "emit" && id === "quest.started").length, 1);
});

test("page destruction cancels active sounds and ignores an in-flight REST response", async () => {
  const page = await loadPage(snapshot({ phase: "ASSIGNMENT", revealed: false }));
  let release;
  page.hold(new Promise((resolve) => { release = resolve; }));
  const pending = page.show(snapshot({ phase: "WORD", revealed: false }));
  page.pagehide();
  release();
  await pending;
  assert.deepEqual(page.eventCalls.filter(([type]) => type === "emit"), []);
});

test("hidden tabs skip animations and later visible snapshots do not replay them", async () => {
  const page = await loadPage(snapshot({ teams: [team(0)] }), { hidden: true });
  await page.show(snapshot({ teams: [team(0, true, 1)] }));
  assert.equal(page.$("victory-spotlight").hidden, true);
  assert.equal(page.timers.size, 0);
});

test("ranks, medals, finish flags and French plurals stay consistent with PocketBase", async () => {
  const page = await loadPage(snapshot({ teams: [team(3, true, 4), team(0, true, 1), team(5)] }));
  const cards = page.$("teams").children;
  assert.equal(cards[0].children[1].children[1].textContent, "Rouge", "ranked teams first");
  assert.equal(cards[0].dataset.rank, "1");
  assert.match(textOf(cards[0]), /🥇 1re Terminée/);
  assert.match(textOf(cards[1]), /🏁 4e Terminée/);
  assert.equal(cards[1].dataset.rank, undefined);
  assert.equal(page.$("team-summary").textContent, "2 mots validés sur 3 équipes");
  const single = await loadPage(snapshot({ teams: [team(0)] }));
  assert.equal(single.$("team-summary").textContent, "0 mot validé sur 1 équipe");
});

test("supported event sizes (4, 20, 65, 70 Buddies; 1 to 10 teams) render one card per team", async () => {
  for (const [count, registered] of [[1, 4], [4, 20], [7, 45], [10, 65], [10, 70]]) {
    const teams = identities.slice(0, count).map((_, index) => team(index));
    const page = await loadPage(snapshot({ qr: true, teams, registered, online: registered }));
    assert.equal(page.$("teams").children.length, count);
    assert.equal(page.$("teams").dataset.count, String(count));
    assert.equal(textOf(page.$("registered")).trim(), String(registered));
  }
});

test("presentation assets: official logo, static QR, full-viewport scale, layouts and reduced motion", () => {
  const html = read("web/control-center/index.html");
  const css = read("web/control-center/style.css");
  assert.match(html, /src="\.\/assets\/logo\.svg"/);
  assert.match(html, /href="\.\/assets\/logo\.svg"/);
  assert.match(html, /src="\.\/assets\/team-qr\.png" width="512" height="512"/);
  assert.doesNotMatch(html, /style="/);
  assert.match(css, /--u: min\(1vw, 1\.7778vh\)/);
  assert.match(css, /\.forest \{ position: fixed; inset: 0;/);
  assert.match(css, /@media \(min-aspect-ratio: 2 \/ 1\)/);
  assert.match(css, /@container \(aspect-ratio < 2\.1\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /grid-column: teams-start \/ teams-end/, "victory never spans the QR column");
  assert.match(read("web/Dockerfile"), /COPY control-center\/assets\/logo\.svg/);
  assert.doesNotMatch(read("web/Dockerfile"), /Preview-ControlCenter/);
});

const finalTime = Date.UTC(2026, 10, 5, 12);
const finalSnapshot = (options = {}) => finalFixtures.finalFixture({
  serverNow: finalTime, startedAt: finalTime, ...options,
});
const finalLights = (page, className = "on") =>
  page.$("final-lights").children.filter((light) => light.attributes.class?.split(" ").includes(className));
const finalCompletion = (page) => Number(page.$("final-progress-bar").attributes["aria-valuenow"]);

test("FINAL keeps the official podium, fades it and reveals the tree before orientation", async () => {
  const race = raceFixtures.raceSceneFixture("final");
  race.session.phase_rev = 29;
  const page = await loadPage(race);
  assert.equal(page.$("race-podium").children.length, 3);
  const podium = finalSnapshot({ stage: "PODIUM" });
  await page.show(podium);
  assert.equal(page.$("screen").dataset.scene, "race");
  assert.equal(page.$("race-podium").children.length, 3);
  assert.equal(page.$("final-heading-one").textContent, "Bravo à toutes les équipes !");
  assert.equal(finalLights(page).length, 0);
  assert.ok(Number(page.$("race-section").style.opacity) > 0.9);
  assert.equal(Number(page.$("final-section").style.opacity), 0);
  assert.equal(page.$("race-section").attributes["aria-hidden"], "false");
  assert.equal(page.$("final-section").attributes["aria-hidden"], "true");
  page.advance(3000);
  assert.ok(Number(page.$("race-section").style.opacity) > 0);
  assert.equal(Number(page.$("final-section").style.opacity), 0);
  page.advance(2000);
  assert.ok(Number(page.$("race-section").style.opacity) < 0.5);
  assert.ok(Number(page.$("stage-panel").style.opacity) < 0.5);
  assert.ok(Number(page.$("final-section").style.opacity) > 0);
  assert.equal(page.$("stage-panel").attributes["aria-hidden"], "true");
  assert.equal(page.$("race-section").attributes["aria-hidden"], "true");
  assert.equal(page.$("final-section").attributes["aria-hidden"], "false");

  await page.show(finalSnapshot({ stage: "REVEAL", serverNow: finalTime + 10000, startedAt: finalTime + 10000 }));
  assert.equal(page.$("screen").dataset.scene, "final");
  assert.equal(page.$("race-section").hidden, true);
  assert.equal(page.$("final-heading-one").textContent, "Mais il reste une dernière mission…");
  assert.equal(page.$("final-heading-two").textContent, "Ensemble, illuminons Noël !");
  assert.equal(page.$("final-section").dataset.message, "0");
  assert.equal(finalLights(page).length, 0);
  page.advance(5000);
  assert.equal(page.$("final-section").dataset.message, "1");

  await page.show(finalSnapshot({ stage: "ORIENTATION", serverNow: finalTime + 20000, startedAt: finalTime + 20000 }));
  assert.equal(page.$("final-heading-one").textContent, "La magie est entre vos mains !");
  assert.equal(page.$("final-instruction").textContent, "Redresse ton Pixel Buddy pour illuminer le sapin !");
  assert.equal(finalCompletion(page), 0);
  assert.equal(page.$("final-progress-fill").style.width, "0%");
  assert.equal(page.$("final-progress").hidden, false);
  assert.equal(page.$("qr-panel").hidden, true);
  assert.equal(page.$("teams-section").hidden, true);
});

test("collective progress uses official completion at each milestone, without exposing technical details", async () => {
  const milestones = [
    [0, "La magie s’éveille…"],
    [1, "Les premières lumières brillent !"],
    [2, "Le sapin prend vie !"],
    [3, "Encore un peu de magie…"],
    [4, "Toutes les lumières sont réunies !"],
  ];
  for (const [validated, message] of milestones) {
    const page = await loadPage(finalSnapshot({ expected: 4, validated }));
    assert.equal(finalCompletion(page), validated * 25);
    assert.equal(page.$("final-progress-fill").style.width, `${validated * 25}%`);
    assert.equal(page.$("final-progress-message").textContent, message);
    assert.equal(page.$("final-progress").hidden, false);
  }
  const markup = read("web/control-center/index.html").split('<section id="final-section"')[1].split("</section>")[0];
  assert.doesNotMatch(markup, /70\s+(?:boules|lumières)|lumières officielles|résolu|régie/i);
});

test("all final scenes keep public copy festive and consistent with the vertical gesture", async () => {
  const stages = [
    { stage: "REVEAL" },
    { stage: "ORIENTATION", validated: 12, resolved: 2 },
    { stage: "COUNTDOWN", validated: 60, resolved: 10 },
    { stage: "PHOTO", validated: 60, resolved: 10 },
    { stage: "TREE", validated: 60, resolved: 10, climaxStartedAt: finalTime - 1000 },
    { stage: "TREE", validated: 12, resolved: 2, climaxStartedAt: null },
  ];
  for (const options of stages) {
    const page = await loadPage(finalSnapshot(options));
    if (options.stage === "COUNTDOWN") page.advance(10000);
    const copy = ["final-heading-one", "final-heading-two", "final-instruction",
      "final-countdown", "final-progress-message"].map((id) => page.$(id).textContent).join(" ");
    assert.doesNotMatch(copy,
      /70\s+(?:boules|lumières)|\d+\s*\/\s*70|lumières officielles|résolu|régie|révision|validation serveur|signal officiel|gauche|droite/i,
      options.stage);
    assert.doesNotMatch(copy, /Oriente ton Pixel Buddy/i, options.stage);
  }
});

test("resolved absences advance completion without becoming Buddy validations or changing B and garlands", async () => {
  const page = await loadPage(finalSnapshot({ expected: 4, validated: 1, resolved: 1 }));
  assert.equal(finalCompletion(page), 50);
  assert.equal(page.$("final-progress-fill").style.width, "50%");
  assert.equal(page.$("final-progress-message").textContent, "Le sapin prend vie !");
  assert.equal(finalLights(page).length, 17);
  assert.equal(finalLights(page, "assisted").length, 0);
  assert.equal(page.$("final-section").dataset.level, "1");
  await page.show(finalSnapshot({ expected: 4, validated: 1, resolved: 3, serverNow: finalTime + 100 }));
  assert.equal(finalCompletion(page), 100);
  assert.equal(page.$("final-progress-message").textContent, "Toutes les lumières sont réunies !");
  assert.equal(finalLights(page).length, 17);
  assert.equal(page.$("final-section").dataset.level, "1");
  for (const id of ["final-heading-one", "final-instruction", "final-progress-message"]) {
    assert.doesNotMatch(page.$(id).textContent, /70|officiel|résolu|régie|validation|gauche|droite/i);
  }
});

test("orientation bursts update collective progress immediately and fill lights without a backlog", async () => {
  const page = await loadPage(finalSnapshot());
  assert.equal(page.$("final-lights").children.length, 70);
  assert.equal(finalLights(page).length, 0);
  const first = finalSnapshot({ validated: 35, serverNow: finalTime + 100 });
  await page.show(first);
  assert.equal(finalCompletion(page), 50);
  assert.equal(page.$("final-progress-fill").style.width, "50%");
  assert.equal(finalLights(page).length, 0);
  assert.equal(page.timersWithDelay(32), 1);
  page.advanceTimers(600);
  assert.ok(finalLights(page).length > 0 && finalLights(page).length < 35);
  await page.show(finalSnapshot({ validated: 53, serverNow: finalTime + 101 }));
  assert.equal(finalCompletion(page), 100 * 53 / 70);
  assert.equal(page.$("final-progress-fill").style.width, `${100 * 53 / 70}%`);
  assert.equal(page.timersWithDelay(32), 1);
  page.advanceTimers(1000);
  assert.equal(finalLights(page).length, 53);
  assert.equal(page.$("final-section").dataset.level, "3");
  assert.equal(page.timersWithDelay(32), 0);

  await page.show(finalSnapshot({ stage: "COUNTDOWN", validated: 70,
    serverNow: finalTime + 10000, startedAt: finalTime + 10000 }));
  assert.equal(finalCompletion(page), 100);
  assert.equal(page.$("final-progress").hidden, true);
  page.advanceTimers(1600);
  assert.equal(finalLights(page).length, 70);
  assert.equal(page.$("final-section").dataset.stage, "COUNTDOWN");
});

test("reload and SSE/REST reconnect restore B directly and reject older snapshots", async () => {
  const current = finalSnapshot({ validated: 35 });
  const page = await loadPage(current);
  assert.equal(finalLights(page).length, 35);
  assert.equal(finalCompletion(page), 50);
  assert.equal(page.$("final-progress-fill").style.width, "50%");
  assert.equal(finalLights(page, "igniting").length, 0);
  assert.equal(page.timersWithDelay(32), 0);
  assert.equal(page.$("screen").dataset.finalInstant, "true");
  page.advanceTimers(100);
  assert.equal(page.$("screen").dataset.finalInstant, "");
  page.status("Déconnecté");
  await page.invalidate(finalSnapshot({ validated: 40, serverNow: finalTime + 100 }));
  assert.equal(finalLights(page).length, 40);
  assert.equal(finalCompletion(page), 100 * 40 / 70);
  page.status("Connecte; reprise par snapshot REST active.");
  await page.invalidate(finalSnapshot({ validated: 53, serverNow: finalTime + 200 }));
  assert.equal(finalLights(page).length, 53);
  assert.equal(finalCompletion(page), 100 * 53 / 70);
  assert.equal(finalLights(page, "igniting").length, 0);
  assert.equal(page.timersWithDelay(32), 0);
  await page.invalidate(finalSnapshot({ validated: 30, serverNow: finalTime + 150 }));
  assert.equal(finalLights(page).length, 53);
  assert.equal(finalCompletion(page), 100 * 53 / 70);
  assert.equal(page.$("error").textContent, "Impossible d’actualiser le final. Le dernier affichage reste visible.");
  assert.equal(page.warnings.at(-1)[1].name, "FinalSnapshotStale");
});

test("COUNTDOWN marks assisted lights separately and waits for the official PHOTO transition", async () => {
  const page = await loadPage(finalSnapshot({ stage: "COUNTDOWN", validated: 60, resolved: 10 }));
  assert.equal(finalLights(page).length, 70);
  assert.equal(finalLights(page, "assisted").length, 10);
  assert.equal(finalCompletion(page), 100);
  assert.equal(page.$("final-progress").hidden, true);
  page.advance(3500);
  assert.equal(page.$("final-section").dataset.message, "1");
  page.advance(3500);
  assert.equal(page.$("final-countdown").textContent, "3");
  page.advance(1000);
  assert.equal(page.$("final-countdown").textContent, "2");
  page.advance(1000);
  assert.equal(page.$("final-countdown").textContent, "1");
  page.advance(1000);
  assert.equal(page.$("final-countdown").textContent, "La magie arrive…");
  assert.equal(page.$("final-section").dataset.stage, "COUNTDOWN");
  assert.equal(page.$("final-section").dataset.climax, "");
  assert.equal(page.$("final-section").dataset.effect, "");
  page.advance(1000);
  assert.equal(page.$("final-section").dataset.climax, "");
  assert.equal(page.$("final-section").dataset.effect, "");
  await page.show(finalSnapshot({ stage: "PHOTO", validated: 60, resolved: 10,
    startedAt: finalTime + 10000, serverNow: finalTime + 14000 }));
  assert.equal(page.$("final-section").dataset.climax, "true");
  assert.equal(page.$("final-section").dataset.effect, "", "a late PHOTO never plays a historical firework");
});

test("PHOTO fireworks are live-only; TREE preserves the scene and replay changes no official counts", async () => {
  const storage = memoryStorage();
  const countdown = finalSnapshot({ stage: "COUNTDOWN" });
  const page = await loadPage(countdown, { storage });
  const photo = finalSnapshot({ stage: "PHOTO", serverNow: finalTime + 10000, startedAt: finalTime + 10000 });
  await page.show(photo);
  assert.equal(page.$("final-section").dataset.effect, "climax");
  assert.equal(page.$("final-section").dataset.climax, "true");
  assert.equal(page.$("final-section").dataset.ambient, "true");
  assert.equal(page.$("final-heading-one").textContent, "JOYEUX NOËL ENKI !");
  assert.equal(page.$("final-instruction").textContent, "Merci à tous !");
  assert.equal(finalLights(page).length, 70);
  const reloaded = await loadPage(photo, { storage });
  assert.equal(reloaded.$("final-section").dataset.effect, "");
  assert.equal(reloaded.$("final-section").dataset.climax, "true");
  assert.equal(reloaded.$("final-section").dataset.ambient, "true");
  assert.equal(finalLights(reloaded).length, 70);

  const tree = finalSnapshot({ stage: "TREE", serverNow: finalTime + 10100, startedAt: finalTime + 10100,
    climaxStartedAt: finalTime + 10000 });
  await page.show(tree);
  assert.equal(page.$("final-section").dataset.effect, "");
  assert.equal(page.$("final-section").dataset.stage, "TREE");
  assert.equal(page.$("final-section").dataset.climax, "true");
  assert.equal(page.$("final-section").dataset.ambient, "true");
  assert.equal(page.$("final-heading-one").textContent, "JOYEUX NOËL ENKI !");
  assert.equal(finalLights(page).length, 70);
  const reloadedTree = await loadPage(tree, { storage });
  assert.equal(reloadedTree.$("final-section").dataset.climax, "true");
  assert.equal(reloadedTree.$("final-section").dataset.effect, "");
  assert.equal(reloadedTree.$("final-section").dataset.ambient, "true");
  const newTab = await loadPage(tree);
  assert.equal(newTab.$("final-section").dataset.climax, "true");
  assert.equal(newTab.$("final-section").dataset.effect, "");
  const replay = finalSnapshot({ stage: "TREE", replay: 1,
    serverNow: finalTime + 10200, startedAt: finalTime + 10100, climaxStartedAt: finalTime + 10000 });
  await page.show(replay);
  assert.equal(page.$("final-section").dataset.effect, "climax");
  assert.equal(finalCompletion(page), 100);
  assert.equal(finalLights(page).length, 70);
  page.advanceTimers(1000);
  await page.show(replay);
  page.advanceTimers(5000);
  assert.equal(page.$("final-section").dataset.effect, "");
});

test("ambient fireworks are bounded, survive TREE and stop on session replacement or archival", async () => {
  const page = await loadPage(finalSnapshot({ stage: "COUNTDOWN" }));
  const glitter = page.$("final-glitter").children;
  assert.equal(glitter.length, 28);
  assert.deepEqual(new Set(glitter.map((particle) => particle.style["--glitter-color"])),
    new Set(["#ffda78", "#fffaf0", "#ec5959", "#69c994"]));
  const photoOptions = { stage: "PHOTO", startedAt: finalTime + 10000 };
  await page.show(finalSnapshot({ ...photoOptions, serverNow: finalTime + 10000 }));
  assert.equal(page.$("final-section").dataset.effect, "climax");
  assert.equal(page.$("final-section").dataset.ambient, "true");
  for (let replay = 1; replay <= 3; replay += 1) {
    const value = finalSnapshot({ ...photoOptions, replay, serverNow: finalTime + 10000 + replay * 1000 });
    await page.show(value);
    await page.show(value);
    assert.equal(page.timersWithDelay(6000), 1);
    page.advanceTimers(1000);
  }
  page.advanceTimers(6000);
  assert.equal(page.$("final-section").dataset.effect, "");
  assert.equal(page.$("final-section").dataset.ambient, "true");
  assert.equal(page.timers.size, 0, "ambient CSS introduces no recurring timers");
  page.advanceTimers(180000);
  assert.equal(page.timers.size, 0);
  assert.equal(page.$("final-section").dataset.ambient, "true");
  assert.deepEqual(page.$("final-glitter").children, glitter);

  await page.show(finalSnapshot({ stage: "TREE", replay: 3, startedAt: finalTime + 20000,
    serverNow: finalTime + 20000, climaxStartedAt: finalTime + 10000 }));
  assert.equal(page.$("final-section").dataset.ambient, "true");
  assert.deepEqual(page.$("final-glitter").children, glitter);
  await page.show(finalSnapshot({ sessionId: "new-session", validated: 0, serverNow: finalTime + 21000 }));
  assert.equal(page.$("final-section").dataset.ambient, "");
  assert.equal(page.$("final-section").dataset.effect, "");
  assert.deepEqual(page.$("final-glitter").children, glitter, "session replacement reuses the bounded pool");
  assert.equal(page.timersWithDelay(6000), 0);

  const archived = await loadPage(finalSnapshot({ stage: "PHOTO" }));
  assert.equal(archived.$("final-section").dataset.ambient, "true");
  const ending = finalSnapshot({ stage: "PHOTO" });
  ending.session.phase = "ENDING";
  ending.session.phase_rev += 1;
  ending.final = null;
  await archived.show(ending);
  assert.equal(archived.$("final-section").dataset.ambient, "");
  assert.equal(archived.$("final-section").hidden, true);
  await archived.show({ session: null });
  assert.equal(archived.$("final-section").dataset.ambient, "");
  assert.equal(archived.$("final-section").hidden, true);
  assert.equal(archived.timersWithDelay(6000), 0);
});

test("TREE without an observed PHOTO keeps the star off, including on replay and a new session", async () => {
  const storage = memoryStorage();
  await loadPage(finalSnapshot({ stage: "PHOTO" }), { storage });
  const tree = finalSnapshot({ stage: "TREE", validated: 12, resolved: 2, finalRev: 4, sessionId: "another-session" });
  const page = await loadPage(tree, { storage });
  assert.equal(page.$("final-section").dataset.climax, "");
  assert.equal(page.$("final-section").dataset.ambient, "");
  assert.equal(finalLights(page).length, 12);
  assert.equal(page.$("final-heading-one").textContent, "Ensemble, illuminons Noël !");
  assert.equal(page.$("final-instruction").hidden, true);
  await page.show(finalSnapshot({ stage: "TREE", validated: 12, resolved: 2, finalRev: 4,
    sessionId: "another-session", replay: 1, serverNow: finalTime + 100 }));
  assert.equal(page.$("final-section").dataset.climax, "");
  assert.equal(page.$("final-section").dataset.effect, "wave");
  assert.equal(page.$("final-section").dataset.ambient, "");
  assert.equal(finalCompletion(page), 100 * 14 / 70);
  assert.equal(finalLights(page).length, 12);
  assert.equal(page.$("final-heading-one").textContent, "Ensemble, illuminons Noël !");
});

test("a later authoritative climax marker restores the TREE title without replaying its entrance", async () => {
  const tree = finalSnapshot({ stage: "TREE", validated: 70, climaxStartedAt: null });
  const page = await loadPage(tree);
  assert.equal(page.$("final-heading-one").textContent, "Ensemble, illuminons Noël !");
  const restored = finalSnapshot({ stage: "TREE", validated: 70, climaxStartedAt: finalTime - 1000,
    serverNow: finalTime + 100 });
  await page.show(restored);
  assert.equal(page.$("final-heading-one").textContent, "JOYEUX NOËL ENKI !");
  assert.equal(page.$("final-instruction").textContent, "Merci à tous !");
  assert.equal(page.$("final-section").dataset.ambient, "true");
  assert.equal(page.$("final-section").dataset.effect, "");
});

test("reduced motion presents the final title immediately and cancels a running climax", async () => {
  const countdown = finalSnapshot({ stage: "COUNTDOWN" });
  const photo = finalSnapshot({ stage: "PHOTO", startedAt: finalTime + 10000, serverNow: finalTime + 10000 });
  const reduced = await loadPage(countdown, { reducedMotion: true });
  await reduced.show(photo);
  assert.equal(reduced.$("final-heading-one").textContent, "JOYEUX NOËL ENKI !");
  assert.equal(reduced.$("final-instruction").textContent, "Merci à tous !");
  assert.equal(reduced.$("final-section").dataset.effect, "");
  assert.equal(reduced.timersWithDelay(6000), 0);

  const page = await loadPage(countdown);
  await page.show(photo);
  assert.equal(page.$("final-section").dataset.effect, "climax");
  page.reducedMotion(true);
  assert.equal(page.$("final-section").dataset.effect, "");
  assert.equal(page.timersWithDelay(6000), 0);
  assert.equal(page.$("final-heading-one").textContent, "JOYEUX NOËL ENKI !");
});

test("authoritative TREE history does not depend on presentation storage", async () => {
  const unavailable = {
    getItem() { const error = new Error("blocked"); error.name = "SecurityError"; throw error; },
    setItem() { const error = new Error("blocked"); error.name = "SecurityError"; throw error; },
  };
  const tree = finalSnapshot({ stage: "TREE", startedAt: finalTime + 100, serverNow: finalTime + 100,
    climaxStartedAt: finalTime });
  const page = await loadPage(tree, { storage: unavailable });
  assert.equal(page.$("final-section").dataset.climax, "true");
  assert.equal(finalLights(page).length, 70);
  assert.equal(page.warnings.length, 0);
  const corrupt = await loadPage(tree, { storage: { getItem: () => "{invalid" } });
  assert.equal(corrupt.$("final-section").dataset.climax, "true");
  assert.equal(corrupt.warnings.length, 0);
  const legacyTree = finalSnapshot({ stage: "TREE", validated: 12, resolved: 2, finalRev: 4 });
  delete legacyTree.final.climax_started_at;
  const legacy = await loadPage(legacyTree, { storage: unavailable });
  assert.equal(legacy.$("final-section").dataset.climax, "");
  assert.equal(legacy.$("final-section").dataset.ambient, "");
  assert.equal(legacy.warnings.length, 0);
});

test("forced TREE, session replacement and reduced motion interrupt presentation cleanly", async () => {
  const page = await loadPage(finalSnapshot({ validated: 12 }));
  await page.show(finalSnapshot({ validated: 50, serverNow: finalTime + 100 }));
  page.advanceTimers(200);
  assert.ok(finalLights(page).length < 50);
  page.reducedMotion(true);
  assert.equal(finalLights(page).length, 50);
  assert.equal(page.timersWithDelay(32), 0);
  await page.show(finalSnapshot({ stage: "TREE", validated: 50, resolved: 2,
    serverNow: finalTime + 200, startedAt: finalTime + 200 }));
  assert.equal(finalLights(page).length, 50);
  assert.equal(finalLights(page, "assisted").length, 0);
  assert.equal(page.$("final-section").dataset.effect, "");
  assert.equal(page.$("final-section").dataset.climax, "");

  await page.show(finalSnapshot({ validated: 5, sessionId: "new-session", serverNow: finalTime + 300,
    startedAt: finalTime + 300 }));
  assert.equal(finalLights(page).length, 5);
  assert.equal(finalCompletion(page), 100 * 5 / 70);
  assert.equal(page.timersWithDelay(32), 0);
  page.reducedMotion(false);
  assert.equal(page.$("final-section").dataset.effect, "");
  page.pagehide();
  assert.equal(page.timersWithDelay(32), 0);
  assert.equal(finalCompletion(page), 0);
  assert.equal(page.$("final-progress").hidden, true);
});

test("a malformed FINAL snapshot displays an error and retains the last valid scene", async () => {
  const page = await loadPage(finalSnapshot({ validated: 12 }));
  const invalid = finalSnapshot({ validated: 12, serverNow: finalTime + 100 });
  invalid.final.expected = 0;
  await page.show(invalid);
  assert.equal(finalLights(page).length, 12);
  assert.equal(page.$("error").textContent, "Impossible d’actualiser le final. Le dernier affichage reste visible.");
  assert.match(page.$("connection").textContent, /Final indisponible/);
  assert.equal(page.warnings.at(-1)[1].name, "FinalSnapshotInvalid");
  const first = await loadPage(invalid);
  assert.equal(first.$("error").textContent,
    "Le final est momentanément indisponible. Une nouvelle tentative est en cours.");
  assert.equal(first.warnings.at(-1)[1].name, "FinalSnapshotInvalid");
});

test("final connection and podium errors remain understandable while diagnostics stay available", async () => {
  const final = finalSnapshot({ validated: 12 });
  const page = await loadPage(final);
  page.fail(true);
  await page.show(final);
  assert.equal(page.$("error").textContent, "Impossible d’actualiser le final. Le dernier affichage reste visible.");
  assert.equal(finalLights(page).length, 12);
  assert.equal(page.warnings.at(-1)[1].message, "offline");
  page.fail(false);
  await page.show(final);
  assert.equal(page.$("error").textContent, "");

  const podium = finalSnapshot({ stage: "PODIUM" });
  const podiumPage = await loadPage(podium);
  const invalid = structuredClone(podium);
  invalid.race.contract = 99;
  await podiumPage.show(invalid);
  assert.equal(podiumPage.$("error").textContent, "Impossible d’actualiser le final. Le dernier affichage reste visible.");
  assert.equal(podiumPage.$("race-status").textContent, "Le classement est momentanément indisponible.");
  assert.match(podiumPage.warnings.at(-1)[1].message, /Championnat indisponible/);
});

const directFinal = (stage, offset = 0, options = {}) => {
  const value = finalSnapshot({ stage, serverNow: finalTime + offset, startedAt: finalTime + offset, ...options });
  value.race = null;
  value.session.start_chapter = "FINAL";
  value.teams = value.teams.map((item) => ({ ...item, word_validated: false, rank: null }));
  return value;
};

test("S2 direct FINAL start: REVEAL without championship, podium, ranking or victory animation", async () => {
  const page = await loadPage(directFinal("REVEAL"));
  assert.equal(page.$("screen").dataset.scene, "final");
  assert.equal(page.$("race-section").hidden, true);
  assert.equal(page.$("race-podium").children.length, 0);
  assert.notEqual(page.$("race-section").dataset.celebrating, "WIN");
  assert.ok(!page.$("race-section").dataset.celebrating);
  assert.equal(page.$("victory-spotlight").hidden, true);
  assert.equal(page.$("screen").classList.contains("celebrating"), false);
  assert.equal(page.$("final-heading-one").textContent, "Mais il reste une dernière mission…");
  assert.doesNotMatch(page.$("race-standing-title").textContent, /Classement final/);
  const chapter = (phase) => page.chapters.find((item) => item.dataset.phase === phase);
  assert.equal(chapter("FINAL").classList.contains("active"), true);
  for (const phase of ["WORD", "SEQUENCE"]) {
    assert.equal(chapter(phase).classList.contains("complete"), false, `${phase} skipped, never shown complete`);
    assert.equal(chapter(phase).classList.contains("skipped"), true);
  }
  assert.equal(finalLights(page).length, 0);
});

test("S2 direct FINAL start follows REVEAL, ORIENTATION, COUNTDOWN, PHOTO and TREE without a podium", async () => {
  const page = await loadPage(directFinal("REVEAL"));
  const stages = ["ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"];
  for (const [index, stage] of stages.entries()) {
    await page.show(directFinal(stage, (index + 1) * 20000));
    assert.equal(page.$("screen").dataset.scene, "final", stage);
    assert.equal(page.$("race-section").hidden, true, stage);
    assert.equal(page.$("race-podium").children.length, 0, stage);
    assert.equal(page.$("victory-spotlight").hidden, true, stage);
    if (stage === "ORIENTATION") {
      assert.equal(page.$("final-instruction").textContent, "Redresse ton Pixel Buddy pour illuminer le sapin !");
      assert.equal(finalCompletion(page), 0);
    }
  }
  assert.equal(finalLights(page).length, 70);
  assert.equal(page.$("teams-section").hidden, true);
});

test("S2 direct championship entry waits for opening without claiming Challenge 1 was played", async () => {
  const value = snapshot({ phase: "SEQUENCE", teams: [team(0), team(1), team(2)] });
  value.race = null;
  value.session.start_chapter = "CHALLENGE_2";
  const page = await loadPage(value);
  assert.equal(page.$("race-section").dataset.state, "WAITING");
  assert.equal(page.$("race-status").textContent, "Le championnat se prépare !");
  assert.doesNotMatch(page.$("race-summary").textContent, /terminée|mots trouvés/);
  assert.match(page.$("race-summary").textContent, /Première épreuve non jouée/);
  const word = page.chapters.find((item) => item.dataset.phase === "WORD");
  assert.equal(word.classList.contains("complete"), false);
  assert.equal(word.classList.contains("skipped"), true);
  assert.equal(page.chapters.find((item) => item.dataset.phase === "SEQUENCE").classList.contains("active"), true);
});

test("normal start keeps previous chapters complete and the Challenge 1 closure summary", async () => {
  const value = snapshot({ phase: "SEQUENCE", teams: [team(0, true, 1), team(1), team(2)] });
  value.race = null;
  value.session.start_chapter = "CHALLENGE_1";
  const page = await loadPage(value);
  assert.match(page.$("race-summary").textContent, /1\/3 mots trouvés · première épreuve terminée/);
  const word = page.chapters.find((item) => item.dataset.phase === "WORD");
  assert.equal(word.classList.contains("complete"), true);
  assert.equal(word.classList.contains("skipped"), false);
});