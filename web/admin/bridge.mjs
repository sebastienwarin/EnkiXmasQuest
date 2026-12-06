import { ApiError, leaseLost, retryDelay, serverCode } from "./api.mjs";
import { OrderedLane } from "./ordered.mjs";
import { QUEUE_LIMIT } from "./queue.mjs";

// Local durable slots kept for ordered SHAKE lines only.
const SHAKE_RESERVE = 64;
// Further slots kept for race-critical lines (RACE_ACK, TX results/status) over other durable events.
const RACE_RESERVE = 64;
export function queueLimit(message) {
  if (message.t !== "RADIO_RX" || message.frame.t === "RACE_ACK") return QUEUE_LIMIT - SHAKE_RESERVE;
  return QUEUE_LIMIT - SHAKE_RESERVE - RACE_RESERVE;
}
// Quick, jittered re-probes after an unqualified clock reply before returning to the 2 s cadence.
const CLOCK_QUICK_RETRIES = 3;

// Codes for which only an operator (or the end of a duel) can unblock ownership.
const LEASE_BLOCKING = ["BRIDGE_LEASE_CONFLICT", "EPOCH_REUSE_FORBIDDEN", "CURSOR_CONFLICT",
  "CAPABILITIES_CHANGED", "INVALID_EPOCH", "LOCAL"];
const HEALTH_TIMEOUT_MS = 5000;
const TICK_GAP_MS = 5000;
const FAILURE_REMINDER_MS = 60000;
const CONTROL_STAGES = { snapshot: "Snapshot PocketBase", gateway: "Controle Gateway",
  outbox: "Outbox PocketBase", usb: "Envoi USB" };

export class Bridge {
  constructor(api, queue, { log = () => {}, changed = () => {}, now = Date.now,
    random = Math.random, uuid = () => crypto.randomUUID(), locks = globalThis.navigator?.locks } = {}) {
    Object.assign(this, { api, queue, log, changed, now, random, uuid, locks });
    this.ordered = new OrderedLane(this);
    this.state = { connected: false, synced: false, pending: 0, rejected: 0, foreign: 0,
      lastHeartbeat: 0, heartbeat: null, latency: null, backendAt: 0, commands: 0, refused: 0 };
    this.pending = [];
    this.history = [];
    this.presence = new Map();
    this.metrics = { offers: 0, transmissions: 0, radioAttempts: 0, driverErrors: 0,
      timeouts: 0, peakLocal: 0, coalesced: 0, queueFull: 0 };
    this.durableKeys = new Map();
    this.clock = { probes: 0, replies: 0, accepted: 0, unqualified: 0, failed: 0, retries: 0,
      consecutive: 0, inFlight: false, lastRejection: null, lastWindowMs: null, sentAt: null,
      probeStartedAt: null, lastAcceptedWindowMs: null, lastPathMs: null, budgetMs: null };
    this.replay = true;
    this.nextSnapshot = 0;
    this.nextOutbox = 0;
    this.nextSend = 0;
    this.generation = 0;
    this.instanceId = this.uuid();
    this.nextRace = 0;
    this.nextCaps = 0;
    this.statusAttempts = 0;
    this.nextStatus = 0;
    this.draining = new Set();
    this.timings = {};
    this.http = {};
    this.httpTotal = { inFlight: 0, peak: 0, started: 0, failed: 0 };
    this.cadence = {};
    this.helloAcquired = new Map();
    this.presenceMetrics = { received: 0, coalesced: 0, ignored: 0, capacityDropped: 0,
      sent: 0, accepted: 0, duplicate: 0, refused: 0, expired: 0, cleared: 0, failed: 0 };
    this.lease = { state: "idle", code: null, message: null, since: this.now(), attempts: 0, next: 0,
      renewedAt: null, healthFailures: 0, healthError: null, staleHealth: 0,
      losses: 0, recoveries: 0, connects: 0 };
    this.requalification = { count: 0, last: null, at: null, tickGaps: 0, maxTickGapMs: 0 };
    this.lastTickAt = null;
    this.failures = {};
    this.failureTotals = { episodes: 0, suppressed: 0, recovered: 0 };
  }

  // Repeated background failure (e.g. network cut): first occurrence, one reminder per minute, then recovery.
  failure(key, message) {
    const now = this.now();
    const entry = this.failures[key];
    if (!entry) {
      this.failures[key] = { since: now, count: 1, message, loggedAt: now, suppressed: 0 };
      this.failureTotals.episodes++;
      this.log("error", message);
      return;
    }
    entry.count++;
    entry.message = message;
    if (now - entry.loggedAt >= FAILURE_REMINDER_MS) {
      entry.loggedAt = now;
      this.log("error", `${message} — toujours en echec (${entry.count} essais en ${Math.round((now - entry.since) / 1000)} s)`);
    } else {
      entry.suppressed++;
      this.failureTotals.suppressed++;
    }
  }

  recovered(key, label) {
    const entry = this.failures[key];
    if (!entry) return;
    delete this.failures[key];
    this.failureTotals.recovered++;
    this.log("info", `${label} retabli apres ${entry.count} echec(s) en ${Math.round((this.now() - entry.since) / 1000)} s`);
  }

  resetLease() {
    this.raceConnection = null;
    this.raceProbe = null;
    Object.assign(this.lease, { state: "idle", code: null, message: null, since: this.now(),
      attempts: 0, next: 0, healthFailures: 0, healthError: null });
  }

  raceCurrent(connection, generation) {
    return generation === this.generation && connection === this.raceConnection &&
      connection?.gb === this.ready?.b && connection?.session_id === this.snapshot?.session?.session_id &&
      this.snapshot?.session?.phase === "SEQUENCE" && this.state.synced;
  }

  // Server said our ownership is gone: drop the connection and let raceControl re-prove it.
  leaseLost(code = "BRIDGE_LEASE_CONFLICT", context = "") {
    this.raceConnection = null;
    this.raceProbe = null;
    this.nextRace = 0;
    if (this.lease.state === "recovering" || this.lease.state === "blocked") return;
    this.lease.losses++;
    Object.assign(this.lease, { state: "recovering", code, message: context || null,
      since: this.now(), attempts: 0, next: this.now() + retryDelay(0, this.random) });
    this.log("error", `Bail Race perdu (${code}${context ? `, ${context}` : ""}) : reconnexion automatique, aucune action metier rejouee`);
  }

  leaseFailed(error) {
    const code = serverCode(error) || (error instanceof ApiError ?
      (error.status === 0 ? "NETWORK" : `HTTP_${error.status}`) : "LOCAL");
    const blocking = LEASE_BLOCKING.includes(code) || (error instanceof ApiError && !error.retryable &&
      error.status !== 401);
    const state = blocking ? "blocked" : "recovering";
    this.lease.attempts++;
    // Bounded backoff with jitter; blocked states keep a slow server re-check (e.g. after a duel ends).
    this.lease.next = this.now() + (blocking ? Math.round(15000 * (0.8 + this.random() * 0.4)) :
      retryDelay(this.lease.attempts, this.random));
    if (this.lease.state !== state || this.lease.code !== code) {
      Object.assign(this.lease, { state, code, message: error.message, since: this.now() });
      this.log("error", blocking ?
        `Bail Race refuse (${code}) : intervention operateur requise — ${error.message}` :
        `Bail Race non obtenu (${code}) : nouvel essai automatique — ${error.message}`);
    } else this.lease.message = error.message;
  }

  leaseConnected() {
    const recovered = this.lease.state === "recovering" || this.lease.state === "blocked";
    this.lease.connects++;
    if (recovered) this.lease.recoveries++;
    Object.assign(this.lease, { state: "connected", code: null, message: null, since: this.now(),
      attempts: 0, next: 0, healthFailures: 0, healthError: null });
    if (recovered) this.log("info", "Bail Race retabli : requalification sante et horloge en cours, aucune action rejouee");
  }

  // Foreground, network return or suspended timers: ask the server again instead of trusting local state.
  requalify(reason) {
    this.requalification.count++;
    this.requalification.last = reason;
    this.requalification.at = this.now();
    this.nextSnapshot = 0;
    this.nextOutbox = 0;
    this.nextRace = 0;
    if (this.lease.state !== "connected") this.lease.next = 0;
    this.changed();
  }

  observe(name, value) {
    const metric = this.timings[name] ||= { count: 0, max: 0, samples: [] };
    metric.count++;
    metric.max = Math.max(metric.max, value);
    metric.samples.push(value);
    if (metric.samples.length > 128) metric.samples.shift();
  }

  clearPresence() {
    this.presenceMetrics.cleared += this.presence.size;
    this.presence.clear();
    this.helloAcquired.clear();
  }

  async request(category, path, options = {}, queuedAt) {
    const at = this.now();
    if (queuedAt !== undefined) this.observe(`${category}_wait_ms`, Math.max(0, at - queuedAt));
    const metric = this.http[category] ||= { started: 0, completed: 0, inFlight: 0,
      peak: 0, failed: 0, failures: {}, lastFailure: null };
    metric.started++;
    metric.peak = Math.max(metric.peak, ++metric.inFlight);
    this.httpTotal.started++;
    this.httpTotal.peak = Math.max(this.httpTotal.peak, ++this.httpTotal.inFlight);
    try {
      return await this.api.request(path, { ...options, observe: (timing) => {
        this.observe(`${category}_fetch_ms`, timing.fetch_ms);
        this.observe(`${category}_response_ms`, timing.duration_ms);
      } });
    } catch (error) {
      metric.failed++;
      this.httpTotal.failed++;
      const kind = ["http", "timeout", "abort", "csp", "client", "response", "network"]
        .includes(error.details?.kind) ? error.details.kind : error instanceof ApiError ? "api" : "unknown";
      metric.failures[kind] = (metric.failures[kind] || 0) + 1;
      metric.lastFailure = { at: this.now(), kind, httpStatus: error.details?.httpStatus ??
        (error instanceof ApiError && error.status > 0 ? error.status : null),
        timeoutSource: error.details?.timeoutSource ?? null,
        online: error.details?.online ?? null };
      throw error;
    } finally {
      metric.inFlight--;
      this.httpTotal.inFlight--;
      metric.completed++;
      this.observe(`${category}_round_trip_ms`, Math.max(0, this.now() - at));
    }
  }

  async runDrain(name, action) {
    if (this.draining.has(name)) return;
    this.draining.add(name);
    const at = this.now();
    try { await action(); }
    finally {
      this.observe(`${name}_drain_ms`, Math.max(0, this.now() - at));
      this.draining.delete(name);
    }
  }

  attach(transport) {
    this.clearPresence();
    this.generation++;
    this.transport = transport;
    this.ready = null;
    this.caps = null;
    this.resetLease();
    this.raceConnection = null;
    this.raceStatus = null;
    this.raceProbe = null;
    this.nextCaps = 0;
    this.statusAttempts = 0;
    this.nextStatus = 0;
    this.sync = null;
    this.flight = null;
    this.pending = [];
    this.replay = true;
    this.state.connected = true;
    this.state.synced = false;
    this.state.lastHeartbeat = 0;
    this.state.heartbeat = null;
    this.syncAttempts = 0;
    this.syncExhausted = false;
    this.nextSnapshot = 0;
    this.nextOutbox = 0;
    this.nextSend = 0;
    this.changed();
  }

  detached() {
    this.clearPresence();
    this.generation++;
    this.state.connected = false;
    this.state.synced = false;
    this.transport = null;
    this.resetLease();
    this.raceConnection = null;
    this.raceStatus = null;
    this.raceProbe = null;
    this.pending = [];
    this.flight = null;
    this.log("error", "Gateway liberee/deconnectee : aucune acquisition radio garantie");
    this.changed();
  }

  async receive(message) {
    const now = this.now();
    const category = message.t === "RADIO_RX" ? message.frame.t : message.t;
    if (["HELLO", "PRESENCE", "ASSIGN_ACK", "GAME_START_ACK", "CELEBRATE_ACK", "RACE_ACK",
      "SESSION_END_ACK", "ORIENTATION_LOCKED", "SHAKE", "RADIO_TX_RESULT", "RADIO_TX_STATUS"].includes(category)) {
      const metric = this.cadence[category] ||= { received: 0, firstAt: now, lastAt: null };
      if (metric.lastAt !== null) this.observe(`${category}_gap_ms`, Math.max(0, now - metric.lastAt));
      metric.received++;
      metric.lastAt = now;
    }
    switch (message.t) {
      case "GATEWAY_READY": {
        const reset = !this.ready || this.ready.b !== message.b;
        this.ready = message;
        this.statusAttempts = 0;
        this.state.lastHeartbeat = now;
        if (reset) {
          this.clearPresence();
          this.caps = null;
          this.resetLease();
          this.raceConnection = null;
          this.raceStatus = null;
          this.raceProbe = null;
          this.nextCaps = 0;
          this.generation++;
          this.state.synced = false;
          this.sync = null;
          this.syncAttempts = 0;
          this.syncExhausted = false;
          this.pending = [];
          this.flight = null;
          this.replay = true;
          this.nextSnapshot = 0;
          this.nextOutbox = 0;
          this.nextSend = 0;
          this.log("info", `Gateway prete, boot ${message.b}, canal ${message.channel}`);
        }
        break;
      }
      case "HEARTBEAT":
        this.state.heartbeat = message;
        this.state.lastHeartbeat = now;
        if (this.ready && (this.ready.b !== message.b ||
            (this.state.synced && message.s !== this.snapshot?.session?.session_id))) {
          this.generation++;
          this.ready = null;
          this.resetLease();
          this.raceStatus = null;
          this.statusAttempts = 0;
          this.nextStatus = 0;
          this.state.synced = false;
          await this.transport.send({ v: 1, t: "HOST_STATUS" });
        }
        break;
      case "HOST_SYNC_RESULT":
        if (this.sync && message.id === this.sync.id && message.s === this.sync.s &&
            message.channel === this.sync.channel && message.result === "SYNCED") {
          this.state.synced = true;
          this.ready.s = message.s;
          this.state.latency = now - this.syncAt;
          this.log("info", `HOST_SYNC confirme pour ${message.s}`);
        } else this.log("error", "HOST_SYNC_RESULT inattendu, ignore");
        break;
      case "GATEWAY_CAPS":
        if (message.b === this.ready?.b) this.caps = message;
        break;
      case "RACE_RX_STATUS":
        if (message.gb === this.ready?.b) {
          this.raceStatus = { body: message, at: now };
          // Serial events keep arriving when background timers are throttled.
          if (this.raceConnection) this.renewLease().catch(() => {});
        }
        break;
      case "CLOCK_REPLY":
        if (this.raceConnection && message.gb === this.raceConnection.gb && message.id === this.raceProbe) {
          this.raceProbe = null;
          this.clock.replies++;
          if (this.clock.sentAt != null) this.observe("clock_usb_ms", Math.max(0, now - this.clock.sentAt));
          // Never await HTTP in the serial read loop: following lines would wait behind it.
          this.clockPending = this.postClock(this.raceConnection, this.generation, message);
        }
        break;
      case "RADIO_RX":
      case "RX_GAP":
      case "RADIO_TX_RESULT":
      case "RADIO_TX_STATUS":
        if (message.t === "RX_GAP" || (message.t === "RADIO_RX" && message.frame.t === "SHAKE")) {
          await this.ordered.retain(message);
          break;
        }
        if (message.t === "RADIO_RX" && message.frame.t === "PRESENCE") {
          this.presenceMetrics.received++;
          const key = `${message.frame.s}:${message.frame.h}`;
          const previous = this.presence.get(key);
          if ((!previous || previous.body.frame.b !== message.frame.b ||
              previous.body.frame.q < message.frame.q) && (previous || this.presence.size < 70)) {
            if (previous) this.presenceMetrics.coalesced++;
            this.presence.set(key, { body: message, at: now });
          } else if (!previous) this.presenceMetrics.capacityDropped++;
          else this.presenceMetrics.ignored++;
          break;
        }
        // TX results/status are never coalesced: driver_accepted is only sticky once processed.
        const durableKey = message.t === "RADIO_RX" ? JSON.stringify(message) : null;
        if (durableKey && this.durableKeys.has(durableKey)) {
          // Identical line still waiting locally: the pending copy requests the same idempotent outcome.
          this.metrics.coalesced++;
          break;
        }
        this.lastCreated = Math.max(now, (this.lastCreated || 0) + 0.01);
        const id = this.uuid();
        try {
          await this.queue.add({ id, ...(durableKey ? { key: durableKey } : {}), target: this.api.url,
            path: message.t === "RADIO_RX" ? "/api/quest/ingest/event" : "/api/quest/bridge/transport",
            body: message, created: this.lastCreated, attempts: 0, next: 0, blocked: false },
          queueLimit(message));
        } catch (error) {
          if (error?.code !== "QUEUE_FULL") throw error;
          // Buddies retransmit unacknowledged events and the outbox re-offers unconfirmed
          // commands, so this loss is recoverable; it is counted, never silent.
          this.metrics.queueFull++;
          this.failure("queue_full", `${error.message} (${message.t === "RADIO_RX" ? message.frame.t : message.t})`);
          break;
        }
        if (durableKey) this.durableKeys.set(durableKey, id);
        if (message.t !== "RADIO_RX") this.transportResult(message);
        break;
      case "TRANSPORT_ERROR":
        this.log("error", `USB/radio ${message.code}${message.id ? ` (${message.id})` : ""}`);
        if (message.id === this.flight?.command.id) this.finishFlight(message.code);
        break;
      default:
        this.log("info", `${message.t} : ${JSON.stringify(message)}`);
    }
    this.changed();
  }

  transportResult(message) {
    if (message.t === "RADIO_TX_STATUS") this.metrics.radioAttempts++;
    if (message.result === "DRIVER_ERROR") this.metrics.driverErrors++;
    this.log(message.result === "DRIVER_ERROR" ? "error" : "transport",
      `${message.t} ${message.id} : ${message.result}${message.attempt ? ` #${message.attempt}` : ""} (pas ACK metier)`);
    if (message.id !== this.flight?.command.id) return;
    if (message.t === "RADIO_TX_STATUS" && message.result === "DRIVER_ACCEPTED") {
      this.flight.driverAccepted = true;
    }
    if (message.t === "RADIO_TX_RESULT") {
      this.state.latency = this.now() - this.flight.at;
      if (message.result === "DRIVER_ERROR") this.finishFlight(message.result);
      else this.flight.queued = true;
    } else if (message.attempt === this.flight.attempts) {
      this.finishFlight(this.flight.driverAccepted ? "DRIVER_ACCEPTED" : message.result);
    }
  }

  finishFlight(result) {
    const frame = this.flight.command.frame;
    this.history.unshift({ id: this.flight.command.id, operation: frame.id || null,
      event: frame.t === "EVENT_ACK" ? `${frame.s}/${frame.h}/${frame.b}/${frame.q}` : null,
      type: frame.t, result });
    this.history.length = Math.min(this.history.length, 200);
    this.flight = null;
    this.nextSend = this.now() + 120;
    this.nextOutbox = 0;
  }

  async drain() {
    await Promise.all([
      this.runDrain("presence", () => this.drainPresence()),
      this.runDrain("durable", () => this.drainDurable()),
    ]);
  }

  async drainPresence() {
    const signals = [...this.presence].slice(0, 20);
    for (let offset = 0; offset < signals.length; offset += 4) {
      let failed = false;
      await Promise.all(signals.slice(offset, offset + 4).map(async ([key, item]) => {
        if (this.presence.get(key) !== item) return;
        this.presence.delete(key);
        if (this.now() - item.at > 3000) {
          this.presenceMetrics.expired++;
          return;
        }
        try {
          this.presenceMetrics.sent++;
          const result = await this.request("presence", "/api/quest/ingest/event",
            { role: "quest_bridge", body: item.body }, item.at);
          if (result.accepted === true) {
            this.presenceMetrics.accepted++;
            if (result.duplicate) this.presenceMetrics.duplicate++;
            this.recovered("presence", "Presence");
          } else {
            this.presenceMetrics.refused++;
            this.log("error", "Presence refusee serveur : aucun last_seen garanti");
          }
        } catch (error) {
          failed = true;
          this.presenceMetrics.failed++;
          this.failure("presence", `Presence non acquise : ${error.message}`);
        }
      }));
      if (failed) break;
    }
  }

  async drainDurable() {
    const items = (await this.queue.all()).sort((a, b) => a.created - b.created);
    // Rebuild from durable state so rows removed elsewhere never keep suppressing new lines.
    this.durableKeys = new Map(items.filter((item) => item.key && item.target === this.api.url)
      .map((item) => [item.key, item.id]));
    this.state.pending = items.length;
    this.state.rejected = items.filter((item) => item.blocked).length;
    this.state.foreign = items.filter((item) => item.target !== this.api.url).length;
    // Persist driver receipts before their 10 s offers expire behind a HELLO burst.
    const eligible = items.filter((entry) => entry.lane !== "shake" && entry.target === this.api.url &&
      !entry.blocked && entry.next <= this.now()).sort((a, b) =>
      Number(b.path === "/api/quest/bridge/transport") - Number(a.path === "/api/quest/bridge/transport") ||
      a.created - b.created);
    for (const item of eligible.slice(0, 12)) {
      const at = this.now();
      const generation = this.generation;
      const connection = this.raceConnection;
      try {
        const result = await this.request(item.body.t === "RADIO_RX" ? "event" : "transport",
          item.path, { role: "quest_bridge", body: item.body }, item.created);
        const acquiredAt = this.now();
        this.state.backendAt = this.now();
        this.state.latency = this.now() - at;
        await this.queue.remove(item.id);
        if (item.key && this.durableKeys.get(item.key) === item.id) this.durableKeys.delete(item.key);
        this.recovered("durable", "Persistance evenements/transport");
        if (item.body.t === "RADIO_RX") {
          if (generation === this.generation && item.body.frame.t === "HELLO" && result.accepted === true) {
            for (const command of result.commands || []) {
              if (command.frame?.t === "HELLO_ACK" && !this.helloAcquired.has(command.id)) {
                this.helloAcquired.set(command.id, { at: acquiredAt, generation });
                if (this.helloAcquired.size > 200) this.helloAcquired.delete(this.helloAcquired.keys().next().value);
              }
            }
          }
          if (result.accepted === false) this.state.refused++;
          this.log(result.accepted === false ? "error" : "event",
            `${item.body.frame.t} ${item.body.frame.h} : ${result.accepted === false ? "REFUSE serveur" : "persiste serveur"}${result.duplicate ? " (doublon)" : ""}`);
          this.nextOutbox = 0;
        }
      } catch (error) {
        if (leaseLost(error) && item.body.t === "RADIO_RX" && item.body.frame?.t === "RACE_ACK" &&
            item.body.gb && item.body.gb === this.ready?.b) {
          // Refused before persistence: wait for the current epoch to be re-proven, never block the ACK.
          item.error = error.message;
          item.next = this.now() + retryDelay(2, this.random);
          await this.queue.put(item);
          if (this.raceCurrent(connection, generation)) this.leaseLost(serverCode(error), `ACK ${item.body.frame.h}`);
          continue;
        }
        item.attempts++;
        item.error = error.message;
        const retryable = error instanceof ApiError && error.retryable;
        // No HTTP response (network cut, timeout): keep bounded backoff, never require a manual resume.
        item.blocked = !retryable || (item.attempts >= 5 && error.status !== 0);
        item.next = this.now() + retryDelay(item.attempts, this.random);
        await this.queue.put(item);
        // A blocked item needs an operator: always visible. Retryable ones are coalesced per outage.
        if (item.blocked) this.log("error", `${item.body.t} non persiste : ${error.message} — reprise manuelle requise`);
        else this.failure("durable", `${item.body.t} non persiste : ${error.message}`);
        if (!retryable || error.status === 0) break;
      }
    }
    const remaining = await this.queue.all();
    const own = remaining.filter((item) => item.target === this.api.url);
    this.oldestDurableAt = own.length ? Math.min(...own.map((item) => item.created)) : null;
    this.state.pending = remaining.length;
    this.state.rejected = remaining.filter((item) => item.blocked).length;
  }

  async resume() {
    for (const item of await this.queue.all()) {
      if (item.target === this.api.url) {
        await this.queue.put({ ...item, blocked: false, attempts: 0, next: 0 });
      }
    }
    this.log("info", "Reprise explicite de la file locale, identifiants inchanges");
  }

  replayOutbox() {
    this.replay = true;
    this.nextOutbox = 0;
    this.log("info", "Rejeu demande : IDs USB/radio et revisions conserves");
  }

  async raceControl(generation) {
    const sessionId = this.snapshot.session.session_id, gb = this.ready?.b;
    const current = () => generation === this.generation && sessionId === this.snapshot?.session?.session_id &&
      gb === this.ready?.b && this.snapshot?.session?.phase === "SEQUENCE";
    if (this.snapshot.session.phase !== "SEQUENCE") {
      if (this.raceConnection || this.lease.state !== "idle") this.resetLease();
      return;
    }
    // Identify a retired epoch first: its own durable conflict must not hide the audited archive.
    if (!this.raceConnection && gb) await this.ordered.detectStale(sessionId, gb);
    await this.ordered.assertHealthy();
    if (!current()) return;
    if (!this.caps) {
      if (this.now() >= this.nextCaps) {
        this.nextCaps = this.now() + 5000;
        await this.transport.send({ v: 2, t: "HOST_CAPS" });
      }
      return;
    }
    let connection = { session_id: this.snapshot.session.session_id,
      gb: this.ready.b, instance_id: this.instanceId };
    if (!this.raceConnection) {
      if (!this.raceStatus || this.now() - this.raceStatus.at > 1500 || this.now() < this.lease.next) return;
      if (this.lease.state === "idle") Object.assign(this.lease, { state: "connecting", since: this.now() });
      try {
        connection = await this.ordered.connect(connection, this.raceStatus.body, this.caps);
      } catch (error) {
        if (current()) this.leaseFailed(error);
        return;
      }
      if (!current()) return;
      this.raceConnection = connection;
      this.nextRace = 0;
      this.leaseConnected();
      this.renewLease().catch(() => {});
    }
    connection = this.raceConnection;
    const at = this.now();
    try { await this.ordered.drain(connection); }
    finally { this.observe("ordered_drain_ms", Math.max(0, this.now() - at)); }
  }

  // Health/probe lane: independent from controlTick and from the SHAKE Web Lock, one request at a time.
  // Windows are recorded on success and refusal alike so the 100 ms budget is judged on real data:
  // server window = probe.t0 -> /clock receipt; path = before POST /probe -> /clock response.
  observeClock(serverWindow, budget, postedAt) {
    const now = this.now();
    this.observe("clock_post_ms", Math.max(0, now - postedAt));
    if (this.clock.probeStartedAt != null) {
      this.clock.lastPathMs = Math.max(0, now - this.clock.probeStartedAt);
      this.observe("clock_path_ms", this.clock.lastPathMs);
    }
    this.clock.lastWindowMs = Number.isFinite(serverWindow) ? serverWindow : null;
    if (this.clock.lastWindowMs != null) this.observe("clock_server_window_ms", this.clock.lastWindowMs);
    if (Number.isFinite(budget)) this.clock.budgetMs = budget;
  }

  async postClock(connection, generation, reply) {
    this.clock.inFlight = true;
    const postedAt = this.now();
    try {
      const result = await this.request("race", "/api/quest/race/bridge/clock", { role: "quest_bridge",
        body: { ...connection, reply }, timeoutMs: HEALTH_TIMEOUT_MS });
      this.observeClock(result?.window_ms, result?.budget_ms, postedAt);
      this.clock.lastAcceptedWindowMs = this.clock.lastWindowMs;
      this.clock.accepted++;
      this.clock.consecutive = 0;
      this.recovered("clock", "Sonde horloge qualifiee");
    } catch (error) {
      if (!this.raceCurrent(connection, generation)) return;
      if (leaseLost(error)) return this.leaseLost(serverCode(error), "sonde horloge");
      const detail = error.details?.serverDetail || null;
      if (serverCode(error) === "CLOCK_UNQUALIFIED") this.clock.unqualified++;
      else this.clock.failed++;
      this.clock.lastRejection = detail;
      this.observeClock(detail?.window_ms, detail?.budget_ms, postedAt);
      this.clock.consecutive++;
      // Bounded, jittered quick re-probe; the 100 ms server budget itself is unchanged.
      if (this.clock.consecutive <= CLOCK_QUICK_RETRIES) {
        this.clock.retries++;
        this.nextRace = Math.min(this.nextRace, this.now() + 200 + Math.floor(this.random() * 300));
      }
      this.failure("clock", `Sonde horloge non qualifiee : ${error.message}`);
    } finally {
      this.clock.inFlight = false;
      this.changed();
    }
  }

  async renewLease() {
    if (this.renewing) return;
    const connection = this.raceConnection, status = this.raceStatus, generation = this.generation;
    if (!connection || !status || this.now() - status.at > 1500 || !this.api.tokens.has("quest_bridge") ||
        !this.transport || !this.ready || !this.state.synced || this.ordered.ownerBlocked ||
        connection.gb !== this.ready.b ||
        this.now() - this.state.lastHeartbeat > 6000 || this.snapshot?.session?.phase !== "SEQUENCE" ||
        this.snapshot.session.session_id !== connection.session_id) return;
    this.renewing = true;
    const at = this.now();
    const current = () => this.raceCurrent(connection, generation);
    try {
      await this.ordered.assertHealthy();
      if (!current()) return;
      if (this.raceStatus === status) this.raceStatus = null;
      await this.request("health", "/api/quest/race/bridge/health", { role: "quest_bridge",
        body: { ...connection, status: status.body }, timeoutMs: HEALTH_TIMEOUT_MS });
      if (!current()) return;
      this.lease.renewedAt = this.now();
      this.recovered("health_non_monotone", "Statut RX monotone");
      if (this.lease.healthFailures) {
        this.log("info", `Sante transport retablie apres ${this.lease.healthFailures} echec(s)`);
        this.lease.healthFailures = 0;
        this.lease.healthError = null;
      }
      // Single flight: a new probe would supersede the one whose reply is being posted.
      if (this.now() >= this.nextRace && !this.clock.inFlight) {
        this.nextRace = this.now() + 2000;
        const probeStartedAt = this.now();
        const probe = await this.request("health", "/api/quest/race/bridge/probe", { role: "quest_bridge",
          body: connection, timeoutMs: HEALTH_TIMEOUT_MS });
        if (!current()) return;
        this.raceProbe = probe.id;
        this.clock.probes++;
        this.clock.probeStartedAt = probeStartedAt;
        this.clock.sentAt = this.now();
        this.observe("clock_probe_ms", Math.max(0, this.clock.sentAt - probeStartedAt));
        await this.transport.send({ v: 2, t: "HOST_CLOCK", id: probe.id });
      }
    } catch (error) {
      if (!current()) return;
      const code = serverCode(error);
      if (leaseLost(error)) this.leaseLost(code, "sante");
      // An older status overtaken by a newer accepted one: the next status requalifies.
      else if (code === "NON_MONOTONE_HEALTH") {
        this.lease.staleHealth++;
        this.failure("health_non_monotone", `Statut RX refuse (NON_MONOTONE_HEALTH, ${this.lease.staleHealth} cumul) : compteurs Gateway inferieurs a ceux deja acquis`);
      } else {
        if (!this.lease.healthFailures) this.log("error", `Sante transport non renouvelee : ${error.message}`);
        this.lease.healthFailures++;
        this.lease.healthError = code || error.details?.kind || "error";
      }
    } finally {
      this.observe("health_lane_ms", Math.max(0, this.now() - at));
      this.renewing = false;
      this.changed();
    }
  }

  async tick() {
    if (!this.api.tokens.has("quest_bridge")) return;
    const now = this.now();
    if (this.lastTickAt !== null && now - this.lastTickAt > TICK_GAP_MS) {
      this.requalification.tickGaps++;
      this.requalification.maxTickGapMs = Math.max(this.requalification.maxTickGapMs, now - this.lastTickAt);
      this.requalify(`timers suspendus ${Math.round((now - this.lastTickAt) / 1000)} s`);
    }
    this.lastTickAt = now;
    await Promise.all([this.drain(), this.controlTick(), this.renewLease()]);
  }

  async controlTick() {
    if (this.busy) return;
    this.busy = true;
    const at = this.now();
    let generation = this.generation;
    let stage = "snapshot";
    try {
      if (!this.api.tokens.has("quest_bridge")) return;
      if (this.now() >= this.nextSnapshot) {
        this.nextSnapshot = this.now() + 2000;
        const snapshot = await this.request("snapshot", "/api/quest/bridge/snapshot", { role: "quest_bridge" });
        if (generation !== this.generation) return;
        this.state.backendAt = this.now();
        this.snapshotAt = this.now();
        if (snapshot.session?.session_id !== this.snapshot?.session?.session_id) {
          generation = ++this.generation;
          this.resetLease();
          this.raceConnection = null;
          this.raceStatus = null;
          this.raceProbe = null;
          this.clearPresence();
          this.state.synced = false;
          this.sync = null;
          this.syncAttempts = 0;
          this.syncExhausted = false;
          this.pending = [];
          this.flight = null;
          this.replay = true;
          this.nextOutbox = 0;
        } else if (snapshot.session?.phase === "ENDING" && this.snapshot?.session?.phase !== "ENDING") {
          this.resetLease();
          this.pending = [];
          this.flight = null;
          this.nextOutbox = 0;
        }
        this.snapshot = snapshot;
        this.recovered("control:snapshot", CONTROL_STAGES.snapshot);
      }
      stage = "gateway";
        if (this.transport && !this.ready && this.state.lastHeartbeat && this.snapshot?.host_sync &&
          this.statusAttempts < 3 && this.now() >= this.nextStatus) {
        this.statusAttempts++;
        this.nextStatus = this.now() + 3000;
        await this.transport.send({ v: 1, t: "HOST_STATUS" });
      }
      if (generation !== this.generation) return;
      if (!this.transport || !this.ready || !this.snapshot?.host_sync ||
          this.now() - this.state.lastHeartbeat > 6000) return;
      const desired = this.snapshot.host_sync;
      if (!this.ready.radio_ready) throw new Error("Radio Gateway indisponible");
      if (this.ready.channel !== desired.channel) throw new Error("Canal Gateway incompatible avec la session");
      if (this.state.synced && this.ready.s !== desired.s) {
        this.state.synced = false;
        this.sync = null;
        this.syncAttempts = 0;
        this.pending = [];
        this.flight = null;
      }
      if (!this.state.synced) {
        if (this.sync && this.now() - this.syncAt < 3000) return;
        if (this.syncAttempts >= 3) {
          if (!this.syncExhausted) {
            this.syncExhausted = true;
            this.log("error", "HOST_SYNC sans confirmation apres 3 essais : reconnecter la Gateway");
          }
          return;
        }
        this.sync ||= this.ready.s && this.ready.s !== desired.s ? { ...desired, from: this.ready.s } : desired;
        this.syncAttempts++;
        this.syncAt = this.now();
        await this.transport.send(this.sync);
        return;
      }
      this.recovered("control:gateway", CONTROL_STAGES.gateway);
      try {
        if (this.snapshot.session.phase === "SEQUENCE" && this.caps) {
          await this.ordered.exclusive(() => this.raceControl(generation));
        } else await this.raceControl(generation);
        this.recovered("race-control", "Controle activation");
      } catch (error) {
        this.failure("race-control", `Controle activation non qualifie : ${error.message}`);
      }
      if (generation !== this.generation) return;
      if (this.flight && this.now() - this.flight.at > 5000) {
        this.metrics.timeouts++;
        this.log("error", `Timeout USB ${this.flight.command.id} : livraison non confirmee, rejeu explicite possible`);
        this.finishFlight("TIMEOUT");
      }
      if (!this.pending.length && !this.flight && this.now() >= this.nextOutbox) {
        stage = "outbox";
        this.nextOutbox = this.now() + 1000;
        const result = await this.request("outbox", `/api/quest/bridge/outbox?limit=1${this.replay ? "&replay=1" : ""}`,
          { role: "quest_bridge" });
        if (generation !== this.generation) return;
        if (!Array.isArray(result.commands) || result.commands.length > 200) {
          throw new Error("Outbox invalide ou surdimensionnee");
        }
        if (result.commands.some((command) => command.frame?.s !== desired.s && command.frame?.t !== "SESSION_END")) {
          throw new Error("Outbox d'une autre session : resynchronisation requise");
        }
        this.pending = result.commands;
        this.metrics.offers += result.commands.length;
        this.replay = false;
        this.recovered("control:outbox", CONTROL_STAGES.outbox);
      }
      if (this.pending.length && !this.flight && this.now() >= (this.nextSend || 0)) {
        stage = "usb";
        const command = this.pending.shift();
        this.flight = { command, at: this.now(), queued: false,
          attempts: ["ASSIGN", "GAME_START", "BUDDY_REBOOT", "SESSION_END", "RACE_SET"].includes(command.frame.t) ? 3 : 1 };
        await this.transport.send(command);
        const acquired = this.helloAcquired.get(command.id);
        if (acquired?.generation === generation) {
          this.observe("hello_acquired_to_usb_ms", Math.max(0, this.now() - acquired.at));
          this.helloAcquired.delete(command.id);
        }
        this.metrics.transmissions++;
        this.recovered("control:usb", CONTROL_STAGES.usb);
        this.log("transport", `${command.frame.t} ${command.id} envoye USB, attente transport puis ACK metier`);
      }
    } catch (error) {
      this.failure(`control:${stage}`, `${CONTROL_STAGES[stage]} : ${error.message}`);
    } finally {
      this.observe("control_drain_ms", Math.max(0, this.now() - at));
      this.state.commands = this.pending.length + (this.flight ? 1 : 0);
      this.metrics.peakLocal = Math.max(this.metrics.peakLocal, this.state.commands);
      this.busy = false;
      this.changed();
    }
  }

  diagnostics() {
    const timings = Object.fromEntries(Object.entries(this.timings).map(([name, metric]) => {
      const samples = [...metric.samples].sort((a, b) => a - b);
      return [name, { count: metric.count, window: samples.length,
        p50: samples[Math.ceil(samples.length * .5) - 1],
        p95: samples[Math.ceil(samples.length * .95) - 1], max: metric.max }];
    }));
    return {
      version: 1,
      capturedAt: this.now(),
      scope: "bridge_instance_cumulative",
      timings,
      http: structuredClone(this.http),
      httpTotal: { ...this.httpTotal },
      cadence: structuredClone(this.cadence),
      presence: { ...this.presenceMetrics, pending: this.presence.size,
        oldest_age_ms: this.presence.size ? Math.max(...[...this.presence.values()]
          .map((item) => Math.max(0, this.now() - item.at))) : 0 },
      drains: [...this.draining],
      serial: this.transport?.diagnostics?.() || null,
      local: { commands: this.state.commands, durable: this.state.pending,
        oldest_durable_age_ms: this.oldestDurableAt == null ? null :
          Math.max(0, this.now() - this.oldestDurableAt),
        blocked: this.state.rejected, ...this.metrics },
      outbox: this.snapshot?.diagnostics || null,
      outbox_snapshot_age_ms: this.snapshotAt == null ? null : Math.max(0, this.now() - this.snapshotAt),
      gateway: this.state.heartbeat,
      race: {
        lease: { ...this.lease,
          since_age_ms: Math.max(0, this.now() - this.lease.since),
          renewed_age_ms: this.lease.renewedAt == null ? null : Math.max(0, this.now() - this.lease.renewedAt),
          next_in_ms: this.lease.next ? Math.max(0, this.lease.next - this.now()) : 0 },
        connection: this.raceConnection ? { gb: this.raceConnection.gb,
          instance: this.raceConnection.instance_id.slice(0, 8) } : null,
        gateway_boot: this.ready?.b || null,
        status_age_ms: this.raceStatus ? Math.max(0, this.now() - this.raceStatus.at) : null,
        renewing: !!this.renewing,
        shake_lock_blocked: !!this.ordered.ownerBlocked,
        requalification: { ...this.requalification },
        clock: { ...this.clock, sent_age_ms: this.clock.sentAt == null ? null :
          Math.max(0, this.now() - this.clock.sentAt), pending_probe: !!this.raceProbe },
      },
      failures: { ...this.failureTotals, active: Object.fromEntries(Object.entries(this.failures)
        .map(([key, entry]) => [key, { count: entry.count, suppressed: entry.suppressed, message: entry.message,
          age_ms: Math.max(0, this.now() - entry.since) }])) },
      recent: this.history,
    };
  }
}
