import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Bridge } from "../../web/admin/bridge.mjs";
import { ApiError } from "../../web/admin/api.mjs";
import raceDomain from "../../backend/pocketbase/pb_hooks/quest_race_domain.js";

// Virtual clock + in-memory server sharing the real epochDecision/LEASE_TTL_MS.
// Not a browser, Fortinet or PocketBase benchmark: see docs/Bridge-Reliability.md for recovery rules.
const shake = readFileSync(new URL("../fixtures/challenge-2-v2.jsonl", import.meta.url), "utf8")
  .trim().split(/\r?\n/).map(JSON.parse).find((f) => f.t === "RADIO_RX" && f.frame.t === "SHAKE");
const SESSION = shake.frame.s, GB = shake.gb, OWNER = "bridge-user";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SECOND = 1000, MINUTE = 60 * SECOND;

class Store {
  items = new Map(); states = new Map();
  async all() { return structuredClone([...this.items.values()]); }
  async add(row) { assert.ok(!this.items.has(row.id)); this.items.set(row.id, structuredClone(row)); }
  async put(row) { this.items.set(row.id, structuredClone(row)); }
  async remove(key) { this.items.delete(key); }
  async removeMany(ids) { for (const key of ids) this.items.delete(key); }
  async raceState(key, value) {
    if (value) this.states.set(key, structuredClone(value));
    return structuredClone(this.states.get(key));
  }
}

function sim({ snapshotMs = 60, latencyMs = 40 } = {}) {
  let now = 5_000_000, serial = 0, gatewayR = 0;
  const origin = now, jobs = [], errors = [], logs = [];
  const server = { championshipGb: null, ingress: new Map(), activeDuel: false, offline: false,
    loseEpochResponse: false, events: [], acks: new Map(), conflicts: 0, epochs: [], calls: [] };
  const wait = (ms) => new Promise((resolve) => jobs.push({ at: now + ms, action: resolve }));
  const refuse = (status, code) => new ApiError(status, `${code} : test`, { serverCode: code, kind: "http" });
  const owned = (body) => {
    const d = server.ingress.get(body.gb);
    if (!d || d.owner !== OWNER || d.instance_id !== body.instance_id || d.lease_until <= now) {
      server.conflicts++;
      throw refuse(409, "BRIDGE_LEASE_CONFLICT");
    }
    return d;
  };
  const api = { url: "https://pb.example.invalid", tokens: new Map([["quest_bridge", "t"]]),
    async request(path, { body } = {}) {
      server.calls.push({ path, at: now });
      if (server.offline) { await wait(30); throw new ApiError(0, "Failed to fetch", { kind: "network" }); }
      await wait(path.includes("snapshot") ? snapshotMs : latencyMs);
      if (server.offline) throw new ApiError(0, "Timeout PocketBase", { kind: "timeout" });
      if (path.includes("snapshot")) return { session: { session_id: SESSION, phase: "SEQUENCE" },
        host_sync: { v: 1, t: "HOST_SYNC", s: SESSION, channel: 1 } };
      if (path.includes("outbox")) return { commands: [] };
      if (path.endsWith("/epoch")) {
        const input = { ...body, owner: OWNER };
        let decision;
        try {
          decision = raceDomain.epochDecision({ existing: server.ingress.get(body.gb) || null,
            current: server.championshipGb ? server.ingress.get(server.championshipGb) : null,
            currentGb: server.championshipGb, activeDuel: server.activeDuel, input, now });
        } catch (error) { throw refuse(error.status, error.code); }
        server.epochs.push(decision);
        let d = server.ingress.get(body.gb);
        if (decision === "rearm") { d.lease_until = now + raceDomain.LEASE_TTL_MS; d.calibrated = 0; }
        if (decision === "create") {
          d = { owner: OWNER, instance_id: body.instance_id, last_r: body.last_r, health_at: 0,
            lease_until: now + raceDomain.LEASE_TTL_MS, calibrated: 0 };
          server.ingress.set(body.gb, d); server.championshipGb = body.gb;
        }
        if (server.loseEpochResponse) {
          server.loseEpochResponse = false;
          throw new ApiError(0, "Timeout PocketBase (8000 ms)", { kind: "timeout" });
        }
        return { last_r: d.last_r };
      }
      if (path.endsWith("/health")) {
        const d = owned(body); d.health_at = now; d.lease_until = now + raceDomain.LEASE_TTL_MS;
        return { ok: true };
      }
      if (path.endsWith("/probe")) { owned(body); return { id: uuid(++serial) }; }
      if (path.endsWith("/clock")) { owned(body).calibrated = now; return { ok: true }; }
      if (path.endsWith("/cursor")) return { cursor: owned(body).last_r };
      if (path.endsWith("/events")) {
        const d = owned(body);
        const results = body.lines.map((line) => {
          if (line.r <= d.last_r) return { disposition: "DUPLICATE" };
          assert.equal(line.r, d.last_r + 1, "server never accepts a rank hole");
          d.last_r = line.r; server.events.push(line.r);
          return { disposition: "ADVANCED" };
        });
        return { cursor: d.last_r, results };
      }
      if (path.endsWith("/ingest/event")) {
        const d = server.ingress.get(body.gb);
        if (server.championshipGb !== body.gb || !d || d.lease_until <= now) {
          server.conflicts++;
          throw new ApiError(409, "Refus HTTP PocketBase (BRIDGE_LEASE_CONFLICT)",
            { serverCode: "BRIDGE_LEASE_CONFLICT", kind: "http" });
        }
        const duplicate = server.acks.has(body.frame.id);
        server.acks.set(body.frame.id, (server.acks.get(body.frame.id) || 0) + (duplicate ? 0 : 1));
        return { accepted: true, duplicate, commands: [] };
      }
      throw new Error(`unexpected ${path}`);
    } };
  const store = new Store();
  let bridge;
  const transport = { async send(message) {
    if (message.t === "HOST_CLOCK") {
      jobs.push({ at: now + 20, action: () => bridge.receive({ v: 2, t: "CLOCK_REPLY", id: message.id,
        gb: GB, ms: now - origin }) });
    }
  } };
  const locks = { busy: false, async request(name, options, action) {
    if (this.busy) return action(null);
    this.busy = true;
    try { return await action({ name }); } finally { this.busy = false; }
  } };
  const boot = () => {
    bridge = new Bridge(api, store, { now: () => now, random: () => .5, uuid: () => uuid(++serial), locks,
      log: (level, message) => logs.push({ level, message, at: now }) });
    bridge.attach(transport);
    bridge.ready = { v: 1, t: "GATEWAY_READY", b: GB, s: SESSION, channel: 1, radio_ready: true };
    bridge.caps = { v: 2, t: "GATEWAY_CAPS", b: GB, race: 2, ordered_rx: true };
    bridge.state.synced = true;
    bridge.state.lastHeartbeat = now;
    bridge.snapshot = { session: { session_id: SESSION, phase: "SEQUENCE" },
      host_sync: { v: 1, t: "HOST_SYNC", s: SESSION, channel: 1 } };
    return bridge;
  };
  boot();

  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  async function run(ms, { ticks = true, serialEvents = true } = {}) {
    const end = now + ms;
    while (now < end) {
      now += 50;
      for (const job of jobs.filter((job) => job.at <= now)) {
        jobs.splice(jobs.indexOf(job), 1);
        Promise.resolve(job.action()).catch((error) => errors.push(error));
      }
      if (serialEvents && (now - origin) % SECOND === 0) {
        await bridge.receive({ v: 1, t: "HEARTBEAT", b: GB, s: SESSION });
        await bridge.receive({ v: 2, t: "RACE_RX_STATUS", gb: GB, last_r: gatewayR, ms: now - origin, lost: 0 });
      }
      if (ticks && (now - origin) % 100 === 0) bridge.tick().catch((error) => errors.push(error));
      await flush();
    }
  }
  const ingress = () => server.ingress.get(GB);
  // Server-side qualification inputs for prepare: fresh health (3 s), valid lease, recent clock.
  const qualified = () => !!ingress() && now - ingress().health_at <= 3000 && ingress().lease_until > now &&
    now - ingress().calibrated <= 5000;
  const shakeLine = (r) => ({ ...structuredClone(shake), r, ms: 100 + r, frame: { ...shake.frame, q: r } });
  const ack = (n) => ({ v: 2, t: "RADIO_RX", source: "f00000000001", gb: GB, duplicate: false,
    frame: { v: 2, t: "RACE_ACK", s: SESSION, h: "f000000000000001", b: 1, q: 100 + n, id: uuid(9000 + n), n } });
  return { get bridge() { return bridge; }, boot, server, store, logs, errors, run, qualified, ingress, shakeLine, ack,
    now: () => now, setGatewayR: (r) => { gatewayR = r; }, calls: (suffix, from = 0) =>
      server.calls.filter((c) => c.path.endsWith(suffix) && c.at >= from).length };
}
const leaseLogs = (h) => h.logs.filter((l) => /Bail Race|Sante transport/.test(l.message));

function delayedBridge(endpoint) {
  let resolve, reject;
  const gate = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  const calls = [], store = new Store();
  const snapshot = (sessionId = SESSION) => ({ session: { session_id: sessionId, phase: "SEQUENCE" },
    host_sync: { s: sessionId, channel: 1 } });
  const api = { url: "https://pb.example.invalid", tokens: new Map([["quest_bridge", "t"]]),
    async request(path) {
      calls.push(path);
      if (path.endsWith(endpoint)) return gate;
      if (path.endsWith("/snapshot")) return snapshot(uuid(800));
      return {};
    } };
  const b = new Bridge(api, store, { now: () => 10000, uuid: () => uuid(801), random: () => .5 });
  b.transport = { async send(message) { calls.push(message.t); } };
  b.snapshot = snapshot();
  b.ready = { b: GB, s: SESSION, channel: 1, radio_ready: true };
  b.caps = {};
  b.state.synced = true;
  b.state.lastHeartbeat = 10000;
  b.raceStatus = { at: 10000, body: { gb: GB, last_r: 0, ms: 1 } };
  b.raceConnection = { session_id: SESSION, gb: GB, instance_id: uuid(801) };
  b.raceProbe = null;
  b.leaseConnected();
  return { b, store, calls, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("late health/probe/clock responses cannot change a replacement session or Gateway connection", async () => {
  for (const change of ["session", "gb", "heartbeat"]) {
    for (const endpoint of ["/health", "/probe", "/clock"]) {
      for (const failure of [false, true]) {
        const h = delayedBridge(endpoint), b = h.b;
        let pending;
        if (endpoint === "/clock") {
          b.raceProbe = uuid(802);
          pending = b.receive({ t: "CLOCK_REPLY", gb: GB, id: b.raceProbe, ms: 2 }).then(() => b.clockPending);
        } else pending = b.renewLease();
        await settle();
        assert.ok(h.calls.some((p) => p.endsWith(endpoint)));
        if (change === "session") await b.controlTick();
        else if (change === "gb") await b.receive({ t: "GATEWAY_READY", b: "aaaaaaaaaaaaaaaa",
          s: SESSION, channel: 1, radio_ready: true });
        else await b.receive({ t: "HEARTBEAT", b: "aaaaaaaaaaaaaaaa", s: SESSION });
        const next = { session_id: b.snapshot.session.session_id, gb: "aaaaaaaaaaaaaaaa", instance_id: uuid(803) };
        b.ready = { b: next.gb };
        b.state.synced = true;
        b.raceConnection = next;
        b.leaseConnected();
        const before = structuredClone(b.lease);
        if (failure) h.reject(new ApiError(409, "BRIDGE_LEASE_CONFLICT"));
        else h.resolve({ id: uuid(804) });
        await pending;
        assert.equal(b.raceConnection, next, `${change} ${endpoint} failure=${failure}`);
        assert.deepEqual(b.lease, before);
        assert.equal(b.raceProbe, null);
        assert.ok(!h.calls.includes("HOST_CLOCK"), "obsolete probe never reaches the new Gateway");
      }
    }
  }
});

test("an epoch response for the previous session cannot install its connection or ordered state", async () => {
  for (const failure of [false, true]) {
    const h = delayedBridge("/epoch"), b = h.b;
    b.raceConnection = null;
    const pending = b.raceControl(b.generation);
    await settle();
    assert.ok(h.calls.some((p) => p.endsWith("/epoch")));
    await b.controlTick();
    const nextState = { cursor: 90 }, nextKey = "next-session";
    b.ordered.state = nextState; b.ordered.key = nextKey;
    const before = structuredClone(b.lease);
    if (failure) h.reject(new ApiError(409, "BRIDGE_LEASE_CONFLICT"));
    else h.resolve({ last_r: 0 });
    await pending;
    assert.equal(b.raceConnection, null);
    assert.equal(b.ordered.state, nextState);
    assert.equal(b.ordered.key, nextKey);
    assert.deepEqual(b.lease, before);
  }
});

test("simultaneous renewal triggers issue only one health request", async () => {
  const h = delayedBridge("/health");
  h.b.nextRace = Infinity;
  const first = h.b.renewLease();
  await settle();
  await Promise.all(Array.from({ length: 10 }, () => h.b.renewLease()));
  assert.equal(h.calls.filter((p) => p.endsWith("/health")).length, 1);
  h.resolve({});
  await first;
  assert.equal(h.b.lease.renewedAt, 10000);
});

test("a late RACE_ACK lease conflict stays durable without invalidating a replacement connection", async () => {
  const h = delayedBridge("/event"), b = h.b;
  await b.receive({ v: 2, t: "RADIO_RX", gb: GB, frame: { t: "RACE_ACK", s: SESSION,
    h: "f000000000000001", id: uuid(805) } });
  const pending = b.drainDurable();
  await settle();
  b.generation++;
  const next = { ...b.raceConnection, session_id: uuid(806) };
  b.snapshot.session.session_id = next.session_id;
  b.raceConnection = next;
  h.reject(new ApiError(409, "BRIDGE_LEASE_CONFLICT"));
  await pending;
  assert.equal(b.raceConnection, next);
  assert.equal(b.lease.state, "connected");
  const [row] = await h.store.all();
  assert.equal(row.blocked, false);
  assert.equal(row.attempts, 0);
});

test("a late ordered receipt persists only its original epoch; a late conflict cannot invalidate a new lease", async () => {
  for (const failure of [false, true]) {
    const h = delayedBridge("/events"), b = h.b;
    const key = "original", state = { cursor: 0 };
    b.ordered.key = key; b.ordered.state = state;
    await b.ordered.retain({ ...structuredClone(shake), r: 1 });
    const pending = b.ordered.drain(b.raceConnection);
    await settle();
    const next = { ...b.raceConnection, gb: "aaaaaaaaaaaaaaaa" }, nextState = { cursor: 90 };
    b.generation++;
    b.ready = { b: next.gb }; b.raceConnection = next;
    b.ordered.key = "next"; b.ordered.state = nextState;
    if (failure) h.reject(new ApiError(409, "BRIDGE_LEASE_CONFLICT"));
    else h.resolve({ cursor: 1, results: [{ disposition: "ADVANCED" }] });
    await pending;
    assert.equal(b.raceConnection, next);
    assert.equal(b.ordered.state, nextState);
    assert.equal(nextState.cursor, 90);
    assert.equal(b.ordered.key, "next");
    assert.equal(h.store.items.size, failure ? 1 : 0);
    if (!failure) assert.equal((await h.store.raceState(key)).cursor, 1);
  }
});

test("30 min of SEQUENCE without duel and an 8 s snapshot never lose the lease", async () => {
  const h = sim({ snapshotMs: 8000 });
  await h.run(30 * MINUTE);
  assert.deepEqual(h.errors, []);
  assert.equal(h.server.conflicts, 0);
  assert.equal(h.bridge.lease.losses, 0);
  assert.deepEqual(h.server.epochs, ["create"]);
  assert.ok(h.qualified(), "prepare would see fresh health and clock");
  assert.ok(h.calls("/health") >= 1700, "health renewed ~1 Hz despite slow controlTick");
  assert.equal(leaseLogs(h).length, 0);
});

test("a 15 s network cut outside a duel is absorbed by the 30 s lease without reconnection", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  h.server.offline = true;
  const cut = h.now();
  await h.run(15 * SECOND);
  assert.ok(!h.qualified(), "transport is not qualified during the cut");
  assert.ok(h.calls("/health", cut) <= 20, "no aggressive health loop");
  h.server.offline = false;
  await h.run(5 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.equal(h.bridge.lease.losses, 0);
  assert.deepEqual(h.server.epochs, ["create"]);
  assert.ok(h.qualified());
  assert.equal(h.logs.filter((l) => /Sante transport non renouvelee/.test(l.message)).length, 1);
  assert.equal(h.logs.filter((l) => /Sante transport retablie/.test(l.message)).length, 1);
});

test("a 60 s network cut outside a duel re-arms the same epoch automatically", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  const instance = h.ingress().instance_id;
  h.server.offline = true;
  await h.run(60 * SECOND);
  h.server.offline = false;
  await h.run(10 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.server.epochs, ["create", "rearm"]);
  assert.equal(h.server.ingress.size, 1, "no second epoch, same Gateway boot");
  assert.equal(h.ingress().instance_id, instance);
  assert.equal(h.server.championshipGb, GB);
  assert.equal(h.bridge.lease.state, "connected");
  assert.equal(h.bridge.lease.recoveries, 1);
  assert.ok(h.qualified());
  assert.ok(leaseLogs(h).length <= 4, JSON.stringify(leaseLogs(h)));
});

test("45 s of suspended timers and serial events re-qualify on resume through the server", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  await h.run(45 * SECOND, { ticks: false, serialEvents: false });
  assert.ok(h.ingress().lease_until <= h.now(), "lease really expired server-side");
  await h.run(5 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.equal(h.bridge.requalification.tickGaps, 1);
  assert.ok(h.bridge.requalification.maxTickGapMs >= 45 * SECOND);
  assert.deepEqual(h.server.epochs, ["create", "rearm"]);
  assert.ok(h.qualified());
});

test("lease expired during an active duel is never re-armed; recovery resumes after the duel ends", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  h.server.activeDuel = true;
  h.server.offline = true;
  await h.run(40 * SECOND);
  h.server.offline = false;
  const back = h.now();
  await h.run(40 * SECOND);
  assert.equal(h.bridge.lease.state, "blocked");
  assert.equal(h.bridge.lease.code, "BRIDGE_LEASE_CONFLICT");
  assert.ok(!h.server.epochs.includes("rearm"));
  assert.ok(h.calls("/epoch", back) <= 4, "slow bounded re-check while blocked");
  assert.equal(h.logs.filter((l) => /Bail Race refuse/.test(l.message)).length, 1, "logged once");
  assert.ok(!h.qualified());
  h.server.activeDuel = false;
  h.bridge.requalify("retour premier plan");
  await h.run(2 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.server.epochs.filter((d) => d !== "create"), ["rearm"]);
  assert.equal(h.bridge.lease.state, "connected");
  assert.ok(h.qualified());
});

test("ambiguous epoch timeout after a server-side re-arm resumes the same lease", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  h.ingress().lease_until = h.now();
  h.server.loseEpochResponse = true;
  await h.run(10 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.server.epochs, ["create", "rearm", "resume"]);
  assert.equal(h.bridge.lease.state, "connected");
  assert.ok(h.qualified());
});

test("SHAKE lines and RACE_ACK received while the lease is lost are delivered once, in order", async () => {
  const h = sim();
  await h.run(5 * SECOND);
  h.server.offline = true;
  for (let r = 1; r <= 20; r++) { h.setGatewayR(r); await h.bridge.receive(h.shakeLine(r)); }
  await h.bridge.receive(h.ack(1)); await h.bridge.receive(h.ack(2)); await h.bridge.receive(h.ack(2));
  await h.run(60 * SECOND);
  h.server.offline = false;
  await h.run(20 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.server.events, Array.from({ length: 20 }, (_, i) => i + 1));
  assert.deepEqual([...h.server.acks.values()], [1, 1], "each ACK persisted exactly once");
  assert.equal(h.store.items.size, 0, "nothing blocked or left behind");
  assert.ok(h.server.epochs.includes("rearm"));
});

test("RACE_ACK refused for lease loss stays queued, unblocked, and invalidates the connection", async () => {
  const h = sim();
  await h.run(5 * SECOND);
  h.ingress().lease_until = h.now();
  h.server.calls.length = 0;
  await h.bridge.receive(h.ack(3));
  await h.run(300, { serialEvents: false });
  const [row] = await h.store.all();
  assert.ok(h.server.conflicts >= 1, "ACK was refused by the server");
  assert.equal(row.blocked, false);
  assert.equal(row.attempts, 0);
  assert.equal(h.bridge.raceConnection, null);
  await h.run(5 * SECOND);
  assert.equal(h.store.items.size, 0);
  assert.deepEqual([...h.server.acks.values()], [1]);
});

test("Admin reload after 40 s re-arms through the persisted instance; another instance stays refused", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  const instance = h.ingress().instance_id;
  h.bridge.detached();
  await h.run(40 * SECOND, { ticks: false, serialEvents: false });
  h.boot();
  await h.run(5 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.server.epochs, ["create", "rearm"]);
  assert.equal(h.ingress().instance_id, instance, "same IndexedDB identity, no second owner");
  assert.ok(h.qualified());
  // A foreign browser profile (empty IndexedDB) cannot take over the same Gateway boot.
  h.store.states.clear();
  h.ingress().lease_until = h.now();
  h.boot();
  await h.run(3 * SECOND);
  assert.equal(h.bridge.lease.state, "blocked");
  assert.equal(h.bridge.lease.code, "EPOCH_REUSE_FORBIDDEN");
  assert.equal(h.ingress().instance_id, instance);
});

test("a 90 s network cut logs each background failure once, one reminder per minute, then its recovery", async () => {
  const h = sim();
  await h.run(10 * SECOND);
  h.server.offline = true;
  const cut = h.now();
  for (let r = 1; r <= 5; r++) { h.setGatewayR(r); await h.bridge.receive(h.shakeLine(r)); }
  await h.bridge.receive(h.ack(1));
  await h.run(90 * SECOND);
  const during = h.logs.filter((l) => l.level === "error" && l.at >= cut).map((l) => l.message);
  const diag = h.bridge.diagnostics().failures;
  assert.ok(diag.suppressed >= 100, `repeats coalesced, not logged (${diag.suppressed})`);
  for (const key of ["control:snapshot", "control:outbox"]) assert.ok(diag.active[key]?.count > 10, key);
  // Per category: first occurrence + one reminder after 60 s (Bail/Sante have their own state logs).
  for (const message of new Set(during.map((m) => m.split(" — ")[0]))) {
    assert.ok(during.filter((m) => m.startsWith(message)).length <= 2, `${message}: ${JSON.stringify(during)}`);
  }
  assert.ok(during.length <= 20, JSON.stringify(during));
  assert.ok(during.some((m) => /toujours en echec/.test(m)), "operator still reminded during a long outage");
  h.server.offline = false;
  const back = h.now();
  await h.run(20 * SECOND);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.bridge.diagnostics().failures.active, {});
  const recovered = h.logs.filter((l) => l.at >= back && /retabli apres/.test(l.message)).map((l) => l.message);
  assert.ok(recovered.some((m) => m.startsWith("Snapshot PocketBase")), JSON.stringify(recovered));
  assert.ok(recovered.some((m) => m.startsWith("Outbox PocketBase")), JSON.stringify(recovered));
  assert.equal(h.logs.filter((l) => l.level === "error" && l.at >= back + 5 * SECOND).length, 0, "no error after recovery");
  assert.deepEqual(h.server.events, [1, 2, 3, 4, 5]);
  assert.deepEqual([...h.server.acks.values()], [1]);
  assert.equal(h.store.items.size, 0);
});

test("CLOCK_REPLY never awaits HTTP in the serial loop and keeps a single probe in flight", async () => {
  const h = delayedBridge("/clock"), b = h.b;
  b.raceProbe = uuid(810);
  await b.receive({ t: "CLOCK_REPLY", gb: GB, id: uuid(810), ms: 2 });
  assert.equal(b.clock.inFlight, true, "receive returned while the clock POST is pending");
  await b.receive({ t: "HEARTBEAT", b: GB, s: SESSION });
  b.raceStatus = { at: 10000, body: { gb: GB, last_r: 0, ms: 3 } };
  await b.renewLease();
  assert.ok(!h.calls.includes("HOST_CLOCK"), "no concurrent probe while a reply is being qualified");
  h.resolve({ ok: true });
  await b.clockPending;
  assert.deepEqual({ replies: b.clock.replies, accepted: b.clock.accepted, inFlight: b.clock.inFlight },
    { replies: 1, accepted: 1, inFlight: false });
  b.raceStatus = { at: 10000, body: { gb: GB, last_r: 0, ms: 4 } };
  await b.renewLease();
  assert.ok(h.calls.includes("HOST_CLOCK"));
  assert.equal(b.diagnostics().race.clock.probes, 1);
});

test("unqualified clock replies are visible and re-probed with a bounded jittered retry", async () => {
  const h = delayedBridge("/clock"), b = h.b;
  const logs = [];
  b.log = (level, message) => logs.push({ level, message });
  const detail = { code: "WINDOW_TOO_WIDE", window_ms: 140, budget_ms: 100 };
  b.api.request = async () => { throw new ApiError(503, "Refus HTTP PocketBase (CLOCK_UNQUALIFIED)",
    { serverCode: "CLOCK_UNQUALIFIED", kind: "http", serverDetail: detail }); };
  const delays = [];
  for (let i = 0; i < 5; i++) {
    b.nextRace = 10000 + 2000;
    await b.postClock(b.raceConnection, b.generation, { t: "CLOCK_REPLY", gb: GB, id: uuid(820 + i), ms: 2 });
    delays.push(b.nextRace - 10000);
  }
  assert.deepEqual(delays, [350, 350, 350, 2000, 2000], "3 quick retries then the normal cadence");
  assert.deepEqual({ unqualified: b.clock.unqualified, retries: b.clock.retries, consecutive: b.clock.consecutive },
    { unqualified: 5, retries: 3, consecutive: 5 });
  assert.deepEqual(b.clock.lastRejection, detail);
  assert.equal(b.clock.lastWindowMs, 140);
  assert.equal(logs.filter((l) => l.level === "error" && /Sonde horloge non qualifiee/.test(l.message)).length, 1,
    "visible once, then rate-limited");
  b.api.request = async () => ({ ok: true });
  await b.postClock(b.raceConnection, b.generation, { t: "CLOCK_REPLY", gb: GB, id: uuid(830), ms: 2 });
  assert.equal(b.clock.consecutive, 0);
  assert.ok(logs.some((l) => /Sonde horloge qualifiee retabli/.test(l.message)));
});

test("accepted clock probes record the server window and the full probe path for the budget assessment", async () => {
  const h = delayedBridge("/none"), b = h.b;
  let t = 10000;
  b.now = () => t;
  b.api.request = async (path) => {
    if (path.endsWith("/probe")) { t += 30; return { id: uuid(840) }; }
    if (path.endsWith("/clock")) { t += 25; return { window_ms: 62, budget_ms: 100 }; }
    return {};
  };
  b.transport = { async send() { t += 5; } };
  b.raceStatus = { at: t, body: { gb: GB, last_r: 0, ms: 2 } };
  await b.renewLease();
  t += 20;
  await b.receive({ t: "CLOCK_REPLY", gb: GB, id: uuid(840), ms: 3 });
  await b.clockPending;
  const diag = b.diagnostics();
  assert.deepEqual({ accepted: diag.race.clock.accepted, lastWindowMs: diag.race.clock.lastWindowMs,
    lastAcceptedWindowMs: diag.race.clock.lastAcceptedWindowMs, lastPathMs: diag.race.clock.lastPathMs,
    budgetMs: diag.race.clock.budgetMs },
  { accepted: 1, lastWindowMs: 62, lastAcceptedWindowMs: 62, lastPathMs: 80, budgetMs: 100 });
  assert.equal(diag.timings.clock_server_window_ms.max, 62);
  assert.equal(diag.timings.clock_path_ms.max, 80, "probe RTT + USB + clock RTT");
  assert.deepEqual([diag.timings.clock_probe_ms.max, diag.timings.clock_usb_ms.max, diag.timings.clock_post_ms.max],
    [30, 25, 25]);
});

test("NON_MONOTONE_HEALTH is logged instead of being only counted", async () => {
  const h = delayedBridge("/none"), b = h.b;
  const logs = [];
  b.log = (level, message) => logs.push({ level, message });
  b.api.request = async (path) => {
    if (path.endsWith("/health")) throw new ApiError(409, "NON_MONOTONE_HEALTH", { serverCode: "NON_MONOTONE_HEALTH" });
    return {};
  };
  await b.renewLease();
  assert.equal(b.lease.staleHealth, 1);
  assert.ok(logs.some((l) => l.level === "error" && /NON_MONOTONE_HEALTH/.test(l.message)));
  assert.equal(b.lease.healthFailures, 0, "not confused with a health outage");
});

test("identical pending non-SHAKE lines are coalesced, TX status never, and a full local queue is counted", async () => {
  const h = delayedBridge("/none"), b = h.b;
  const logs = [];
  b.log = (level, message) => logs.push({ level, message });
  const line = { v: 2, t: "RADIO_RX", source: "f00000000001", gb: GB, duplicate: true,
    frame: { v: 2, t: "RACE_ACK", s: SESSION, h: "f000000000000001", b: 1, q: 7, id: uuid(840), n: 1 } };
  let ids = 900;
  b.uuid = () => uuid(++ids);
  await b.receive(line);
  await b.receive(structuredClone(line));
  await b.receive({ ...line, duplicate: false });
  const status = { v: 2, t: "RADIO_TX_STATUS", id: uuid(850), result: "DRIVER_ACCEPTED" };
  await b.receive(status);
  await b.receive(structuredClone(status));
  assert.equal(h.store.items.size, 4, "one coalesced RADIO_RX copy, both TX statuses kept");
  assert.equal(b.metrics.coalesced, 1);
  await b.drainDurable();
  assert.equal(h.store.items.size, 0);
  await b.receive(line);
  assert.equal(h.store.items.size, 1, "delivered lines no longer suppress a later identical one");
  b.queue = { ...h.store, all: () => h.store.all(), add: async () => {
    const error = new Error("File locale pleine (448) : ligne non conservee"); error.code = "QUEUE_FULL"; throw error;
  } };
  await b.receive({ ...line, frame: { ...line.frame, q: 8 } });
  assert.equal(b.metrics.queueFull, 1);
  assert.ok(logs.some((l) => l.level === "error" && /File locale pleine/.test(l.message)));
});

test("local queue tiers keep room for RACE_ACK and TX results when ordinary events saturate it", async () => {
  const h = delayedBridge("/none"), b = h.b;
  b.log = () => {};
  let ids = 2000;
  b.uuid = () => uuid(++ids);
  const limits = [];
  const add = h.store.add.bind(h.store);
  b.queue = { ...h.store, all: () => h.store.all(), remove: (id) => h.store.remove(id),
    add: async (item, limit) => {
      limits.push([item.body.frame?.t ?? item.body.t, limit]);
      if (h.store.items.size >= limit) {
        const error = new Error(`File locale pleine (${limit}) : ligne non conservee`); error.code = "QUEUE_FULL"; throw error;
      }
      return add(item, limit);
    } };
  // 70 Buddies x several v1 events: the ordinary tier saturates at 384 lines.
  for (let q = 0; q < 400; q++) {
    await b.receive({ v: 1, t: "RADIO_RX", source: "f00000000001", gb: GB, duplicate: false,
      frame: { v: 1, t: "SYNC_REQUEST", s: SESSION, h: `f000000000000${String(q % 70).padStart(3, "0")}`, b: 1, q } });
  }
  assert.equal(h.store.items.size, 384);
  assert.equal(b.metrics.queueFull, 16);
  for (let i = 0; i < 70; i++) {
    await b.receive({ v: 2, t: "RADIO_RX", source: "f00000000001", gb: GB, duplicate: false,
      frame: { v: 2, t: "RACE_ACK", s: SESSION, h: `f000000000000${String(i).padStart(3, "0")}`, b: 1, q: 1, id: uuid(3000 + i), n: 2 } });
  }
  assert.equal(h.store.items.size, 448, "64 RACE_ACK kept above the ordinary tier; overflow is counted");
  assert.equal(b.metrics.queueFull, 22);
  assert.deepEqual([...new Set(limits.map(([, limit]) => limit))].sort(), [384, 448]);
  assert.ok(limits.every(([type, limit]) => (type === "RACE_ACK") === (limit === 448)));
});
