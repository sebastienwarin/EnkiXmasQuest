const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const quest = require("../backend/pocketbase/pb_hooks/quest_domain.js");
const symbolModule = import("../web/control-center/symbols.mjs");

const root = join(__dirname, "..");
const registry = JSON.parse(readFileSync(join(root, "web/control-center/symbol-registry-v2.json"), "utf8"));
const firmwareRegistry = readFileSync(join(root, "firmware/pixel-buddy/lib/Quest/SymbolRegistry.cpp"), "utf8");
const vectors = readFileSync(join(__dirname, "fixtures/challenge-2-v2.jsonl"), "utf8")
  .trimEnd().split(/\r?\n/).map((line) => JSON.parse(line));
const expectedNames = ["Rond", "Carré", "Triangle", "Croix", "Trait", "Cœur", "Étoile"];

test("symbol IDs and names are stable, unique, and in registry order", () => {
  assert.equal(registry.registry, 1);
  assert.deepEqual(registry.symbols.map(({ id, name }) => [id, name]),
    expectedNames.map((name, index) => [index + 1, name]));
  assert.equal(new Set(registry.symbols.map(({ name }) => name)).size, 7);
});

test("all seven 8x8 glyphs match the firmware registry", async () => {
  const { symbolSvg } = await symbolModule;
  const firmwareEntries = [...firmwareRegistry.matchAll(
    /\{(\d+),\s*"([^"]+)",\s*\{([^}]+)\}\}/g,
  )].map(([, id, name, rows]) => ({
    id: Number(id),
    name,
    rows: rows.split(",").map((value) => Number(value.trim())).map((value) =>
      value.toString(2).padStart(8, "0")),
  }));
  assert.equal(firmwareEntries.length, 7);
  assert.deepEqual(firmwareEntries, registry.symbols);

  for (const symbol of registry.symbols) {
    assert.equal(symbol.rows.length, 8);
    assert.ok(symbol.rows.every((row) => /^[01]{8}$/.test(row)));
    assert.ok(symbol.rows.some((row) => row.includes("1")));
    assert.ok(symbolSvg(symbol, "22CC66").includes(`aria-label="${symbol.name}"`));
  }
  assert.equal(new Set(registry.symbols.map(({ rows }) => rows.join(""))).size, 7);
});

test("Control Center SVG uses the matrix glyph and team color without team-shape aliasing", async () => {
  const { symbolSvg } = await symbolModule;
  const circle = symbolSvg(registry.symbols[0], "#22cc66");
  const teamShape = symbolSvg(registry.symbols[1], "22CC66");
  assert.match(circle, /viewBox="0 0 8 8"/);
  assert.match(circle, /fill="#22cc66"/);
  assert.notEqual(circle, teamShape);
  assert.throws(() => symbolSvg(registry.symbols[0], "not-a-color"), /team color/);
});

test("server assignments preserve unique personal IDs 1..7 for team sizes four through seven", () => {
  const session = "00000000-0000-4000-8000-000000000001";
  for (const size of [4, 5, 6, 7]) {
    const ids = Array.from({ length: size }, (_, i) =>
      `001122334455${String(i + 1).padStart(4, "0")}`);
    const plan = quest.makeAssignmentPlan(session, ids);
    assert.deepEqual(plan.assignments.map((assignment) => assignment.symbol),
      Array.from({ length: size }, (_, i) => i + 1));
    assert.ok(plan.assignments.every((assignment) =>
      registry.symbols.some((symbol) => symbol.id === assignment.symbol)));
  }
});

test("V2 radio and USB fixtures preserve exact envelopes and bounded payloads", () => {
  const fields = {
    RACE_SET: "v t id s to rev d n on",
    RACE_ACK: "v t s h b q id n",
    SHAKE: "v t s d h b q n",
  };
  const radioLimit = 250;
  const usbLimit = 1024;
  const byType = new Map(vectors.filter((frame) => frame.v === 2).map((frame) => [frame.t, frame]));
  for (const [type, fieldNames] of Object.entries(fields)) {
    const frame = byType.get(type);
    assert.ok(frame, type);
    assert.deepEqual(Object.keys(frame).sort(), fieldNames.split(" ").sort());
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= radioLimit, type);
    assert.equal(frame.v, 2);
  }

  const set = byType.get("RACE_SET");
  const ack = byType.get("RACE_ACK");
  const shake = byType.get("SHAKE");
  assert.equal(ack.id, set.id);
  assert.equal(ack.n, set.n);
  assert.equal(shake.n, set.n);
  assert.ok(!("symbol" in set) && !("team" in shake) && !("score" in shake));
  assert.ok(!vectors.some((frame) => frame.v === 2 && frame.t === "EVENT_ACK" && frame.q === shake.q));

  const hostTx = vectors.find((frame) => frame.t === "HOST_RADIO_TX");
  assert.deepEqual(Object.keys(hostTx).sort(), ["frame", "id", "t", "v"]);
  assert.equal(hostTx.v, 2);
  assert.equal(hostTx.frame.t, "RACE_SET");
  assert.ok(Buffer.byteLength(JSON.stringify(hostTx.frame)) <= radioLimit);
  assert.ok(Buffer.byteLength(JSON.stringify(hostTx)) <= usbLimit);

  const receives = vectors.filter((frame) => frame.t === "RADIO_RX");
  assert.deepEqual(receives.map((frame) => frame.frame.t).sort(), ["RACE_ACK", "SHAKE"]);
  for (const frame of receives) {
    assert.deepEqual(Object.keys(frame).sort(), (frame.frame.t === "SHAKE" ?
      ["v", "t", "source", "duplicate", "gb", "r", "ms", "frame"] :
      ["v", "t", "source", "duplicate", "gb", "frame"]).sort());
    assert.equal(frame.v, 2);
    assert.equal(frame.duplicate, false);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= usbLimit);
  }
  const eventAck = vectors.find((frame) => frame.t === "EVENT_ACK");
  assert.equal(eventAck.v, 1);
  assert.equal(eventAck.q, ack.q);
});
