const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { binarySmoke, request } = require("./pocketbase-smoke.cjs");
const { runClock } = require("../../backend/pocketbase/quest-clock.cjs");

class MemoryQueue {
  items = new Map();
  states = new Map();
  peak = 0;
  async all() { return structuredClone([...this.items.values()]); }
  async add(item) {
    assert.ok(this.items.size < 512, "durable queue overflow");
    this.items.set(item.id, structuredClone(item));
    this.peak = Math.max(this.peak, this.items.size);
  }
  async put(item) { this.items.set(item.id, structuredClone(item)); }
  async remove(id) { this.items.delete(id); }
  async removeMany(ids) { for (const id of ids) this.items.delete(id); }
  async raceState(key, value) {
    if (value) this.states.set(key, structuredClone(value));
    return structuredClone(this.states.get(key));
  }
}

async function simulate(base, credentials, count, executable, race = false, finale = false) {
  const { Bridge } = await import("../../web/admin/bridge.mjs");
  const { ApiError, PocketBase } = await import("../../web/admin/api.mjs");
  const { validateIncoming, encode } = await import("../../web/admin/protocol.mjs");
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "inherit"] });
  let waiting;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    assert.ok(waiting, "unexpected native harness output");
    const resolve = waiting.resolve;
    waiting = null;
    resolve(JSON.parse(line));
  });
  child.on("exit", (code) => {
    if (waiting) { waiting.reject(new Error(`native harness exited (${code})`)); waiting = null; }
  });
  const rpc = (message) => new Promise((resolve, reject) => {
    assert.ok(!waiting, "overlapping native harness requests");
    waiting = { resolve, reject };
    child.stdin.write(JSON.stringify(message) + "\n");
  });
  let clock = 0, backendDownUntil = 0, state, sample, peakWaiting = 0;
  const queue = new MemoryQueue(), errors = [];
  const api = new PocketBase(base);
  api.tokens.set("quest_bridge", credentials.bridge);
  const apiRequest = api.request.bind(api);
  api.request = async (path, options) => {
    if (clock < backendDownUntil) throw new ApiError(0, "Injected PocketBase outage");
    return apiRequest(path, options);
  };
  const bridge = new Bridge(api, queue, { now: () => clock, random: () => .5, uuid: randomUUID,
    locks: { request: async (name, options, action) => action({ name }) },
    log: (level, message) => { if (level === "error") errors.push(message); } });
  const deliver = async (result) => {
    state = result;
    for (const message of result.messages) {
      validateIncoming(message);
      await bridge.receive(message);
    }
  };
  const transport = { send: async (message) => {
    encode(message);
    await deliver(await rpc({ usb: [message] }));
  } };
  const transportErrors = () => {
    const totals = {};
    for (const message of errors) {
      const code = message.match(/^USB\/radio ([A-Z_]+)/)?.[1];
      if (code) totals[code] = (totals[code] || 0) + 1;
    }
    return totals;
  };
  const noQueueStorm = (phase) => {
    assert.equal(bridge.state.heartbeat.output_dropped, 0, `${phase}: USB output overflow`);
    assert.equal(bridge.state.heartbeat.tx_dropped, 0, `${phase}: TX queue overflow`);
    assert.equal(state.rx_queue_dropped, 0, `${phase}: RX queue overflow`);
    assert.ok(Object.keys(transportErrors()).every((code) => code === "SESSION_MISMATCH"),
      `${phase}: unexpected transport errors ${JSON.stringify(transportErrors())}`);
    assert.ok((transportErrors().SESSION_MISMATCH || 0) <= count + 1,
      `${phase}: session rejection loop ${JSON.stringify(transportErrors())}`);
  };
  const admin = (path, body, key = randomUUID(), status = 200) =>
    request(base, path, { token: credentials.admin, body, headers: { "Idempotency-Key": key }, status });
  let session;
  try {
    session = await admin("/api/quest/admin/session", { channel: 1 }, randomUUID(), 201);
    bridge.attach(transport);
    await deliver(await rpc({ count, hub: finale }));
    let phaseRev = 0;
    const transition = async (action) => {
      const result = await admin("/api/quest/admin/transition", {
        session_id: session.session_id, expected_phase_rev: phaseRev, action,
      });
      phaseRev = result.phase_rev;
      return result;
    };
    const step = async () => {
      if (race) await request(base, "/api/quest/race/clock/tick", { token: credentials.clock, body: {} });
      clock += 100;
      await deliver(await rpc({ until: clock }));
      await bridge.tick();
      sample = (await request(base, "/api/quest/bridge/snapshot", { token: credentials.bridge })).diagnostics;
      peakWaiting = Math.max(peakWaiting, sample.unique_waiting_transport);
    };
    const settled = () => state.buddies.every((buddy) => buddy.registered && !buddy.failed) &&
      !queue.items.size && !bridge.state.commands && sample.unique_waiting_transport === 0 &&
      sample.business_waiting === 0;
    const settle = async (minimum = 2000) => {
      const start = clock;
      do {
        await step();
        assert.ok(clock - start <= 180000, `did not settle: ${count} ${JSON.stringify(sample)} ${errors.slice(-3)}`);
      } while (clock - start < minimum || !settled());
      return clock - start;
    };
    const registration = await settle();
    await transition("close_registration");
    await transition("create_assignments");
    backendDownUntil = clock + 5000;
    const assignment = await settle(6000);
    assert.ok(state.buddies.every((buddy) => buddy.revision === 1));
    await transition("start_game");
    await rpc({ drop_ack_until: clock + 6000 });
    const start = await settle(16000);
    assert.ok(state.buddies.every((buddy) => buddy.playing));
    const publicStarted = await request(base, "/api/quest/public/snapshot");
    assert.equal(publicStarted.session.phase, "WORD");
    assert.equal(publicStarted.session.qr_visible, false);
    const access = await request(base, "/api/quest/team/access", {
      status: 201, body: { session_id: session.session_id, color: publicStarted.teams[0].color },
    });
    assert.ok(access.token, "WORD validation is available without a second admin action");
    assert.ok(errors.some((error) => error.includes("Injected PocketBase outage")));
    const baseline = sample.unique_total;
    assert.equal(baseline, 5 * count + 1,
      `retries create no additional command identities: ${JSON.stringify(sample.groups)}`);

    if (finale) {
      const sessionId = session.session_id;
      const snapshot = () => request(base, `/api/quest/admin/snapshot?session_id=${sessionId}`,
        { token: credentials.admin });
      const records = async (table, extra = "") => (await request(base,
        `/api/collections/${table}/records?perPage=100&filter=${encodeURIComponent(`session_uuid='${sessionId}'${extra}`)}`,
        { token: credentials.superuser })).items;
      const sessionRecord = (await records("quest_sessions"))[0];
      const frozen = await snapshot();
      const hardwareIds = frozen.assignments.map((item) => item.hardware_id);
      assert.equal(hardwareIds.length, count);
      const startedAt = Date.now();
      const seeded = { final_rev: 1, stage: "PODIUM", stage_started_at: new Date(startedAt).toISOString(),
        deadline_at: new Date(startedAt + 10000).toISOString(), assignment_rev: frozen.assignment_rev,
        expected: count, hardware_ids: hardwareIds, validated_ids: [], resolved: [], buddy_mode: null,
        climax_started_at: null, cc_replay_rev: 0, orient_command_id: "", go_command_id: "", tree_command_id: "" };
      await request(base, `/api/collections/quest_sessions/records/${sessionRecord.id}`, {
        token: credentials.superuser, method: "PATCH",
        body: { phase: "FINAL", phase_rev: frozen.phase_rev + 1, final_json: JSON.stringify(seeded) },
      });
      const finalAction = async (action, extra = {}, status = 200) => {
        const current = await snapshot();
        return admin("/api/quest/final/admin/command", { session_id: sessionId,
          expected_phase_rev: current.phase_rev, expected_final_rev: current.final.final_rev, action, ...extra },
        randomUUID(), status);
      };
      const waitFor = async (predicate, label, maximum = 1200) => {
        for (let index = 0; index < maximum; index++) {
          await step();
          if (await predicate()) return;
        }
        throw new Error(`${label}: ${JSON.stringify({ clock, buddies: state.buddies,
          hubConfirmed: state.hub_confirmed, errors: errors.slice(-4) })}`);
      };
      await finalAction("advance_stage");
      await finalAction("advance_stage");
      await waitFor(() => state.buddies.every((buddy) => buddy.final_mode === "ORIENT"), "Hub receives FINAL_ORIENT");

      let boot = state.buddies[0].boot;
      await deliver(await rpc({ hub_reboot: 0 }));
      await waitFor(() => state.buddies[0].boot !== boot && state.buddies[0].final_mode === "ORIENT",
        "Hub reboot restores ORIENT");

      await deliver(await rpc({ drop_ack_until: clock + 2500 }));
      await deliver(await rpc({ hub_final: count - 1 }));
      assert.equal(state.hub_final_result, 0);
      assert.equal(state.hub_final_selected, count - 1);
      await waitFor(async () => (await snapshot()).final.validated === count - 1, "Hub validations persisted");
      await waitFor(() => state.hub_confirmed === count - 1, "lost EVENT_ACK retried");
      let current = await snapshot();
      assert.equal(current.final.stage, "ORIENTATION");
      assert.equal(current.final.bulbs, 68);
      assert.ok(state.hub_orientation_dequeued > count - 1, "lost acknowledgements cause actual radio retries");

      boot = state.buddies[0].boot;
      await deliver(await rpc({ hub_reboot: 0 }));
      await waitFor(() => state.buddies[0].boot !== boot && state.buddies[0].final_mode === "VALIDATED",
        "Hub reboot restores VALIDATED");
      await deliver(await rpc({ hub_final: 1 }));
      assert.equal(state.hub_final_result, 0);
      await waitFor(async () => (await snapshot()).final.stage === "COUNTDOWN", "last Hub validation starts COUNTDOWN");
      await waitFor(() => state.hub_confirmed === count, "last EVENT_ACK survives COUNTDOWN");
      current = await snapshot();
      assert.equal(current.final.validated, count);
      assert.equal(current.final.bulbs, 70);
      assert.equal(current.final.climax_started_at, null);

      await deliver(await rpc({ hub_connected: false }));
      const stored = JSON.parse((await records("quest_sessions"))[0].final_json);
      stored.stage_started_at = new Date(Date.now() - 10001).toISOString();
      stored.deadline_at = new Date(Date.parse(stored.stage_started_at) + 10000).toISOString();
      await request(base, `/api/collections/quest_sessions/records/${sessionRecord.id}`, {
        token: credentials.superuser, method: "PATCH", body: { final_json: JSON.stringify(stored) },
      });
      const worker = new AbortController();
      await runClock({ base, identity: "quest_clock@example.invalid", password: credentials.password,
        signal: worker.signal, onTick: () => worker.abort() });
      current = await snapshot();
      assert.equal(current.final.stage, "PHOTO");
      assert.equal(current.final.climax_started_at, current.final.stage_started_at);
      const goRows = () => records("quest_command_outbox", " && command_type='FINAL_GO'");
      await waitFor(async () => (await goRows())[0]?.transport_status === "driver_accepted",
        "Gateway accepts broadcast while Hub is disconnected");
      assert.ok(state.buddies.every((buddy) => buddy.final_mode !== "WHITE"),
        "Gateway acceptance is not individual reception");
      const go = (await goRows())[0];

      await deliver(await rpc({ hub_connected: true }));
      await finalAction("reemit_final_go");
      await waitFor(() => state.buddies.every((buddy) => buddy.final_mode === "WHITE"),
        "same FINAL_GO recovers Hub");
      await waitFor(async () => (await goRows())[0].transport_status === "driver_accepted",
        "re-emitted FINAL_GO reaches Gateway");
      const whiteTransitions = state.buddies.map((buddy) => buddy.transition_at);
      await finalAction("reemit_final_go");
      await waitFor(async () => (await goRows())[0].transport_status === "driver_accepted",
        "duplicate FINAL_GO is offered");
      assert.deepEqual(state.buddies.map((buddy) => buddy.transition_at), whiteTransitions,
        "duplicates do not restart the white animation");
      assert.equal((await goRows()).length, 1);
      assert.equal((await goRows())[0].frame_json, go.frame_json);

      boot = state.buddies[0].boot;
      await deliver(await rpc({ hub_reboot: 0 }));
      await waitFor(() => state.buddies[0].boot !== boot && state.buddies[0].final_mode === "WHITE",
        "Hub reboot restores WHITE");
      await finalAction("final_tree", { reason: "Recette Hub vers le sapin", confirmed: true });
      await waitFor(() => state.buddies.every((buddy) => buddy.final_mode === "TREE"), "Hub receives FINAL_TREE");
      assert.equal((await finalAction("reemit_final_go", {}, 409)).error, "INVALID_PHASE");
      await transport.send({ v: 1, t: "HOST_RADIO_TX", id: go.usb_id, frame: JSON.parse(go.frame_json) });
      for (let index = 0; index < 50; index++) await step();
      assert.ok(state.buddies.every((buddy) => buddy.final_mode === "TREE"), "old GO cannot override TREE");
      assert.equal((await goRows())[0].business_status, "cancelled");

      boot = state.buddies[0].boot;
      await deliver(await rpc({ hub_reboot: 0 }));
      await waitFor(() => state.buddies[0].boot !== boot && state.buddies[0].final_mode === "TREE",
        "Hub reboot restores TREE");
      const ending = await admin("/api/quest/admin/transition", { session_id: sessionId, action: "archive_session",
        expected_phase_rev: (await snapshot()).phase_rev, reason: "Fin de la simulation Hub" });
      assert.equal(ending.phase, "ENDING");
      await waitFor(async () => !(await request(base, "/api/quest/public/snapshot")).session,
        "SESSION_END archives the Hub session");
      assert.ok(state.buddies.every((buddy) => buddy.final_mode === "NONE" && buddy.revision === 0));

      session = await admin("/api/quest/admin/session", { channel: 1 }, randomUUID(), 201);
      await waitFor(() => state.buddies.every((buddy) => buddy.session === session.session_id &&
        buddy.registered && buddy.final_mode === "NONE"), "Hub registers in a new session");
      const next = await request(base, `/api/quest/admin/snapshot?session_id=${session.session_id}`,
        { token: credentials.admin });
      await admin("/api/quest/admin/transition", { session_id: session.session_id, action: "archive_session",
        expected_phase_rev: next.phase_rev, reason: "Fin de la seconde session de test" });
      await waitFor(async () => !(await request(base, "/api/quest/public/snapshot")).session,
        "new Hub session is archived");
      noQueueStorm("FINAL Hub");
      console.log(`PASS: simulated Hub ${count} -> Gateway/USB -> Admin Bridge -> PocketBase; ACK loss, ` +
        "reboots, GO re-emission, TREE priority, SESSION_END and new session (FINAL precondition seeded)");
      return;
    }

    if (race) {
      const snapshot = () => request(base, `/api/quest/admin/snapshot?session_id=${session.session_id}`,
        { token: credentials.admin });
      const frozen = await snapshot();
      for (const team of frozen.teams) {
        const access = await request(base, "/api/quest/team/access", { status: 201,
          body: { session_id: session.session_id, color: team.color } });
        await request(base, "/api/quest/team/word", {
          headers: { Authorization: `Bearer ${access.token}`, "Idempotency-Key": randomUUID() },
          body: { session_id: session.session_id, expected_phase_rev: (await snapshot()).phase_rev, word: team.word } });
      }
      await settle(12000);
      assert.ok(state.buddies.every((buddy) => buddy.team_completed));
      const sessionRecord = (await request(base,
        `/api/collections/quest_sessions/records?filter=${encodeURIComponent(`session_uuid='${session.session_id}'`)}`,
        { token: credentials.superuser })).items[0];
      await request(base, `/api/collections/quest_sessions/records/${sessionRecord.id}`, {
        token: credentials.superuser, method: "PATCH",
        body: { config: { race_firmware_allowlist: ["1.1.0-activation"] } } });
      await admin("/api/quest/race/admin/championship", { session_id: session.session_id,
        expected_phase_rev: (await snapshot()).phase_rev, action: "open" });
      const waitFor = async (predicate, label, maximum = 400) => {
        for (let index = 0; index < maximum; index++) {
          await step();
          if (predicate(await snapshot())) return;
        }
        const ingress = (await snapshot()).race.private.ingress;
        throw new Error(`${label}: ${JSON.stringify({ gb: ingress?.gb, lost: ingress?.lost,
          health_age_ms: Date.now() - ingress?.health_at, calibration_age_ms: Date.now() - ingress?.calibration?.at,
          gateway: bridge.ready?.b, heartbeat: bridge.state.heartbeat })}; ${errors.slice(-4).join("; ")}`);
      };
      await waitFor((s) => s.race.private.ingress?.activation_compatible &&
        s.race.private.ingress?.calibration, "activation transport qualification");
      const mutation = async (action, extra, key = randomUUID(), status = 200) => {
        const current = await snapshot();
        return admin("/api/quest/race/admin/duel", { session_id: session.session_id, action,
          expected_phase_rev: current.phase_rev, expected_championship_rev: current.race.snapshot_revision,
          expected_duel_rev: extra.duel_id ? current.race.private.duels.find((d) => d.id === extra.duel_id).rev : 0,
          ...extra }, key, status);
      };
      const outbox = async () => (await request(base,
        `/api/collections/quest_command_outbox/records?perPage=200&filter=${encodeURIComponent(`session_uuid='${session.session_id}' && command_type='RACE_SET'`)}`,
        { token: credentials.superuser })).items;
      peakWaiting = 0;
      queue.peak = queue.items.size;
      const preparedAt = clock, realAt = Date.now();
      const current = await snapshot();
      const prepareBody = { session_id: session.session_id, action: "prepare",
        expected_phase_rev: current.phase_rev, expected_championship_rev: current.race.snapshot_revision,
        expected_duel_rev: 0, fixture_id: current.race.calendar[0].fixture_id };
      const key = randomUUID();
      const prepared = await admin("/api/quest/race/admin/duel", prepareBody, key);
      for (let index = 0; index < 5; index++) assert.deepEqual(
        await admin("/api/quest/race/admin/duel", prepareBody, key), prepared);
      let duel = (await snapshot()).race.private.duels.find((d) => d.id === prepared.duel_id);
      const participants = new Set(duel.participants.map((p) => p.hardware_id));
      const expected = participants.size;
      assert.ok(expected >= 8 && expected <= 14 && expected < count);
      assert.equal((await outbox()).length, expected);
      await rpc({ drop_race_ack: parseInt(duel.participants[0].hardware_id, 16) - 1,
        drop_ack_until: clock + 2500 });
      await waitFor((s) => s.race.private.duels.find((d) => d.id === duel.id).participants.every((p) => p.acknowledged),
        "all current-boot ACTIVE proofs");
      const preparationMs = clock - preparedAt, preparationRealMs = Date.now() - realAt;
      await waitFor((s) => s.race.duel.state === "READY", "ordered transport readiness");
      state.buddies.forEach((buddy, index) => {
        const targeted = participants.has((index + 1).toString(16).padStart(16, "0"));
        assert.equal(buddy.race_active, targeted, "only the two selected teams activate");
        assert.equal(buddy.race_n > 0, targeted, "spectator context remains untouched");
      });
      const activeRows = await outbox();
      assert.ok(activeRows.every((row) => row.business_status === "acknowledged"));
      await mutation("start", { duel_id: duel.id });
      const acceptedBefore = bridge.clock.accepted;
      bridge.nextRace = 0;
      await step();
      await waitFor(() => bridge.clock.accepted > acceptedBefore && !bridge.clock.inFlight,
        "fresh clock accepted before injected gestures");
      // The accelerated Gateway clock must not be ahead of the server at the callback instant.
      await delay(150);
      // Radio injection exists only in this native harness; Buddy firmware stays unchanged.
      const envelopes = [];
      const originalReceive = bridge.receive.bind(bridge);
      bridge.receive = async (message) => {
        if (message.frame?.t === "SHAKE") envelopes.push(structuredClone(message));
        return originalReceive(message);
      };
      const commandCount = sample.unique_total;
      const byExpected = duel.participants.slice().sort((a, b) => {
        const expected = (p) => duel.lanes.find((l) => l.team_id === p.team_id).sequence[0] === p.symbol;
        return Number(expected(b)) - Number(expected(a));
      });
      const shakes = byExpected.map((p, index) => ({
        v: 2, t: "SHAKE", s: session.session_id, d: duel.id, h: p.hardware_id,
        b: p.boot_id, q: 100000 + index, n: p.n,
      }));
      // <=14 producers, one copy, then a different gesture from the same Buddy.
      await rpc({ radio: [...shakes, shakes[0], { ...shakes[0], q: 200000 }] });
      // The native clock is accelerated; wait for its callback instant to be unambiguously in the past.
      await delay(150);
      await waitFor(() => queue.items.size === 0 && envelopes.length === shakes.length + 2,
        "ordered SHAKE durable drain");
      assert.deepEqual(envelopes.map((e) => e.r), Array.from({ length: shakes.length + 2 }, (_, i) => i + 1));
      assert.equal(envelopes[shakes.length].duplicate, true);
      assert.equal(envelopes[shakes.length + 1].duplicate, false);
      assert.ok(envelopes.every((e) => e.ms === envelopes[0].ms), "callback instant survives USB delay");
      assert.equal(sample.unique_total, commandCount, "SHAKE creates no command or EVENT_ACK");
      const running = (await snapshot()).race.duel;
      const receipts = (await request(base,
        `/api/collections/quest_race_receipts/records?perPage=100&filter=${encodeURIComponent(`session_uuid='${session.session_id}'`)}`,
        { token: credentials.superuser })).items.sort((a, b) => a.r - b.r);
      assert.deepEqual(running.lanes.map((lane) => lane.progress), [1, 1],
        `one progression per team, no duplicate progression: ${receipts.map((r) => JSON.parse(r.result_json).disposition).join(", ")}`);
      assert.equal(receipts.length, shakes.length + 2);
      assert.deepEqual(receipts.map((r) => r.r), envelopes.map((e) => e.r));
      assert.deepEqual(receipts.map((r) => JSON.parse(r.envelope_json)), envelopes,
        "PocketBase retains callback ms, source, copy flag and the exact frame, not only a hash");
      console.log(JSON.stringify({ scenario: "ordered-shake", buddies: count, producers: shakes.length,
        envelopes: receipts.length, radio_duplicates: 1, distinct_gestures: shakes.length + 1,
        lost: state.shake_lost, cursor: bridge.ordered.state.cursor,
        commands_added: sample.unique_total - commandCount, callback_ms: envelopes[0].ms,
        progress: running.lanes.map((lane) => lane.progress) }));
      bridge.receive = originalReceive;
      bridge.detached(); await rpc({ connected: false });
      clock += 2500; await rpc({ until: clock });
      await rpc({ connected: true }); bridge.attach(transport);
      await transport.send({ v: 1, t: "HOST_STATUS" });
      for (let index = 0; index < 70; index++) await step();
      const reconnected = (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
      if (reconnected.state === "FINISHED") {
        assert.equal(reconnected.valid, false);
        assert.equal(reconnected.reason, "TRANSPORT_INCIDENT");
        assert.equal((await outbox()).length, expected * 2, "one bounded IDLE per target after audited link loss");
      } else {
        assert.equal(reconnected.state, "RUNNING");
        assert.equal((await outbox()).length, expected, "healthy reconnect does not create intentions");
        await mutation("cancel", { duel_id: duel.id, confirmed: true, reason: "Disposable activation rehearsal" });
      }
      assert.deepEqual(reconnected.lanes.map((lane) => lane.progress), [1, 1]);
      assert.ok(reconnected.lanes.every((lane) => lane.freeze_until_ms === 0), "loss/duplicates never create a penalty");
      console.log(JSON.stringify({ scenario: "ordered-reconnect", buddies: count,
        outcome: reconnected.state === "FINISHED" ? "AUDITED_INVALIDATION" : "SAME_EPOCH_RESUME",
        output_lost: bridge.state.heartbeat.output_dropped, progress: [1, 1] }));
      await mutation("prepare", { fixture_id: current.race.calendar[1].fixture_id }, randomUUID(), 503);
      await waitFor((s) => s.race.private.duels.find((d) => d.id === duel.id).idle.every((p) => p.acknowledged),
        "all IDLE proofs");
      assert.ok(state.buddies.every((buddy) => !buddy.race_active));
      assert.deepEqual((await snapshot()).assignments, frozen.assignments);
      let rows = await outbox();
      assert.equal(rows.length, expected * 2);
      assert.ok(rows.filter((row) => JSON.parse(row.frame_json).on).every((row) => row.business_status === "cancelled"));
      assert.ok(rows.filter((row) => !JSON.parse(row.frame_json).on).every((row) => row.business_status === "acknowledged"));
      const stableTotal = sample.unique_total;
      for (let index = 0; index < 50; index++) await step();
      assert.equal(sample.unique_total, stableTotal, "no ACK amplification after convergence");
      const commands = rows.length, radioFrames = state.race_radio;
      assert.ok(radioFrames <= commands * 3);
      console.log(JSON.stringify({ scenario: "activation-only", buddies: count, targeted: expected,
        spectators: count - expected, unique_commands: commands, radio_frames: radioFrames,
        radio_repetitions: radioFrames - commands, active_acks_expected: expected, active_acks_received: expected,
        idle_acks_expected: expected, idle_acks_received: expected, ack_packets: state.race_ack_packets,
        preparation_simulated_ms: preparationMs, preparation_wall_ms: preparationRealMs,
        offers: rows.reduce((sum, row) => sum + row.offer_total, 0),
        peak_waiting_outbox: peakWaiting, peak_durable: queue.peak, state_after_active: "READY" }));
      await deliver(await rpc({ gateway_reboot: true }));
      await new Promise((resolve) => setTimeout(resolve, 10100));
      await waitFor((s) => s.race.private.ingress?.gb === bridge.ready?.b &&
        s.race.private.ingress?.lost === 0 && s.race.private.ingress?.calibration &&
        Date.now() - s.race.private.ingress.calibration.at < 1000, "new Gateway epoch qualification", 1000);
      assert.equal((await outbox()).length, expected * 2, "Gateway reboot preserves command identities");
      const nextDuel = await mutation("prepare", { fixture_id: current.race.calendar[1].fixture_id });
      duel = (await snapshot()).race.private.duels.find((d) => d.id === nextDuel.duel_id);
      const rebootIndex = parseInt(duel.participants[0].hardware_id, 16) - 1;
      await rpc({ power_on: rebootIndex });
      await waitFor((s) => s.race.private.duels.find((d) => d.id === duel.id).state === "FINISHED", "Buddy reboot invalidates PREPARING");
      assert.equal((await snapshot()).race.private.duels.find((d) => d.id === duel.id).reason, "PARTICIPANT_REBOOT");
      await waitFor(() => state.buddies[rebootIndex].registered, "rebooted Buddy registration");
      if (!(await snapshot()).race.private.duels.find((d) => d.id === duel.id).idle.every((p) => p.acknowledged)) {
        await mutation("reissue_idle", { reason: "Reconcile rebooted Buddy", confirmed: true });
      }
      await waitFor((s) => s.race.private.duels.find((d) => d.id === duel.id).idle.every((p) => p.acknowledged), "reboot IDLE reconciliation");
      const phase = (await snapshot()).phase_rev;
      const ending = await admin("/api/quest/admin/transition", { session_id: session.session_id, action: "archive_session",
        expected_phase_rev: phase, reason: "Disposable activation simulation complete" });
      for (let index = 0; index < 300; index++) await step();
      if ((await request(base, "/api/quest/public/snapshot")).session) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(ending.lifecycle.deadline) - Date.now() + 30)));
      }
      assert.equal((await request(base, "/api/quest/public/snapshot")).session, null);
      console.log(`PASS activation recovery ${count}: Buddy reboot -> IDLE, Gateway epoch, archive`);
      return;
    }

    bridge.detached();
    await rpc({ connected: false });
    for (let n = 0; n < 80; n++) { clock += 100; await rpc({ until: clock }); }
    await rpc({ connected: true });
    bridge.attach(transport);
    await transport.send({ v: 1, t: "HOST_STATUS" });
    const reconnect = await settle(10000);
    await deliver(await rpc({ gateway_reboot: true }));
    const gatewayRestart = await settle(10000);
    assert.ok(state.buddies.every((buddy) => buddy.boots === 1), "no automatic Buddy reboot");
    assert.ok(state.buddies.every((buddy) => buddy.playing), "link loss preserves local game state");

    const privateBefore = await request(base, `/api/quest/admin/snapshot?session_id=${session.session_id}`,
      { token: credentials.admin });
    const rebootBody = { session_id: session.session_id, action: "reboot_buddies",
      hardware_id: "*", expected_phase_rev: phaseRev, confirmed: true };
    await admin("/api/quest/admin/command", { ...rebootBody, confirmed: false }, randomUUID(), 400);
    await request(base, "/api/quest/admin/command", { token: credentials.bridge,
      headers: { "Idempotency-Key": randomUUID() }, body: rebootBody, status: 403 });
    const key = randomUUID();
    await rpc({ missed_reboot: count - 1 });
    const operation = await admin("/api/quest/admin/command", rebootBody, key);
    assert.deepEqual(await admin("/api/quest/admin/command", rebootBody, key), operation);
    const reboot = await settle(20000);
    let snapshot = await request(base, `/api/quest/admin/snapshot?session_id=${session.session_id}`,
      { token: credentials.admin });
    assert.equal(snapshot.reboot.targets.filter((device) => device.returned).length, count - 1);
    assert.equal(state.buddies.at(-1).boots, 1);
    assert.ok(state.buddies.slice(0, -1).every((buddy) => buddy.boots === 2));
    assert.ok(state.buddies.every((buddy) => buddy.playing), "rebooted Buddies resynchronize the server game");
    await rpc({ missed_reboot: -1 });
    await admin("/api/quest/admin/command", { ...rebootBody, hardware_id: snapshot.devices.at(-1).hardware_id });
    await settle(15000);
    assert.ok(state.buddies.every((buddy) => buddy.boots === 2), "NVS replay protection prevents repeated boots");
    assert.ok(state.buddies.every((buddy) => buddy.playing), "targeted recovery resumes the server game");
    snapshot = await request(base, `/api/quest/admin/snapshot?session_id=${session.session_id}`,
      { token: credentials.admin });
    assert.equal(snapshot.reboot.targets[0].returned, true);
    assert.deepEqual(snapshot.assignments, privateBefore.assignments, "frozen assignments survive all recovery paths");

    const stable = sample.unique_total;
    await settle(30000);
    assert.equal(sample.unique_total, stable, "no retransmission loop after convergence");
    assert.ok(sample.unique_total <= 10 * count + 10, "bounded number of command identities");
    assert.ok(bridge.metrics.peakLocal <= 1);
    assert.ok(queue.peak < 512);
    console.log(JSON.stringify({ buddies: count, registration_ms: registration, assignment_with_outage_ms: assignment,
      start_with_ack_loss_ms: start, usb_reconnect_ms: reconnect, gateway_restart_ms: gatewayRestart,
      reboot_broadcast_ms: reboot, peak_unique_waiting: peakWaiting, peak_durable: queue.peak,
      peak_local_commands: bridge.metrics.peakLocal, total_unique: sample.unique_total,
      offers: sample.offers_total, reoffers: sample.reoffers_total, radio_attempts: bridge.metrics.radioAttempts,
      gateway: bridge.state.heartbeat }));
    // Two distinct failures: a powered Buddy misses END; another is unplugged until B.
    const sessionA = session.session_id;
    await rpc({ missed_end: count - 1, power_off: count - 2 });
    const archiveKey = randomUUID();
    const archiveBody = { session_id: sessionA, action: "archive_session",
      expected_phase_rev: phaseRev, reason: "Lifecycle integration rehearsal" };
    const ending = await admin("/api/quest/admin/transition", archiveBody, archiveKey);
    assert.equal(ending.phase, "ENDING");
    assert.deepEqual(await admin("/api/quest/admin/transition", archiveBody, archiveKey), ending);
    await admin("/api/quest/admin/session", { channel: 1 }, randomUUID(), 409);
    await admin("/api/quest/admin/command", rebootBody, randomUUID(), 409);
    bridge.detached();
    await rpc({ connected: false });
    clock += 5000;
    await rpc({ until: clock });
    await rpc({ connected: true });
    bridge.attach(transport);
    errors.length = 0;
    await deliver(await rpc({ gateway_reboot: true }));
    for (let n = 0; n < 250; n++) await step();
    let archived = await request(base, `/api/quest/admin/snapshot?session_id=${sessionA}`,
      { token: credentials.admin });
    assert.equal(archived.lifecycle.acknowledged.length, count - 2);
    console.log(JSON.stringify({ buddies: count, checkpoint: "ENDING", gateway: bridge.state.heartbeat,
      rx_queue_dropped: state.rx_queue_dropped, transport_errors: transportErrors() }));
    noQueueStorm("ENDING");
    assert.ok(state.buddies.slice(0, -2).every((buddy) => !buddy.playing && buddy.stored_revision === 0));
    assert.ok(state.buddies.at(-1).playing, "foreign discovery must not discard an active game without END");
    await new Promise((resolve) => setTimeout(resolve,
      Math.max(0, Date.parse(ending.lifecycle.deadline) - Date.now() + 30)));
    assert.equal((await request(base, "/api/quest/public/snapshot")).session, null);
    archived = await request(base, `/api/quest/admin/snapshot?session_id=${sessionA}`,
      { token: credentials.admin });
    assert.equal(archived.phase, "ARCHIVED");
    assert.equal(archived.lifecycle.missing.length, 2, "absent Buddies never block archive beyond 20s");
    session = await admin("/api/quest/admin/session", { channel: 1 }, randomUUID(), 201);
    phaseRev = 0;
    await rpc({ missed_end: -1, power_on: count - 2 });
    // Admin/WebSerial reconnect between B creation and HOST_SYNC must recover using the old Gateway session.
    bridge.detached();
    bridge.attach(transport);
    await transport.send({ v: 1, t: "HOST_STATUS" });
    const recovery = await settle(35000);
    console.log(JSON.stringify({ buddies: count, checkpoint: "B_REGISTERED", gateway: bridge.state.heartbeat,
      rx_queue_dropped: state.rx_queue_dropped, transport_errors: transportErrors() }));
    noQueueStorm("B_REGISTERED");
    assert.ok(state.buddies.every((buddy) => buddy.session === session.session_id &&
      buddy.registered && buddy.revision === 0 && buddy.stored_revision === 0 && !buddy.playing));
    const newSnapshot = await request(base, `/api/quest/admin/snapshot?session_id=${session.session_id}`,
      { token: credentials.admin });
    assert.equal(newSnapshot.devices.length, count);
    assert.deepEqual(newSnapshot.assignments, []);
    assert.equal(newSnapshot.devices.every((device) => device.assignment_ack_rev === 0), true);
    assert.ok(state.buddies.slice(0, -2).every((buddy) => buddy.boots === 2), "no reboot used to change sessions");
    const beforeStaleReboot = state.buddies.map((buddy) => buddy.boots);
    await transport.send(operation.command);
    for (let n = 0; n < 20; n++) await step();
    assert.deepEqual(state.buddies.map((buddy) => buddy.boots), beforeStaleReboot);
    await transition("close_registration");
    await transition("create_assignments");
    await settle();
    await transition("start_game");
    await settle(10000);
    assert.ok(state.buddies.every((buddy) => buddy.playing && buddy.session === session.session_id));
    noQueueStorm("GAME_START B");
    console.log(JSON.stringify({ buddies: count, lifecycle_recovery_ms: recovery,
      missing_at_archive: archived.lifecycle.missing.length, gateway: bridge.state.heartbeat,
      rx_queue_dropped: state.rx_queue_dropped, transport_errors: transportErrors() }));
    await admin("/api/quest/admin/transition", { session_id: session.session_id,
      action: "archive_session", expected_phase_rev: phaseRev, reason: "Disposable radio simulation completed" });
    for (let n = 0; n < 350; n++) await step();
    assert.equal((await request(base, "/api/quest/public/snapshot")).session, null);
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
    lines.close();
  }
}

async function main() {
  const [binary, harness, ...selected] = process.argv.slice(2);
  assert.ok(binary && harness, "Usage: node radio-flow.cjs POCKETBASE RADIO_HARNESS");
  await binarySmoke(binary, async (base, password, restarted) => {
    if (restarted) {
      assert.deepEqual(await request(base, "/api/quest/public/snapshot"), { session: null });
      return;
    }
    const superuser = await request(base, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    });
    const credentials = { superuser: superuser.token, password };
    for (const role of ["quest_admin", "quest_bridge", "quest_clock"]) {
      await request(base, "/api/collections/quest_users/records", { token: superuser.token,
        body: { email: `${role}@example.invalid`, password, passwordConfirm: password, role } });
      credentials[role.slice(6)] = (await request(base, "/api/collections/quest_users/auth-with-password", {
        body: { identity: `${role}@example.invalid`, password },
      })).token;
    }
    const race = selected[0] === "--race";
    const finale = selected[0] === "--final";
    if (race || finale) selected.shift();
    const counts = selected.length ? selected.map(Number) : finale ? [35] : race ? [15, 65, 70] : [4, 20, 70];
    for (const count of counts) {
      assert.ok((finale ? [35] : race ? [15, 65, 70] : [4, 20, 70]).includes(count), "Unsupported scenario size");
      await simulate(base, credentials, count, harness, race, finale);
    }
  });
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
