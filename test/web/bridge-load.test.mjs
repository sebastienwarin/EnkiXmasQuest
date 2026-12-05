import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Bridge } from "../../web/admin/bridge.mjs";
import { ApiError } from "../../web/admin/api.mjs";
import domain from "../../backend/pocketbase/pb_hooks/quest_domain.js";

const vectors = readFileSync(new URL("../fixtures/contract-v1.jsonl", import.meta.url), "utf8")
  .trim().split(/\r?\n/).map(JSON.parse);
const sync = vectors.find((frame) => frame.t === "HOST_SYNC");
const hello = vectors.find((frame) => frame.t === "HELLO");
const presence = vectors.find((frame) => frame.t === "PRESENCE");
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseline = process.env.BRIDGE_BASELINE_MODULE ?
  (await import(process.env.BRIDGE_BASELINE_MODULE)).Bridge : null;

class Store {
  items = new Map();
  async all() { return structuredClone([...this.items.values()]); }
  async add(row) {
    assert.ok(this.items.size < 512);
    assert.ok(!this.items.has(row.id));
    this.items.set(row.id, structuredClone(row));
  }
  async put(row) { this.items.set(row.id, structuredClone(row)); }
  async remove(id) { this.items.delete(id); }
}

// Virtual time, a single USB flight and transactional offer/receipt models.
// This is not a radio, browser connection-pool or deployed PocketBase benchmark.
async function simulate(BridgeClass, count, { faults = true } = {}) {
  let now = 10000, sequence = 1000, phase = "REGISTRATION", running = 0, peak = 0;
  let registeredAt = null, helloAckAt = null, assignmentAt = null, ackAt = null;
  let minOnline = count, degradedMs = 0, maxPending = 0, maxAge = 0, failures = 0;
  let transportWaitMax = 0;
  let lostHello = false;
  let expired = 0;
  const jobs = [], outbox = [], receipts = new Map(), ticks = new Set();
  const slowPresence = new Set(), errors = [], store = new Store();
  const nextId = () => uuid(++sequence);
  const devices = Array.from({ length: count }, (_, index) => ({
    h: (0xf000000000000000n + BigInt(index + 1)).toString(16),
    q: 1, helloOffers: 1, registered: false, enrolled: false, ack: false, seen: 0,
    hello: { ...hello, h: (0xf000000000000000n + BigInt(index + 1)).toString(16) },
  }));
  const schedule = (ms, action) => jobs.push({ at: now + ms, action });
  const wait = (ms) => new Promise((resolve) => schedule(ms, resolve));
  const enqueue = (frame) => {
    const command = { v: frame.v, t: "HOST_RADIO_TX", id: nextId(), frame };
    outbox.push({ command, created: now, offered: null, accepted: false, sent: false, offers: 0 });
    return command;
  };
  let bridge;
  const radio = (frame, duplicate = false) => bridge.receive({
    v: 1, t: "RADIO_RX", source: "f00000000001", duplicate, frame,
  });
  const api = {
    url: "https://example.invalid", tokens: new Map([["quest_bridge", "not-exported"]]),
    async request(path, options = {}) {
      const at = now, frame = options.body?.frame;
      if (path.includes("transport")) {
        const row = [...store.items.values()].find((row) =>
          JSON.stringify(row.body) === JSON.stringify(options.body));
        if (row) transportWaitMax = Math.max(transportWaitMax, now - row.created);
      }
      peak = Math.max(peak, ++running);
      try {
        const slow = faults && frame?.t === "PRESENCE" && devices.slice(0, 4).some((d) => d.h === frame.h) &&
          !slowPresence.has(frame.h);
        if (slow) slowPresence.add(frame.h);
        await wait(slow ? 8000 : frame ? 100 : 50);
        if (slow) {
          failures++;
          throw new ApiError(0, "Injected fetch timeout", { kind: "timeout", httpStatus: null });
        }
        if (path.includes("snapshot")) return {
          session: { session_id: sync.s, phase }, host_sync: sync,
        };
        if (path.includes("outbox")) {
          assert.match(path, /limit=1/);
          const eligible = outbox.filter((row) => !row.accepted &&
            (row.offered === null || now - row.offered >= 10000) && row.offers < 3);
          eligible.sort((a, b) => {
            const priority = (row) => row.command.frame.t === "EVENT_ACK" ? 0 :
              row.command.frame.t === "HELLO_ACK" ? 1 : 2;
            return priority(a) - priority(b) || a.created - b.created;
          });
          const row = eligible[0];
          if (!row) return { commands: [] };
          row.offered = now; row.offers++;
          return { commands: [row.command] };
        }
        if (path.includes("transport")) {
          const row = outbox.find((row) => row.command.id === options.body.id);
          assert.ok(row);
          if (options.body.result === "DRIVER_ACCEPTED") row.accepted = true;
          return { acknowledged: true };
        }
        domain.validateFrame(frame);
        const device = devices.find((d) => d.h === frame.h);
        assert.ok(device);
        if (frame.t === "PRESENCE") {
          if (device.enrolled && frame.q > (device.presenceQ || 0)) {
            device.presenceQ = frame.q; device.seen = now;
            return { accepted: true, duplicate: false, commands: [] };
          }
          return { accepted: false, duplicate: false, commands: [] };
        }
        const key = `${frame.h}:${frame.b}:${frame.q}`;
        let result = receipts.get(key);
        if (!result) {
          device.seen = now;
          if (frame.t === "HELLO") {
            device.enrolled = true;
            result = { accepted: true, commands: [enqueue(domain.makeHelloAck(frame, true, nextId()))] };
          } else {
            assert.equal(frame.t, "ASSIGN_ACK");
            assert.equal(frame.rev, 1);
            device.ack = true;
            result = { accepted: true, commands: [enqueue(domain.makeEventAck(frame, true))] };
          }
          receipts.set(key, result);
        }
        if (faults && !lostHello && frame.t === "HELLO") {
          lostHello = true;
          failures++;
          throw new ApiError(0, "Injected response loss after commit", { kind: "network", httpStatus: null });
        }
        return result;
      } finally {
        running--;
        options.observe?.({ fetch_ms: now - at, duration_ms: now - at });
      }
    },
  };
  const send = async (command) => {
    const row = outbox.find((row) => row.command.id === command.id);
    assert.ok(row);
    row.sent = true;
    schedule(50, () => bridge.receive({ v: 1, t: "RADIO_TX_RESULT", id: command.id, result: "QUEUED" }));
    const attempts = command.frame.t === "ASSIGN" ? 3 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) schedule(100 * attempt, () =>
      bridge.receive({ v: 1, t: "RADIO_TX_STATUS", id: command.id, attempt, result: "DRIVER_ACCEPTED" }));
    const device = devices.find((d) => d.h === command.frame.to);
    if (command.frame.t === "HELLO_ACK" && !device.registered) {
      schedule(50, () => {
        device.registered = true;
        return radio({ ...presence, h: device.h, q: ++device.q });
      });
    } else if (command.frame.t === "ASSIGN") {
      schedule(50, () => radio({ v: 1, t: "ASSIGN_ACK", s: sync.s, h: device.h,
        b: device.hello.b, q: ++device.q, rev: 1 }));
    }
  };
  bridge = new BridgeClass(api, store, { now: () => now, uuid: nextId, random: () => .5 });
  const deletePresence = bridge.presence.delete.bind(bridge.presence);
  bridge.presence.delete = (key) => {
    const item = bridge.presence.get(key);
    if (item && now - item.at > 3000) expired++;
    return deletePresence(key);
  };
  bridge.attach({ send });
  bridge.ready = { b: "boot", s: sync.s, channel: sync.channel, radio_ready: true };
  bridge.snapshot = { session: { session_id: sync.s, phase }, host_sync: sync };
  bridge.state.synced = true;
  bridge.state.lastHeartbeat = now;
  bridge.nextSnapshot = Infinity;
  for (const device of devices) await radio(device.hello);
  for (; now <= 190000; now += 50) {
    for (const job of jobs.filter((job) => job.at <= now)) {
      jobs.splice(jobs.indexOf(job), 1);
      Promise.resolve(job.action()).catch((error) => errors.push(error));
    }
    bridge.state.lastHeartbeat = now;
    if ((now - 10000) % 5000 === 0) {
      for (const device of devices) {
        if (device.registered) await radio({ ...presence, h: device.h, q: ++device.q });
        else if (device.helloOffers < 5) {
          device.helloOffers++;
          await radio(device.hello, true);
        }
      }
    }
    if ((now - 10000) % 100 === 0) {
      const tick = bridge.tick();
      ticks.add(tick);
      tick.catch((error) => errors.push(error)).finally(() => ticks.delete(tick));
    }
    for (let round = 0; round < 24; round++) await Promise.resolve();
    if (!registeredAt && devices.every((d) => d.enrolled)) registeredAt = now;
    if (!helloAckAt && devices.every((d) => d.registered)) {
      helloAckAt = now;
      phase = "ASSIGNMENT"; assignmentAt = now;
      bridge.snapshot.session.phase = phase;
      const plan = domain.makeAssignmentPlan(sync.s, devices.map((d) => d.h));
      for (const assignment of plan.assignments) enqueue(domain.makeAssignmentFrame(sync.s, 1, assignment, nextId()));
    }
    if (assignmentAt) {
      const online = devices.filter((d) => now - d.seen <= 15000).length;
      minOnline = Math.min(minOnline, online);
      if (online < count) degradedMs += 50;
    }
    const pending = outbox.filter((row) => !row.accepted);
    maxPending = Math.max(maxPending, pending.length);
    maxAge = Math.max(maxAge, ...pending.map((row) => now - row.created));
    if (!ackAt && assignmentAt && devices.every((d) => d.ack)) ackAt = now;
    if (ackAt && pending.length === 0 && store.items.size === 0 && running === 0 && ticks.size === 0) break;
  }
  assert.deepEqual(errors, []);
  assert.ok(ackAt && now < 190000, "All real model ACKs must converge, with durable/transport queues drained");
  assert.ok(outbox.every((row) => row.offers <= 3));
  assert.equal(bridge.state.confirmed, undefined);
  assert.ok(peak <= 6, "PRESENCE <=4, durable <=1, control <=1");
  const diagnostics = bridge.diagnostics();
  if (diagnostics.presence) assert.equal(diagnostics.presence.expired, expired);
  assert.doesNotMatch(JSON.stringify(diagnostics), /not-exported|Authorization|password/);
  return { participants: count, registered_ms: registeredAt - 10000, hello_ack_ms: helloAckAt - 10000,
    assignment_ack_ms: ackAt - assignmentAt, online_min: minOnline, degraded_ms: degradedMs,
    pending_peak: maxPending, pending_age_max_ms: maxAge, http_peak: peak, http_failures: failures,
    transport_wait_max_ms: transportWaitMax,
    reoffers: outbox.reduce((sum, row) => sum + row.offers - 1, 0),
    final_online: devices.filter((d) => now - d.seen <= 15000).length,
    presence_expired: expired };
}

for (const count of [15, 35, 70]) test(`bounded bridge convergence with ${count} participants, response loss and slow PRESENCE`, async () => {
  const after = await simulate(Bridge, count);
  assert.ok(after.registered_ms <= count * 300 + 1000);
  assert.ok(after.hello_ack_ms <= count * 700);
  assert.ok(after.assignment_ack_ms <= count * 900);
  assert.ok(after.transport_wait_max_ms < 2000, "Transport receipts must remain well inside the unchanged 10 s lease");
  assert.equal(after.reoffers, 0);
  console.log("BRIDGE_LOAD", JSON.stringify({ after }));
  if (baseline) {
    const before = await simulate(baseline, count);
    console.log("BRIDGE_LOAD", JSON.stringify({ before }));
    assert.ok(after.hello_ack_ms < before.hello_ack_ms);
    assert.ok(after.assignment_ack_ms < before.assignment_ack_ms);
  }
});

for (const count of [15, 35, 70]) test(`healthy PRESENCE converges without expired signals at ${count} participants`, async () => {
  const after = await simulate(Bridge, count, { faults: false });
  console.log("BRIDGE_LOAD_HEALTHY", JSON.stringify({ after }));
  assert.equal(after.final_online, count);
  assert.equal(after.online_min, count);
  assert.equal(after.degraded_ms, 0);
  assert.equal(after.reoffers, 0);
  assert.equal(after.http_failures, 0);
  assert.equal(after.presence_expired, 0);
});

test("durable transport priority preserves receipt order, V1 event order and leaves SHAKE untouched", async () => {
  const store = new Store(), posted = [];
  let sequence = 0;
  const bridge = new Bridge({
    url: "https://example.invalid",
    async request(path, { body }) { posted.push(body); return { accepted: true }; },
  }, store, { uuid: () => uuid(++sequence), now: () => 10000 });
  const a = { t: "RADIO_RX", frame: hello }, b = { t: "RADIO_RX", frame: { ...hello, q: 2 } };
  const queued = { v: 1, t: "RADIO_TX_RESULT", id: uuid(999), result: "QUEUED" };
  const accepted = { v: 1, t: "RADIO_TX_STATUS", id: uuid(999), attempt: 1, result: "DRIVER_ACCEPTED" };
  await bridge.receive(a); await bridge.receive(b);
  await bridge.receive(queued); await bridge.receive(accepted);
  await store.add({ id: "shake", lane: "shake", target: bridge.api.url, body: {}, created: 0 });
  await bridge.drain();
  assert.deepEqual(posted, [queued, accepted, a, b]);
  assert.deepEqual([...store.items.keys()], ["shake"]);
});

test("a stalled PRESENCE and durable POST cannot stop successive outbox polls or duplicate drains", async () => {
  const store = new Store(), requests = [], releases = [];
  let now = 10000;
  const bridge = new Bridge({
    url: "https://example.invalid", tokens: new Map([["quest_bridge", "not-exported"]]),
    async request(path, options) {
      requests.push({ path, body: options?.body });
      if (options?.body) await new Promise((resolve) => releases.push(resolve));
      return path.includes("outbox") ? { commands: [] } : { accepted: true };
    },
  }, store, { now: () => now, uuid: () => uuid(999) });
  bridge.attach({ send: async () => {} });
  bridge.ready = { s: sync.s, channel: sync.channel, radio_ready: true };
  bridge.snapshot = { session: { session_id: sync.s, phase: "REGISTRATION" }, host_sync: sync };
  bridge.state.synced = true;
  bridge.state.lastHeartbeat = now;
  bridge.nextSnapshot = Infinity;
  await bridge.receive({ t: "RADIO_RX", frame: presence });
  await bridge.receive({ t: "RADIO_RX", frame: hello });
  const tick = bridge.tick();
  for (let round = 0; round < 20; round++) await Promise.resolve();
  for (let i = 0; i < 8; i++) {
    now += 1000; bridge.state.lastHeartbeat = now;
    await bridge.tick();
  }
  assert.equal(requests.filter((r) => r.path.includes("outbox")).length, 9);
  assert.equal(requests.filter((r) => r.body).length, 2);
  assert.equal(bridge.http.presence.inFlight, 1);
  assert.equal(bridge.http.event.inFlight, 1);
  for (const release of releases) release();
  await tick;
  assert.equal(store.items.size, 0);
  assert.equal(bridge.timings.presence_drain_ms.max, 8000);
  for (let i = 0; i < 200; i++) bridge.observe("bounded", i);
  assert.equal(bridge.timings.bounded.samples.length, 128);
  assert.deepEqual(bridge.diagnostics().timings.bounded, { count: 200, window: 128, p50: 135, p95: 193, max: 199 });
});
