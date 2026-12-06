const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");

const lines = readFileSync(join(__dirname, "fixtures", "gateway-usb-v1.jsonl"), "utf8")
  .trimEnd().split(/\r?\n/);
const fields = {
  HOST_STATUS: "v t",
  HOST_DEVICES: "v t offset limit",
  GATEWAY_READY: "v t b channel radio_ready s",
  HOST_SYNC_RESULT: "v t id s channel result",
  RADIO_TX_RESULT: "v t id result",
  RADIO_TX_STATUS: "v t id attempt result",
  RADIO_RX: "v t source duplicate frame",
  HEARTBEAT: "v t b s uptime_ms rx tx duplicates errors rx_dropped tx_dropped output_dropped " +
    "telemetry_dropped fw heap_free heap_min out_peak rxq_peak",
  DEVICE_STATUS: "v t h b rx duplicates last_seen_ms",
  DEVICES_END: "v t offset next total",
  TRANSPORT_ERROR: "v t code id",
};

test("Gateway USB extension fixtures are exact compact bounded V1 envelopes", () => {
  const seen = new Set();
  for (const line of lines) {
    const message = JSON.parse(line);
    assert.equal(JSON.stringify(message), line);
    assert.equal(message.v, 1);
    assert.ok(Buffer.byteLength(line, "utf8") <= 1024);
    assert.deepEqual(Object.keys(message).sort(), fields[message.t].split(" ").sort());
    seen.add(message.t);
    if (message.frame) assert.ok(Buffer.byteLength(JSON.stringify(message.frame), "utf8") <= 250);
    if (message.t === "RADIO_TX_RESULT") assert.equal(message.result, "QUEUED");
    if (message.t === "RADIO_TX_STATUS") assert.equal(message.result, "DRIVER_ACCEPTED");
    assert.ok(!("business_committed" in message) && !("radio_received" in message));
  }
  assert.deepEqual([...seen].sort(), Object.keys(fields).sort());
});
