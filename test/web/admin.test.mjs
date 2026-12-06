import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonLines, encode, validateIncoming } from "../../web/admin/protocol.mjs";
import { PocketBase, ApiError, Realtime, baseUrl, retryDelay } from "../../web/admin/api.mjs";
import { Bridge } from "../../web/admin/bridge.mjs";
import { GatewaySimulator } from "../../web/admin/simulator.mjs";
import { CLOSE_RECOVERY, WebSerialTransport } from "../../web/admin/serial.mjs";
import domain from "../../backend/pocketbase/pb_hooks/quest_domain.js";

const fixtures = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")
  .trim().split(/\r?\n/).map((line) => JSON.parse(line));
const usb = fixtures("gateway-usb-v1.jsonl");
const radio = fixtures("contract-v1.jsonl");
const ready = usb.find((m) => m.t === "GATEWAY_READY");
const heartbeat = usb.find((m) => m.t === "HEARTBEAT");
const rx = usb.find((m) => m.t === "RADIO_RX");
const sync = radio.find((m) => m.t === "HOST_SYNC");
const tx = radio.find((m) => m.t === "HOST_RADIO_TX");
const text = (value) => new TextEncoder().encode(value);
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

class MemoryQueue {
  items = new Map();
  async all() { return structuredClone([...this.items.values()]); }
  async add(item) {
    if (this.items.size >= 512) throw new Error("File locale pleine");
    this.items.set(item.id, structuredClone(item));
  }
  async put(item) { this.items.set(item.id, structuredClone(item)); }
  async remove(key) { this.items.delete(key); }
}
function harness() {
  let now = 10000, seq = 1000;
  const requests = [], sent = [], logs = [];
  const api = { url: "http://localhost:8090", tokens: new Map([["quest_bridge", "memory-only"]]),
    request: async (path, options) => {
      requests.push({ path, ...options });
      if (path.includes("snapshot")) return { session: { session_id: sync.s }, host_sync: sync };
      if (path.includes("outbox")) return { commands: [] };
      return { accepted: true };
    } };
  const queue = new MemoryQueue();
  const bridge = new Bridge(api, queue, { now: () => now, random: () => .5,
    uuid: () => id(++seq), log: (level, message) => logs.push({ level, message }) });
  const transport = { send: async (message) => sent.push(structuredClone(message)) };
  bridge.attach(transport);
  return { api, queue, bridge, requests, sent, logs, transport, advance: (ms) => { now += ms; } };
}
async function synchronize(h) {
  await h.bridge.receive(structuredClone(ready));
  await h.bridge.tick();
  assert.equal(h.sent.at(-1).t, "HOST_SYNC");
  await h.bridge.receive({ ...sync, t: "HOST_SYNC_RESULT", result: "SYNCED" });
}

test("shared USB fixtures validate; shared host vectors keep compact bytes and field order", () => {
  for (const message of usb) {
    if (message.t.startsWith("HOST_") && message.t !== "HOST_SYNC_RESULT") continue;
    assert.deepEqual(validateIncoming(message), message);
  }
  for (const message of radio.filter((m) => ["HOST_SYNC", "HOST_RADIO_TX"].includes(m.t))) {
    assert.equal(new TextDecoder().decode(encode(message)), `${JSON.stringify(message)}\n`);
  }
  assert.throws(() => encode({ ...tx, extra: true }), /INVALID_TX/);
  assert.throws(() => validateIncoming({ ...heartbeat, errors: -1 }), /INVALID_HEARTBEAT/);
  // Legacy HEARTBEAT stays valid; partial or malformed health fields are refused.
  const legacy = Object.fromEntries(Object.entries(heartbeat).filter(([key]) =>
    !["telemetry_dropped", "fw", "heap_free", "heap_min", "out_peak", "rxq_peak"].includes(key)));
  assert.deepEqual(validateIncoming(legacy), legacy);
  assert.throws(() => validateIncoming({ ...legacy, fw: "gw-12.3.0" }), /INVALID_ENVELOPE/);
  assert.throws(() => validateIncoming({ ...heartbeat, fw: "x".repeat(33) }), /INVALID_HEARTBEAT/);
  assert.throws(() => validateIncoming({ ...heartbeat, fw: 12 }), /INVALID_HEARTBEAT/);
  assert.throws(() => validateIncoming({ ...heartbeat, heap_min: -1 }), /INVALID_HEARTBEAT/);
  assert.throws(() => validateIncoming({ ...ready, v: 2 }), /INVALID_V2_ENVELOPE/);
  assert.throws(() => validateIncoming({ ...rx, duplicate: 1 }), /INVALID_RADIO_RX/);
});

test("FINAL V1 commands and ORIENTATION_LOCKED cross the normal USB envelopes strictly", () => {
  const final = fixtures("final-v1.jsonl");
  for (const [index, frame] of final.entries()) {
    if (["FINAL_ORIENT", "FINAL_GO", "FINAL_TREE"].includes(frame.t) ||
        (frame.t === "SYNC_STATE" && frame.phase === "FINAL")) {
      const envelope = { v: 1, t: "HOST_RADIO_TX", id: id(900 + index), frame };
      assert.equal(new TextDecoder().decode(encode(envelope)), `${JSON.stringify(envelope)}\n`);
      assert.throws(() => encode({ ...envelope, frame: { ...frame, extra: true } }), /INVALID_FINAL_FRAME/);
    }
    if (frame.t === "ORIENTATION_LOCKED") {
      const envelope = { ...rx, frame };
      assert.deepEqual(validateIncoming(envelope), envelope);
      assert.throws(() => validateIncoming({ ...envelope, frame: { ...frame, final_rev: 0 } }), /INVALID_FINAL_FRAME/);
    }
  }
  const legacySync = radio.find((frame) => frame.t === "SYNC_STATE");
  assert.doesNotThrow(() => encode({ v: 1, t: "HOST_RADIO_TX", id: id(999), frame: legacySync }));
});

test("activation V2 schemas remain exact beside the independent ordered SHAKE envelope", async () => {
  const vectors = fixtures("challenge-2-v2.jsonl");
  const command = vectors.find((frame) => frame.t === "HOST_RADIO_TX");
  const ack = vectors.find((frame) => frame.t === "RADIO_RX" && frame.frame.t === "RACE_ACK");
  assert.equal(new TextDecoder().decode(encode(command)), `${JSON.stringify(command)}\n`);
  const h = harness(), errors = [];
  const parser = new JsonLines((message) => h.bridge.receive(message), (error) => errors.push(error.message));
  await parser.push(text(`${JSON.stringify(ack)}\n`));
  assert.deepEqual(errors, []);
  assert.deepEqual((await h.queue.all())[0].body, ack);
  const shake = vectors.find((frame) => frame.t === "RADIO_RX" && frame.frame.t === "SHAKE");
  assert.equal(validateIncoming(shake), shake);
  for (const bad of [{ ...ack, r: 1 }, { ...ack, v: 1 }, { ...ack, frame: { ...ack.frame, q: 0 } },
    { ...shake, ms: undefined }]) {
    assert.throws(() => validateIncoming(bad));
  }
  assert.throws(() => encode({ ...command, v: 1 }));
  assert.throws(() => encode({ ...command, frame: { ...command.frame, to: "*" } }));
});

test("lost discovery replies get three bounded HOST_STATUS retries and no radio command", async () => {
  const h = harness();
  await h.bridge.receive(structuredClone(heartbeat));
  for (let index = 0; index < 12; index++) { await h.bridge.tick(); h.advance(3000); }
  assert.equal(h.sent.length, 3);
  assert.ok(h.sent.every((message) => message.t === "HOST_STATUS"));
  await h.bridge.receive(structuredClone(ready));
  await h.bridge.tick();
  assert.equal(h.sent.at(-1).t, "HOST_SYNC");
});

test("four PRESENCE frames traverse USB validation and parsing before bridge ingestion", async () => {
  const h = harness();
  const errors = [];
  const presence = radio.find((frame) => frame.t === "PRESENCE");
  assert.ok(presence);
  const envelopes = Array.from({ length: 4 }, (_, index) => ({ ...rx,
    frame: { ...presence, h: index.toString(16).padStart(16, "0") } }));
  const parser = new JsonLines((message) => h.bridge.receive(message), (error) => errors.push(error.message));
  const stream = text(envelopes.map((message) => JSON.stringify(message)).join("\n") + "\n");
  for (let offset = 0; offset < stream.length; offset += 7) await parser.push(stream.slice(offset, offset + 7));
  assert.deepEqual(errors, []);
  assert.equal(h.bridge.presence.size, 4);
  assert.equal((await h.queue.all()).length, 0);
  await h.bridge.drain();
  assert.equal(h.requests.length, 4);
  for (const [index, request] of h.requests.entries()) {
    assert.equal(request.path, "/api/quest/ingest/event");
    assert.equal(request.role, "quest_bridge");
    assert.deepEqual(request.body, envelopes[index]);
    assert.deepEqual(domain.validateFrame(request.body.frame), envelopes[index].frame);
  }
  assert.equal(h.bridge.presence.size, 0);
  assert.throws(() => validateIncoming({ ...rx, frame: { ...presence, t: "UNKNOWN" } }), /INVALID_RADIO_RX/);
});

test("USB parser handles arbitrary chunks, CRLF, ROM noise, oversized lines and recovery", async () => {
  const messages = [], errors = [];
  const parser = new JsonLines((m) => messages.push(m), (e) => errors.push(e.message));
  const stream = text(`ESP-ROM boot\n${"x".repeat(1025)}\n${JSON.stringify(ready)}\r\n${JSON.stringify(rx)}\n`);
  for (let offset = 0; offset < stream.length; offset += 7) await parser.push(stream.slice(offset, offset + 7));
  assert.deepEqual(messages, [ready, rx]);
  assert.equal(errors.length, 2);
  assert.ok(errors.includes("LINE_TOO_LONG"));
  await parser.push(text(` ${JSON.stringify(ready)}\n{"v":1,"t":"EVIL"}\n`));
  assert.equal(messages.length, 2);
  assert.equal(errors.length, 4);
  await parser.push(new Uint8Array([0xef, 0xbb, 0xbf, ...text(`${JSON.stringify(ready)}\n`)]));
  assert.equal(errors.length, 5);
});

test("queue/storage consumer errors propagate and never masquerade as a valid acquisition", async () => {
  const parser = new JsonLines(() => { throw new Error("IndexedDB full"); }, () => assert.fail("not a USB error"));
  await assert.rejects(parser.push(text(`${JSON.stringify(rx)}\n`)), /IndexedDB full/);
});

test("PocketBase auth rejects wrong roles; no credentials in URL or durable client storage", async () => {
  const calls = [];
  const token = `header.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url")}.signature`;
  const api = new PocketBase("https://example.invalid/", async (url, options) => {
    calls.push({ url, options });
    return Response.json({ token, record: { collectionName: "quest_users", role: "quest_admin" } });
  });

  await assert.rejects(api.login("quest_bridge", "a", "secret"), /quest_bridge requis/);
  assert.equal(api.tokens.size, 0);
  await api.login("quest_admin", "a", "secret");
  await api.request("/api/quest/admin/session", { role: "quest_admin", body: {}, key: id(5) });
  assert.equal(calls.at(-1).options.headers.Authorization, token);
  assert.equal(calls.at(-1).options.headers["Idempotency-Key"], id(5));
  assert.ok(!calls[0].url.includes("secret"));
  assert.equal(calls[0].options.redirect, "error");
  api.logout();
  assert.equal(api.tokens.size, 0);
  assert.throws(() => baseUrl("https://user:password@example.invalid"), /HTTPS/);
  assert.throws(() => baseUrl("http://remote.invalid"), /HTTPS/);
  assert.equal(baseUrl("http://localhost:8090/"), "http://localhost:8090");
});

test("a non-JSON success response remains an uncertain, retryable mutation", async () => {
  const api = new PocketBase("http://localhost:8090", async () => new Response("proxy truncated", { status: 200 }));
  await assert.rejects(api.request("/api/quest/admin/session", { body: {} }),
    (error) => error instanceof ApiError && error.retryable);
});

test("admin network retries reuse the same idempotency key, revision and body", async () => {
  const requests = [];
  const api = new PocketBase("http://localhost:8090", async (_, options) => {
    requests.push(options);
    return requests.length === 1 ? Response.json({ error: "TEMPORARY" }, { status: 503 }) : Response.json({ ok: true });
  });
  api.tokens.set("quest_admin", "memory");
  await api.mutate("/api/quest/admin/transition", { expected_phase_rev: 3, action: "start_game" }, id(9));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(requests[0].headers["Idempotency-Key"], requests[1].headers["Idempotency-Key"]);
});

test("no radio TX before matching HOST_SYNC_RESULT; reboot replays stable USB IDs", async () => {
  const h = harness();
  const original = h.api.request;
  h.api.request = async (path, options) => path.includes("outbox") ? (h.requests.push({ path }), { commands: [tx] }) : original(path, options);
  await h.bridge.tick();
  assert.equal(h.sent.length, 0);
  await h.bridge.receive(structuredClone(ready));
  await h.bridge.tick();
  assert.deepEqual(h.sent, [sync]);
  await h.bridge.receive({ ...sync, id: id(88), t: "HOST_SYNC_RESULT", result: "SYNCED" });
  await h.bridge.tick();
  assert.equal(h.sent.length, 1);
  await h.bridge.receive({ ...sync, t: "HOST_SYNC_RESULT", result: "SYNCED" });
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), tx);
  assert.equal(h.requests.at(-1).path, "/api/quest/bridge/outbox?limit=1&replay=1");
  h.bridge.detached();
  h.bridge.attach(h.transport);
  await synchronize(h);
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), tx);
});

test("USB QUEUED/driver ACKs are posted separately and never set business confirmation", async () => {
  const h = harness();
  await synchronize(h);
  h.bridge.pending = [tx];
  await h.bridge.tick();
  await h.bridge.receive({ v: 1, t: "RADIO_TX_RESULT", id: tx.id, result: "QUEUED" });
  await h.bridge.receive({ v: 1, t: "RADIO_TX_STATUS", id: tx.id, attempt: 1, result: "DRIVER_ACCEPTED" });
  assert.equal(h.bridge.history.length, 0);
  await h.bridge.receive({ v: 1, t: "RADIO_TX_STATUS", id: tx.id, attempt: 3, result: "DRIVER_ACCEPTED" });
  assert.equal(h.bridge.history[0].result, "DRIVER_ACCEPTED");
  await h.bridge.tick();
  const persisted = h.requests.filter((r) => r.path === "/api/quest/bridge/transport");
  assert.equal(persisted.length, 3);
  assert.equal(h.bridge.state.confirmed, undefined);
  assert.equal(h.bridge.state.pending, 0);
});

test("radio diagnostic correlates USB, operation and event tuple without exporting credentials or logs", async () => {
  const h = harness();
  await synchronize(h);
  const event = radio.find((frame) => frame.t === "EVENT_ACK" && frame.q === 2);
  h.bridge.pending = [{ ...tx, frame: event }];
  await h.bridge.tick();
  await h.bridge.receive({ v: 1, t: "RADIO_TX_STATUS", id: tx.id, attempt: 1, result: "DRIVER_ACCEPTED" });
  const diagnostic = h.bridge.diagnostics();
  assert.equal(diagnostic.recent[0].id, tx.id);
  assert.equal(diagnostic.recent[0].event, `${event.s}/${event.h}/${event.b}/${event.q}`);
  assert.equal(diagnostic.local.radioAttempts, 1);
  assert.equal(diagnostic.local.peakLocal, 1);
  assert.doesNotMatch(JSON.stringify(diagnostic), /memory-only|localhost|password|token|letter/i);
});

test("a failed final repetition does not hide an earlier driver acceptance", async () => {
  const h = harness();
  await synchronize(h);
  h.bridge.pending = [tx];
  await h.bridge.tick();
  await h.bridge.receive({ v: 1, t: "RADIO_TX_STATUS", id: tx.id, attempt: 1, result: "DRIVER_ACCEPTED" });
  await h.bridge.receive({ v: 1, t: "RADIO_TX_STATUS", id: tx.id, attempt: 3, result: "DRIVER_ERROR" });
  assert.equal(h.bridge.history[0].result, "DRIVER_ACCEPTED");
  assert.equal(h.bridge.metrics.driverErrors, 1);
  assert.equal(h.bridge.state.confirmed, undefined);
});

test("manual reboot uses the shared bounded V1 vector and the three-repetition transport", async () => {
  const reboot = fixtures("reboot-v1.jsonl")[0];
  const command = { ...tx, frame: reboot };
  assert.equal(new TextDecoder().decode(encode(command)), `${JSON.stringify(command)}\n`);
  assert.ok(text(JSON.stringify(reboot)).length <= 250);
  const h = harness();
  await synchronize(h);
  h.bridge.pending = [command];
  await h.bridge.tick();
  assert.equal(h.bridge.flight.attempts, 3);
  assert.equal(h.bridge.state.confirmed, undefined);
});

test("presence is coalesced, bounded, ephemeral and expires without replay or outbox ACK", async () => {
  const h = harness();
  const frame = radio.find((item) => item.t === "PRESENCE");
  for (let index = 0; index < 70; index++) {
    for (const q of [5, 6, 5]) await h.bridge.receive({ ...rx,
      frame: { ...frame, h: index.toString(16).padStart(16, "0"), q } });
  }
  assert.equal((await h.queue.all()).length, 0);
  assert.equal(h.bridge.presence.size, 70);
  await h.bridge.drain();
  assert.equal(h.requests.length, 20);
  assert.ok(h.requests.every((item) => item.body.frame.q === 6));
  h.advance(3001);
  await h.bridge.drain();
  assert.equal(h.requests.length, 20);
  h.bridge.detached();
  assert.equal(h.bridge.presence.size, 0);
});

test("Admin expires presence through periodic snapshots even without SSE", () => {
  const source = readFileSync(new URL("../../web/admin/app.mjs", import.meta.url), "utf8");
  assert.match(source, /setInterval\([\s\S]*nextRefresh = Date.now\(\) \+ \(admin\?\.race \? 1000 : 3000\);\s*await refresh\(\)/);
});

test("presence HTTP concurrency is bounded; failures never persist or retry old signals", async () => {
  const h = harness();
  const frame = radio.find((item) => item.t === "PRESENCE");
  let running = 0, peak = 0, offers = 0;
  h.api.request = async () => {
    offers++;
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    throw new ApiError(503, "OFFLINE");
  };
  for (let index = 0; index < 70; index++) await h.bridge.receive({ ...rx,
    frame: { ...frame, h: index.toString(16).padStart(16, "0") } });
  await h.bridge.drain();
  assert.equal(peak, 4);
  assert.equal(offers, 4);
  assert.equal((await h.queue.all()).length, 0);
  h.advance(3001);
  for (let index = 0; index < 4; index++) await h.bridge.drain();
  assert.equal(offers, 4);
  assert.equal(h.bridge.presence.size, 0);
});

test("RADIO_RX persists before posting; retries survive a new bridge and preserve event tuple", async () => {
  const h = harness();
  h.api.request = async () => { throw new ApiError(503, "UNAVAILABLE"); };
  await h.bridge.receive(rx);
  assert.equal((await h.queue.all()).length, 1);
  for (let i = 0; i < 5; i++) { await h.bridge.tick(); h.advance(20000); }
  const [item] = await h.queue.all();
  assert.equal(item.attempts, 5);
  assert.equal(item.blocked, true);
  assert.deepEqual(item.body, rx);
  const restarted = new Bridge(h.api, h.queue);
  await restarted.resume();
  const posted = [];
  h.api.request = async (path, options) => {
    posted.push({ path, options });
    return path.includes("snapshot") ? { session: null, host_sync: null } : { accepted: true, duplicate: true };
  };
  await restarted.tick();
  assert.equal((await h.queue.all()).length, 0);
  assert.deepEqual(posted.find((request) => request.path === "/api/quest/ingest/event").options.body, rx);
});

test("HTTP business rejection is explicit; foreign-origin queue never goes to another server", async () => {
  const h = harness();
  const original = h.api.request;
  h.api.request = async (path, options) => {
    if (path.includes("ingest")) throw new ApiError(422, "INVALID_EVENT");
    return original(path, options);
  };
  await h.bridge.receive(rx);
  await h.bridge.tick();
  assert.equal((await h.queue.all())[0].blocked, true);
  assert.ok(h.logs.some((entry) => entry.message.includes("INVALID_EVENT")));
  h.api.url = "https://other.invalid";
  await h.bridge.resume();
  const before = h.requests.length;
  await h.bridge.tick();
  assert.equal(h.requests.length, before);
  assert.equal(h.bridge.state.foreign, 1);
});

test("duplicate radio events are forwarded unchanged and application refusal is counted, not acknowledged locally", async () => {
  const h = harness();
  const posted = [];
  h.api.request = async (path, options) => {
    if (path.includes("snapshot")) return { session: null, host_sync: null };
    posted.push(options.body);
    return { accepted: false, duplicate: true };
  };
  await h.bridge.receive(rx);
  await h.bridge.receive({ ...rx, duplicate: true });
  await h.bridge.tick();
  assert.deepEqual(posted.map((m) => m.frame), [rx.frame, rx.frame]);
  assert.equal(h.bridge.state.refused, 2);
  assert.equal(h.sent.length, 0);
  assert.equal(h.bridge.state.pending, 0);
});

test("stale heartbeat/channel block TX; session change requires explicit matching sync; retries are bounded", async () => {
  const h = harness();
  await synchronize(h);
  h.bridge.pending = [tx];
  h.advance(7000);
  await h.bridge.tick();
  assert.equal(h.sent.filter((m) => m.t === "HOST_RADIO_TX").length, 0);
  await h.bridge.receive({ ...heartbeat, s: sync.s });
  h.bridge.ready.channel = 2;
  await h.bridge.tick();
  assert.ok(h.logs.some((entry) => entry.message.includes("Canal")));
  h.bridge.ready.channel = 1;
  h.bridge.ready.s = id(777);
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), { ...sync, from: id(777) });
  assert.equal(h.bridge.state.synced, false);
  const lost = harness();
  await lost.bridge.receive(structuredClone(ready));
  for (let i = 0; i < 5; i++) {
    await lost.bridge.receive(heartbeat);
    await lost.bridge.tick();
    lost.advance(3100);
  }
  assert.equal(lost.sent.filter((m) => m.t === "HOST_SYNC").length, 3);
});

test("lifecycle fixtures traverse USB and backend schemas; old session end is the only cross-session downlink", async () => {
  const [end, ack, change] = fixtures("session-lifecycle-v1.jsonl");
  assert.equal(new TextDecoder().decode(encode(change)), `${JSON.stringify(change)}\n`);
  assert.deepEqual(domain.validateFrame(ack), ack);
  assert.deepEqual(validateIncoming({ ...rx, frame: ack }).frame, ack);
  assert.throws(() => domain.validateFrame({ ...ack, id: "bad" }), /INVALID_EVENT/);
  const h = harness();
  await synchronize(h);
  const original = h.api.request;
  const command = { ...tx, frame: { ...end, s: id(888) } };
  h.api.request = (path, options) => path.includes("outbox") ? { commands: [command] } : original(path, options);
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), command);
  assert.equal(h.bridge.flight.attempts, 3);
});

test("new Admin bridge after reload during ENDING resumes the durable end command under the same IDs", async () => {
  const [end] = fixtures("session-lifecycle-v1.jsonl");
  const h = harness();
  const command = { ...tx, frame: end };
  h.api.request = async (path) => path.includes("snapshot") ?
    { session: { session_id: sync.s, phase: "ENDING" }, host_sync: sync } :
    path.includes("outbox") ? { commands: [command] } : { accepted: true };
  await synchronize(h);
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), command);
  h.bridge.detached();
  h.bridge = new Bridge(h.api, h.queue, { now: () => 10000, random: () => .5, uuid: () => id(555) });
  h.bridge.attach(h.transport);
  await synchronize(h);
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), command);
});

test("new Admin bridge authorizes A to B explicitly before delivering old-session recovery", async () => {
  const [end, , change] = fixtures("session-lifecycle-v1.jsonl");
  const { from, ...desired } = change;
  const h = harness();
  h.api.request = async (path) => path.includes("snapshot") ?
    { session: { session_id: desired.s, phase: "REGISTRATION" }, host_sync: desired } :
    path.includes("outbox") ? { commands: [{ ...tx, frame: end }] } : { accepted: true };
  await h.bridge.receive({ ...ready, s: from });
  await h.bridge.tick();
  assert.deepEqual(h.sent.at(-1), change);
  assert.equal(h.bridge.state.synced, false);
  await h.bridge.receive({ ...desired, t: "HOST_SYNC_RESULT", result: "SYNCED" });
  await h.bridge.tick();
  assert.equal(h.bridge.state.synced, true);
  assert.deepEqual(h.sent.at(-1).frame, end);
});

test("disconnect while an HTTP outbox read is pending cannot emit onto the new connection", async () => {
  const h = harness();
  await synchronize(h);
  let resolve;
  h.api.request = () => new Promise((done) => { resolve = done; });
  const ticking = h.bridge.tick();
  while (!resolve) await new Promise((done) => setImmediate(done));
  h.bridge.detached();
  h.bridge.attach(h.transport);
  resolve({ commands: [tx] });
  await ticking;
  assert.equal(h.sent.filter((m) => m.t === "HOST_RADIO_TX").length, 0);
});

test("Gateway reboot during outbox fetch invalidates the old sync before sending", async () => {
  const h = harness();
  await synchronize(h);
  let resolve;
  h.api.request = () => new Promise((done) => { resolve = done; });
  const ticking = h.bridge.tick();
  while (!resolve) await new Promise((done) => setImmediate(done));
  await h.bridge.receive({ ...ready, b: "1111222233334444" });
  resolve({ commands: [tx] });
  await ticking;
  assert.equal(h.bridge.state.synced, false);
  assert.equal(h.sent.filter((m) => m.t === "HOST_RADIO_TX").length, 0);
});

test("outbox session change cannot emit a different session under the current HOST_SYNC", async () => {
  const h = harness();
  await synchronize(h);
  h.api.request = async () => ({ commands: [{ ...tx, frame: { ...tx.frame, s: id(444) } }] });
  await h.bridge.tick();
  assert.equal(h.sent.filter((m) => m.t === "HOST_RADIO_TX").length, 0);
  assert.ok(h.logs.some((entry) => entry.message.includes("autre session")));
});

test("WebSerial mock opens 921600 by default, 115200 rollback on demand, processes chunks and reopens authorized port", async () => {
  const messages = [], errors = [], writes = [];
  let input, options, closed = 0, requests = 0;
  const makePort = () => ({
    open: async (value) => { options = value; },
    readable: new ReadableStream({ start(controller) { input = controller; } }),
    writable: new WritableStream({ write(value) { writes.push(new TextDecoder().decode(value)); } }),
    close: async () => { closed++; },
  });
  let port = makePort();
  const serial = { requestPort: async () => { requests++; return port; }, getPorts: async () => [port] };
  const transport = new WebSerialTransport(serial, (message) => messages.push(message),
    (error) => errors.push(error), () => {});
  await transport.open();
  assert.equal(options.baudRate, 921600);
  input.enqueue(text(`${JSON.stringify(ready)}\n`));
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(messages, [ready]);
  await transport.send(sync);
  await transport.close();
  assert.equal(closed, 1);
  assert.equal(port.readable.locked, false);
  assert.equal(port.writable.locked, false);
  assert.equal(writes[0], '{"v":1,"t":"HOST_STATUS"}\n');
  port = makePort();
  await transport.open(true);
  assert.equal(requests, 1);
  await transport.close();
  assert.equal(errors.length, 0);
  port = makePort();
  const rollback = new WebSerialTransport(serial, () => {}, (error) => errors.push(error), () => {}, { baudRate: 115200 });
  await rollback.open();
  assert.equal(options.baudRate, 115200);
  assert.equal(rollback.diagnostics().baud_rate, 115200);
  await rollback.close();
  assert.throws(() => new WebSerialTransport(serial, () => {}, () => {}, () => {}, { baudRate: 57600 }), /non supporté/);
});

test("WebSerial unplug reports failure and frees the port without an optimistic reconnect", async () => {
  let input, closed = 0, detached = 0;
  const errors = [];
  const port = {
    open: async () => {},
    readable: new ReadableStream({ start(controller) { input = controller; } }),
    writable: new WritableStream(),
    close: async () => { closed++; },
  };
  const transport = new WebSerialTransport({ requestPort: async () => port }, () => {},
    (error) => errors.push(error.message), () => { detached++; });
  await transport.open();
  input.error(new Error("USB unplugged"));
  await transport.reading;
  assert.equal(closed, 1);
  assert.equal(detached, 1);
  assert.deepEqual(errors, ["USB unplugged"]);
  assert.equal(transport.port, null);
  assert.equal(port.writable.locked, false);
  assert.match(transport.diagnostics().closes[0].reason, /^read_error: Error USB unplugged/);
});

test("a WebSerial handler exception is counted and reported but never closes the port", async () => {
  let input, closed = 0;
  const handled = [], errors = [];
  const port = { open: async () => {}, close: async () => { closed++; },
    readable: new ReadableStream({ start(controller) { input = controller; } }), writable: new WritableStream() };
  const transport = new WebSerialTransport({ requestPort: async () => port }, async (message) => {
    if (message.t === "HEARTBEAT") throw new Error("handler bug");
    handled.push(message.t);
  }, (error) => errors.push(error.message), () => {});
  await transport.open();
  input.enqueue(text(`${JSON.stringify(heartbeat)}\n${JSON.stringify(ready)}\n`));
  for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
  assert.deepEqual(handled, ["GATEWAY_READY"], "the following line is still processed");
  assert.equal(closed, 0);
  assert.ok(transport.port);
  assert.equal(transport.diagnostics().handlerErrors, 1);
  assert.ok(errors.some((message) => /handler bug/.test(message)));
  await transport.close();
  assert.equal(transport.diagnostics().closes.at(-1).reason, "operator");
});

test("a stalled USB write times out instead of holding the bridge indefinitely", async () => {
  let aborted = false;
  const transport = new WebSerialTransport({}, () => {}, () => {}, () => {});
  transport.port = {};
  transport.writer = { write: () => new Promise(() => {}), abort: async () => { aborted = true; } };
  const at = Date.now();
  await assert.rejects(transport.send({ v: 1, t: "HOST_STATUS" }), /Timeout ecriture USB/);
  assert.ok(Date.now() - at >= 2900 && Date.now() - at < 5000);
  assert.equal(aborted, true);
  await assert.rejects(transport.send({ v: 1, t: "HOST_STATUS" }), /reconnecter/);
});

// Web Serial close(): rejects while a stream is locked, otherwise cancels/aborts both streams first;
// a native WritableStream abort waits for the in-flight write to settle.
function nativePort({ failures = 0, stallFrom = Infinity } = {}) {
  let input, writes = 0, releaseWrite;
  const state = { closeCalls: 0, closed: false, aborted: false };
  const port = {
    open: async () => {},
    readable: new ReadableStream({ start(controller) { input = controller; } }),
    writable: new WritableStream({
      write: () => (++writes >= stallFrom ? new Promise((resolve) => { releaseWrite = resolve; }) : undefined),
      abort: () => { state.aborted = true; },
    }),
    async close() {
      state.closeCalls++;
      if (port.readable.locked || port.writable.locked) throw new Error("InvalidStateError: locked stream");
      if (state.closeCalls <= failures) throw new Error("Cannot close a busy port");
      await Promise.all([port.readable.cancel(), port.writable.abort()]);
      state.closed = true;
    },
  };
  return { port, state, input: () => input, releaseWrite: () => releaseWrite() };
}

test("a rejected port.close keeps the port handle, refuses reuse and closes on retry", async () => {
  const native = nativePort({ failures: 1 }), errors = [], closes = [];
  const transport = new WebSerialTransport({ requestPort: async () => native.port }, () => {},
    (error) => errors.push(error.message), (confirmed) => closes.push(confirmed));
  await transport.open();
  assert.equal(await transport.close(), false);
  assert.equal(transport.port, native.port, "never reported closed while the OS may hold it");
  assert.equal(transport.diagnostics().close_state, "close_failed");
  assert.deepEqual(closes, [false]);
  assert.equal(native.port.readable.locked || native.port.writable.locked, false, "stream locks released");
  assert.ok(errors.some((message) => /Cannot close a busy port/.test(message) && message.includes(CLOSE_RECOVERY)));
  await assert.rejects(transport.send(sync), /reconnecter/);
  await assert.rejects(transport.open(), (error) => error.message === CLOSE_RECOVERY);
  assert.equal(await transport.close(), true);
  assert.equal(native.state.closeCalls, 2, "the retry reaches the native close again");
  assert.equal(native.state.closed, true);
  assert.equal(transport.port, null);
  assert.deepEqual(closes, [false, true]);
  assert.equal(transport.diagnostics().closeAttempts, 2);
});

test("a stalled native write keeps the close pending until the write settles, without a second close", async () => {
  const native = nativePort({ stallFrom: 2 }), errors = [], closes = [];
  const transport = new WebSerialTransport({ requestPort: async () => native.port }, () => {},
    (error) => errors.push(error.message), (confirmed) => closes.push(confirmed), { closeTimeoutMs: 100 });
  await transport.open();
  await assert.rejects(transport.send(sync), /Timeout ecriture USB/);
  assert.equal(native.state.aborted, false, "a real WritableStream abort waits for the in-flight write");
  assert.equal(await transport.close(), false);
  assert.equal(transport.diagnostics().close_state, "close_pending");
  assert.equal(transport.port, native.port);
  assert.equal(native.port.writable.locked, false);
  assert.equal(await transport.close(), false);
  assert.equal(native.state.closeCalls, 1, "a pending native close is awaited again, never duplicated");
  assert.deepEqual(closes, [false, false]);
  assert.ok(errors.some((message) => /non confirmée après 100 ms/.test(message)));
  native.releaseWrite();
  for (let i = 0; i < 20 && transport.port; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(native.state.aborted, true);
  assert.equal(native.state.closed, true);
  assert.equal(transport.port, null);
  assert.deepEqual(closes, [false, false, true], "late confirmation frees the port exactly once");
  assert.equal(transport.diagnostics().closes.at(-1).reason, "close_confirmed_late");
});

test("simulator emits real V1 RX envelopes, but never creates a business EVENT_ACK", async () => {
  const received = [], errors = [];
  const simulator = new GatewaySimulator((message) => received.push(message),
    (error) => errors.push(error), () => {}, { count: 5 });
  try {
    await simulator.open();
    await simulator.send(sync);
    const hellos = received.filter((m) => m.t === "RADIO_RX");
    assert.equal(hellos.length, 5);
    assert.equal(new Set(hellos.map((m) => m.frame.h)).size, 5);
    assert.equal(hellos.every((m) => m.frame.t === "HELLO"), true);
    const hello = hellos[0].frame;
    await simulator.send({ v: 1, t: "HOST_RADIO_TX", id: id(98), frame: {
      v: 1, t: "HELLO_ACK", id: id(99), s: sync.s, to: hello.h, b: hello.b, q: hello.q, accepted: true,
    } });
    assert.ok(received.some((m) => m.frame?.t === "SYNC_REQUEST"));
    assert.equal(received.some((m) => m.frame?.t === "EVENT_ACK"), false);
    assert.equal(errors.length, 0);
  } finally { await simulator.close(); }
});

test("five simulated Buddies traverse registration, assignment and start using shared backend domain frames", async () => {
  const h = harness(), devices = new Map(), outbox = [];
  let sequence = 5000, phase = "REGISTRATION", revision = 0;
  const uuid = () => id(++sequence);
  const enqueue = (frame) => outbox.push({ v: 1, t: "HOST_RADIO_TX", id: uuid(), frame });
  h.api.request = async (path, options) => {
    if (path.includes("snapshot")) return {
      session: { session_id: sync.s, phase, assignment_rev: revision }, host_sync: sync,
    };
    if (path.includes("outbox")) return { commands: outbox.splice(0) };
    if (path.includes("transport")) return { acknowledged: true };
    const frame = domain.validateFrame(options.body.frame);
    if (frame.t === "HELLO") {
      devices.set(frame.h, { assignment: 0, start: 0 });
      enqueue(domain.makeHelloAck(frame, true, uuid()));
    } else if (frame.t === "SYNC_REQUEST") {
      enqueue(domain.syncState({ session_uuid: sync.s, phase, assignment_rev: revision }, frame, uuid()));
    } else {
      assert.equal(frame.rev, revision);
      if (frame.t === "ASSIGN_ACK") devices.get(frame.h).assignment = frame.rev;
      if (frame.t === "GAME_START_ACK") devices.get(frame.h).start = frame.rev;
      enqueue(domain.makeEventAck(frame, true));
    }
    return { accepted: true };
  };
  const simulator = new GatewaySimulator((m) => h.bridge.receive(m), (error) => { throw error; },
    () => h.bridge.detached(), { count: 5, uuid });
  h.bridge.attach(simulator);
  const pumpUntil = async (predicate) => {
    for (let i = 0; i < 200; i++) {
      h.advance(500);
      if (i % 4 === 0) await simulator.pulse();
      await h.bridge.tick();
      if (predicate()) return;
    }
    assert.fail(`Scenario blocked: ${JSON.stringify(h.logs.slice(-5))}`);
  };
  try {
    await simulator.open();
    await pumpUntil(() => devices.size === 5 && simulator.devices.every((d) => d.registered));
    const plan = domain.makeAssignmentPlan(sync.s, [...devices.keys()]);
    assert.equal(plan.teams.length, 1);
    phase = "ASSIGNMENT";
    revision = 1;
    for (const assignment of plan.assignments) enqueue(domain.makeAssignmentFrame(sync.s, revision, assignment, uuid()));
    await pumpUntil(() => [...devices.values()].every((device) => device.assignment === 1));
    assert.ok(domain.assignmentsReady(5, [...devices.values()].filter((device) => device.assignment === 1).length));
    phase = "STARTED";
    enqueue(domain.makeGameStartFrame(sync.s, revision, uuid()));
    await pumpUntil(() => [...devices.values()].every((device) => device.start === 1));
    assert.equal([...devices.values()].filter((device) => device.start === 1).length, 5);
    assert.equal(h.bridge.state.refused, 0);
  } finally { await simulator.close(); }
});

test("PocketBase native SSE resubscribes on PB_CONNECT and refreshes on invalidation", async () => {
  const listeners = new Map(), requests = [], statuses = [];
  let invalidations = 0, closed = false;
  const source = { addEventListener: (type, callback) => listeners.set(type, callback),
    close: () => { closed = true; } };
  const realtime = new Realtime({ url: "https://pb.invalid", request: async (...args) => requests.push(args) },
    () => invalidations++, (status) => statuses.push(status), () => source);
  listeners.get("PB_CONNECT")({ data: JSON.stringify({ clientId: "one" }) });
  await new Promise((done) => setImmediate(done));
  listeners.get("PB_CONNECT")({ data: JSON.stringify({ clientId: "two" }) });
  await new Promise((done) => setImmediate(done));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1][1].body.subscriptions, ["quest/public"]);
  listeners.get("update")();
  assert.equal(invalidations, 3);
  source.onerror();
  assert.ok(statuses.at(-1).includes("snapshots"));
  realtime.close();
  assert.equal(closed, true);
});

test("jitter remains bounded and input queue is explicitly capped", async () => {
  assert.equal(retryDelay(0, () => 0), 320);
  assert.equal(retryDelay(10, () => 1), 9600);
  const queue = new MemoryQueue();
  for (let n = 0; n < 512; n++) await queue.add({ id: id(n) });
  await assert.rejects(queue.add({ id: id(513) }), /pleine/);
});
