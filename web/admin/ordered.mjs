import { ApiError, leaseLost, retryDelay, serverCode } from "./api.mjs";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export class OrderedLane {
  constructor(bridge) {
    this.bridge = bridge;
  }
  async retain(body) {
    const b = this.bridge;
    const id = `shake:${b.api.url}:${body.gb}:${body.r}`;
    const prior = (await b.queue.all()).find((row) => row.id === id);
    if (prior) {
      if (!same(prior.body, body)) {
        prior.blocked = true;
        prior.error = "RX_CONFLICT : enveloppe locale conservee";
        if (!prior.conflict) prior.conflict = body;
        await b.queue.put(prior);
        throw new Error(prior.error);
      }
      return;
    }
    await b.queue.add({ id, lane: "shake", target: b.api.url, body,
      session: body.frame?.s || b.snapshot?.session?.session_id || b.ready?.s,
      created: b.now(), attempts: 0, next: 0, blocked: false });
  }
  async assertHealthy() {
    const b = this.bridge;
    if ((await b.queue.all()).some((row) => row.lane === "shake" &&
        row.target === b.api.url && row.conflict)) {
      throw new Error("RX_CONFLICT durable : sante et ingestion suspendues, reconciliation manuelle requise");
    }
  }
  async exclusive(action) {
    const b = this.bridge;
    if (!b.locks) throw new Error("Web Locks requis pour le bridge ordonne");
    await b.locks.request(`quest-shake:${b.api.url}`, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        if (!this.ownerBlocked) b.log("error", "Autre drain SHAKE actif : aucune ingestion concurrente");
        this.ownerBlocked = true;
        return;
      }
      this.ownerBlocked = false;
      await action();
    });
  }
  // Operator-initiated: SHAKE rows of another Gateway boot or session are never delivered on the
  // current epoch. Each retired epoch is first audited (and possibly refused) by the server, then
  // its rows are kept in the local archive store before leaving the pending queue.
  async archiveStale(reason) {
    const b = this.bridge;
    const gb = b.ready?.b, session = b.snapshot?.session?.session_id;
    if (!gb || !session || !b.state.synced) throw new Error("Gateway synchronisee requise pour identifier l'epoch courante");
    if (typeof reason !== "string" || reason.trim().length < 8 || reason.length > 240) {
      throw new Error("Motif : 8 a 240 caracteres");
    }
    if (!b.locks) throw new Error("Web Locks requis pour le bridge ordonne");
    let archived = 0;
    await b.locks.request(`quest-shake:${b.api.url}`, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("Drain SHAKE en cours : reessayer l'archivage");
      const rows = (await b.queue.all()).filter((row) => row.lane === "shake" && row.target === b.api.url &&
        (row.body.gb !== gb || row.session !== session));
      const groups = new Map();
      for (const row of rows) {
        const key = `${row.session}:${row.body.gb}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      for (const group of groups.values()) {
        const ranks = group.map((row) => row.body.r);
        const response = await b.request("shake", "/api/quest/race/bridge/retire", { role: "quest_bridge",
          body: { session_id: group[0].session, gb: group[0].body.gb, instance_id: b.instanceId,
            archive: { rows: group.length, first_r: Math.min(...ranks), last_r: Math.max(...ranks), reason: reason.trim() } } });
        // Rows only leave the queue once the server confirms a durable audit of this exact epoch.
        if (response?.archived !== true || response?.audited !== true) {
          throw new Error(`Archivage non audite par le serveur pour l'epoch ${group[0].body.gb} : lignes SHAKE conservees`);
        }
        const at = b.now();
        await b.queue.raceState(`archive:${b.api.url}:${group[0].session}:${group[0].body.gb}:${at}`,
          { at, reason: reason.trim(), server: response, rows: group });
        await b.queue.removeMany(group.map((row) => row.id));
        archived += group.length;
        const conflicts = group.filter((row) => row.conflict).length;
        b.log("error", `Epoch ${group[0].body.gb} archivee : ${group.length} ligne(s) SHAKE locale(s)` +
          `${conflicts ? ` dont ${conflicts} RX_CONFLICT (enveloppes conservees dans l'archive)` : ""}, ` +
          `${response?.undelivered ?? "?"} jamais acquise(s) par le serveur — aucune secousse reconstruite`);
      }
    });
    b.staleEpoch = null;
    b.lease.next = 0;
    return archived;
  }
  // Rows of another Gateway boot or session are identified before any health gate, so a durable
  // RX_CONFLICT confined to a retired epoch stays reachable by the audited archive. Detection
  // never ingests: connect() and drain() still refuse while such rows remain.
  async detectStale(session, gb) {
    const b = this.bridge;
    const stale = (await b.queue.all()).filter((row) => row.lane === "shake" && row.target === b.api.url &&
      (row.body.gb !== gb || row.session !== session));
    b.staleEpoch = stale.length ? { rows: stale.length, conflicts: stale.filter((row) => row.conflict).length,
      epochs: [...new Set(stale.map((row) => `${row.session}/${row.body.gb}`))] } : null;
    return stale;
  }
  async connect(connection, status, caps) {
    const b = this.bridge;
    const generation = b.generation, session = b.snapshot?.session?.session_id, gb = b.ready?.b;
    const rows = (await b.queue.all()).filter((row) => row.lane === "shake" && row.target === b.api.url);
    const stale = await this.detectStale(connection.session_id, connection.gb);
    if (stale.length) {
      throw new Error("Ancienne epoch non acquittee : archiver explicitement les lignes SHAKE locales de l'ancienne epoch");
    }
    const key = `${b.api.url}:${connection.session_id}:${connection.gb}`;
    let state = await b.queue.raceState(key);
    if (!state) {
      state = { instance_id: b.uuid(), baseline: rows.length ?
        Math.min(...rows.map((row) => row.body.r)) - 1 : status.last_r, established: false, cursor: 0 };
      await b.queue.raceState(key, state);
    }
    connection.instance_id = state.instance_id;
    const response = await b.request("shake", "/api/quest/race/bridge/epoch", { role: "quest_bridge",
      body: { ...connection, last_r: state.established ?
        Math.max(state.cursor, status.last_r, ...rows.map((row) => row.body.r)) : state.baseline, caps } });
    if (!Number.isInteger(response.last_r)) throw new Error("Curseur epoch invalide");
    state.established = true; state.cursor = response.last_r;
    await b.queue.raceState(key, state);
    if (generation === b.generation && session === b.snapshot?.session?.session_id && gb === b.ready?.b) {
      this.key = key; this.state = state;
    }
    return connection;
  }
  async drain(connection) {
    const b = this.bridge;
    const generation = b.generation, state = this.state, key = this.key;
    await this.assertHealthy();
    const rows = (await b.queue.all()).filter((row) => row.lane === "shake" && row.target === b.api.url)
      .sort((a, c) => a.body.r - c.body.r);
    const first = rows[0];
    if (!first || first.blocked || first.next > b.now()) return;
    if (first.body.gb !== connection.gb || first.session !== connection.session_id) {
      throw new Error("Epoch locale differente : aucune ligne depassee");
    }
    let delivered;
    try {
      if (first.body.t === "RX_GAP") {
        await b.request("shake", "/api/quest/race/bridge/gap", { role: "quest_bridge",
          body: { ...connection, gap: first.body } });
        first.blocked = true; first.error = "RX_GAP confirme : reprise manuelle requise";
        await b.queue.put(first);
        b.log("error", first.error);
        return;
      }
      if (!first.batch) {
        first.batch = [];
        for (const row of rows.slice(0, 16)) {
          if (row.blocked || row.next > b.now() || row.body.t !== "RADIO_RX" ||
              row.body.gb !== connection.gb || row.session !== connection.session_id ||
              row.body.r !== first.body.r + first.batch.length) break;
          first.batch.push(row.id);
        }
        await b.queue.put(first);
      }
      const batch = first.batch.map((id) => rows.find((row) => row.id === id));
      if (!batch.length || batch.some((row) => !row)) throw new Error("Prefixe durable incomplet");
      if (first.attempts) {
        const remote = await b.request("shake", "/api/quest/race/bridge/cursor", {
          role: "quest_bridge", body: connection });
        if (!Number.isInteger(remote.cursor) || remote.cursor < state.cursor) {
          throw new Error("Curseur serveur incoherent");
        }
        // Even when committed, replay the original to recover its persisted result.
      }
      const result = await b.request("shake", "/api/quest/race/bridge/events", { role: "quest_bridge",
        body: { ...connection, lines: batch.map((row) => row.body) } });
      if (!Number.isInteger(result.cursor) || result.cursor < batch.at(-1).body.r ||
          !Array.isArray(result.results) || result.results.length !== batch.length ||
          result.results.some((receipt) => !receipt || typeof receipt.disposition !== "string")) {
        throw new ApiError(0, "Recu ordonne invalide");
      }
      state.cursor = result.cursor;
      await b.queue.raceState(key, state);
      await b.queue.removeMany(first.batch);
      delivered = { result, batch };
    } catch (error) {
      if (leaseLost(error)) {
        // Rejected before any commit: keep the head intact and retry once ownership is re-proven.
        first.error = error.message;
        first.next = b.now() + retryDelay(1, b.random);
        await b.queue.put(first);
        if (b.raceCurrent(connection, generation)) b.leaseLost(serverCode(error), `SHAKE ${first.body.r}`);
        return;
      }
      first.attempts++;
      first.error = error.message;
      first.blocked = !(error instanceof ApiError && error.retryable) ||
        (first.attempts >= 5 && error.status !== 0);
      first.next = b.now() + retryDelay(first.attempts, b.random);
      await b.queue.put(first);
      const message = `SHAKE ${first.body.r} conserve : ${error.message}`;
      if (!first.blocked && b.failure) b.failure("shake", message);
      else b.log("error", `${message}${first.blocked ? " — reprise manuelle requise" : ""}`);
      return;
    }
    b.recovered?.("shake", "Ingestion SHAKE");
    delivered.result.results.forEach((receipt, index) => {
      b.log("event", `SHAKE ${delivered.batch[index].body.gb}/${delivered.batch[index].body.r} : ${receipt.disposition}`);
    });
  }
}
