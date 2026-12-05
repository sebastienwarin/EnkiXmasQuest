const { test } = require("node:test");
const assert = require("node:assert/strict");
const protocol = require("../../web/ble-test/protocol.js");
const scenes = require("../../web/ble-test/scenes.js");

const order = { command: 2, session: 0x12345678, sequence: 1, durationMs: 1000, value: 0x22cc66 };

test("20-byte packet matches the C++ wire format and fits the default ATT payload", () => {
  assert.deepEqual([...protocol.encode(order)], [69, 81, 1, 2, 120, 86, 52, 18, 1, 0, 0, 0, 232, 3, 34, 204, 102, 0, 0, 0]);
});

test("all commands have unique IDs and can be encoded", () => {
  assert.equal(new Set(protocol.commands.map((command) => command.id)).size, protocol.commands.length);
  const sample = { 7: 1, 8: 1, 9: 50, 11: 4000, 12: 3 };
  for (const command of protocol.commands) {
    assert.equal(protocol.encode({ ...order, command: command.id, value: sample[command.id] ?? order.value })[3], command.id);
  }
});

test("invalid parameters cannot be sent", () => {
  for (const invalid of [{ command: 99 }, { session: 0 }, { sequence: -1 }, { durationMs: 60001 }, { durationMs: NaN }, { value: 0x1000000 }]) {
    assert.throws(() => protocol.encode({ ...order, ...invalid }), RangeError);
  }
  const { Command } = protocol;
  for (const [command, value] of [[Command.pair, 2], [Command.power, 2], [Command.brightness, 101], [Command.white, 2100],
    [Command.white, 6600], [Command.scene, 0], [Command.scene, 16], [Command.brightness, 1.5]]) {
    assert.throws(() => protocol.encode({ ...order, command, value }), RangeError);
  }
  assert.deepEqual([...protocol.encode({ ...order, command: Command.white, value: 2700 })].slice(14, 17), [0, 10, 140]);
});

test("bulb state decodes like the C++ encodeBulbState reference", () => {
  const bytes = Uint8Array.from([69, 66, 1, 0, 40, 2, 255, 255, 255, 0x8c, 0x0a, 15, 1, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(protocol.decodeBulbState(new DataView(bytes.buffer)),
    { on: false, brightness: 40, source: 2, color: 0xffffff, kelvin: 2700, scene: 15, paired: true });
  assert.throws(() => protocol.decodeBulbState(new DataView(new ArrayBuffer(20))));
});

test("15 scenes are listed and rendered by the preview engine", () => {
  assert.deepEqual(protocol.scenes.map((scene) => scene.id), Array.from({ length: 15 }, (_, index) => index + 1));
  assert.equal(scenes.count, 15);
  for (const scene of protocol.scenes) {
    const frame = scenes.render(scene.id, 5000);
    assert.equal(frame.length, 64);
    assert.ok(frame.some((pixel) => pixel > 0), scene.name);
    assert.ok(frame.every((pixel) => Number.isInteger(pixel) && pixel >= 0 && pixel <= 0xffffff));
    assert.notDeepEqual(scenes.render(scene.id, 5000), scenes.render(scene.id, 9000), scene.name);
  }
  assert.ok(scenes.render(2, 31000).every((pixel) => pixel === 0));
  assert.equal(scenes.render(15, 5000)[6 * 8 + 3], 0x5a2c0a);
});

test("relay acknowledgement identifies session, sequence and radio state", () => {
  const bytes = protocol.encode(order);
  bytes[1] = 83;
  bytes[3] = 3;
  bytes[12] = 2;
  bytes[13] = 1;
  bytes[14] = 12;
  bytes[15] = 0;
  bytes.fill(0, 16);
  const status = protocol.decodeStatus(new DataView(bytes.buffer));
  assert.equal(status.session, order.session);
  assert.equal(status.sequence, 1);
  assert.equal(status.deviceId, 12);
  assert.equal(status.radioReady, true);
  assert.equal(status.paired, true);
  assert.equal(status.result, 1);
  assert.throws(() => protocol.decodeStatus(new DataView(new ArrayBuffer(19))));
});