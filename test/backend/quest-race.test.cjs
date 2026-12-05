const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const race = require("../../backend/pocketbase/pb_hooks/quest_race_domain.js");
const quest = require("../../backend/pocketbase/pb_hooks/quest_domain.js");
const fixtures = fs.readFileSync(path.join(__dirname, "../fixtures/challenge-2-v2.jsonl"), "utf8")
  .trim().split(/\r?\n/).map(JSON.parse);
const shake = fixtures.find((f) => f.t === "SHAKE");
const envelope = { ...fixtures.find((f) => f.t === "RADIO_RX" && f.frame.t === "SHAKE"),
  v: 2, gb: "1111111111111111", r: 1, ms: 10000 };
function rng(seed) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
}
function duel() {
  return {
    id: shake.d, session_id: shake.s, state: "RUNNING", started_at: 100000,
    deadline_at: 190000, valid: false, result_revision: 0, last_gesture: {},
    participants: [1, 2, 3, 4].map((symbol) => ({
      hardware_id: symbol === 1 ? shake.h : `000000000000000${symbol}`,
      boot_id: shake.b, n: shake.n, team_id: symbol <= 2 ? "A" : "B",
      symbol, assignment_confirmed: true, acknowledged: true,
    })),
    lanes: ["A", "B"].map((team_id) => ({
      team_id, sequence: [1, 2, 1, 2, 1, 2, 1, 2, 1, 2],
      progress: 0, freeze_until_ms: 0, next_eligible_ms: 0,
    })),
  };
}
function event(state, symbol, ms, overrides = {}) {
  const p = state.participants.find((p) => p.symbol === symbol);
  return race.progress(state, { ...shake, h: p.hardware_id, ...overrides }, {
    ms, now: ms + 90000, lower: ms + 90000, upper: ms + 90000,
    clock_valid: true,
  });
}

test("3..10 teams have a stable balanced cycle with exactly two distinct opponents", () => {
  for (let count = 3; count <= 10; count++) {
    const ids = Array.from({ length: count }, (_, i) => `T${String(i).padStart(2, "0")}`);
    const calendar = race.schedule(ids);
    assert.deepEqual(calendar, race.schedule(ids.toReversed()));
    assert.equal(calendar.length, count);
    assert.equal(new Set(calendar.map((f) => [f.team_a, f.team_b].sort().join(":"))).size, count);
    for (const id of ids) {
      const played = calendar.filter((f) => f.team_a === id || f.team_b === id);
      assert.equal(played.length, 2);
      assert.equal(new Set(played.map((f) => f.team_a === id ? f.team_b : f.team_a)).size, 2);
    }
  }
  assert.throws(() => race.schedule(["A", "B"]), /INSUFFICIENT_TEAMS/);
});

test("real participant thresholds are 15..70, preserving frozen 4..7 rosters", () => {
  for (let count = 4; count <= 70; count++) {
    const plan = quest.makeAssignmentPlan(shake.s,
      Array.from({ length: count }, (_, i) => i.toString(16).padStart(16, "0")));
    assert.equal(plan.teams.length >= 3, count >= 15);
    for (const t of plan.teams) assert.ok(t.size >= 4 && t.size <= 7);
  }
  assert.equal(quest.assignmentAckAccepted({ rev: 1 }, {
    enrolled: true, retained: true, hasAssignment: true, phase: "SEQUENCE", assignmentRev: 1,
  }), true);
});

test("uniform rejection generation covers each real symbol and forbids identical neighbours", () => {
  for (let size = 4; size <= 7; size++) {
    const symbols = [7, 6, 5, 4, 3, 2, 1].slice(0, size);
    for (let seed = 1; seed <= 100; seed++) {
      const generated = race.sequence(symbols, rng(seed));
      assert.equal(generated.length, 10);
      assert.deepEqual([...new Set(generated)].sort(), symbols.toSorted());
      assert.ok(generated.every((s, i) => !i || s !== generated[i - 1]));
      assert.deepEqual(generated, race.sequence(symbols, rng(seed)));
    }
  }
  assert.throws(() => race.sequence([1, 2, 3, 4], () => 0), /SEQUENCE_GENERATION_EXHAUSTED/);
  assert.throws(() => race.sequence([1, 2, 3, 8], rng(1)), /INVALID_SYMBOLS/);
});

test("V2 shared SHAKE is exact, ordered envelope is distinct from V1 fixture", () => {
  assert.equal(race.validateShake(shake), shake);
  assert.equal(race.validateEnvelope(envelope), envelope);
  for (const bad of [{ ...shake, symbol: 1 }, { ...shake, q: 0 }, { ...shake, n: -1 }, { ...shake, v: 1 }]) {
    assert.throws(() => race.validateShake(bad), /INVALID_EVENT/);
  }
  assert.throws(() => race.validateEnvelope({ ...envelope, v: 1 }), /INVALID_EVENT/);
  assert.throws(() => race.validateEnvelope({ ...envelope, source: 123456789012 }), /INVALID_EVENT/);
  assert.throws(() => quest.validateFrame(shake), /INVALID_EVENT/);
});

test("private activation intentions preserve the shared RACE_SET fixture without reassignment", () => {
  const expected = fixtures.find((f) => f.t === "RACE_SET");
  assert.deepEqual(race.activationFrame({
    session_id: expected.s, id: expected.d, assignment_rev: expected.rev,
  }, { hardware_id: expected.to, command_id: expected.id, n: expected.n }, true), expected);
});

test("good shake is pure; neutral burst, debounce and exact inclusive boundaries", () => {
  const initial = duel(), frozen = structuredClone(initial);
  const first = event(initial, 1, 10000);
  assert.equal(first.disposition, "ADVANCED");
  assert.deepEqual(initial, frozen);
  assert.equal(first.duel.lanes[1].progress, 0);
  assert.equal(event(first.duel, 2, 10299).disposition, "TOO_EARLY");
  const second = event(first.duel, 2, 10300);
  assert.equal(second.disposition, "ADVANCED");
  assert.equal(event(second.duel, 1, 10449).disposition, "DEBOUNCED");
  assert.equal(event(second.duel, 1, 10600).disposition, "ADVANCED");
});

test("wrong gesture freezes only its own lane for exactly 1000ms without extension", () => {
  const wrong = event(duel(), 2, 10000);
  assert.equal(wrong.disposition, "WRONG_FROZEN");
  assert.equal(wrong.duel.lanes[0].freeze_until_ms, 11000);
  assert.equal(wrong.duel.lanes[1].freeze_until_ms, 0);
  const during = event(wrong.duel, 1, 10999);
  assert.equal(during.disposition, "FROZEN");
  assert.equal(during.duel, wrong.duel);
  assert.equal(event(during.duel, 1, 11000).disposition, "ADVANCED");
});

test("public wrong-answer marker is persistent, strictly increasing, and absent on legacy lanes", () => {
  const marker = (state, ms = 10000) => race.publicDuel(state, ms + 90000, ms).lanes[0].last_wrong_answer_ms;
  const initial = duel();
  assert.equal(marker(initial), null);
  const legacy = duel();
  delete legacy.lanes[0].freeze_until_ms;
  assert.equal(marker(legacy), null);
  const wrong = event(initial, 2, 10000);
  assert.equal(wrong.disposition, "WRONG_FROZEN");
  assert.equal(marker(wrong.duel), 10000);
  const frozen = event(wrong.duel, 1, 10999);
  assert.equal(frozen.disposition, "FROZEN");
  assert.equal(marker(frozen.duel), 10000);
  const expired = race.publicDuel(wrong.duel, 102000, 12000).lanes[0];
  assert.equal(expired.freeze_remaining_ms, 0);
  assert.equal(expired.last_wrong_answer_ms, 10000);
  const second = event(wrong.duel, 2, 11000);
  assert.equal(second.disposition, "WRONG_FROZEN");
  assert.equal(marker(second.duel), 11000);
  assert.ok(marker(second.duel) > marker(wrong.duel));
  const good = event(second.duel, 1, 12000);
  assert.equal(good.disposition, "ADVANCED");
  assert.equal(marker(good.duel), 11000);
  const rejected = event(initial, 2, 10000, { n: shake.n + 1 });
  assert.equal(rejected.disposition, "STALE_ACTIVATION");
  assert.equal(marker(rejected.duel), null);
});

test("full ten-validation runs for either side preserve independent errors and freezes", () => {
  for (const winner of ["A", "B"]) {
    let state = duel();
    const opponent = winner === "A" ? "B" : "A";
    state.lanes.find((lane) => lane.team_id === "B").sequence = [3, 4, 3, 4, 3, 4, 3, 4, 3, 4];
    const lane = (team) => state.lanes.find((candidate) => candidate.team_id === team);
    const wrongSymbol = winner === "A" ? 4 : 2;
    const wrong = event(state, wrongSymbol, 10000);
    assert.equal(wrong.disposition, "WRONG_FROZEN");
    state = wrong.duel;
    const frozenSymbol = lane(opponent).sequence[0];
    assert.equal(event(state, frozenSymbol, 10999).disposition, "FROZEN");

    for (let index = 0; index < 10; index++) {
      const ms = index === 0 ? 10000 : 11600 + (index - 1) * 600;
      const target = lane(winner).sequence[index];
      const targetResult = event(state, target, ms);
      assert.equal(targetResult.disposition, "ADVANCED");
      state = targetResult.duel;
      if (index < 9) {
        const nextOpponent = lane(opponent).sequence[index];
        const opponentResult = event(state, nextOpponent, index === 0 ? 11000 : ms);
        assert.equal(opponentResult.disposition, "ADVANCED");
        state = opponentResult.duel;
      }
    }

    assert.equal(state.state, "FINISHED");
    assert.equal(state.winner, winner);
    assert.deepEqual(state.lanes.map((candidate) => candidate.progress),
      winner === "A" ? [10, 9] : [9, 10]);
  }
});

test("300/450/1000 ms frontiers and two teams are independent without threshold changes", () => {
  const first = event(duel(), 1, 10000).duel;
  for (const [offset, expected] of [[299, "TOO_EARLY"], [300, "ADVANCED"], [301, "ADVANCED"]]) {
    assert.equal(event(first, 2, 10000 + offset).disposition, expected);
  }
  for (const [offset, expected] of [[449, "DEBOUNCED"], [450, "WRONG_FROZEN"], [451, "WRONG_FROZEN"]]) {
    assert.equal(event(first, 1, 10000 + offset).disposition, expected);
  }
  const frozen = event(duel(), 2, 10000).duel;
  for (const [offset, expected] of [[999, "FROZEN"], [1000, "ADVANCED"], [1001, "ADVANCED"]]) {
    assert.equal(event(frozen, 1, 10000 + offset).disposition, expected);
  }
  const two = duel();
  two.lanes[1].sequence = [3, 4, 3, 4, 3, 4, 3, 4, 3, 4];
  const a = event(two, 1, 10000).duel;
  const b = event(a, 3, 10000).duel;
  assert.deepEqual(b.lanes.map((l) => l.progress), [1, 1]);
});

test("old duels, spectators, stale activation, reboot and freshness cannot penalize opponents", () => {
  const state = duel();
  assert.equal(event(state, 1, 10000, { d: "ffffffffffffffff" }).disposition, "OUTSIDE_DUEL");
  assert.equal(event(state, 1, 10000, { h: "eeeeeeeeeeeeeeee" }).disposition, "SPECTATOR");
  assert.equal(event(state, 1, 10000, { n: 100 }).disposition, "STALE_ACTIVATION");
  assert.equal(event(state, 1, 10000, { b: "eeeeeeeeeeeeeeee" }).duel.valid, false);
  const context = { ms: 10000, now: 102000, lower: 100000, upper: 100001, clock_valid: true };
  assert.equal(race.progress(state, shake, context).disposition, "STALE");
  assert.equal(race.progress(state, shake, { ...context, now: 101500, lower: 99999 }).disposition, "AMBIGUOUS");
  assert.equal(race.progress(state, shake, { ...context, upper: 99999 }).disposition, "EARLY");
  assert.equal(race.progress(state, shake, { ...context, clock_valid: false }).duel.reason, "CLOCK_INVALID");
});

test("first ten wins once, no progression past ten, timeout is exactly 90 seconds and immutable", () => {
  let state = duel();
  for (let i = 0; i < 10; i++) state = event(state, i % 2 + 1, 10000 + i * 600).duel;
  assert.equal(state.state, "FINISHED");
  assert.equal(state.winner, "A");
  assert.equal(state.result_revision, 1);
  assert.equal(state.lanes[0].progress, 10);
  assert.equal(event(state, 1, 20000).duel, state);
  assert.equal(race.expire(state, 500000), state);
  const timed = duel();
  assert.equal(race.expire(timed, 189999), timed);
  const draw = race.expire(timed, 190000);
  assert.equal(draw.winner, null);
  assert.equal(draw.finished_at, 190000);
  timed.lanes[1].progress = 4;
  assert.equal(race.expire(timed, 190000).winner, "B");
  const late = race.progress(timed, shake, {
    ms: 100000, now: 190000, lower: 189999, upper: 189999, clock_valid: true,
  });
  assert.equal(late.disposition, "NOT_RUNNING");
  assert.equal(late.duel.lanes[0].progress, 0);
});

test("standings use 3/1/0, frozen word bonuses, progress then ASCII; invalid attempts excluded", () => {
  const a = duel(); a.lanes[0].progress = 10; a.lanes[1].progress = 5;
  const victory = race.finish(a, 100000, "TEN", true);
  const draw = race.finish(duel(), 190000, "TIMEOUT", true);
  const invalid = race.finish(a, 100000, "INCIDENT", false);
  const table = race.standings([{ team_id: "B", bonus: 1 }, { team_id: "A", bonus: 2 }],
    [victory, draw, invalid]);
  assert.deepEqual(table.map((r) => [r.team_id, r.played, r.total, r.duel_points, r.progress_sum]),
    [["A", 2, 6, 4, 10], ["B", 2, 2, 1, 5]]);
  assert.equal(race.standings([{ team_id: "B", bonus: 0 }, { team_id: "A", bonus: 0 }], [])[0].team_id, "A");
});

test("public projection reveals exact count only after start and never private future data", () => {
  const state = duel();
  for (let p = 0; p <= 10; p++) {
    state.lanes[0].progress = p;
    const view = race.publicDuel(state, 100000, 10000);
    const lane = view.lanes[0];
    assert.equal(lane.revealed.filter((s) => s !== null).length, Math.min(10, 4 + Math.max(0, p - 3)));
    assert.equal(lane.expected_index, p === 10 ? null : p + 1);
    assert.ok(!JSON.stringify(view).includes(shake.h));
    assert.ok(!JSON.stringify(view).includes("sequence"));
  }
  state.started_at = null; state.state = "READY"; state.lanes[0].progress = 0;
  assert.deepEqual(race.publicDuel(state, 100000, null).lanes[0].revealed, Array(10).fill(null));
});

test("epoch decision re-arms only the expired current epoch of the same owner, instance and boot, between duels", () => {
  const now = 1000000, gb = "1111111111111111", other = "2222222222222222";
  const mine = { owner: "u1", instance_id: "i1", last_r: 7, lease_until: now - 1 };
  const input = { owner: "u1", instance_id: "i1", gb, last_r: 7 };
  const decide = (patch = {}) => race.epochDecision({ existing: mine, current: mine, currentGb: gb,
    activeDuel: false, input, now, ...patch });
  const code = (fn) => { try { fn(); return "ok"; } catch (error) { return error.code; } };
  assert.equal(race.LEASE_TTL_MS, 30000);
  assert.equal(decide(), "rearm");
  assert.equal(decide({ existing: { ...mine, lease_until: now + 1 } }), "resume");
  // Never during PREPARING/READY/RUNNING (active_duel_id set) even for the same instance.
  assert.equal(code(() => decide({ activeDuel: true })), "BRIDGE_LEASE_CONFLICT");
  assert.equal(decide({ activeDuel: true, existing: { ...mine, lease_until: now + 1 } }), "resume");
  assert.equal(code(() => decide({ input: { ...input, last_r: 6 } })), "CURSOR_CONFLICT");
  assert.equal(code(() => decide({ otherLeaseValid: true })), "BRIDGE_LEASE_CONFLICT");
  assert.equal(code(() => decide({ otherLeaseValid: true, existing: { ...mine, lease_until: now + 1 } })),
    "BRIDGE_LEASE_CONFLICT");
  assert.equal(code(() => decide({ input: { ...input, instance_id: "i2" } })), "EPOCH_REUSE_FORBIDDEN");
  assert.equal(code(() => decide({ input: { ...input, owner: "u2" } })), "EPOCH_REUSE_FORBIDDEN");
  // An older boot is retired even with the same instance; a valid current lease always wins.
  assert.equal(code(() => decide({ currentGb: other, current: { ...mine, lease_until: now - 1 } })), "EPOCH_REUSE_FORBIDDEN");
  assert.equal(code(() => decide({ currentGb: other, current: { ...mine, lease_until: now + 1 } })), "BRIDGE_LEASE_CONFLICT");
  assert.equal(decide({ existing: null, currentGb: other, current: { ...mine, lease_until: now - 1 } }), "create");
});

test("concurrent re-arms are serialized: one winner, same instance resumes, any other instance is refused", () => {
  const now = 1000000, gb = "1111111111111111";
  let row = { owner: "u1", instance_id: "i1", last_r: 3, lease_until: now - 5 };
  const attempt = (input) => {
    const decision = race.epochDecision({ existing: row, current: row, currentGb: gb, activeDuel: false,
      input: { gb, last_r: 3, ...input }, now });
    if (decision === "rearm") row = { ...row, lease_until: now + race.LEASE_TTL_MS };
    return decision;
  };
  const outcome = (input) => { try { return attempt(input); } catch (error) { return error.code; } };
  assert.deepEqual([outcome({ owner: "u1", instance_id: "i2" }), outcome({ owner: "u1", instance_id: "i1" }),
    outcome({ owner: "u1", instance_id: "i1" }), outcome({ owner: "u2", instance_id: "i1" })],
  ["EPOCH_REUSE_FORBIDDEN", "rearm", "resume", "BRIDGE_LEASE_CONFLICT"]);
});
