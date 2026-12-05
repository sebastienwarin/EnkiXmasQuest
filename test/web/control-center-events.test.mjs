import { test } from "node:test";
import assert from "node:assert/strict";
import { createAudioEventsAdapter } from "../../web/control-center/audio-events.mjs";

const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

test("event adapter drops events before audio readiness and never replays them", async () => {
  let resolveAudio;
  const ready = new Promise((resolve) => { resolveAudio = resolve; });
  const calls = [];
  const adapter = createAudioEventsAdapter(ready);
  assert.equal(adapter.emit("quest.started"), false);
  resolveAudio({ emit: (id) => calls.push(id), cancelEvent() {} });
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(adapter.emit("word.teamVictory"), true);
  await flush();
  assert.deepEqual(calls, ["word.teamVictory"]);
});

test("missing rules, unavailable methods, cancellation, and engine failures stay isolated", async () => {
  const calls = [];
  const reports = [];
  const adapter = createAudioEventsAdapter(Promise.resolve({
    emit(id) { calls.push(["emit", id]); return false; },
    cancelEvent(id) { calls.push(["cancel", id]); },
  }), { report: (entry) => reports.push(entry) });
  await flush();
  adapter.emit("race.progress");
  adapter.emit("buddy.registered");
  adapter.cancel("race.started");
  adapter.cancelRace();
  assert.equal(adapter.emit("not-a-game-event"), false);
  assert.deepEqual(calls.slice(0, 4), [
    ["emit", "race.progress"], ["cancel", "buddy.registered"], ["emit", "buddy.registered"],
    ["cancel", "race.started"],
  ]);
  assert.deepEqual(calls.slice(4), [
    ["cancel", "race.started"], ["cancel", "race.progress"], ["cancel", "race.wrongAnswer"], ["cancel", "race.nearFinish"],
    ["cancel", "race.victory"], ["cancel", "race.timeout"], ["cancel", "race.tie"],
  ]);
  assert.deepEqual(reports, []);

  const failing = createAudioEventsAdapter(Promise.resolve({
    emit() { throw new Error("engine failed"); },
  }), { report: (entry) => reports.push(entry) });
  await flush();
  assert.equal(failing.emit("race.tie"), false);
  assert.equal(reports.at(-1).status, "event-failed");
});
