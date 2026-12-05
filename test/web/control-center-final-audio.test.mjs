import { test } from "node:test";
import assert from "node:assert/strict";
import fixtures from "../fixtures/control-center-final.cjs";
import { createFinalPresentation } from "../../web/control-center/final-state.mjs";
import { createAudioFinalEventsAdapter } from "../../web/control-center/audio-events.mjs";

const start = Date.UTC(2026, 10, 5, 12);
const scene = (options = {}) => fixtures.finalFixture({ serverNow: start, startedAt: start, ...options });
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

function fakeClock() {
  let time = 0;
  let id = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(callback, delay) {
      const key = ++id;
      timers.set(key, { callback, due: time + delay });
      return key;
    },
    clearTimeout(key) { timers.delete(key); },
    advance(milliseconds) {
      const target = time + milliseconds;
      while (true) {
        const next = [...timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
        if (!next || next[1].due > target) break;
        time = next[1].due;
        timers.delete(next[0]);
        next[1].callback();
      }
      time = target;
    },
    get size() { return timers.size; },
  };
}

function harness() {
  const clock = fakeClock();
  const calls = [];
  let monotoneNow = 0;
  const audio = {
    emit: (id, options) => { calls.push(["emit", id, options]); return Promise.resolve(true); },
    cancelEvent: (id) => { calls.push(["cancel", id]); return true; },
  };
  const adapter = createAudioFinalEventsAdapter(Promise.resolve(audio), {
    now: () => monotoneNow,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  const presentation = createFinalPresentation();
  return {
    adapter, presentation, calls, clock,
    accept(value, at = 100, options, receiptDelay = 0) {
      const change = presentation.accept(value, at, options);
      monotoneNow = at + receiptDelay;
      adapter.accept(change);
      return change;
    },
  };
}

test("progress uses accepted validated increases only, with one event per aggregate snapshot", async () => {
  const h = harness();
  await flush();
  h.accept(scene({ stage: "ORIENTATION", validated: 4 }));
  assert.deepEqual(h.calls.filter(([kind]) => kind === "emit"), []);

  h.accept(scene({ stage: "ORIENTATION", validated: 5, serverNow: start + 100 }), 200);
  h.accept(scene({ stage: "ORIENTATION", validated: 9, serverNow: start + 200 }), 300);
  assert.deepEqual(h.calls.filter(([kind]) => kind === "emit").map(([, id]) => id), [
    "final.progress", "final.progress",
  ]);
  assert.throws(() => h.accept(scene({
    stage: "ORIENTATION", validated: 8, serverNow: start + 300,
  }), 400), { name: "FinalSnapshotStale" });
  assert.equal(h.calls.filter(([kind, id]) => kind === "emit" && id === "final.progress").length, 2);
});

test("reload, reconnect, resolved_count-only updates and session changes do not replay progress", async () => {
  const h = harness();
  await flush();
  h.accept(scene({ stage: "ORIENTATION", validated: 5 }));
  h.accept(scene({
    stage: "ORIENTATION", validated: 5, resolved: 1, expected: 70, serverNow: start + 100,
  }), 200);
  h.presentation.breakContinuity();
  h.adapter.breakContinuity();
  h.accept(scene({ stage: "ORIENTATION", validated: 7, resolved: 1, serverNow: start + 200 }), 300);
  h.accept(scene({
    stage: "ORIENTATION", validated: 8, sessionId: "another-session", serverNow: start + 300,
  }), 400);
  assert.equal(h.calls.filter(([kind, id]) => kind === "emit" && id === "final.progress").length, 0);
});

test("countdown sound is only an accepted ORIENTATION entry and never a client count-in", async () => {
  const h = harness();
  await flush();
  h.accept(scene({ stage: "ORIENTATION", validated: 70 }));
  const countdown = scene({
    stage: "COUNTDOWN", duration: 2300, startedAt: start + 1000, serverNow: start + 1100,
  });
  h.accept(countdown, 200);
  h.accept(scene({
    stage: "COUNTDOWN", duration: 2300, startedAt: start + 1000, serverNow: start + 1200,
  }), 300);
  assert.deepEqual(h.calls.filter(([kind]) => kind === "emit").map(([, id]) => id), [
    "final.completed", "final.countdown",
  ]);
  assert.equal(h.clock.size, 0);

  const reloaded = harness();
  await flush();
  reloaded.accept(countdown);
  assert.deepEqual(reloaded.calls.filter(([kind]) => kind === "emit"), []);
});

test("final.completed requires a newly accepted completion transition", async () => {
  const h = harness();
  await flush();
  h.accept(scene({ stage: "ORIENTATION", validated: 69 }));
  h.accept(scene({
    stage: "ORIENTATION", validated: 69, resolved: 1, serverNow: start + 100,
  }), 200);
  assert.equal(h.calls.some(([kind, id]) => kind === "emit" && id === "final.completed"), false);

  const completed = harness();
  await flush();
  completed.accept(scene({ stage: "ORIENTATION", validated: 70 }));
  completed.accept(scene({
    stage: "COUNTDOWN", validated: 70, serverNow: start + 100,
  }), 200);
  assert.deepEqual(completed.calls.filter(([kind]) => kind === "emit").map(([, id]) => id), [
    "final.completed", "final.countdown",
  ]);

  const baseline = harness();
  await flush();
  baseline.accept(scene({ stage: "COUNTDOWN", validated: 70 }));
  baseline.accept(scene({
    stage: "COUNTDOWN", validated: 70, serverNow: start + 100,
  }), 200);
  assert.equal(baseline.calls.some(([kind, id]) => kind === "emit" && id === "final.completed"), false);
});

test("climax transition uses server climax age, drops late arrivals, and replay restarts at zero", async () => {
  const h = harness();
  await flush();
  h.accept(scene({ stage: "COUNTDOWN", validated: 70 }));
  const photo = scene({
    stage: "PHOTO", startedAt: start + 1000, climaxStartedAt: start + 1000,
    serverNow: start + 2400,
  });
  assert.equal(h.accept(photo, 200, undefined, 40).climax, true);
  assert.deepEqual(h.calls.filter(([kind]) => kind === "emit").at(-1), [
    "emit", "final.climax", { elapsedMs: 1440 },
  ]);
  assert.equal(h.clock.size, 1);

  const replay = structuredClone(photo);
  replay.final.cc_replay_rev = 1;
  replay.final.server_now = new Date(start + 2500).toISOString();
  assert.equal(h.accept(replay, 300).replay, true);
  assert.equal(h.calls.some(([kind, id]) => kind === "emit" && id === "final.completed"), false);
  assert.deepEqual(h.calls.filter(([kind]) => kind === "emit").at(-1), [
    "emit", "final.climax", { elapsedMs: 0 },
  ]);
  assert.ok(h.calls.filter(([kind, id]) => kind === "cancel" && id === "final.climax").length >= 4);

  const repeatedReplay = structuredClone(replay);
  repeatedReplay.final.cc_replay_rev = 2;
  repeatedReplay.final.server_now = new Date(start + 2600).toISOString();
  assert.equal(h.accept(repeatedReplay, 400).replay, true);
  assert.deepEqual(h.calls.filter(([kind]) => kind === "emit").at(-1), [
    "emit", "final.climax", { elapsedMs: 0 },
  ]);

  const late = harness();
  await flush();
  late.accept(scene({ stage: "COUNTDOWN", validated: 70 }));
  const historical = scene({
    stage: "PHOTO", startedAt: start + 10000, climaxStartedAt: start + 10000,
    serverNow: start + 14000,
  });
  assert.equal(late.accept(historical, 200).climax, false);
  assert.equal(late.calls.some(([kind, id]) => kind === "emit" && id === "final.climax"), false);
});

test("baseline PHOTO/TREE, invalidation, hidden tabs, continuity loss and destruction cancel without replay", async () => {
  const baseline = harness();
  await flush();
  baseline.accept(scene({ stage: "PHOTO", validated: 70 }));
  baseline.accept(scene({
    stage: "TREE", validated: 70, startedAt: start + 1000, serverNow: start + 1100,
    climaxStartedAt: start,
  }), 200);
  assert.equal(baseline.calls.some(([kind, id]) => kind === "emit" && id === "final.climax"), false);

  const h = harness();
  await flush();
  h.accept(scene({ stage: "COUNTDOWN", validated: 70 }));
  h.accept(scene({
    stage: "PHOTO", startedAt: start + 1000, climaxStartedAt: start + 1000,
    serverNow: start + 1100,
  }), 200);
  h.adapter.breakContinuity();
  assert.equal(h.clock.size, 0);
  assert.ok(h.calls.some(([kind, id]) => kind === "cancel" && id === "final.climax"));

  h.accept(scene({
    stage: "PHOTO", startedAt: start + 1000, climaxStartedAt: start + 1000,
    serverNow: start + 1200,
  }), 300, { visible: false });
  assert.equal(h.calls.filter(([kind]) => kind === "emit").length, 1);
  h.adapter.dispose();
  h.adapter.accept({ final: scene({ stage: "PHOTO" }).final, sessionId: "x", healthy: true });
  assert.equal(h.clock.size, 0);

  const changedSession = harness();
  await flush();
  changedSession.accept(scene({ stage: "COUNTDOWN", validated: 70 }));
  changedSession.accept(scene({
    stage: "PHOTO", startedAt: start + 1000, climaxStartedAt: start + 1000,
    serverNow: start + 1100,
  }), 200);
  const otherSession = scene({ stage: "ORIENTATION", validated: 3, sessionId: "another-session" });
  assert.equal(changedSession.accept(otherSession, 300).sessionChanged, true);
  assert.equal(changedSession.clock.size, 0);
  assert.ok(changedSession.calls.some(([kind, id]) => kind === "cancel" && id === "final.climax"));

  changedSession.adapter.accept({ final: null, sessionId: "another-session", healthy: true });
  assert.equal(changedSession.clock.size, 0);
});

test("TREE continues a marked climax until its six-second visual window ends", async () => {
  const h = harness();
  await flush();
  h.accept(scene({ stage: "COUNTDOWN", validated: 70 }));
  h.accept(scene({
    stage: "PHOTO", startedAt: start + 1000, climaxStartedAt: start + 1000,
    serverNow: start + 1200,
  }), 200);
  h.accept(scene({
    stage: "TREE", startedAt: start + 2000, climaxStartedAt: start + 1000,
    serverNow: start + 2500,
  }), 300);
  assert.equal(h.clock.size, 1);
  h.clock.advance(5800);
  assert.equal(h.clock.size, 0);
  assert.ok(h.calls.some(([kind, id]) => kind === "cancel" && id === "final.climax"));
});
