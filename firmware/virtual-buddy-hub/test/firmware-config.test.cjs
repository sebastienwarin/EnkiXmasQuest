const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const project = path.resolve(__dirname, "..");

test("Hub overrides the Arduino loop stack and exposes its byte high-water mark", () => {
  const source = fs.readFileSync(path.join(project, "src", "main.cpp"), "utf8");
  assert.match(source, /constexpr size_t HubLoopStackBytes = 16 \* 1024;/);
  assert.match(source, /SET_LOOP_TASK_STACK_SIZE\(HubLoopStackBytes\);/);
  assert.match(source, /uxTaskGetStackHighWaterMark\(nullptr\)/);
  assert.match(source, /minimum_free_bytes=%u/);
});

test("Hub partitions are aligned, disjoint, within 4 MiB and preserve OTA and migration sources", () => {
  const rows = fs.readFileSync(path.join(project, "partitions.csv"), "utf8")
    .split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith("#"))
    .map((line) => {
      const [name, type, subtype, offset, size] = line.split(",").map((field) => field.trim());
      return { name, type, subtype, offset: Number(offset), size: Number(size) };
    });
  const expected = {
    nvs: [0x9000, 0x5000], otadata: [0xe000, 0x2000],
    app0: [0x10000, 0x140000], app1: [0x150000, 0x140000],
    spiffs: [0x290000, 0x120000], hub_nvs: [0x3b0000, 0x40000],
    hub_legacy: [0x3fb000, 0x5000],
  };
  assert.equal(rows.length, Object.keys(expected).length);
  let end = 0;
  for (const row of rows) {
    assert.deepEqual([row.offset, row.size], expected[row.name]);
    assert.equal(row.offset % (row.type === "app" ? 0x10000 : 0x1000), 0);
    assert.equal(row.size % 0x1000, 0);
    assert.ok(row.offset >= end);
    end = row.offset + row.size;
    assert.ok(end <= 0x400000);
  }
  assert.equal(end, 0x400000);
  assert.ok(!rows.some((row) => row.subtype === "coredump"));
});

test("Hub flashing guidance keeps the Gateway port reserved", () => {
  const doc = fs.readFileSync(path.join(project, "README.md"), "utf8");
  assert.match(doc, /configured `COM10` is only a default/i);
  assert.match(doc, /never select `COM6`, which is reserved for the Gateway/i);
  assert.match(doc, /Never use an\s+erase-flash option as a normal update step/i);
});
