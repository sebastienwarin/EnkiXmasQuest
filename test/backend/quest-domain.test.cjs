const { test } = require("node:test");
const assert = require("node:assert/strict");
const quest = require("../../backend/pocketbase/pb_hooks/quest_domain.js");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const session = "00000000-0000-4000-8000-000000000001";
const deviceIds = (count) => Array.from({ length: count }, (_, index) =>
  index.toString(16).padStart(16, "0"));

test("the ten backend colors have one French display name each", () => {
  const names = ["Rouge", "Orange", "Jaune", "Verte", "Turquoise",
    "Bleue", "Violette", "Rose", "Émeraude", "Grise"];
  assert.deepEqual(quest.COLORS.map((color) => quest.colorName(color)), names);
  assert.equal(new Set(quest.COLORS.map((color) => quest.colorName(color))).size, 10);
});

test("team identities preserve the LED palette and repeat only three secondary shapes", () => {
  const shared = readFileSync(join(__dirname, "../fixtures/team-identities-v1.jsonl"), "utf8")
    .trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(quest.TEAM_IDENTITIES, shared.map(({ rows, ...identity }) => identity));
  assert.deepEqual(quest.COLORS, ["FF0000", "FF3200", "FF9600", "00FF00", "00FFFF",
    "0000FF", "C000FF", "FF006F", "00B060", "8E8E93"]);
  assert.deepEqual(quest.TEAM_IDENTITIES.map((team) => team.team_id),
    Array.from({ length: 10 }, (_, index) => `T${String(index + 1).padStart(2, "0")}`));
  quest.TEAM_IDENTITIES.forEach((team, index) => {
    assert.equal(quest.teamShape(team.team_id), ["circle", "square", "diamond"][index % 3]);
    assert.equal(quest.colorName(team.color), team.name);
  });
  assert.notEqual(quest.teamShape("T05"), quest.teamShape("T09"));
  assert.equal(quest.teamShape("T11"), null);
  assert.equal(quest.colorName("FFFFFF"), null);
});

test("completion ranking is server-timestamp ordered and deterministic on ties", () => {
  const completed = [
    { team_id: "T05", word_validated: true, word_completed_at: "2026-10-23T10:00:00.000Z" },
    { team_id: "T02", word_validated: true, word_completed_at: "2026-10-23T10:00:00.000Z" },
    { team_id: "T03", word_validated: true, word_completed_at: "2026-10-23T10:01:00.000Z" },
    { team_id: "T04", word_validated: true, word_completed_at: "2026-10-23T10:02:00.000Z" },
    { team_id: "T01", word_validated: false, word_completed_at: "" },
  ];
  const ranks = quest.rankTeams(completed);
  assert.deepEqual([...ranks.entries()], [["T02", 1], ["T05", 2], ["T03", 3], ["T04", 4]]);
  assert.equal(ranks.has("T01"), false);
});

test("Challenge 1 closure snapshots preserve real ranks and assign zero to unfinished teams", () => {
  for (const count of [3, 7, 10]) {
    const teams = Array.from({ length: count }, (_, index) => ({
      team_id: `T${String(index + 1).padStart(2, "0")}`,
      word_validated: false,
      word_completed_at: "",
    }));
    for (const validCount of [0, 1, Math.min(3, count), count]) {
      const completed = teams.map((team, index) => ({
        ...team,
        word_validated: index < validCount,
        word_completed_at: index < validCount ? new Date(1000 + index * 1000).toISOString() : "",
      }));
      const before = structuredClone(completed);
      const result = quest.challengeOneResults(completed);
      assert.deepEqual(completed, before);
      assert.equal(result.filter((team) => team.word_validated).length, validCount);
      assert.equal(result.filter((team) => !team.word_validated && team.bonus !== 0).length, 0);
      assert.deepEqual(result.slice(0, validCount).map(({ rank, bonus }) => [rank, bonus]),
        Array.from({ length: validCount }, (_, index) => [
          index + 1, index === 0 ? 2 : index < 3 ? 1 : 0,
        ]));
      assert.ok(result.slice(validCount).every((team) => team.rank === null && team.bonus === 0));
    }
  }
});

test("CELEBRATE is a targeted Quest frame; CELEBRATE_ACK uses the existing event tuple", () => {
  const frame = quest.makeCelebrateFrame(session, 1, "0000000000000001", "FF3B30",
    "00000000-0000-4000-8000-000000000099");
  assert.deepEqual(frame, {
    v: 1, t: "CELEBRATE", id: "00000000-0000-4000-8000-000000000099",
    s: session, to: "0000000000000001", rev: 1, color: "FF3B30", duration_ms: 5000,
  });
  const ack = { v: 1, t: "CELEBRATE_ACK", s: session, h: "0000000000000001",
    b: "8899aabbccddeeff", q: 6, rev: 1, id: frame.id };
  assert.deepEqual(quest.validateFrame(ack), ack);
  assert.throws(() => quest.validateFrame({ ...ack, extra: true }), /INVALID_EVENT/);
});

test("four-member ASSIGN shares exact radio bytes with firmware tests", () => {
  const fixture = JSON.parse(readFileSync(join(__dirname, "../fixtures/assignment-four-v1.jsonl"), "utf8"));
  assert.deepEqual(quest.makeAssignmentFrame(session, 1, {
    hardware_id: fixture.to, team_id: "T01", position: 1, size: 4, color: "FF3B30",
    letter: "N", symbol: 1, direction: "UP",
  }, fixture.id), fixture);
});
test("assignment plan covers 65 participants with balanced teams and unique words", () => {
  const plan = quest.makeAssignmentPlan(session, deviceIds(65));
  assert.equal(plan.teams.length, 10);
  assert.deepEqual(plan.teams.map((team) => team.size), [
    7, 7, 7, 7, 7, 6, 6, 6, 6, 6,
  ]);
  assert.equal(plan.assignments.length, 65);
  assert.equal(new Set(plan.teams.map((team) => team.color)).size, 10);

  for (const size of [6, 7]) {
    const teams = plan.teams.filter((team) => team.size === size);
    assert.equal(new Set(teams.map((team) => team.word)).size, teams.length);
    for (const team of teams) {
      const assignments = plan.assignments.filter((item) => item.team_id === team.team_id);
      assert.equal(assignments.length, size);
      assert.deepEqual(assignments.map((item) => item.position), Array.from({ length: size }, (_, i) => i + 1));
      assert.deepEqual(assignments.map((item) => item.letter).join(""), team.word);
      assert.equal(new Set(assignments.map((item) => item.symbol)).size, size);
    }
  }
});

test("assignment plan is deterministic and does not depend on registration order", () => {
  const ids = deviceIds(65);
  const first = quest.makeAssignmentPlan(session, ids);
  const second = quest.makeAssignmentPlan(session, ids.slice().reverse());
  assert.deepEqual(second, first);
});

test("assignment plan supports only the specified participant counts", () => {
  for (const count of [4, 5, 6, 7, 8, 9, 10, 11, 65, 70]) {
    assert.doesNotThrow(() => quest.makeAssignmentPlan(session, deviceIds(count)), `${count}`);
  }
  for (const count of [0, 1, 2, 3, 71]) {
    assert.throws(
      () => quest.makeAssignmentPlan(session, deviceIds(count)),
      (error) => error instanceof quest.QuestError &&
        error.code === "UNSUPPORTED_PARTICIPANT_COUNT",
      `${count}`,
    );
  }
});

test("every supported count has coherent words, unique symbols and balanced sizes", () => {
  for (let count = 4; count <= 70; count++) {
    const plan = quest.makeAssignmentPlan(session, deviceIds(count));
    const sizes = plan.teams.map((team) => team.size);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
    assert.equal(plan.assignments.length, count);
    assert.equal(plan.teams.length, Math.ceil(count / 7));
    for (const team of plan.teams) {
      assert.match(team.word, /^[A-Z]{4,7}$/);
      assert.equal(team.word.length, team.size);
      assert.equal(plan.assignments.filter((a) => a.team_id === team.team_id)
        .map((a) => a.letter).join(""), team.word);
    }
  }
  assert.deepEqual(quest.makeAssignmentPlan(session, deviceIds(4)).teams.map((t) => t.size), [4]);
  assert.deepEqual(quest.makeAssignmentPlan(session, deviceIds(5)).teams.map((t) => t.size), [5]);
  assert.deepEqual(quest.makeAssignmentPlan(session, deviceIds(70)).teams.map((t) => t.size), Array(10).fill(7));
});

test("radio event schemas reject unknown, extra, and out-of-range fields", () => {
  const presence = readFileSync(join(__dirname, "../fixtures/contract-v1.jsonl"), "utf8")
    .trim().split(/\r?\n/).map(JSON.parse).find((frame) => frame.t === "PRESENCE");
  assert.deepEqual(quest.validateFrame(presence), presence);
  assert.throws(() => quest.validateFrame({ ...presence, rev: 1 }), /INVALID_EVENT/);
  for (const q of [0, -1, 1.5, 0x100000000, "5"]) {
    assert.throws(() => quest.validateFrame({ ...presence, q }), /INVALID_EVENT/);
  }
  const hello = {
    v: 1, t: "HELLO", s: session, h: "0011223344556677",
    b: "8899aabbccddeeff", q: 1, fw: "1.0.0",
  };
  assert.deepEqual(quest.validateFrame(hello), hello);
  assert.throws(() => quest.validateFrame({ ...hello, debug: true }), /INVALID_EVENT/);
  assert.throws(() => quest.validateFrame({ ...hello, q: 0 }), /INVALID_EVENT/);
  assert.throws(() => quest.validateFrame({ ...hello, t: "ORIENTATION_LOCKED" }), /INVALID_EVENT/);
});

test("FINAL V1 orientation schema matches the shared fixture and rejects malformed revisions", () => {
  const frames = readFileSync(join(__dirname, "../fixtures/final-v1.jsonl"), "utf8")
    .trim().split(/\r?\n/).map(JSON.parse);
  const orientation = frames.find((frame) => frame.t === "ORIENTATION_LOCKED");
  assert.deepEqual(quest.validateFrame(orientation), orientation);
  assert.throws(() => quest.validateFrame({ ...orientation, extra: true }), /INVALID_EVENT/);
  assert.throws(() => quest.validateFrame({ ...orientation, final_rev: 0 }), /INVALID_EVENT/);
  assert.throws(() => quest.validateFrame({ ...orientation, rev: 0x80000000 }), /INVALID_EVENT/);
});

test("FINAL illumination count uses floor(70*V/N) and handles an empty roster", () => {
  for (const [expected, validated, bulbs] of [
    [4, 1, 17], [5, 1, 14], [35, 18, 36], [50, 49, 68], [70, 70, 70], [0, 0, 0],
  ]) assert.equal(quest.finalBulbs(validated, expected), bulbs);
  assert.throws(() => quest.finalBulbs(-1, 4), /INVALID_FINAL_PROGRESS/);
});

test("HELLO, assignment, start and business ACK frames retain V1 bodies", () => {
  const hello = {
    v: 1, t: "HELLO", s: session, h: "0011223344556677",
    b: "8899aabbccddeeff", q: 1, fw: "1.0.0",
  };
  assert.deepEqual(Object.keys(quest.makeHelloAck(hello, true, session)).sort(),
    ["v", "t", "id", "s", "to", "b", "q", "accepted"].sort());
  assert.deepEqual(quest.makeAssignmentFrame(session, 1, {
    hardware_id: hello.h, team_id: "T01", position: 1, size: 5, color: "22CC66",
    letter: "S", symbol: 1, direction: "UP",
  }, session), {
    v: 1, t: "ASSIGN", id: session, s: session, to: hello.h, rev: 1,
    team: "T01", pos: 1, size: 5, color: "22CC66", letter: "S", symbol: 1, dir: "UP",
  });
  assert.deepEqual(quest.makeGameStartFrame(session, 1, session),
    { v: 1, t: "GAME_START", id: session, s: session, to: "*", rev: 1 });
  assert.deepEqual(quest.makeEventAck(hello, true), {
    v: 1, t: "EVENT_ACK", s: session, h: hello.h, b: hello.b, q: 1, accepted: true,
  });
});

test("event identity and canonical payload support durable replay detection", () => {
  const first = {
    v: 1, t: "ASSIGN_ACK", s: session, h: "0011223344556677",
    b: "8899aabbccddeeff", q: 2, rev: 1,
  };
  const reordered = {
    rev: 1, q: 2, b: "8899aabbccddeeff", h: "0011223344556677",
    s: session, t: "ASSIGN_ACK", v: 1,
  };
  assert.equal(quest.eventKey(first), quest.eventKey(reordered));
  assert.equal(quest.stableStringify(first), quest.stableStringify(reordered));
  assert.notEqual(quest.stableStringify(first), quest.stableStringify({ ...first, rev: 2 }));
});

test("simulated HELLO, ASSIGN_ACK and GAME_START_ACK enforce phase and revision", () => {
  const hello = quest.validateFrame({
    v: 1, t: "HELLO", s: session, h: "0011223344556677",
    b: "8899aabbccddeeff", q: 1, fw: "1.0.0",
  });
  assert.equal(quest.helloAccepted("REGISTRATION", true, false), true);
  assert.equal(quest.helloAccepted("ASSIGNMENT", false, true), true);
  assert.equal(quest.helloAccepted("ASSIGNMENT", false, false), false);
  assert.equal(quest.makeHelloAck(hello, true, session).accepted, true);

  const assignmentAck = quest.validateFrame({
    v: 1, t: "ASSIGN_ACK", s: session, h: hello.h,
    b: hello.b, q: 2, rev: 1,
  });
  const assignmentState = {
    phase: "ASSIGNMENT", assignmentRev: 1, enrolled: true,
    retained: true, hasAssignment: true,
  };
  assert.equal(quest.assignmentAckAccepted(assignmentAck, assignmentState), true);
  assert.equal(quest.assignmentAckAccepted(assignmentAck, { ...assignmentState, assignmentRev: 2 }), false);
  assert.equal(quest.assignmentAckAccepted(assignmentAck, { ...assignmentState, retained: false }), false);
  for (const phase of ["STARTED", "WORD"]) {
    assert.equal(quest.assignmentAckAccepted(assignmentAck, { ...assignmentState, phase }), true);
    assert.equal(quest.assignmentAckAccepted(assignmentAck, { ...assignmentState, phase, assignmentRev: 2 }), false);
  }
  assert.equal(quest.assignmentsReady(65, 64), false);
  assert.equal(quest.assignmentsReady(65, 65), true);
  assert.equal(quest.assignmentsReady(0, 0), false);

  const startAck = quest.validateFrame({
    v: 1, t: "GAME_START_ACK", s: session, h: hello.h,
    b: hello.b, q: 3, rev: 1,
  });
  const startState = {
    phase: "STARTED", assignmentRev: 1, assignmentAckRev: 1,
    enrolled: true, retained: true,
  };
  assert.equal(quest.gameStartAckAccepted(startAck, startState), true);
  assert.equal(quest.gameStartAckAccepted(startAck, { ...startState, assignmentAckRev: 0 }), false);
  assert.equal(quest.gameStartAckAccepted(startAck, { ...startState, phase: "WORD" }), true);
  assert.equal(quest.syncState({ session_uuid: session, assignment_rev: 1, phase: "WORD" }, hello, session).phase,
    "STARTED");
});
