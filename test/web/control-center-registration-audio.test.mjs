import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAudioEventsAdapter, createBuddyRegistrationAudioAdapter,
} from "../../web/control-center/audio-events.mjs";

const sessionId = "00000000-0000-4000-8000-000000000001";
const snapshot = (count, options = {}) => ({
  session: {
    session_id: sessionId,
    phase: "REGISTRATION",
    registration_open: true,
    ...options.session,
  },
  counts: { registered: count },
});
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

function harness({ enabled = true } = {}) {
  const calls = [];
  const played = [];
  let audioEnabled = enabled;
  const events = createAudioEventsAdapter(Promise.resolve({
    emit(id) {
      calls.push(["emit", id]);
      if (audioEnabled) played.push(id);
      return Promise.resolve(audioEnabled);
    },
    cancelEvent(id) { calls.push(["cancel", id]); return true; },
  }));
  const adapter = createBuddyRegistrationAudioAdapter(events);
  return {
    adapter,
    calls,
    played,
    enable() { audioEnabled = true; },
  };
}

test("registration baseline is silent; each new count snapshot is one replaceable signal", async () => {
  const h = harness();
  await flush();
  assert.equal(h.adapter.accept(snapshot(4)), false);
  assert.equal(h.adapter.accept(snapshot(5)), true);
  assert.equal(h.adapter.accept(snapshot(6)), true);
  assert.deepEqual(h.calls, [
    ["cancel", "buddy.registered"], ["emit", "buddy.registered"],
    ["cancel", "buddy.registered"], ["emit", "buddy.registered"],
  ]);
});

test("multiple registrations in one snapshot aggregate to one signal; reconnect is a baseline", async () => {
  const h = harness();
  await flush();
  h.adapter.accept(snapshot(2));
  assert.equal(h.adapter.accept(snapshot(5)), true);
  h.adapter.breakContinuity();
  assert.equal(h.adapter.accept(snapshot(6)), false);
  assert.equal(h.adapter.accept(snapshot(7)), true);
  assert.equal(h.calls.filter(([kind]) => kind === "emit").length, 2);
});

test("reconnections, closed registration, corrections and session changes do not replay", async () => {
  const h = harness();
  await flush();
  h.adapter.accept(snapshot(3));
  assert.equal(h.adapter.accept(snapshot(2)), false);
  assert.equal(h.adapter.accept(snapshot(4)), false);
  h.adapter.accept(snapshot(4, { session: { registration_open: false } }));
  h.adapter.accept(snapshot(5));
  assert.equal(h.adapter.accept(snapshot(6)), true);
  h.adapter.accept(snapshot(9, {
    session: { session_id: "another-session" },
  }));
  assert.equal(h.adapter.accept(snapshot(10, {
    session: { session_id: "another-session" },
  })), true);
  assert.equal(h.calls.filter(([kind]) => kind === "emit").length, 2);
});

test("hidden tabs and mute never queue registration sounds", async () => {
  const hidden = harness();
  await flush();
  hidden.adapter.accept(snapshot(1));
  assert.equal(hidden.adapter.accept(snapshot(2), { visible: false }), false);
  assert.equal(hidden.adapter.accept(snapshot(2)), false);
  assert.deepEqual(hidden.played, []);

  const muted = harness({ enabled: false });
  await flush();
  muted.adapter.accept(snapshot(1));
  assert.equal(muted.adapter.accept(snapshot(2)), true);
  muted.enable();
  assert.equal(muted.adapter.accept(snapshot(2)), false);
  assert.deepEqual(muted.played, []);
  assert.equal(muted.adapter.accept(snapshot(3)), true);
  assert.deepEqual(muted.played, ["buddy.registered"]);
});
