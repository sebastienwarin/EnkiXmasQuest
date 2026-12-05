import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ambienceForSnapshot, createAudioAmbienceAdapter } from "../../web/control-center/audio-ambience.mjs";
import raceFixtures, { raceNextFixture } from "../fixtures/control-center-race.cjs";
import finalFixtures from "../fixtures/control-center-final.cjs";
import { validateAudioConfig } from "../../web/control-center/audio-config.mjs";

const sessionId = "00000000-0000-4000-8000-000000000001";
const session = (phase, extra = {}) => ({ session_id: sessionId, phase, ...extra });
const wordSnapshot = (phase = "WORD", validated = false) => ({
  session: session(phase, { teams_revealed: true }),
  teams: [{ word_validated: validated }, { word_validated: validated }],
});
const production = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url), "utf8"));
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

function audioMock(rules = {}) {
  const calls = [];
  const startedAssets = [];
  let active;
  let starts = 0;
  const audio = {
    async setAmbience(id, options = {}) {
      calls.push([id, options]);
      let rule = rules[id]?.music ?? rules[id];
      if (options.restore && rule?.action === "keep") {
        const restoreId = rules[id]?.restore;
        rule = rules[restoreId]?.music ?? rules[restoreId];
      }
      if (rule?.action === "play" && active !== rule.asset) {
        active = rule.asset;
        starts += 1;
        startedAssets.push(rule.asset);
      } else if (rule?.action === "stop") active = null;
      return true;
    },
  };
  return { audio, calls, active: () => active, starts: () => starts, startedAssets };
}

test("maps accepted REST states to the stable logical ambience identifiers", () => {
  const sequence = (scene) => raceFixtures.raceSceneFixture(scene);
  const expected = [
    [{ session: null }, "quest.waiting"],
    [{ session: session("REGISTRATION") }, "quest.waiting"],
    [{ session: session("ASSIGNMENT") }, "quest.waiting"],
    [wordSnapshot("STARTED"), "word.playing"],
    [wordSnapshot("WORD"), "word.playing"],
    [wordSnapshot("WORD", true), "word.collective"],
    [{
      session: session("WORD", { teams_revealed: true }),
      teams: [
        { word_validated: true, state: "COMPLETED" },
        { word_validated: false, state: "WORD_NOT_COMPLETED" },
      ],
    }, "word.playing"],
    [sequence("unopened"), "race.preparing"],
    [sequence("waiting"), "race.preparing"],
    [sequence("preparing"), "race.preparing"],
    [sequence("ready"), "race.preparing"],
    [raceNextFixture(), "race.interlude"],
    [sequence("running"), "race.running"],
    [sequence("ten"), "race.standings"],
    [sequence("final"), "race.podium"],
  ];
  for (const [snapshot, ambience] of expected) {
    assert.equal(ambienceForSnapshot(snapshot), ambience);
  }
  assert.equal(ambienceForSnapshot(sequence("ten"), { raceScene: "C" }), "race.result");
  assert.equal(ambienceForSnapshot(sequence("ten"), { raceScene: "D" }), "race.standings");
  assert.equal(ambienceForSnapshot(sequence("ten"), { raceScene: "UNAVAILABLE" }), null);
  assert.equal(ambienceForSnapshot(sequence("cancel")), "race.result");
  assert.equal(ambienceForSnapshot(sequence("final"), { raceScene: "D" }), "race.podium");
  for (const stage of ["PODIUM", "REVEAL", "ORIENTATION", "COUNTDOWN", "PHOTO", "TREE"]) {
    assert.equal(ambienceForSnapshot(finalFixtures.finalFixture({ stage })), `final.${stage.toLowerCase()}`);
  }
  assert.equal(ambienceForSnapshot({ session: session("CELEBRATION") }), null);
  assert.equal(ambienceForSnapshot({ session: session("FINAL") }), null);
});

test("first snapshot restores directly and repeated refreshes do not reapply ambience", async () => {
  const mock = audioMock();
  const adapter = createAudioAmbienceAdapter(Promise.resolve(mock.audio));
  const snapshot = raceFixtures.raceSceneFixture("running");
  assert.equal(adapter.accept(snapshot), true);
  await flush();
  adapter.accept(snapshot);
  adapter.accept(raceFixtures.raceSceneFixture("running"));
  await flush();
  assert.deepEqual(mock.calls, [["race.running", { restore: true }]]);
});

test("chapter and race transitions apply only when the logical ambience changes", async () => {
  const mock = audioMock(production.ambiences);
  const adapter = createAudioAmbienceAdapter(mock.audio);
  adapter.accept(wordSnapshot("WORD"));
  await flush();
  adapter.accept(wordSnapshot("WORD", true));
  adapter.accept(raceFixtures.raceSceneFixture("preparing"));
  adapter.accept(raceFixtures.raceSceneFixture("running"));
  adapter.accept(raceFixtures.raceSceneFixture("ten"), { raceScene: "C" });
  adapter.accept(raceFixtures.raceSceneFixture("ten"), { raceScene: "D" });
  adapter.accept(raceNextFixture());
  const secondDuel = structuredClone(raceNextFixture());
  secondDuel.race.duel = { state: "RUNNING" };
  adapter.accept(secondDuel);
  adapter.accept(raceFixtures.raceSceneFixture("final"));
  await flush();
  assert.deepEqual(mock.calls.map(([id]) => id), [
    "word.playing", "word.collective", "race.preparing", "race.running", "race.result",
    "race.standings", "race.interlude", "race.running", "race.podium",
  ]);
  assert.deepEqual(mock.startedAssets, ["word", "collective", "raceOpening", "race", "raceWaiting", "race", "collective"]);
  assert.equal(mock.active(), "collective");
  assert.equal(mock.starts(), 7);
});

test("final stages, session changes, and SSE resynchronization are snapshot-driven", async () => {
  const mock = audioMock(production.ambiences);
  const adapter = createAudioAmbienceAdapter(mock.audio);
  const podium = finalFixtures.finalFixture({ stage: "PODIUM" });
  adapter.accept(podium);
  await flush();
  adapter.accept(finalFixtures.finalFixture({ stage: "REVEAL" }));
  adapter.accept(finalFixtures.finalFixture({ stage: "ORIENTATION" }));
  adapter.accept(finalFixtures.finalFixture({ stage: "COUNTDOWN" }));
  adapter.accept(finalFixtures.finalFixture({ stage: "PHOTO" }));
  adapter.accept(finalFixtures.finalFixture({ stage: "TREE" }));
  adapter.accept(finalFixtures.finalFixture({
    stage: "TREE", sessionId: "00000000-0000-4000-8000-000000000002",
  }));
  adapter.accept(finalFixtures.finalFixture({
    stage: "TREE", sessionId: "00000000-0000-4000-8000-000000000002",
  }));
  await flush();
  assert.deepEqual(mock.calls, [
    ["final.podium", { restore: true }],
    ["final.reveal", { restore: false }],
    ["final.orientation", { restore: false }],
    ["final.countdown", { restore: false }],
    ["final.photo", { restore: false }],
    ["final.tree", { restore: false }],
    ["final.tree", { restore: true }],
  ]);
  assert.deepEqual(mock.startedAssets, ["illumination", "climaxMusic"]);
  assert.equal(mock.active(), "climaxMusic");

  const reloaded = audioMock(production.ambiences);
  const reloadAdapter = createAudioAmbienceAdapter(reloaded.audio);
  reloadAdapter.accept(finalFixtures.finalFixture({ stage: "ORIENTATION" }));
  await flush();
  assert.deepEqual(reloaded.startedAssets, ["illumination"]);
});

test("reloading the championship podium restores collective music before FINAL takes over", async () => {
  const mock = audioMock(production.ambiences);
  const adapter = createAudioAmbienceAdapter(mock.audio);
  adapter.accept(raceFixtures.raceSceneFixture("final"));
  await flush();
  assert.equal(mock.active(), "collective");
  adapter.accept(raceFixtures.raceSceneFixture("final"));
  await flush();
  assert.deepEqual(mock.startedAssets, ["collective"]);
  adapter.accept(finalFixtures.finalFixture({ stage: "PODIUM" }));
  await flush();
  assert.deepEqual(mock.calls, [
    ["race.podium", { restore: true }],
    ["final.podium", { restore: false }],
  ]);
  assert.deepEqual(mock.startedAssets, ["collective", "illumination"]);
  assert.equal(mock.active(), "illumination");
});

test("unaccepted network data and unknown states do not select an ambience", async () => {
  const mock = audioMock();
  const adapter = createAudioAmbienceAdapter(mock.audio);
  const valid = wordSnapshot("WORD");
  adapter.accept(valid);
  await flush();
  assert.deepEqual(mock.calls, [["word.playing", { restore: true }]]);
  // A failed REST request does not call accept; the same session snapshot is a no-op on reconnect.
  assert.equal(ambienceForSnapshot({ session: session("FINAL") }), null);
  adapter.accept(valid);
  await flush();
  assert.equal(mock.calls.length, 1);
});

test("latest snapshot wins while audio initializes, and unavailable audio is harmless", async () => {
  let resolveAudio;
  const ready = new Promise((resolve) => { resolveAudio = resolve; });
  const mock = audioMock();
  const adapter = createAudioAmbienceAdapter(ready);
  adapter.accept(wordSnapshot("WORD"));
  adapter.accept(raceFixtures.raceSceneFixture("running"));
  resolveAudio(mock.audio);
  await flush();
  assert.deepEqual(mock.calls, [["race.running", { restore: true }]]);

  const unavailable = audioMock();
  const silentAdapter = createAudioAmbienceAdapter(Promise.resolve(null));
  silentAdapter.accept(wordSnapshot("WORD"));
  await flush();
  assert.deepEqual(unavailable.calls, []);
});

test("production manifest validates configured assets, events, and every logical state", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../web/control-center/audio.json", import.meta.url), "utf8"));
  const config = validateAudioConfig(manifest, "https://quest.invalid/control-center/audio.json");
  assert.equal(manifest.version, "christmas-2026-07");
  assert.equal(Object.keys(config.assets).length, 14);
  assert.deepEqual(config.events["race.wrongAnswer"].effect, {
    asset: "wrongAnswerFx", priority: 30, cooldownMs: 350,
  });
  assert.equal(config.assets.wrongAnswerFx.path, "assets/audio/sfx/wrong-answer-beep.mp3");
  assert.equal(config.assets.wrongAnswerFx.volume, 0.5);
  assert.equal(config.assets.wrongAnswerFx.loop, false);
  assert.ok(config.events["buddy.registered"]);
  assert.ok(config.events["final.completed"]);
  assert.equal(config.assets.collective.path, "assets/audio/2b-ivantraveso-competition-music.mp3");
  assert.equal(config.assets.raceOpening.path, "assets/audio/3a-grand_project-magic-christmas.mp3");
  assert.equal(config.assets.raceWaiting.path, "assets/audio/3b-race-waiting-hot_dope-christmas.mp3");
  assert.equal(config.assets.qrRevealFx.path, "assets/audio/sfx/qrcodefx-christmas-outro.mp3");
  assert.equal(config.assets.raceStartFx.path, "assets/audio/sfx/gamestart.mp3");
  assert.equal(config.assets.welcomeFx.volume, 0.28);
  assert.equal(config.assets.qrRevealFx.volume, 0.9);
  assert.equal(config.assets.magicFx.path, "assets/audio/sfx/sfx-magic.mp3");
  assert.equal(config.assets.magicFx.volume, 0.5);
  assert.equal(config.assets.magicFx.loop, false);
  assert.equal(config.ambiences["word.collective"].music.asset, "collective");
  assert.equal(config.ambiences["race.preparing"].music.asset, "raceOpening");
  assert.equal(config.ambiences["race.interlude"].music.asset, "raceWaiting");
  assert.equal(config.ambiences["race.podium"].music.asset, config.ambiences["word.collective"].music.asset);
  assert.equal(config.ambiences["race.podium"].music.action, "play");
  assert.equal(config.ambiences["race.podium"].music.fadeMs, 800);
  assert.equal(config.ambiences["final.podium"].music.asset, "illumination");
  assert.equal(config.ambiences["final.reveal"].music.action, "keep");
  assert.equal(config.ambiences["final.orientation"].music.action, "keep");
  assert.equal(config.events["word.teamsRevealed"].effect.asset, "qrRevealFx");
  assert.equal(config.events["race.started"], undefined);
  assert.deepEqual(config.events["final.progress"].effect, { asset: "magicFx", priority: 15, cooldownMs: 1200 });
  assert.equal(config.events["word.teamVictory"].effect.asset, "resultFx");
  assert.equal(config.events["word.collectiveVictory"].effect.asset, "resultFx");
  assert.equal(config.events["race.victory"].effect.asset, "resultFx");
  assert.equal(config.events["race.tie"], undefined);
  assert.equal(config.events["race.timeout"], undefined);
  for (const id of [
    "quest.waiting", "word.playing", "word.collective", "race.preparing", "race.interlude", "race.running",
    "race.result", "race.standings", "race.podium", "final.podium", "final.reveal", "final.orientation",
    "final.countdown", "final.photo", "final.tree",
  ]) assert.ok(config.ambiences[id], `missing ${id}`);
});
