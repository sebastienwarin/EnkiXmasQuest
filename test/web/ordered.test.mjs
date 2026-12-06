import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Bridge } from "../../web/admin/bridge.mjs";
import { ApiError } from "../../web/admin/api.mjs";
import { validateIncoming } from "../../web/admin/protocol.mjs";

const fixture = readFileSync(new URL("../fixtures/challenge-2-v2.jsonl", import.meta.url), "utf8")
  .trim().split(/\r?\n/).map(JSON.parse).find((f) => f.t === "RADIO_RX" && f.frame.t === "SHAKE");
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
class Store {
  items = new Map(); states = new Map();
  async all() { return structuredClone([...this.items.values()]); }
  async add(row) {
    if (this.items.size >= 512) throw new Error("File locale pleine");
    if (this.items.has(row.id)) throw new Error("Cle dupliquee");
    await this.put(row);
  }
  async put(row) { this.items.set(row.id, structuredClone(row)); }
  async remove(key) { this.items.delete(key); }
  async removeMany(ids) { for (const id of ids) this.items.delete(id); }
  async raceState(key, value) {
    if (value) this.states.set(key, structuredClone(value));
    return structuredClone(this.states.get(key));
  }
}
function harness(store = new Store()) {
  let time = 10000, serial = 0, cursor = 0, lose = false;
  const receipts = new Map(), calls = [];
  const locks = { busy: false, async request(name, options, action) {
    if (this.busy) return action(null);
    this.busy = true;
    try { return await action({ name }); } finally { this.busy = false; }
  } };
  const api = { url: "http://localhost:8090", tokens: new Map([["quest_bridge", "test"]]),
    async request(path, { body }) {
      calls.push({ path, body: structuredClone(body) });
      if (path.endsWith("epoch")) return { last_r: cursor };
      if (path.endsWith("cursor")) return { cursor };
      if (path.endsWith("gap")) return { incident: true };
      if (!path.endsWith("events")) return {};
      for (const line of body.lines) {
        if (line.r > cursor + 1) throw new ApiError(409, "RX_GAP");
        if (receipts.has(line.r)) {
          assert.deepEqual(receipts.get(line.r).line, line);
        } else {
          cursor = line.r;
          receipts.set(line.r, { line: structuredClone(line), result: { disposition: "ADVANCED" } });
        }
      }
      if (lose) { lose = false; throw new ApiError(0, "HTTP response lost after commit"); }
      return { cursor, results: body.lines.map((line) => receipts.get(line.r).result) };
    } };
  const b = new Bridge(api, store, { now: () => time, uuid: () => id(++serial), locks, random: () => .5 });
  const connection = { session_id: fixture.frame.s, gb: fixture.gb, instance_id: id(99) };
  const connect = () => b.ordered.connect(connection, { last_r: Math.max(cursor, 0) },
    { v: 2, t: "GATEWAY_CAPS", b: fixture.gb, race: 2, ordered_rx: false });
  const line = (r) => ({ ...structuredClone(fixture), r, ms: 100 + r, frame: { ...fixture.frame, q: r } });
  return { b, api, store, calls, receipts, connection, connect, line, locks,
    advance: () => { time += 10000; }, lose: () => { lose = true; }, cursor: () => cursor };
}
test("strict V2 ordered schemas reject hybrids, zero ranks and malformed gaps", () => {
  assert.equal(validateIncoming(fixture), fixture);
  for (const bad of [{ ...fixture, r: 0 }, { ...fixture, ms: -1 }, { ...fixture, extra: 1 },
    { ...fixture, frame: { ...fixture.frame, symbol: 1 } }]) assert.throws(() => validateIncoming(bad));
  const gap = { v: 2, t: "RX_GAP", gb: fixture.gb, r: 1, reason: "DROPPED" };
  assert.equal(validateIncoming(gap), gap);
  assert.throws(() => validateIncoming({ ...gap, reason: "UNKNOWN" }));
});
test("SHAKE is separate from V1 and original envelopes persist in strict rank order", async () => {
  const h = harness();
  await h.b.receive(h.line(2)); await h.b.receive(h.line(1));
  await h.b.drain();
  assert.equal(h.calls.length, 0, "V1 drain cannot consume SHAKE");
  await h.connect();
  await h.b.ordered.drain(h.connection); await h.b.ordered.drain(h.connection);
  assert.deepEqual(h.calls.filter((c) => c.path.endsWith("events")).flatMap((c) => c.body.lines.map((l) => l.r)), [1, 2]);
  assert.equal(h.store.items.size, 0);
});

test("independent bridge ticks never overlap SHAKE ingestion while its HTTP request is stalled", async () => {
  const h = harness();
  await h.b.receive(h.line(1));
  await h.connect();
  h.b.snapshot = { session: { session_id: h.connection.session_id, phase: "SEQUENCE" },
    host_sync: { s: h.connection.session_id, channel: 1 } };
  h.b.ready = { b: h.connection.gb, s: h.connection.session_id, channel: 1, radio_ready: true };
  h.b.transport = { send: async () => assert.fail("No USB probe or outbox expected") };
  h.b.state.synced = true;
  h.b.state.lastHeartbeat = 10000;
  h.b.nextSnapshot = Infinity;
  h.b.nextOutbox = Infinity;
  h.b.nextRace = Infinity;
  h.b.caps = {};
  h.b.raceConnection = h.connection;
  const original = h.api.request;
  let release, started = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  h.api.request = async (path, options) => {
    if (path.endsWith("events")) {
      started++;
      await gate;
    }
    return original(path, options);
  };
  const ticking = h.b.tick();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 10; i++) await h.b.tick();
  assert.equal(started, 1);
  assert.equal(h.store.items.size, 1);
  assert.equal(h.b.http.shake.inFlight, 1);
  release();
  await ticking;
  assert.equal(h.cursor(), 1);
  assert.equal(h.store.items.size, 0);
});
test("HTTP loss after commit reconciles cursor and retries identical bytes and result", async () => {
  const h = harness();
  await h.b.receive(h.line(1)); await h.connect();
  h.lose(); await h.b.ordered.drain(h.connection);
  await h.b.receive(h.line(2));
  assert.equal(h.cursor(), 1);
  await h.b.ordered.drain(h.connection);
  assert.equal(h.calls.filter((c) => c.path.endsWith("events")).length, 1, "retry delay is blocking");
  h.advance(); await h.b.ordered.drain(h.connection);
  assert.ok(h.calls.some((c) => c.path.endsWith("cursor")));
  const sent = h.calls.filter((c) => c.path.endsWith("events"));
  assert.deepEqual(sent[0].body, sent[1].body);
  assert.equal(h.receipts.size, 1);
  await h.b.ordered.drain(h.connection);
  assert.equal(h.cursor(), 2);
});
test("up to sixteen contiguous rows form one immutable retry batch with atomic local acknowledgement", async () => {
  const h = harness();
  for (let r = 1; r <= 16; r++) await h.b.receive(h.line(r));
  await h.connect(); h.lose(); await h.b.ordered.drain(h.connection);
  await h.b.receive(h.line(17));
  assert.equal(h.cursor(), 16);
  assert.equal(h.store.items.size, 17);
  h.advance(); await h.b.ordered.drain(h.connection);
  const batches = h.calls.filter((c) => c.path.endsWith("events"));
  assert.equal(batches[0].body.lines.length, 16);
  assert.deepEqual(batches[0].body, batches[1].body);
  assert.equal(h.store.items.size, 1);
  await h.b.ordered.drain(h.connection);
  assert.equal(h.receipts.size, 17);
});
test("blocked first row, rank hole and RX_GAP never allow a suffix to pass", async () => {
  for (const mode of ["blocked", "hole", "marker"]) {
    const h = harness();
    if (mode === "marker") {
      h.b.ready = { s: fixture.frame.s };
      await h.b.receive({ v: 2, t: "RX_GAP", gb: fixture.gb, r: 1, reason: "DROPPED" });
    } else await h.b.receive(h.line(mode === "hole" ? 2 : 1));
    await h.b.receive(h.line(3));
    if (mode === "blocked") {
      const row = (await h.store.all())[0]; row.blocked = true; await h.store.put(row);
    }
    await h.connect();
    await h.b.ordered.drain(h.connection); h.advance(); await h.b.ordered.drain(h.connection);
    assert.equal(h.cursor(), 0, mode);
    assert.equal(h.store.items.size, 2, mode);
  }
});
test("same transport key deduplicates locally without replacing a conflicting first row", async () => {
  const h = harness(), first = h.line(1);
  await h.b.receive(first); await h.b.receive(first);
  assert.equal(h.store.items.size, 1);
  await assert.rejects(h.b.receive({ ...first, ms: 999 }), /RX_CONFLICT/);
  assert.deepEqual((await h.store.all())[0].body, first);
  assert.equal((await h.store.all())[0].blocked, true);
  await h.b.resume();
  await assert.rejects(h.b.ordered.drain(h.connection), /RX_CONFLICT durable/);
  assert.equal(h.calls.length, 0, "manual resume cannot erase the conflict or renew health");
});
test("malformed receipts retain the batch; a UI logging failure never resurrects an acquired head", async () => {
  const h = harness();
  await h.b.receive(h.line(1)); await h.connect();
  const request = h.api.request.bind(h.api);
  h.api.request = async (path, options) => {
    const result = await request(path, options);
    return path.endsWith("events") ? { ...result, results: [null] } : result;
  };
  await h.b.ordered.drain(h.connection);
  assert.equal(h.store.items.size, 1);
  assert.equal((await h.store.all())[0].blocked, false);
  h.advance(); h.api.request = request;
  h.b.log = () => { throw new Error("UI logging failed"); };
  await assert.rejects(h.b.ordered.drain(h.connection), /UI logging failed/);
  assert.equal(h.store.items.size, 0);
  assert.equal(h.receipts.size, 1);
});
test("reload and serial reconnection preserve the durable identity and unacknowledged head", async () => {
  const h = harness();
  await h.b.receive(h.line(1)); await h.connect();
  const instance = h.connection.instance_id;
  h.lose(); await h.b.ordered.drain(h.connection);
  h.b.detached(); h.b.attach({ send: async () => {} });
  assert.equal(h.store.items.size, 1);
  const replacement = new Bridge(h.api, h.store, { uuid: () => id(888), locks: h.locks });
  const connection = await replacement.ordered.connect({ ...h.connection, instance_id: id(999) },
    { last_r: 1 }, { v: 2, t: "GATEWAY_CAPS", b: fixture.gb, race: 2, ordered_rx: false });
  assert.equal(connection.instance_id, instance);
  await replacement.resume();
  await replacement.ordered.drain(connection);
  assert.equal(h.store.items.size, 0);
  assert.equal(h.receipts.size, 1);
});
test("Gateway reboot: old-epoch SHAKE rows are archived only after a server audit, then connect succeeds", async () => {
  const h = harness();
  await h.b.receive(h.line(1)); await h.b.receive(h.line(2));
  const rebooted = { ...h.connection, gb: "ffffffffffffffff" };
  await assert.rejects(h.b.ordered.connect(rebooted, { last_r: 0 }, {}), /Ancienne epoch/);
  assert.deepEqual(h.b.staleEpoch, { rows: 2, conflicts: 0, epochs: [`${h.connection.session_id}/${h.connection.gb}`] });
  h.b.snapshot = { session: { session_id: h.connection.session_id, phase: "SEQUENCE" } };
  h.b.ready = { b: rebooted.gb };
  await assert.rejects(h.b.ordered.archiveStale("reboot Gateway pendant la recette"), /synchronisee/);
  h.b.state.synced = true;
  await assert.rejects(h.b.ordered.archiveStale("court"), /Motif/);
  const original = h.api.request;
  h.api.request = async (path, options) => {
    h.calls.push({ path, body: structuredClone(options.body) });
    throw new ApiError(409, "DUEL_ACTIVE");
  };
  await assert.rejects(h.b.ordered.archiveStale("reboot Gateway pendant la recette"), /DUEL_ACTIVE|409/);
  assert.equal(h.store.items.size, 2, "server refusal keeps every local row");
  for (const unaudited of [{ archived: true, audited: false }, { archived: true }, {}, null]) {
    h.api.request = async (path, options) => {
      if (!path.endsWith("retire")) return original(path, options);
      return unaudited;
    };
    await assert.rejects(h.b.ordered.archiveStale("reboot Gateway pendant la recette"), /non audite/);
    assert.equal(h.store.items.size, 2, `unaudited response ${JSON.stringify(unaudited)} keeps every local row`);
    assert.ok(![...h.store.states.keys()].some((key) => key.startsWith("archive:")), "no local archive without audit");
  }
  h.api.request = async (path, options) => {
    if (!path.endsWith("retire")) return original(path, options);
    h.calls.push({ path, body: structuredClone(options.body) });
    return { archived: true, audited: true, cursor: 0, undelivered: 2 };
  };
  assert.equal(await h.b.ordered.archiveStale("reboot Gateway pendant la recette"), 2);
  const retire = h.calls.filter((c) => c.path.endsWith("retire")).at(-1).body;
  assert.deepEqual(retire.archive, { rows: 2, first_r: 1, last_r: 2, reason: "reboot Gateway pendant la recette" });
  assert.equal(retire.gb, h.connection.gb);
  assert.equal(h.store.items.size, 0);
  const archive = [...h.store.states.entries()].find(([key]) => key.startsWith("archive:"));
  assert.equal(archive[1].rows.length, 2, "archived rows remain auditable locally");
  assert.equal(h.b.staleEpoch, null);
  await h.b.ordered.connect(rebooted, { last_r: 0 }, { v: 2, t: "GATEWAY_CAPS", b: rebooted.gb, race: 2, ordered_rx: true });
});
test("an RX_CONFLICT confined to an old epoch stays archivable after reboot and is never ingested", async () => {
  const h = harness();
  await h.b.receive(h.line(1));
  await assert.rejects(h.b.receive({ ...h.line(1), ms: 999 }), /RX_CONFLICT/);
  const gb = "ffffffffffffffff", session = h.connection.session_id;
  h.b.snapshot = { session: { session_id: session, phase: "SEQUENCE" } };
  h.b.ready = { b: gb, s: session };
  h.b.state.synced = true;
  h.b.caps = { v: 2, t: "GATEWAY_CAPS", b: gb, race: 2, ordered_rx: true };
  h.b.raceStatus = { body: { v: 2, t: "RACE_RX_STATUS", gb, last_r: 0, ms: 1, lost: 0 }, at: h.b.now() };
  await assert.rejects(h.b.raceControl(h.b.generation), /RX_CONFLICT durable/);
  assert.deepEqual(h.b.staleEpoch, { rows: 1, conflicts: 1, epochs: [`${session}/${h.connection.gb}`] },
    "the archive UI is reachable although the conflict still suspends health and ingestion");
  assert.equal(h.calls.length, 0, "no epoch, health or event request while the conflict is pending");
  const original = h.api.request;
  h.api.request = async (path, options) => {
    if (!path.endsWith("retire")) return original(path, options);
    h.calls.push({ path, body: structuredClone(options.body) });
    return { archived: true, audited: true, cursor: 0, undelivered: 1 };
  };
  assert.equal(await h.b.ordered.archiveStale("reboot Gateway apres RX_CONFLICT"), 1);
  assert.equal(h.calls.filter((c) => c.path.endsWith("retire")).at(-1).body.gb, h.connection.gb);
  const [, archive] = [...h.store.states.entries()].find(([key]) => key.startsWith("archive:"));
  assert.equal(archive.rows[0].body.ms, h.line(1).ms, "original envelope kept");
  assert.equal(archive.rows[0].conflict.ms, 999, "conflicting envelope kept");
  assert.equal(h.store.items.size, 0);
  await h.b.raceControl(h.b.generation);
  assert.equal(h.b.raceConnection?.gb, gb, "new epoch connects once the old one is audited");
  assert.ok(!h.calls.some((c) => c.path.endsWith("events")), "no old-epoch event replayed");
  // A conflict on the current epoch remains fail-closed and is not archivable.
  await h.b.receive({ ...h.line(1), gb });
  await assert.rejects(h.b.receive({ ...h.line(1), gb, ms: 998 }), /RX_CONFLICT/);
  h.b.raceConnection = null;
  await assert.rejects(h.b.raceControl(h.b.generation), /RX_CONFLICT durable/);
  assert.equal(h.b.staleEpoch, null);
  assert.equal(await h.b.ordered.archiveStale("conflit epoch courante"), 0);
  assert.equal(h.store.items.size, 1);
});
test("old epochs, full queues, expired lease and concurrent drains fail closed", async () => {
  const h = harness();
  await h.b.receive(h.line(1));
  await assert.rejects(h.b.ordered.connect({ ...h.connection, gb: "ffffffffffffffff" },
    { last_r: 0 }, {}), /Ancienne epoch/);
  for (let r = 2; r <= 512; r++) await h.b.receive(h.line(r));
  await assert.rejects(h.b.receive(h.line(513)), /pleine/);
  assert.equal((await h.store.all())[0].body.r, 1);
  await h.connect();
  h.b.raceConnection = h.connection;
  h.b.snapshot = { session: { session_id: h.connection.session_id, phase: "SEQUENCE" } };
  h.b.ready = { b: h.connection.gb };
  h.b.state.synced = true;
  const sent = h.calls.length;
  h.api.request = async (path) => { h.calls.push({ path }); throw new ApiError(409, "BRIDGE_LEASE_CONFLICT"); };
  await h.b.ordered.drain(h.connection);
  const head = (await h.store.all()).find((row) => row.body.r === 1);
  assert.equal(head.blocked, false, "lease loss is refused before commit: head kept, not blocked");
  assert.equal(head.attempts, 0);
  assert.equal(h.b.raceConnection, null, "connection invalidated until ownership is re-proven");
  assert.equal(h.b.lease.state, "recovering");
  await h.b.ordered.drain(h.connection);
  assert.equal(h.calls.length, sent + 1, "backoff: no immediate retry loop");
  assert.equal(h.store.items.size, 512);
  let entered = 0, release;
  const held = h.b.ordered.exclusive(async () => {
    entered++; await new Promise((resolve) => { release = resolve; });
  });
  await h.b.ordered.exclusive(async () => { entered++; });
  assert.equal(entered, 1); release(); await held;
});
