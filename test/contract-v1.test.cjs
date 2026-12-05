const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const assert = require("node:assert/strict");

const fixturePath = new URL("./fixtures/contract-v1.jsonl", `file://${__dirname.replaceAll("\\", "/")}/`);
const lines = readFileSync(fixturePath, "utf8").trimEnd().split(/\r?\n/);
const finalFixturePath = new URL("./fixtures/final-v1.jsonl", `file://${__dirname.replaceAll("\\", "/")}/`);
const finalLines = readFileSync(finalFixturePath, "utf8").trimEnd().split(/\r?\n/);
const allLines = [...lines, ...finalLines];

test("V1 contract fixtures are compact, exact JSON Lines", () => {
  assert.ok(allLines.length >= 5);
  for (const line of allLines) {
    const message = JSON.parse(line);
    assert.equal(JSON.stringify(message), line);
    assert.equal(message.v, 1);
    assert.equal(typeof message.t, "string");
    assert.ok(Buffer.byteLength(line, "utf8") <= 1024);
  }
});

test("V1 radio vectors fit one ESP-NOW datagram", () => {
  const radioTypes = new Set(["BEACON", "HELLO", "PRESENCE", "HELLO_ACK", "ASSIGN", "ASSIGN_ACK",
    "GAME_START", "GAME_START_ACK", "CELEBRATE", "CELEBRATE_ACK",
    "SYNC_REQUEST", "SYNC_STATE", "SHAKE", "EVENT_ACK", "FINAL_ORIENT",
    "ORIENTATION_LOCKED", "FINAL_GO", "FINAL_TREE"]);
  for (const line of allLines) {
    const message = JSON.parse(line);
    if (radioTypes.has(message.t)) {
      assert.ok(Buffer.byteLength(line, "utf8") <= 250, message.t);
    }
    if (message.t === "HOST_RADIO_TX") {
      assert.ok(Buffer.byteLength(JSON.stringify(message.frame), "utf8") <= 250);
    }
  }
});

test("milestone radio bodies have the exact shared fields and bounded identifiers", () => {
  const bodies = {
    BEACON: "v t s channel",
    HELLO: "v t s h b q fw",
    PRESENCE: "v t s h b q",
    HELLO_ACK: "v t id s to b q accepted",
    ASSIGN: "v t id s to rev team pos size color letter symbol dir",
    ASSIGN_ACK: "v t s h b q rev",
    GAME_START: "v t id s to rev",
    GAME_START_ACK: "v t s h b q rev",
    CELEBRATE_ACK: "v t s h b q rev id",
    SYNC_REQUEST: "v t s h b q rev",
    SYNC_STATE: null,
    CELEBRATE: "v t id s to rev color duration_ms",
    FINAL_ORIENT: "v t id s to rev final_rev",
    ORIENTATION_LOCKED: "v t s h b q rev final_rev",
    FINAL_GO: "v t id s to rev final_rev",
    FINAL_TREE: "v t id s to rev final_rev",
  };
  const seen = new Set();
  for (const line of allLines) {
    const message = JSON.parse(line);
    if (!Object.hasOwn(bodies, message.t)) continue;
    seen.add(message.t);
    if (bodies[message.t]) {
      assert.deepEqual(Object.keys(message).sort(), bodies[message.t].split(" ").sort(), message.t);
    } else if (message.t === "SYNC_STATE" && message.phase === "FINAL") {
      seen.add(message.t);
      assert.deepEqual(Object.keys(message).sort(),
        "v t id s to rev phase mode final_rev".split(" ").sort(), message.t);
    } else if (message.t === "SYNC_STATE") {
      seen.add(message.t);
      assert.deepEqual(Object.keys(message).sort(),
        "v t id s to rev phase mode".split(" ").sort(), message.t);
    }
    assert.match(message.s, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    for (const name of ["h", "b"]) {
      if (message[name]) assert.match(message[name], /^[0-9a-f]{16}$/);
    }
    if (message.q !== undefined) assert.ok(Number.isInteger(message.q) && message.q >= 1 && message.q <= 0xffffffff);
    if (message.rev !== undefined) assert.ok(Number.isInteger(message.rev) && message.rev >= 0 && message.rev <= 0x7fffffff);
    if (["FINAL_ORIENT", "FINAL_GO", "FINAL_TREE", "ORIENTATION_LOCKED"].includes(message.t)) {
      assert.ok(Number.isInteger(message.final_rev) && message.final_rev >= 1 && message.final_rev <= 0x7fffffff);
      assert.equal(message.rev, 1);
      if (message.t === "ORIENTATION_LOCKED") assert.ok(message.q >= 1);
      else assert.equal(message.to, "*");
    }
    if (message.t === "SYNC_STATE" && message.phase === "FINAL") {
      assert.ok(Number.isInteger(message.final_rev) && message.final_rev >= 1 && message.final_rev <= 0x7fffffff);
      assert.ok(["ORIENT", "VALIDATED", "WHITE", "TREE"].includes(message.mode));
    }
    if (message.t === "ASSIGN") {
      assert.ok(message.size >= 5 && message.size <= 7);
      assert.ok(message.pos >= 1 && message.pos <= message.size);
      assert.ok(message.symbol >= 1 && message.symbol <= 16);
      assert.match(message.color, /^(?!000000)[0-9A-F]{6}$/);
      assert.match(message.letter, /^[A-Z]$/);
      assert.match(message.team, /^[A-Za-z0-9_-]{1,8}$/);
      assert.ok(["UP", "DOWN", "LEFT", "RIGHT"].includes(message.dir));
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(bodies).sort());
});

test("FINAL V1 vectors are strict, bounded, and preserve legacy event acknowledgements", () => {
  const vectors = allLines.map((line) => JSON.parse(line));
  const finalCommands = vectors.filter((frame) => ["FINAL_ORIENT", "FINAL_GO", "FINAL_TREE"].includes(frame.t));
  assert.deepEqual(finalCommands.map((frame) => frame.final_rev), [1, 2, 3]);
  for (const frame of finalCommands) {
    assert.equal(frame.to, "*");
    assert.ok(Buffer.byteLength(JSON.stringify(frame), "utf8") <= 250, frame.t);
    assert.equal(Object.keys(frame).length, 7);
    assert.ok(frame.rev >= 1 && frame.rev <= 0x7fffffff);
  }
  const locked = vectors.find((frame) => frame.t === "ORIENTATION_LOCKED");
  const ack = vectors.find((frame) => frame.t === "EVENT_ACK" && frame.q === locked.q);
  assert.equal(Object.keys(locked).length, 8);
  assert.equal(Object.keys(ack).length, 7);
  assert.equal(ack.accepted, true);
  assert.ok(Buffer.byteLength(JSON.stringify(locked), "utf8") <= 250);

  const syncStates = vectors.filter((frame) => frame.t === "SYNC_STATE");
  assert.deepEqual(syncStates.filter((frame) => frame.phase === "FINAL").map((frame) => frame.mode),
    ["ORIENT", "VALIDATED", "WHITE", "TREE"]);
  assert.ok(syncStates.some((frame) => frame.phase === "STARTED" && frame.mode === "BALL" && !("final_rev" in frame)));

  const validFinal = (frame) => {
    if (["FINAL_ORIENT", "FINAL_GO", "FINAL_TREE"].includes(frame.t)) {
      return Object.keys(frame).sort().join(" ") === "final_rev id rev s t to v" &&
        frame.to === "*" && Number.isInteger(frame.rev) && frame.rev > 0 && frame.rev <= 0x7fffffff &&
        Number.isInteger(frame.final_rev) && frame.final_rev > 0 && frame.final_rev <= 0x7fffffff;
    }
    if (frame.t === "SYNC_STATE" && frame.phase === "FINAL") {
      return Object.keys(frame).sort().join(" ") === "final_rev id mode phase rev s t to v" &&
        ["ORIENT", "VALIDATED", "WHITE", "TREE"].includes(frame.mode) &&
        Number.isInteger(frame.final_rev) && frame.final_rev > 0 && frame.final_rev <= 0x7fffffff;
    }
    return false;
  };
  for (const invalid of [
    { ...finalCommands[0], final_rev: 0 },
    { ...finalCommands[0], extra: true },
    { ...finalCommands[0], to: "0011223344556677" },
    { ...syncStates.find((frame) => frame.phase === "FINAL"), mode: "PREPARE" },
  ]) {
    assert.equal(validFinal(invalid), false);
  }
});