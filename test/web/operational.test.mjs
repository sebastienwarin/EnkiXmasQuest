import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
let pageId = 0;

async function withBrowser(browser, action) {
  const previous = Object.fromEntries(Object.keys(browser).map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  try {
    Object.assign(globalThis, browser);
    const result = await action();
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    return result;
  } finally {
    for (const [name, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

class Element {
  children = [];
  isHidden = false;
  textContent = "";
  dataset = {};
  attributes = {};
  classes = new Set();
  classList = { toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name) };
  get hidden() { return this.isHidden; }
  set hidden(value) { this.isHidden = Boolean(value); }
  get className() { return [...this.classes].join(" "); }
  set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener() {}
}

async function control(snapshot, { reducedMotion = false } = {}) {
  const elements = new Map();
  for (const match of read("web/control-center/index.html").matchAll(/id="([^"]+)"/g)) {
    elements.set(match[1], new Element());
  }
  let unavailable = false;
  const listeners = new Map();
  const timers = new Map();
  const media = Object.assign(new EventTarget(), { matches: reducedMotion });
  let nextTimer = 0;
  let intervals = 0;
  const browser = {
    document: {
      hidden: false,
      addEventListener() {},
      getElementById: (id) => { assert.ok(elements.has(id), `missing ${id}`); return elements.get(id); },
      createElement: () => new Element(),
      createElementNS: () => new Element(),
      querySelectorAll: () => [],
    },
    window: {
      matchMedia(query) {
        assert.equal(query, "(prefers-reduced-motion: reduce)");
        return media;
      },
      setInterval() { intervals += 1; return intervals; },
      clearInterval() {},
      setTimeout(callback, delay) {
        const id = ++nextTimer;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
      addEventListener() {},
    },
    fetch: async (url) => {
      const href = String(url);
      let value;
      if (href === new URL("../../web/control-center/symbol-registry-v2.json", import.meta.url).href) {
        value = JSON.parse(read("web/control-center/symbol-registry-v2.json"));
      } else if (href === new URL("../../web/admin/runtime-config.json", import.meta.url).href) {
        value = { POCKETBASE_URL: "https://pb.invalid" };
      } else if (href === "https://pb.invalid/api/quest/public/snapshot") {
        if (unavailable) throw new Error("PocketBase unavailable");
        value = structuredClone(snapshot);
      } else if (href === "https://pb.invalid/api/realtime") {
        value = null;
      } else {
        assert.fail(`unexpected fetch ${href}`);
      }
      return { ok: true, status: 200, json: async () => value };
    },
    EventSource: class {
      constructor(url) { assert.equal(url, "https://pb.invalid/api/realtime"); }
      addEventListener(name, callback) { listeners.set(name, callback); }
      close() {}
    },
  };
  await withBrowser(browser, () => import(`../../web/control-center/app.mjs?operational=${++pageId}`));
  assert.equal(intervals, 2, `Control Center did not start: ${elements.get("error").textContent}`);
  assert.equal(elements.get("error").textContent, "");
  return {
    element: (id) => elements.get(id),
    refresh: () => withBrowser(browser, () => listeners.get("update")()),
    reconnect: () => withBrowser(browser, () => listeners.get("PB_CONNECT")({
      data: JSON.stringify({ clientId: "operational-client" }),
    })),
    fire: (delay) => withBrowser(browser, () => {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `missing timer ${delay}`);
      timers.delete(entry[0]);
      entry[1].callback();
    }),
    unavailable: (value) => { unavailable = value; },
  };
}

const textOf = (element) => [element.textContent || "", ...element.children.map(textOf)].join(" ").replace(/\s+/g, " ");

const snapshot = () => ({
  session: { session_id: "session", phase: "STARTED", qr_visible: false, teams_revealed: false },
  counts: { registered: 4, online: 3 },
  teams: [{ team_id: "T01", team_name: "Équipe Rouge", color: "FF0000", team_shape: "circle",
    members: 4, state: "ASSIGNED", word_validated: false, rank: null }],
});

test("challenge 1 stays minimal; WORD never reveals QR or clues automatically", async () => {
  const state = snapshot();
  state.teams[0].word_validated = true;
  state.teams[0].rank = 1;
  const app = await control(state);
  assert.match(app.element("phase-heading").textContent, /^À VOUS DE JOUER\s!$/u);
  assert.equal(app.element("qr-panel").hidden, true);
  assert.equal(app.element("teams-section").hidden, true);
  assert.equal(app.element("phase-nav").hidden, true);
  assert.equal(app.element("validated-metric").hidden, true);
  assert.equal(app.element("validated").textContent, "—");
  assert.equal(app.element("teams").children.length, 0);
  assert.match(read("web/control-center/index.html"), /id="validated-metric"[^>]*hidden/);
  state.session.phase = "WORD";
  await app.refresh();
  assert.match(app.element("phase-heading").textContent, /^À VOUS DE JOUER\s!$/u);
  assert.equal(app.element("qr-panel").hidden, true);
  assert.equal(app.element("teams-section").hidden, true);
  assert.equal(app.element("teams").children.length, 0);
  assert.doesNotMatch(read("web/control-center/app.mjs"), /Découverte des indices|secou|reconstit|Couleur #/i);
});

test("QR show/hide follows REST after SSE reconnect and page reload; victories animate once", async () => {
  const state = snapshot();
  const app = await control(state);
  state.session.qr_visible = true;
  state.session.teams_revealed = true;
  await app.reconnect();
  assert.equal(app.element("connection").textContent, "En direct");
  assert.equal(app.element("qr-panel").hidden, false);
  assert.equal(app.element("teams-section").hidden, false);
  assert.equal(app.element("phase-nav").hidden, false);
  assert.equal(app.element("validated-metric").hidden, false);
  const mark = app.element("teams").children[0].children[0];
  assert.equal(mark.attributes.fill, "#FF0000");
  assert.equal(mark.attributes["aria-label"], "rond");
  const reloaded = await control(state);
  assert.equal(reloaded.element("qr-panel").hidden, false);
  state.teams[0].word_validated = true;
  state.teams[0].rank = 1;
  await app.refresh();
  assert.equal(app.element("victory-spotlight").hidden, false);
  assert.match(textOf(app.element("victory-spotlight")), /Mot secret trouvé !.*Rouge.*🥇 1re place/);
  assert.match(textOf(app.element("teams").children[0]), /🥇 1re Terminée/);
  await app.refresh();
  assert.equal(app.element("victory-spotlight").hidden, false);
  await app.fire(5000);
  assert.equal(app.element("victory-spotlight").hidden, true);
  await app.refresh();
  assert.equal(app.element("victory-spotlight").hidden, true);
  state.session.qr_visible = false;
  await app.refresh();
  assert.equal(app.element("qr-panel").hidden, true);
  assert.equal(app.element("teams-section").hidden, false);
  assert.match(textOf(app.element("teams").children[0]), /🥇 1re Terminée/);
  const hiddenReload = await control(state);
  assert.equal(hiddenReload.element("qr-panel").hidden, true);
  assert.equal(hiddenReload.element("teams-section").hidden, false);
  assert.equal(hiddenReload.element("victory-spotlight").hidden, true);
  assert.match(textOf(hiddenReload.element("teams").children[0]), /🥇 1re Terminée/);
  state.session = null;
  await app.refresh();
  assert.equal(app.element("qr-panel").hidden, true);
});

test("reduced motion preserves Challenge 1 privacy and authoritative QR reveal after reconnect", async () => {
  const state = snapshot();
  const app = await control(state, { reducedMotion: true });
  assert.equal(app.element("qr-panel").hidden, true);
  assert.equal(app.element("teams-section").hidden, true);
  assert.equal(app.element("teams").children.length, 0);
  state.session.qr_visible = true;
  state.session.teams_revealed = true;
  await app.reconnect();
  assert.equal(app.element("connection").textContent, "En direct");
  assert.equal(app.element("qr-panel").hidden, false);
  assert.equal(app.element("teams-section").hidden, false);
  assert.equal(app.element("teams").children.length, 1);
});

test("static QR asset is 512 square, packaged, with a preserved white border and fallback URL", () => {
  const png = readFileSync(new URL("../../web/control-center/assets/team-qr.png", import.meta.url));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  const html = read("web/control-center/index.html");
  assert.match(html, /Vous avez trouvé votre équipe \? Scannez pour découvrir la suite !/);
  assert.match(html, /src="\.\/assets\/team-qr\.png" width="512" height="512"/);
  assert.match(html, /https:\/\/quest\.example\.com\/team\//);
  const css = read("web/control-center/style.css");
  assert.match(css, /object-fit: contain;/);
  assert.match(css, /background: #fff;/);
  assert.match(css, /aspect-ratio: 1;/);
  assert.match(read("web/Dockerfile"), /COPY control-center\/assets\/team-qr\.png/);
});

test("an unavailable REST snapshot preserves the last state until authoritative reconnection", async () => {
  const state = snapshot();
  state.session.qr_visible = true;
  state.session.teams_revealed = true;
  const app = await control(state);
  assert.equal(app.element("qr-panel").hidden, false);
  app.unavailable(true);
  await app.refresh();
  assert.equal(app.element("qr-panel").hidden, false);
  assert.match(app.element("connection").textContent, /dernier état (connu|conservé)/);
  assert.match(app.element("error").textContent, /dernier état connu/);
  app.unavailable(false);
  await app.refresh();
  assert.equal(app.element("qr-panel").hidden, false);
});

test("Control Center replaces identity and validation state on a new session", async () => {
  const state = snapshot();
  state.session.teams_revealed = true;
  state.teams[0].word_validated = true;
  const app = await control(state);
  state.session.session_id = "new-session";
  state.session.teams_revealed = false;
  state.teams = [{ team_id: "T09", team_name: "Équipe Émeraude", color: "00B060",
    team_shape: "diamond", members: 4, word_validated: false, rank: null }];
  await app.refresh();
  assert.equal(app.element("teams-section").hidden, true);
  assert.equal(app.element("validated-metric").hidden, true);
  assert.equal(app.element("validated").textContent, "—");
  assert.equal(app.element("teams").children.length, 0);
  state.session.qr_visible = true;
  state.session.teams_revealed = true;
  await app.refresh();
  const card = app.element("teams").children[0];
  assert.doesNotMatch(card.className, /unlocked/);
  assert.match(card.children[1].children[1].textContent, /Émeraude/);
  assert.equal(card.children[0].attributes.fill, "#00B060");
  assert.equal(card.children[0].attributes["aria-label"], "losange");
  assert.equal(app.element("validated").textContent, "0/1");
});

test("a missing reveal flag never exposes teams or QR from an older snapshot", async () => {
  const state = snapshot();
  delete state.session.teams_revealed;
  state.session.qr_visible = true;
  state.teams[0].word_validated = true;
  state.teams[0].rank = 1;
  const app = await control(state);
  assert.equal(app.element("qr-panel").hidden, true);
  assert.equal(app.element("teams-section").hidden, true);
  assert.equal(app.element("phase-nav").hidden, true);
  assert.equal(app.element("validated-metric").hidden, true);
  assert.equal(app.element("teams").children.length, 0);
});
