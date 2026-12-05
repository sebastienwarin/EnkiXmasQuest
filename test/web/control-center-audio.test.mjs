import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { validateAudioConfig, loadAudioConfig } from "../../web/control-center/audio-config.mjs";
import { createAudioMedia } from "../../web/control-center/audio-media.mjs";
import { createAudioCore } from "../../web/control-center/audio-core.mjs";
import { createAudioEventsAdapter } from "../../web/control-center/audio-events.mjs";

const base = "https://quest.invalid/control-center/audio.json";
const raw = () => ({
  schemaVersion: 1, version: "test-1",
  defaults: { fadeInMs: 100, fadeOutMs: 100, maxEffects: 1 },
  assets: {
    a: { path: "assets/audio/a.mp3", volume: 0.6, loop: true },
    b: { path: "assets/audio/b.mp3", volume: 0.4, loop: true },
    c: { path: "assets/audio/c.mp3", volume: 0.5, loop: false },
    fx: { path: "assets/audio/fx.mp3", volume: 0.8, loop: false },
  },
  ambiences: {
    running: { music: { action: "play", asset: "a" } },
    result: { music: { action: "keep" }, restore: "running" },
    podium: { music: { action: "keep" }, restore: "running" },
    quiet: { music: { action: "stop" } },
    quietKeep: { music: { action: "keep" }, restore: "quiet" },
  },
  events: {
    low: { effect: { asset: "fx", priority: 1, cooldownMs: 1000 } },
    high: { effect: { asset: "fx", priority: 10 } },
    timeline: { effects: [
      { asset: "fx", priority: 20, offsetMs: 0 },
      { asset: "fx", priority: 20, offsetMs: 1000 },
      { asset: "fx", priority: 20, offsetMs: 6000 },
    ] },
    "final.progress": { effect: { asset: "fx", priority: 10, cooldownMs: 1800 } },
    keep: { music: { action: "keep" } },
    change: { music: { action: "play", asset: "b" } },
    stop: { music: { action: "stop", fadeMs: 50 } },
  },
});
const flush = async () => { for (let i = 0; i < 15; i += 1) await Promise.resolve(); };

function harness({
  failMedia = false, failResume = false, failDecode = false, decodedLength = 100, pendingMedia = false, pendingDecode = false,
  config: rawConfig = raw(),
} = {}) {
  const config = validateAudioConfig(rawConfig, base);
  const sources = [];
  const gains = [];
  const timers = new Map();
  const reports = [];
  const statuses = {};
  let nextTimer = 0;
  let wallMs = 0;
  let resumes = 0;
  let releaseMedia;
  let releaseDecode;
  const context = {
    currentTime: 0, state: "suspended", destination: {},
    async resume() {
      resumes += 1;
      if (failResume) throw new Error("autoplay denied");
      this.state = "running";
    },
    async close() { this.state = "closed"; },
    async decodeAudioData() {
      if (pendingDecode) await new Promise((resolve) => { releaseDecode = resolve; });
      if (failDecode) throw new Error("bad MP3");
      return { length: decodedLength, numberOfChannels: 2 };
    },
    createBufferSource() {
      const source = {
        connect() {}, disconnect() { this.disconnected = true; },
        start() { this.started = true; },
        stop() { this.stopped = true; },
        end() { this.onended?.(); },
      };
      sources.push(source);
      return source;
    },
    createGain() {
      const calls = [];
      const gain = {
        connect() {}, disconnect() {},
        gain: {
          value: 0,
          cancelScheduledValues: (time) => calls.push(["cancel", time]),
          setValueAtTime: (value, time) => calls.push(["set", value, time]),
          linearRampToValueAtTime: (value, time) => calls.push(["ramp", value, time]),
        }, calls,
      };
      gains.push(gain);
      return gain;
    },
  };
  const media = {
    async get(id) {
      if (pendingMedia) await new Promise((resolve) => { releaseMedia = resolve; });
      if (failMedia === true || failMedia === id) throw new Error("MP3 HTTP 404");
      return new ArrayBuffer(2);
    },
    decoded: (id) => { statuses[id] = "decoded"; },
    failed: (id) => { statuses[id] = "failed"; },
    diagnostics: () => statuses,
  };
  const core = createAudioCore(config, {
    media, createContext: () => context, report: (entry) => reports.push(entry),
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, end: wallMs + delay }); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    wallMs += ms;
    context.currentTime = wallMs / 1000;
    for (const [id, timer] of [...timers]) {
      if (timer.end <= wallMs) { timers.delete(id); timer.callback(); }
    }
  };
  return {
    core, config, sources, gains, context, advance, reports, timers, resumes: () => resumes,
    releaseMedia: () => releaseMedia?.(),
    releaseDecode: () => releaseDecode?.(),
  };
}

test("valid and empty deployment configuration; absent and malformed manifests fail explicitly", async () => {
  const empty = raw();
  empty.assets = {};
  empty.ambiences = {};
  empty.events = {};
  const emptyConfig = validateAudioConfig(empty, base);
  assert.deepEqual(emptyConfig.assets, {});
  const silentCore = createAudioCore(emptyConfig, { media: { diagnostics: () => ({}) } });
  assert.equal(await silentCore.emit("race.progress"), false);
  for (const id of ["final.progress", "final.countdown", "final.climax", "final.completed"]) {
    assert.equal(await silentCore.emit(id, { elapsedMs: 0 }), false);
  }
  assert.equal(silentCore.diagnostics().effects, 0);
  const audioDoc = readFileSync(new URL("../../web/control-center/AUDIO.md", import.meta.url), "utf8");
  const exampleJson = audioDoc.match(/```json\r?\n([\s\S]*?)\r?\n```/)[1];
  const example = validateAudioConfig(JSON.parse(exampleJson), base);
  for (const id of [
    "quest.started", "word.teamVictory", "word.collectiveVictory", "race.started",
    "race.progress", "race.nearFinish", "race.victory", "race.timeout", "race.tie",
    "buddy.registered", "final.progress", "final.countdown", "final.climax", "final.completed",
  ]) assert.ok(example.events[id], `documented audio example is missing ${id}`);
  assert.equal(validateAudioConfig(raw(), base).assets.a.url, "https://quest.invalid/control-center/assets/audio/a.mp3");
  await assert.rejects(loadAudioConfig(base, { fetch: async () => new Response("", { status: 404 }) }), /404/);
  await assert.rejects(loadAudioConfig(base, { fetch: async () => new Response("{") }), SyntaxError);
  let options;
  await loadAudioConfig(base, { fetch: async (_url, opts) => { options = opts; return Response.json(raw()); } });
  assert.equal(options.cache, "no-store");
  assert.ok(options.signal instanceof AbortSignal);
});

test("production audio manifest keeps fourteen optional local MP3 paths, with no bundled recordings", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url)));
  const config = validateAudioConfig(manifest, base);
  const root = new URL("../../web/control-center/", import.meta.url);
  const paths = Object.values(config.assets).map(({ path }) => path);
  const guide = readFileSync(new URL("../../web/control-center/assets/audio/README.md", import.meta.url), "utf8");
  assert.equal(paths.length, 14);
  for (const path of paths) {
    assert.ok(path.startsWith("assets/audio/") && path.endsWith(".mp3"), path);
    assert.equal(existsSync(new URL(path, root)), false, `MP3 must remain unbundled: ${path}`);
    assert.ok(guide.includes(path), `audio setup guide is missing ${path}`);
  }
  assert.match(guide, /rights required to use and distribute/i);
  const reports = [];
  let requests = 0;
  const media = createAudioMedia(config, {
    caches: undefined, report: (entry) => reports.push(entry),
    fetch: async () => { requests += 1; return new Response("", { status: 404 }); },
  });
  await media.preload();
  assert.equal(requests, 14);
  assert.deepEqual(Object.values(media.diagnostics()).map(({ status }) => status), Array(14).fill("failed"));
  assert.equal(reports.length, 14);
  const core = createAudioCore(config, { media, createContext: () => ({}) });
  assert.equal(await core.play("welcome"), false);
  assert.equal(await core.setAmbience("quest.waiting"), false);
});

test("validation rejects bad versions, paths, volumes, rules, inheritance and effect policies", () => {
  const mutations = [
    (c) => { c.schemaVersion = 2; }, (c) => { c.version = 1; },
    (c) => { delete c.defaults; }, (c) => { c.defaults.maxEffects = 1.5; },
    (c) => { c.assets.a.path = "https://other.invalid/a.mp3"; },
    (c) => { c.assets.a.path = "assets/audio/../a.mp3"; },
    (c) => { c.assets.a.volume = 1.1; }, (c) => { c.assets.a.loop = "yes"; },
    (c) => { c.ambiences.running.music.asset = "missing"; },
    (c) => { c.ambiences.result.restore = "podium"; },
    (c) => { c.ambiences.result.restore = "missing"; },
    (c) => { c.events.low.effect.asset = "a"; },
    (c) => { c.events.low.effect.priority = -1; },
    (c) => { c.events.low.effect.cooldownMs = 60001; },
    (c) => { c.events.timeline.effects[0].offsetMs = 6001; },
    (c) => { c.events.timeline.effects = []; },
    (c) => { c.events.timeline.effect = { asset: "fx", priority: 1 }; },
    (c) => { c.events.low.conditions = {}; },
    (c) => { c.events.low = {}; },
  ];
  for (const mutate of mutations) { const c = raw(); mutate(c); assert.throws(() => validateAudioConfig(c, base), /Audio configuration/); }
});

test("activation is required; play, keep, unknown rules and duplicate play preserve music", async () => {
  const h = harness();
  await h.core.play("a");
  assert.equal(h.sources.length, 0);
  assert.equal(await h.core.activate(), true);
  assert.equal(h.resumes(), 1);
  assert.equal(h.sources.length, 1);
  assert.equal(h.sources[0].loop, true);
  assert.deepEqual(h.gains[0].calls.at(-1), ["ramp", 0.6, 0.1]);
  await h.core.play("a");
  await h.core.keep();
  await h.core.emit("keep");
  await h.core.emit("absent");
  await h.core.setAmbience("absent", { restore: true });
  assert.equal(h.sources.length, 1);
  assert.equal(h.sources[0].stopped, undefined);
  assert.equal(h.core.diagnostics().active, "a");
});

test("crossfades use current interpolated gain; interrupted transitions are bounded and latest wins", async () => {
  const h = harness();
  await h.core.activate();
  await h.core.play("a");
  h.advance(50);
  await h.core.emit("change");
  assert.deepEqual(h.gains[0].calls.slice(-3, -1), [["cancel", 0.05], ["set", 0.3, 0.05]]);
  assert.ok(Math.abs(h.gains[0].calls.at(-1)[2] - 0.15) < 1e-9);
  const stale = h.core.play("a");
  const newest = h.core.play("c");
  await flush();
  assert.equal(h.core.diagnostics().musicVoices, 2);
  h.advance(100);
  await Promise.all([stale, newest]);
  assert.equal(h.core.diagnostics().active, "c");
  assert.equal(h.core.diagnostics().musicVoices, 2);
  h.advance(100);
  assert.equal(h.core.diagnostics().musicVoices, 1);
  assert.equal(h.sources.at(-1).loop, false);
  assert.equal(h.sources[0].disconnected, true);
});

test("stop cancels competing fades; a pending transition cannot restart stopped music", async () => {
  const h = harness();
  await h.core.activate();
  await h.core.play("a");
  await h.core.play("b");
  const pending = h.core.play("c");
  await flush();
  await h.core.emit("stop");
  h.advance(50);
  assert.equal(await pending, false);
  assert.equal(h.core.diagnostics().musicVoices, 0);
  assert.equal(h.core.diagnostics().desired, null);
  assert.equal(h.timers.size, 0);
});

test("effect admission enforces concurrency, priority, cooldown and does not stop music on ending", async () => {
  const h = harness();
  await h.core.activate();
  await h.core.play("a");
  assert.deepEqual(await h.core.emit("low"), [false, true]);
  assert.deepEqual(await h.core.emit("low"), [false, false]);
  const lowSource = h.sources.at(-1);
  const high = h.core.emit("high");
  await flush();
  assert.equal(h.core.diagnostics().effects, 1);
  assert.equal(lowSource.stopped, undefined);
  h.advance(15);
  await high;
  assert.equal(lowSource.stopped, true);
  assert.equal(h.core.diagnostics().effects, 1);
  assert.deepEqual(await h.core.emit("low"), [false, false]);
  assert.deepEqual(await h.core.emit("high"), [false, false]);
  h.sources.at(-1).end();
  assert.equal(h.core.diagnostics().effects, 0);
  assert.equal(h.core.diagnostics().active, "a");
  h.advance(1000);
  assert.deepEqual(await h.core.emit("low"), [false, true]);
});

test("QR reveal and victory effects overlap without queuing; race start stays silent", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url), "utf8"));
  const h = harness({ config: manifest });
  await h.core.activate();
  assert.deepEqual(await h.core.emit("word.teamsRevealed"), [false, true]);
  assert.equal(h.core.diagnostics().effects, 1);
  assert.deepEqual(await h.core.emit("word.teamVictory"), [false, true]);
  assert.equal(h.core.diagnostics().effects, 2);

  h.sources[0].end();
  assert.equal(h.core.diagnostics().effects, 1);
  h.sources[1].end();
  assert.equal(h.core.diagnostics().effects, 0);

  assert.equal(await h.core.emit("race.started"), false);
  assert.equal(h.sources.length, 2);
  assert.equal(h.core.diagnostics().effects, 0);
});

test("production standings restore interlude music and preparation does not restart it", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url), "utf8"));
  const h = harness({ config: manifest });
  await h.core.activate();
  await h.core.setAmbience("race.running");
  const racing = h.sources.at(-1);
  await h.core.setAmbience("race.result");
  assert.equal(h.sources.at(-1), racing);
  assert.equal(h.core.diagnostics().active, "race");
  await h.core.setAmbience("race.standings");
  h.advance(800);
  const waiting = h.sources.at(-1);
  assert.equal(h.core.diagnostics().active, "raceWaiting");
  await h.core.setAmbience("race.interlude");
  assert.equal(h.sources.at(-1), waiting);
  await h.core.setAmbience("race.running");
  h.advance(850);
  assert.equal(h.core.diagnostics().active, "race");
  await h.core.setAmbience("race.podium");
  assert.equal(h.core.diagnostics().active, "collective");

  const reload = harness({ config: manifest });
  await reload.core.setAmbience("race.standings", { restore: true });
  await reload.core.activate();
  assert.equal(reload.core.diagnostics().active, "raceWaiting");
});

test("final progress cooldown is configurable and suppresses participant bursts", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url), "utf8"));
  const h = harness({ config: manifest });
  await h.core.activate();
  assert.deepEqual(await h.core.emit("final.progress"), [false, true]);
  h.sources.at(-1).end();
  assert.deepEqual(await h.core.emit("final.progress"), [false, false]);
  h.advance(1199);
  assert.deepEqual(await h.core.emit("final.progress"), [false, false]);
  h.advance(1);
  assert.deepEqual(await h.core.emit("final.progress"), [false, true]);
});

test("event cancellation stops active effects and abandons effects still decoding", async () => {
  const active = harness();
  await active.core.activate();
  await active.core.emit("low");
  const source = active.sources.at(-1);
  active.core.cancelEvent("low");
  assert.equal(source.stopped, true);
  assert.equal(active.core.diagnostics().effects, 0);

  const pending = harness({ pendingMedia: true });
  await pending.core.activate();
  const emitted = pending.core.emit("low");
  await flush();
  pending.core.cancelEvent("low");
  pending.releaseMedia();
  assert.deepEqual(await emitted, [false, false]);
  assert.equal(pending.sources.length, 0);
});

test("offset effects align to supplied elapsed time, discard stale cues, and cancel as a group", async () => {
  const h = harness();
  await h.core.activate();
  await h.core.emit("timeline", { elapsedMs: 400 });
  assert.equal(h.sources.length, 0, "the zero-offset cue is already obsolete");
  assert.equal(h.timers.size, 2);

  h.advance(600);
  await flush();
  assert.equal(h.sources.length, 1, "the 1000 ms cue starts at the remaining offset");
  h.core.cancelEvent("timeline");
  assert.equal(h.sources[0].stopped, true);
  assert.equal(h.timers.size, 0);

  await h.core.emit("timeline", { elapsedMs: 7000 });
  assert.equal(h.sources.length, 1, "all cues are skipped after the six-second window");
});

test("mute cancels scheduled cues and activation never resumes an old timeline", async () => {
  const h = harness();
  await h.core.activate();
  await h.core.emit("timeline", { elapsedMs: 0 });
  assert.equal(h.sources.length, 1);
  h.core.mute();
  assert.equal(h.timers.size, 0);
  await h.core.activate();
  h.advance(6000);
  await flush();
  assert.equal(h.sources.length, 1);
  assert.equal(h.core.diagnostics().effects, 0);
});

test("mute cuts all voices and reactivation resumes desired music without replaying effects", async () => {
  const h = harness();
  await h.core.activate();
  await h.core.play("a");
  await h.core.emit("low");
  h.core.mute();
  assert.equal(h.core.diagnostics().enabled, false);
  assert.ok(h.sources.every((source) => source.stopped));
  assert.deepEqual(await h.core.emit("high"), [false, false]);
  await h.core.setAmbience("podium", { restore: true });
  await h.core.activate();
  assert.equal(h.core.diagnostics().active, "a");
  assert.equal(h.core.diagnostics().effects, 0);
  assert.equal(h.sources.length, 3);
  await h.core.dispose();
  assert.equal(h.context.state, "closed");
  assert.equal(await h.core.activate(), false);
});

test("cold restore from successive keep states is deterministic, repeatable and has no jingle", async () => {
  const h = harness();
  await h.core.setAmbience("podium", { restore: true });
  await h.core.activate();
  await h.core.setAmbience("result", { restore: true });
  assert.equal(h.core.diagnostics().active, "a");
  assert.equal(h.sources.length, 1);
  await h.core.setAmbience("quietKeep", { restore: true });
  h.advance(100);
  assert.equal(h.core.diagnostics().musicVoices, 0);
});

test("failed activation, download and decode remain explicit and do not throw into the game", async () => {
  for (const options of [{ failResume: true }, { failMedia: true }, { failDecode: true }]) {
    const h = harness(options);
    await h.core.play("a");
    await h.core.activate();
    assert.ok(h.reports.some((entry) => entry.status === "playback-failed"));
    assert.equal(h.sources.length, 0);
  }
  const h = harness();
  assert.equal(await h.core.play("unknown"), false);
  assert.match(h.reports[0].error, /Unknown/);
});

test("mute during pending effects and repeated async play cancels stale work", async () => {
  const h = harness();
  await h.core.activate();
  const one = h.core.play("a");
  const two = h.core.play("a");
  await Promise.all([one, two]);
  assert.equal(h.sources.length, 1);
  const effect = h.core.emit("low");
  h.core.mute();
  await h.core.activate();
  await effect;
  assert.equal(h.core.diagnostics().effects, 0);
});

test("wrong-answer configuration and race cancellation cover downloading and decoding", async () => {
  const config = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url), "utf8"));
  const rule = config.events["race.wrongAnswer"].effect;
  assert.deepEqual(config.assets[rule.asset], {
    path: "assets/audio/sfx/wrong-answer-beep.mp3", volume: 0.5, loop: false,
  });
  assert.equal(rule.cooldownMs, 350);
  assert.ok(rule.priority < config.events["race.victory"].effect.priority);
  for (const options of [{ pendingMedia: true }, { pendingDecode: true }]) {
    const h = harness({ config, ...options });
    await h.core.activate();
    const events = createAudioEventsAdapter(Promise.resolve(h.core));
    await flush();
    assert.equal(events.emit("race.wrongAnswer"), true);
    await flush();
    events.cancelRace();
    h.releaseMedia();
    h.releaseDecode();
    await flush();
    assert.equal(h.sources.length, 0);
    assert.equal(h.core.diagnostics().effects, 0);
    await h.core.dispose();
  }
});

test("failed replacement and invalid fade leave the existing music untouched", async () => {
  const h = harness({ failMedia: "b" });
  await h.core.activate();
  await h.core.play("a");
  assert.equal(await h.core.play("b"), false);
  assert.equal(h.core.diagnostics().active, "a");
  assert.equal(h.sources[0].stopped, undefined);
  assert.equal(await h.core.stop({ fadeMs: -1 }), false);
  assert.equal(await h.core.play("c", { fadeMs: NaN }), false);
  assert.equal(h.core.diagnostics().active, "a");
  assert.equal(h.core.diagnostics().desired, "b");
});

test("decoded PCM budget accepts the exact threshold and rejects further decoding without cutting music", async () => {
  const h = harness({ decodedLength: 16 * 1024 * 1024 });
  await h.core.activate();
  assert.equal(await h.core.play("a"), true);
  assert.equal(await h.core.play("b"), false);
  assert.equal(h.core.diagnostics().active, "a");
  assert.match(h.reports.at(-1).error, /memory limit/);
});

test("decoded PCM budget evicts only inactive buffers to make room for later ambience", async () => {
  const h = harness({ decodedLength: 8 * 1024 * 1024 });
  await h.core.activate();
  assert.equal(await h.core.play("a"), true);
  assert.equal(await h.core.play("b"), true);
  h.advance(101);
  assert.equal(await h.core.play("c"), true);
  assert.equal(h.core.diagnostics().active, "c");
  assert.equal(h.core.diagnostics().musicVoices, 2);
  h.advance(101);
  assert.equal(h.core.diagnostics().musicVoices, 1);
});

test("final completion and countdown select one continuous music track through PHOTO and TREE", async () => {
  const config = raw();
  config.events["final.completed"] = { music: { action: "play", asset: "c" } };
  config.ambiences.finalCountdown = { music: { action: "play", asset: "c" } };
  config.ambiences.finalPhoto = { music: { action: "keep" }, restore: "finalCountdown" };
  config.ambiences.finalTree = { music: { action: "keep" }, restore: "finalCountdown" };
  const h = harness({ config });
  await h.core.activate();
  await h.core.emit("final.completed");
  await h.core.setAmbience("finalCountdown");
  assert.equal(h.sources.length, 1, "same asset requests must not restart music");
  await h.core.setAmbience("finalPhoto");
  await h.core.setAmbience("finalTree");
  h.advance(6000);
  assert.equal(h.sources[0].stopped, undefined, "visual climax end must not stop the music");
  await h.core.dispose();
});

test("concurrent effects do not exceed the global voice limit", async () => {
  const h = harness();
  await h.core.activate();
  const results = await Promise.all(Array.from({ length: 20 }, () => h.core.emit("high")));
  assert.equal(results.filter((result) => result[1]).length, 1);
  assert.equal(h.core.diagnostics().effects, 1);
});

function loadAudioUi(h, { missing = false, delay = false } = {}) {
  const listeners = new Map();
  const pageListeners = new Map();
  const warnings = [];
  const button = {
    disabled: true, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener: (name, callback) => listeners.set(name, callback),
  };
  let resolve;
  let preloadCount = 0;
  const configPromise = delay ? new Promise((callback) => { resolve = callback; }) :
    missing ? Promise.reject(new Error("Audio manifest HTTP 404")) : Promise.resolve(h.config);
  const source = readFileSync(new URL("../../web/control-center/audio-ui.mjs", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace("export const audioReady", "const audioReady")
    .replace("import.meta.url", JSON.stringify(base));
  const ready = runInNewContext(`${source}\naudioReady;`, {
    URL, document: { getElementById: () => button },
    window: { addEventListener: (name, callback) => pageListeners.set(name, callback) },
    console: { warn: (...args) => warnings.push(args) },
    loadAudioConfig: () => configPromise,
    createAudioMedia: () => ({ async preload() { preloadCount += 1; } }),
    createAudioCore: () => h.core,
  });
  return { ready, button, warnings, click: () => listeners.get("click")(),
    hide: () => pageListeners.get("pagehide")(), resolve: () => resolve(h.config),
    preloadCount: () => preloadCount };
}

test("the single UI button activates, mutes and resumes music without replaying jingles", async () => {
  const h = harness();
  const ui = loadAudioUi(h);
  assert.equal(h.resumes(), 0);
  assert.equal(await ui.ready, h.core);
  assert.equal(ui.button.disabled, false);
  assert.equal(ui.preloadCount(), 1);
  await h.core.setAmbience("running");
  await ui.click();
  assert.equal(ui.button.attributes["aria-pressed"], "true");
  await h.core.emit("high");
  await ui.click();
  assert.equal(ui.button.attributes["aria-pressed"], "false");
  await ui.click();
  assert.equal(h.core.diagnostics().active, "a");
  assert.equal(h.core.diagnostics().effects, 0);
  ui.hide();
  await flush();
  assert.equal(h.context.state, "closed");
});

test("UI manifest failures are explicit and a closed page does not initialize late audio", async () => {
  const missing = loadAudioUi(harness(), { missing: true });
  assert.equal(await missing.ready, null);
  assert.equal(missing.button.disabled, true);
  assert.equal(missing.warnings.length, 1);
  assert.match(missing.button.title, /404/);
  const late = loadAudioUi(harness(), { delay: true });
  late.hide();
  late.resolve();
  assert.equal(await late.ready, null);
  assert.equal(late.preloadCount(), 0);
});

function cacheHarness() {
  const entries = new Map();
  const cache = {
    match: async (url) => entries.get(url)?.clone(),
    put: async (url, response) => { entries.set(url, response.clone()); },
    keys: async () => [...entries.keys()].map((url) => new Request(url)),
    delete: async (request) => entries.delete(request.url),
  };
  let requests = 0;
  const fetcher = async () => {
    requests += 1;
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } });
  };
  return { entries, caches: { open: async () => cache }, fetcher, requests: () => requests };
}

test("preload downloads once, distinguishes download from decode and uses versioned cache across reload", async () => {
  const h = cacheHarness();
  const config = validateAudioConfig(raw(), base);
  const options = { fetch: h.fetcher, caches: h.caches };
  const media = createAudioMedia(config, options);
  await Promise.all([media.get("a"), media.get("a")]);
  await media.preload();
  assert.equal(h.requests(), 4);
  assert.equal(media.diagnostics().a.status, "downloaded");
  media.decoded("a");
  assert.equal(media.diagnostics().a.status, "decoded");
  const reload = createAudioMedia(config, options);
  await reload.preload();
  assert.equal(h.requests(), 4);
  const replacement = createAudioMedia({ ...config, version: "test-2" }, options);
  await replacement.preload();
  assert.equal(h.requests(), 8);
  assert.equal(h.entries.size, 4);
  assert.ok([...h.entries.keys()].every((url) => url.endsWith("audioVersion=test-2")));
});

test("missing/corrupt MP3 is diagnosed; preload continues and failed assets can retry", async () => {
  const config = validateAudioConfig(raw(), base);
  const reports = [];
  let calls = 0;
  const media = createAudioMedia(config, {
    caches: undefined, report: (entry) => reports.push(entry),
    fetch: async (url) => {
      calls += 1;
      if (url.includes("/a.mp3")) return new Response("", { status: 404 });
      if (url.includes("/b.mp3")) return new Response("<html>", { headers: { "Content-Type": "text/html" } });
      return new Response(new Uint8Array([1]), { headers: { "Content-Type": "audio/mpeg" } });
    },
  });
  await media.preload();
  assert.equal(calls, 4);
  assert.equal(media.diagnostics().a.status, "failed");
  assert.equal(media.diagnostics().c.status, "downloaded");
  assert.equal(reports.length, 2);
  await assert.rejects(media.get("a"), /404/);
  assert.equal(calls, 5);
});

test("cache failure degrades to network with diagnostics, not fake readiness", async () => {
  const reports = [];
  const media = createAudioMedia(validateAudioConfig(raw(), base), {
    caches: { open: async () => { throw new Error("storage denied"); } },
    fetch: async () => new Response(new Uint8Array([1]), { headers: { "Content-Type": "audio/mpeg" } }),
    report: (entry) => reports.push(entry),
  });
  await media.get("a");
  assert.equal(reports[0].status, "cache-unavailable");
  assert.equal(media.diagnostics().a.status, "downloaded");
});

test("download rejects oversized streamed bytes and observes a bounded abort signal", async () => {
  let signal;
  const media = createAudioMedia(validateAudioConfig(raw(), base), {
    caches: undefined, report() {},
    fetch: async (_url, options) => {
      signal = options.signal;
      return new Response(new Uint8Array(20 * 1024 * 1024 + 1), { headers: { "Content-Type": "audio/mpeg" } });
    },
  });
  await assert.rejects(media.get("a"), /byte limit/);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(media.diagnostics().a.status, "failed");
});

test("hosting serves only local audio assets, preserves no-store and initializes without business hooks", () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const nginx = read("web/deploy/nginx.conf.template");
  assert.match(nginx, /location = \/control-center\/audio\.json/);
  assert.match(nginx, /location ~ \^\/control-center\/assets\/audio\//);
  assert.match(nginx, /Cache-Control "no-store" always/);
  assert.match(read("web/Dockerfile"), /COPY control-center\/assets\/audio\//);
  assert.match(read("web/Dockerfile"), /COPY control-center\/audio\.json/);
  assert.match(read("web/.dockerignore"), /!control-center\/audio\.json/);
  assert.match(read("web/.dockerignore"), /!control-center\/assets\/audio\/\*\*\/\*\.mp3/);
  assert.match(read("web/control-center/index.html"), /id="audio-toggle".*aria-pressed="false".*disabled/);
  assert.doesNotMatch(read("web/control-center/audio-ui.mjs"), /QuestApi|publicSnapshot|setAmbience\(|\.emit\(/);
});
