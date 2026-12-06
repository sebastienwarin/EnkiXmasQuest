// All credentials, data, hooks and ports are disposable and local to this process.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");
const { request } = require("./pocketbase-smoke.cjs");
const { runClock } = require("../../backend/pocketbase/quest-clock.cjs");
const root = path.resolve(__dirname, "../../backend/pocketbase");
const contract = fs.readFileSync(path.join(__dirname, "../fixtures/challenge-2-v2.jsonl"), "utf8")
  .trim().split(/\r?\n/).map(JSON.parse);

async function main(binary) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "quest-race-smoke-"));
  const hooks = path.join(directory, "hooks");
  fs.cpSync(path.join(root, "pb_hooks"), hooks, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "race-harness.pb.js"), path.join(hooks, "test.pb.js"));
  const password = randomBytes(24).toString("hex");
  const args = [`--dir=${path.join(directory, "data")}`, `--hooksDir=${hooks}`,
    `--migrationsDir=${path.join(root, "pb_migrations")}`];
  const portServer = net.createServer();
  await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  let child, logs = "", clockPromise, clockController, transportController, transportPromise;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = new Promise((resolve) => child.once("exit", resolve));
      child.kill(); await exit;
    }
  }
  async function start() {
    child = spawn(binary, ["serve", `--http=127.0.0.1:${port}`, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => { logs += chunk; });
    child.stderr.on("data", (chunk) => { logs += chunk; });
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) throw new Error("PocketBase exited");
      try { await request(url, "/api/health"); return; }
      catch (error) { if (i === 79) throw error; await delay(100); }
    }
  }
  try {
    const setup = spawnSync(binary, ["superuser", "upsert", "smoke@example.invalid", password, ...args],
      { encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stderr);
    await start();
    const superuser = (await request(url, "/api/collections/_superusers/auth-with-password", {
      body: { identity: "smoke@example.invalid", password },
    })).token;
    const users = {};
    for (const role of ["quest_admin", "quest_bridge", "quest_clock"]) {
      users[role] = await request(url, "/api/collections/quest_users/records", {
        token: superuser, body: { email: `${role}@example.invalid`, role, password, passwordConfirm: password },
      });
    }
    const auth = async (role) => (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: `${role}@example.invalid`, password },
    })).token;
    const admin = await auth("quest_admin"), bridge = await auth("quest_bridge"), clock = await auth("quest_clock");
    const call = (op, body = {}, status = 200) =>
      request(url, "/test/race", { token: superuser, body: { op, ...body }, status });
    await request(url, "/api/quest/race/clock/tick", { body: {}, status: 401 });
    for (const token of [admin, bridge]) {
      await request(url, "/api/quest/race/clock/tick", { token, body: {}, status: 403 });
    }
    await request(url, "/api/quest/race/clock/tick", { token: clock, body: { now: 0 }, status: 400 });
    await request(url, "/api/quest/race/admin/championship", { token: bridge, body: {}, status: 403 });
    await request(url, "/api/quest/race/bridge/events", { body: {}, status: 401 });
    await request(url, "/api/quest/race/bridge/events", { token: admin, body: {}, status: 403 });
    await request(url, "/api/quest/race/bridge/events", { token: bridge, body: {}, status: 422 });
    await request(url, "/api/quest/ingest/event", {
      token: bridge, body: contract.find((f) => f.t === "SHAKE"), status: 422,
    });
    const collections = await request(url, "/api/collections?perPage=100", { token: superuser });
    for (const c of collections.items.filter((c) => c.name.startsWith("quest_race") || c.name === "quest_duels")) {
      for (const rule of ["listRule", "viewRule", "createRule", "updateRule", "deleteRule"]) assert.equal(c[rule], null);
      await request(url, `/api/collections/${c.name}/records`, { token: admin, status: 403 });
    }
    clockController = new AbortController();
    let ticks = 0;
    clockPromise = runClock({ base: url, identity: "quest_clock@example.invalid", password,
      signal: clockController.signal, onTick: () => ticks++, log: (message) => console.error(message) });
    const ingest = (body) => request(url, "/api/quest/ingest/event", { token: bridge, body });
    await earlyClosure();
    for (const validatedCount of [0, 1, 2]) await closedBeforeGatewayEpoch(validatedCount);
    const create = await request(url, "/api/quest/admin/session", {
      token: admin, status: 201, body: { channel: 6 }, headers: { "Idempotency-Key": randomUUID() },
    });
    const session = create.session_id;
    // Without an ingress row nor an opened championship there is no durable audit target,
    // so an epoch archive is refused (the client keeps its rows) and race_json is never created.
    const unauditable = await request(url, "/api/quest/race/bridge/retire", { token: bridge, status: 409,
      body: { session_id: session, gb: "4444444444444444", instance_id: randomUUID(),
        archive: { rows: 1, first_r: 1, last_r: 1, reason: "Archive sans cible d'audit" } } });
    assert.equal(unauditable.error, "ARCHIVE_UNAUDITABLE");
    for (let i = 1; i <= 15; i++) {
      await ingest({ v: 1, t: "HELLO", s: session, h: i.toString(16).padStart(16, "0"),
        b: "1111111111111111", q: 1, fw: "race-smoke" });
    }
    const snapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${session}`, { token: admin });
    const transition = async (action, extra = {}) => {
      const current = await snapshot();
      return request(url, "/api/quest/admin/transition", { token: admin,
        headers: { "Idempotency-Key": randomUUID() },
        body: { session_id: session, expected_phase_rev: current.phase_rev, action, ...extra } });
    };
    await transition("close_registration");
    await transition("create_assignments");
    let frozen = await snapshot();
    for (const a of frozen.assignments) await ingest({
      v: 1, t: "ASSIGN_ACK", s: session, h: a.hardware_id, b: "1111111111111111", q: 2, rev: 1,
    });
    await transition("start_game");

    async function earlyClosure() {
      const earlyCreate = await request(url, "/api/quest/admin/session", {
        token: admin, status: 201, body: { channel: 6 }, headers: { "Idempotency-Key": randomUUID() },
      });
      const earlySession = earlyCreate.session_id;
      for (let i = 16; i <= 30; i++) await ingest({
        v: 1, t: "HELLO", s: earlySession, h: i.toString(16).padStart(16, "0"),
        b: "1111111111111111", q: 1, fw: "race-smoke",
      });
      const earlySnapshot = () => request(url, `/api/quest/admin/snapshot?session_id=${earlySession}`, { token: admin });
      const earlyRecords = async (table) => (await request(url,
        `/api/collections/${table}/records?perPage=200&filter=${encodeURIComponent(`session_uuid='${earlySession}'`)}`,
        { token: superuser })).items;
      const earlyTransition = async (action, extra = {}) => request(url, "/api/quest/admin/transition", {
        token: admin, headers: { "Idempotency-Key": randomUUID() },
        body: { session_id: earlySession, expected_phase_rev: (await earlySnapshot()).phase_rev, action, ...extra },
      });
      await earlyTransition("close_registration");
      await earlyTransition("create_assignments");
      const earlyAssigned = await earlySnapshot();
      for (const a of earlyAssigned.assignments) await ingest({
        v: 1, t: "ASSIGN_ACK", s: earlySession, h: a.hardware_id, b: "1111111111111111", q: 2, rev: 1,
      });
      await earlyTransition("start_game");
      const earlyTeamRows = (await earlyRecords("quest_teams")).sort((a, b) => a.team_id.localeCompare(b.team_id));
      const validTeam = earlyTeamRows[0], unfinishedTeam = earlyTeamRows[1];
      const validAccess = await request(url, "/api/quest/team/access", { status: 201,
        body: { session_id: earlySession, color: validTeam.color } });
      const unfinishedAccess = await request(url, "/api/quest/team/access", { status: 201,
        body: { session_id: earlySession, color: unfinishedTeam.color } });
      const wordBody = { session_id: earlySession, expected_phase_rev: (await earlySnapshot()).phase_rev, word: validTeam.word };
      const wordHeaders = { Authorization: `Bearer ${validAccess.token}`, "Idempotency-Key": randomUUID() };
      const wordResult = await request(url, "/api/quest/team/word", { headers: wordHeaders, body: wordBody });
      const beforeClose = await earlySnapshot();
      const beforeTeams = await earlyRecords("quest_teams");
      const beforeOutbox = await earlyRecords("quest_command_outbox");
      const beforeEventCount = (await earlyRecords("quest_device_events")).length;
      const countCommands = (rows, type) => rows.filter((row) => row.command_type === type).length;
      const ackRevisions = (value) => value.devices.map((device) => ({
        hardware_id: device.hardware_id, assignment: device.assignment_ack_rev, start: device.game_start_ack_rev,
      }));
      assert.ok(beforeClose.devices.every((device) => device.game_start_ack_rev === 0));
      assert.equal(countCommands(beforeOutbox, "CELEBRATE"), validTeam.active_count);
      const closeBody = { session_id: earlySession, expected_phase_rev: beforeClose.phase_rev,
        action: "close_word", reason: "Équipe bloquée malgré l’accompagnement", confirmed: true };
      const closeKey = randomUUID();
      await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: { ...closeBody, confirmed: false }, status: 400,
        headers: { "Idempotency-Key": randomUUID() },
      });
      const closeRequest = () => request(url, "/api/quest/race/admin/championship", {
        token: admin, body: closeBody, headers: { "Idempotency-Key": closeKey },
      });
      const [closed, concurrent] = await Promise.all([closeRequest(), closeRequest()]);
      assert.deepEqual(concurrent, closed);
      assert.deepEqual(await closeRequest(), closed);
      assert.equal((await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: closeBody, headers: { "Idempotency-Key": randomUUID() }, status: 409,
      })).error, "STALE_REVISION");
      assert.equal(closed.phase, "SEQUENCE");
      assert.equal(closed.phase_rev, beforeClose.phase_rev + 1);
      assert.equal(closed.word_closure.actor_id, users.quest_admin.id);
      assert.equal(closed.word_closure.validated_count, 1);
      assert.equal(closed.word_closure.not_completed_count, 2);
      assert.deepEqual(closed.word_closure.teams.map(({ word_validated, rank, bonus, state }) =>
        ({ word_validated, rank, bonus, state })), [
        { word_validated: true, rank: 1, bonus: 2, state: "WORD_VALIDATED" },
        { word_validated: false, rank: null, bonus: 0, state: "WORD_NOT_COMPLETED" },
        { word_validated: false, rank: null, bonus: 0, state: "WORD_NOT_COMPLETED" },
      ]);
      assert.equal(closed.word_closure.sync_queued, earlyAssigned.assignments.length);
      const closedSnapshot = await earlySnapshot();
      assert.equal(closedSnapshot.race, null, "closure creates no championship or READY");
      assert.deepEqual(closedSnapshot.word_closure, closed.word_closure);
      assert.deepEqual(closedSnapshot.assignments, earlyAssigned.assignments);
      assert.deepEqual(ackRevisions(closedSnapshot), ackRevisions(beforeClose), "closing never manufactures Buddy ACKs");
      assert.equal((await earlyRecords("quest_device_events")).length, beforeEventCount);
      const afterTeams = await earlyRecords("quest_teams");
      assert.equal(afterTeams.find((team) => team.id === validTeam.id).word_completed_at,
        beforeTeams.find((team) => team.id === validTeam.id).word_completed_at);
      const closedOutbox = await earlyRecords("quest_command_outbox");
      for (const type of ["CELEBRATE", "EVENT_ACK", "RACE_SET"]) {
        assert.equal(countCommands(closedOutbox, type), countCommands(beforeOutbox, type), `no invented ${type}`);
      }
      const phaseCommands = ["SYNC_STATE", "GAME_START", "CELEBRATE", "RACE_SET"];
      const pending = closedOutbox.filter((row) => row.business_status === "pending" && phaseCommands.includes(row.command_type));
      assert.equal(pending.length, earlyAssigned.assignments.length);
      assert.ok(pending.every((row) => row.command_type === "SYNC_STATE" && row.transport_status === "pending"));
      const syncFrames = pending.map((row) => JSON.parse(row.frame_json));
      assert.ok(syncFrames.every((frame) => frame.t === "SYNC_STATE" && frame.phase === "SEQUENCE" && frame.mode === "WAIT"));
      assert.deepEqual(syncFrames.map((frame) => frame.to).sort(), earlyAssigned.assignments.map((a) => a.hardware_id).sort());
      const offered = await request(url, "/api/quest/bridge/outbox?limit=32", { token: bridge });
      const offeredSync = offered.commands.filter((command) => command.frame.t === "SYNC_STATE");
      assert.deepEqual(offeredSync.map((command) => command.id).sort(), pending.map((row) => row.usb_id).sort());
      for (const command of offeredSync) await request(url, "/api/quest/bridge/transport", {
        token: bridge, body: { v: 1, t: "RADIO_TX_STATUS", id: command.id, attempt: 1, result: "DRIVER_ACCEPTED" },
      });
      const deliveredSync = (await earlyRecords("quest_command_outbox")).filter((row) => row.command_type === "SYNC_STATE");
      assert.ok(deliveredSync.every((row) => row.transport_status === "driver_accepted" && row.business_status === "pending"),
        "driver acceptance is not a Buddy receipt or business ACK");
      assert.deepEqual(ackRevisions(await earlySnapshot()), ackRevisions(beforeClose));
      assert.equal((await earlyRecords("quest_device_events")).length, beforeEventCount);
      await stop(); await start();
      assert.deepEqual((await earlySnapshot()).word_closure, closed.word_closure);
      assert.deepEqual(await closeRequest(), closed, "idempotency survives a real PocketBase restart");
      assert.equal(countCommands(await earlyRecords("quest_command_outbox"), "SYNC_STATE"), syncFrames.length);
      assert.deepEqual(await request(url, "/api/quest/team/word", { headers: wordHeaders, body: wordBody }),
        { ...wordResult, duplicate: true });
      const late = await request(url, "/api/quest/team/word", { status: 409,
        headers: { Authorization: `Bearer ${unfinishedAccess.token}`, "Idempotency-Key": randomUUID() },
        body: { session_id: earlySession, expected_phase_rev: closed.phase_rev, word: unfinishedTeam.word },
      });
      assert.equal(late.error, "INVALID_PHASE");
      const rebootedHardware = earlyAssigned.assignments.find((a) => a.team_id === unfinishedTeam.team_id).hardware_id;
      await ingest({ v: 1, t: "HELLO", s: earlySession, h: rebootedHardware,
        b: "3333333333333333", q: 1, fw: "race-smoke" });
      const resync = await ingest({ v: 1, t: "SYNC_REQUEST", s: earlySession, h: rebootedHardware,
        b: "3333333333333333", q: 2, rev: earlyAssigned.assignment_rev });
      const rebootSync = resync.commands.find((command) => command.frame?.t === "SYNC_STATE")?.frame;
      assert.ok(rebootSync, "reboot receives an explicit current-state synchronization");
      assert.equal(rebootSync.phase, "SEQUENCE");
      assert.equal(rebootSync.mode, "WAIT");
      assert.equal(rebootSync.to, rebootedHardware);
      assert.ok(resync.commands.every((command) => command.frame?.t !== "CELEBRATE"));
      assert.equal(countCommands(await earlyRecords("quest_command_outbox"), "CELEBRATE"), validTeam.active_count);
      const openedEarly = await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: { session_id: earlySession, expected_phase_rev: closed.phase_rev, action: "open" },
        headers: { "Idempotency-Key": randomUUID() },
      });
      assert.equal(openedEarly.phase_rev, closed.phase_rev);
      const earlyOpenedSnapshot = await earlySnapshot();
      assert.deepEqual(earlyOpenedSnapshot.race.standings.map(({ bonus }) => bonus), [2, 0, 0]);
      assert.equal(earlyOpenedSnapshot.race.calendar.length, 3);
      assert.equal(earlyOpenedSnapshot.race.duel, null, "opening does not start a duel");
      await earlyTransition("archive_session", { reason: "Disposable early closure scenario complete" });
      const ending = await earlySnapshot();
      for (const [index, hardware] of ending.lifecycle.targets.entries()) await ingest({
        v: 1, t: "SESSION_END_ACK", s: earlySession, h: hardware,
        b: ending.devices.find((device) => device.hardware_id === hardware).boot_id,
        q: 10000 + index, id: ending.lifecycle.end_id,
      });
      await request(url, "/api/quest/public/snapshot");
      console.log("PASS: early closure; real word, concurrent/restart idempotency, real ranks/bonuses, no invented ACK/CELEBRATE/READY, reboot SEQUENCE/WAIT, late word refused, separate opening");
    }

    // Field incident 06.5a.2: the deployed Gateway establishes its race epoch as soon as the
    // session reaches SEQUENCE. Before opening, that epoch must not look like a FINISHED championship.
    async function closedBeforeGatewayEpoch(validatedCount) {
      const created = await request(url, "/api/quest/admin/session", {
        token: admin, status: 201, body: { channel: 6 }, headers: { "Idempotency-Key": randomUUID() },
      });
      const id = created.session_id, first = 31 + validatedCount * 15;
      for (let i = first; i < first + 15; i++) await ingest({
        v: 1, t: "HELLO", s: id, h: i.toString(16).padStart(16, "0"), b: "1111111111111111", q: 1, fw: "race-smoke",
      });
      const view = () => request(url, `/api/quest/admin/snapshot?session_id=${id}`, { token: admin });
      const records = async (table) => (await request(url,
        `/api/collections/${table}/records?perPage=200&filter=${encodeURIComponent(`session_uuid='${id}'`)}`,
        { token: superuser })).items;
      const step = async (action, extra = {}) => request(url, "/api/quest/admin/transition", {
        token: admin, headers: { "Idempotency-Key": randomUUID() },
        body: { session_id: id, expected_phase_rev: (await view()).phase_rev, action, ...extra },
      });
      await step("close_registration");
      await step("create_assignments");
      const assigned = await view();
      for (const a of assigned.assignments) await ingest({
        v: 1, t: "ASSIGN_ACK", s: id, h: a.hardware_id, b: "1111111111111111", q: 2, rev: 1,
      });
      await step("start_game");
      const teams = (await records("quest_teams")).sort((a, b) => a.team_id.localeCompare(b.team_id));
      assert.equal(teams.length, 3);
      for (const team of teams.slice(0, validatedCount)) {
        const access = await request(url, "/api/quest/team/access", { status: 201, body: { session_id: id, color: team.color } });
        await request(url, "/api/quest/team/word", {
          headers: { Authorization: `Bearer ${access.token}`, "Idempotency-Key": randomUUID() },
          body: { session_id: id, expected_phase_rev: (await view()).phase_rev, word: team.word },
        });
      }
      const celebrateBefore = (await records("quest_command_outbox")).filter((r) => r.command_type === "CELEBRATE").length;
      const beforeClose = await view();
      const closeBody = { session_id: id, expected_phase_rev: beforeClose.phase_rev, action: "close_word",
        reason: "Clôture anticipée de recette", confirmed: true };
      const closeKey = randomUUID();
      const closed = await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: closeBody, headers: { "Idempotency-Key": closeKey } });
      assert.deepEqual(await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: closeBody, headers: { "Idempotency-Key": closeKey } }), closed);
      await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: closeBody, headers: { "Idempotency-Key": randomUUID() }, status: 409 });
      assert.equal(closed.phase, "SEQUENCE");
      assert.equal(closed.word_closure.validated_count, validatedCount);
      // The real Gateway adapter: the epoch is accepted in SEQUENCE before the championship is opened.
      const gb = `44444444444444${(10 + validatedCount).toString(16).padStart(2, "0")}`;
      await request(url, "/api/quest/race/bridge/epoch", { token: bridge, body: {
        session_id: id, gb, instance_id: randomUUID(), last_r: 0,
        caps: { v: 2, t: "GATEWAY_CAPS", b: gb, race: 2, ordered_rx: false } } });
      for (let reload = 0; reload < 2; reload++) {
        const waiting = await view();
        assert.equal(waiting.phase, "SEQUENCE");
        assert.equal(waiting.race, null, "a gateway epoch alone is not an opened (or FINISHED) championship");
        assert.deepEqual(waiting.word_closure, closed.word_closure);
        const publicWaiting = await request(url, "/api/quest/public/snapshot");
        assert.equal(publicWaiting.session.phase, "SEQUENCE");
        assert.equal(publicWaiting.race, null);
        assert.equal(publicWaiting.teams.filter((t) => t.word_validated === true).length, validatedCount);
      }
      assert.equal((await records("quest_race_fixtures")).length, 0);
      assert.equal((await records("quest_race_standings")).length, 0);
      assert.equal((await records("quest_duels")).length, 0);
      const refused = await request(url, "/api/quest/race/admin/duel", { token: admin, status: 409,
        headers: { "Idempotency-Key": randomUUID() },
        body: { session_id: id, action: "prepare", fixture_id: "000000000000000", expected_phase_rev: closed.phase_rev,
          expected_championship_rev: 1, expected_duel_rev: 0 } });
      assert.equal(refused.error, "INVALID_PHASE", "no duel before the explicit opening");
      const openBody = { session_id: id, expected_phase_rev: closed.phase_rev, action: "open" };
      const openKey = randomUUID();
      const opened = await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: openBody, headers: { "Idempotency-Key": openKey } });
      assert.deepEqual(await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: openBody, headers: { "Idempotency-Key": openKey } }), opened);
      assert.equal((await request(url, "/api/quest/race/admin/championship", {
        token: admin, body: openBody, headers: { "Idempotency-Key": randomUUID() }, status: 409 })).error, "INVALID_PHASE");
      for (let reload = 0; reload < 2; reload++) {
        const race = (await view()).race;
        assert.equal(race.championship_state, "IN_PROGRESS");
        assert.equal(race.calendar.length, 3);
        assert.ok(race.calendar.every((f) => f.status === "SCHEDULED" && f.result_duel_id === null));
        assert.equal(race.duel, null);
        assert.equal(race.private.duels.length, 0);
        assert.equal(race.private.ingress.gb, gb, "opening keeps the Gateway epoch");
        assert.deepEqual(Object.fromEntries(race.standings.map((s) => [s.team_id, [s.bonus, s.played]])),
          Object.fromEntries(teams.map((t, i) => [t.team_id, [i < validatedCount ? [2, 1][i] : 0, 0]])));
        const publicOpened = (await request(url, "/api/quest/public/snapshot")).race;
        assert.equal(publicOpened.championship_state, "IN_PROGRESS");
        assert.equal(publicOpened.calendar.length, 3);
      }
      const finalTeams = await records("quest_teams");
      assert.equal(finalTeams.filter((t) => t.state === "WORD_VALIDATED").length, validatedCount);
      assert.equal(finalTeams.filter((t) => t.state === "WORD_NOT_COMPLETED").length, 3 - validatedCount);
      const outbox = await records("quest_command_outbox");
      assert.equal(outbox.filter((r) => r.command_type === "CELEBRATE").length, celebrateBefore);
      assert.equal(outbox.filter((r) => r.command_type === "RACE_SET").length, 0);
      const pendingSync = outbox.filter((r) => r.command_type === "SYNC_STATE" && r.business_status === "pending");
      assert.equal(pendingSync.length, assigned.assignments.length);
      assert.ok(pendingSync.every((r) => JSON.parse(r.frame_json).phase === "SEQUENCE" && JSON.parse(r.frame_json).mode === "WAIT"));
      assert.ok((await view()).devices.every((d) => d.game_start_ack_rev === 0), "no invented Buddy ACK");
      assert.ok(outbox.every((r) => r.command_type !== "SHAKE" && JSON.parse(r.frame_json).t !== "SHAKE"), "no outbound SHAKE");
      assert.equal((await records("quest_device_events")).filter((e) => e.event_type === "SHAKE").length, 0, "no invented SHAKE");
      assert.equal((await records("quest_race_receipts")).length, 0, "no race radio receipt before any duel");
      await step("archive_session", { reason: "Disposable incident regression complete" });
      const ending = await view();
      for (const [index, hardware] of ending.lifecycle.targets.entries()) await ingest({
        v: 1, t: "SESSION_END_ACK", s: id, h: hardware,
        b: ending.devices.find((device) => device.hardware_id === hardware).boot_id,
        q: 10000 + index, id: ending.lifecycle.end_id,
      });
      await request(url, "/api/quest/public/snapshot");
      console.log(`PASS: incident ${validatedCount}/3 words; gateway epoch before opening is not FINISHED, no duel before open, idempotent close/open, 3 fixtures, bonuses kept, epoch preserved, no invented SHAKE/ACK/CELEBRATE`);
    }

    const sessionRows = await request(url, `/api/collections/quest_sessions/records?filter=${encodeURIComponent(`session_uuid='${session}'`)}`,
      { token: superuser });
    const sessionRecordId = sessionRows.items[0].id;
    await request(url, `/api/collections/quest_sessions/records/${sessionRecordId}`, {
      token: superuser, method: "PATCH", body: { config: { race_firmware_allowlist: ["race-smoke"] } },
    });
    const teamRows = (await request(url, `/api/collections/quest_teams/records?filter=${encodeURIComponent(`session_uuid='${session}'`)}`,
      { token: superuser })).items;
    teamRows.sort((a, b) => a.team_id.localeCompare(b.team_id));
    // Fixture seeding belongs to the test client, not the application.
    for (let i = 0; i < teamRows.length; i++) await request(url,
      `/api/collections/quest_teams/records/${teamRows[i].id}`, {
        token: superuser, method: "PATCH",
        body: { state: "WORD_VALIDATED", word_completed_at: new Date(Date.now() - 3000 + i * 1000).toISOString() },
      });
    const openBody = { session_id: session, expected_phase_rev: (await snapshot()).phase_rev, action: "open" };
    const openKey = randomUUID();
    await request(url, `/api/collections/quest_sessions/records/${sessionRecordId}`, {
      token: superuser, method: "PATCH", body: { race_contract: 0 },
    });
    await request(url, "/api/quest/race/admin/championship", {
      token: admin, body: openBody, headers: { "Idempotency-Key": randomUUID() }, status: 422,
    });
    await request(url, `/api/collections/quest_sessions/records/${sessionRecordId}`, {
      token: superuser, method: "PATCH", body: { race_contract: 2 },
    });
    const opened = await request(url, "/api/quest/race/admin/championship", {
      token: admin, body: openBody, headers: { "Idempotency-Key": openKey },
    });
    assert.deepEqual(await request(url, "/api/quest/race/admin/championship", {
      token: admin, body: openBody, headers: { "Idempotency-Key": openKey },
    }), opened);
    let current = await snapshot();
    assert.deepEqual(current.assignments, frozen.assignments);
    assert.deepEqual(current.race.standings.map((s) => s.bonus), [2, 1, 1]);
    assert.equal(current.race.championship_state, "IN_PROGRESS", "3/3 opening is not a final standing");
    assert.equal(current.race.calendar.length, 3);
    const connection = { session_id: session, gb: "2222222222222222",
      instance_id: randomUUID(), last_r: 0, owner: users.quest_bridge.id };
    const wireConnection = { session_id: session, gb: connection.gb, instance_id: connection.instance_id };
    const control = (action, extra = {}, status = 200, token = bridge) =>
      request(url, `/api/quest/race/bridge/${action}`, { token, status, body: { ...wireConnection, ...extra } });
    const caps = { v: 2, t: "GATEWAY_CAPS", b: connection.gb, race: 2, ordered_rx: false };
    await control("epoch", { last_r: 0, caps }, 403, admin);
    await control("epoch", { last_r: 0, caps });
    await control("epoch", { last_r: 0, caps });
    await request(url, "/api/collections/quest_users/records", { token: superuser,
      body: { email: "competing-bridge@example.invalid", role: "quest_bridge", password, passwordConfirm: password } });
    const competing = (await request(url, "/api/collections/quest_users/auth-with-password", {
      body: { identity: "competing-bridge@example.invalid", password },
    })).token;
    await control("epoch", { last_r: 0, caps }, 409, competing);
    await control("epoch", { last_r: 0, caps: { ...caps, ordered_rx: true } }, 409);
    // A reply sampled at 1000 ms is overtaken on the server by a health observed at 1001 ms.
    const clockReply = (id, ms, gb = connection.gb) => ({ reply: { v: 2, t: "CLOCK_REPLY", id, gb, ms } });
    const overtaken = await call("probe", { connection });
    await control("health", { status: { v: 2, t: "RACE_RX_STATUS", gb: connection.gb, last_r: 0, ms: 1001, lost: 0 } });
    const overtakenClock = await call("clock", { connection, ...clockReply(overtaken.id, 1000),
      received: overtaken.t0 + 50 });
    assert.deepEqual(overtakenClock, { window_ms: 50, budget_ms: 100 });
    // Same race through the authenticated route, with the real receipt instant.
    const routed = await control("probe");
    await control("health", { status: { v: 2, t: "RACE_RX_STATUS", gb: connection.gb, last_r: 0, ms: 1003, lost: 0 } });
    const routedClock = await control("clock", clockReply(routed.id, 1002));
    assert.ok(routedClock.window_ms >= 0 && routedClock.window_ms <= 100, JSON.stringify(routedClock));
    // A time acquired before the probe still proves a genuine Gateway clock reversal.
    const reversedProbe = await control("probe");
    const reversedClock = await control("clock", clockReply(reversedProbe.id, 1002), 503);
    assert.equal(reversedClock.error, "CLOCK_UNQUALIFIED");
    assert.equal(reversedClock.detail.code, "GATEWAY_MS_REVERSED");
    // Single flight: a superseded probe and a replayed reply never calibrate.
    const staleProbe = await control("probe"), liveProbe = await control("probe");
    assert.equal((await control("clock", clockReply(staleProbe.id, 1004), 503)).detail.code, "PROBE_MISMATCH");
    await control("clock", clockReply(liveProbe.id, 1005));
    assert.equal((await control("clock", clockReply(liveProbe.id, 1005), 503)).detail.code, "PROBE_MISSING");
    console.log(JSON.stringify({ clock_overtaken_accepted: overtakenClock.window_ms, routed_window_ms: routedClock.window_ms,
      clock_reversal_refused: true, stale_probe_refused: true }));
    const origin = Date.now() - 10000;
    let cursor = 0, seq = 100;
    const gatewayMs = () => Date.now() - origin;
    const unqualified = await control("probe");
    await delay(110);
    const clockRefusal = await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: unqualified.id,
      gb: connection.gb, ms: gatewayMs() } }, 503);
    assert.equal(clockRefusal.error, "CLOCK_UNQUALIFIED");
    assert.equal(clockRefusal.detail.code, "WINDOW_TOO_WIDE");
    assert.ok(clockRefusal.detail.window_ms > 100 && clockRefusal.detail.budget_ms === 100);
    const qualifiedProbe = await control("probe");
    const clockAccepted = await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: qualifiedProbe.id,
      gb: connection.gb, ms: gatewayMs() } });
    assert.ok(Number.isFinite(clockAccepted.window_ms) && clockAccepted.window_ms >= 0 &&
      clockAccepted.window_ms <= 100 && clockAccepted.budget_ms === 100, JSON.stringify(clockAccepted));
    let gatewayLost = 0;
    async function health() {
      const probe = await call("probe", { connection });
      await call("clock", { connection, reply: {
        v: 2, t: "CLOCK_REPLY", id: probe.id, gb: connection.gb, ms: gatewayMs(),
      } });
      await call("health", { connection, status: {
        v: 2, t: "RACE_RX_STATUS", gb: connection.gb, last_r: cursor, ms: gatewayMs(), lost: gatewayLost, compatible: true,
      } });
      // Simulated PRESENCE is server-seeded only inside the disposable client.
      const devices = await request(url,
        `/api/collections/quest_devices/records?perPage=70&filter=${encodeURIComponent(`session_uuid='${session}'`)}`,
        { token: superuser });
      for (const d of devices.items) await request(url, `/api/collections/quest_devices/records/${d.id}`,
        { token: superuser, method: "PATCH", body: { last_seen_at: new Date().toISOString() } });
    }
    while (!ticks) await delay(20);
    await health();
    async function mutation(action, extra = {}, status = 200, key = randomUUID()) {
      const s = await snapshot();
      return request(url, "/api/quest/race/admin/duel", {
        token: admin, status, headers: { "Idempotency-Key": key },
        body: { session_id: session, action, expected_phase_rev: s.phase_rev,
          expected_championship_rev: s.race.snapshot_revision,
          expected_duel_rev: s.race.private.duels.find((d) => d.id === extra.duel_id)?.rev || 0, ...extra },
      });
    }
    async function prepare(fixtureId, action = "prepare") {
      await health();
      const before = await snapshot();
      const body = { session_id: session, action, fixture_id: fixtureId,
        expected_phase_rev: before.phase_rev, expected_championship_rev: before.race.snapshot_revision,
        expected_duel_rev: 0 };
      const headers = { "Idempotency-Key": randomUUID() };
      const prepared = await request(url, "/api/quest/race/admin/duel", { token: admin, body, headers });
      const after = await snapshot();
      assert.deepEqual(await request(url, "/api/quest/race/admin/duel", { token: admin, body, headers }), prepared);
      assert.deepEqual((await snapshot()).race.private.duels, after.race.private.duels);
      await request(url, "/api/quest/race/admin/duel", {
        token: admin, body: { ...body, expected_phase_rev: body.expected_phase_rev + 1 }, headers, status: 409,
      });
      let state = await snapshot();
      const duel = state.race.private.duels.find((d) => d.id === state.race.duel.id);
      const publicView = await request(url, "/api/quest/public/snapshot");
      assert.deepEqual(publicView.race.duel.lanes[0].revealed, Array(10).fill(null));
      await mutation("start", { duel_id: duel.id }, 503);
      for (const p of duel.participants) await call("ack", { frame: {
        v: 2, t: "RACE_ACK", s: session, h: p.hardware_id, b: p.boot_id,
        q: seq++, n: p.n, id: p.command_id,
      } });
      state = await snapshot();
      assert.equal(state.race.duel.state, "READY");
      await request(url, "/api/quest/race/admin/duel", {
        token: admin, headers: { "Idempotency-Key": randomUUID() }, status: 409,
        body: { session_id: session, action: "start", duel_id: duel.id, expected_phase_rev: state.phase_rev,
          expected_championship_rev: state.race.snapshot_revision - 1, expected_duel_rev: state.race.duel.rev },
      });
      await mutation("start", { duel_id: duel.id });
      return (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
    }
    async function idle(duel) {
      const saved = (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
      for (const intent of saved.idle) await call("ack", { frame: {
        v: 2, t: "RACE_ACK", s: session, h: intent.to, b: "1111111111111111",
        q: seq++, n: intent.n, id: intent.id,
      } });
    }
    function line(duel, lane = 0, symbol = duel.lanes[lane].sequence[duel.lanes[lane].progress]) {
      const p = duel.participants.find((p) => p.team_id === duel.lanes[lane].team_id && p.symbol === symbol);
      return { v: 2, t: "RADIO_RX", source: "112233445566", duplicate: false,
        gb: connection.gb, r: ++cursor, ms: gatewayMs(),
        frame: { v: 2, t: "SHAKE", s: session, d: duel.id, h: p.hardware_id,
          b: p.boot_id, q: seq++, n: p.n } };
    }
    const calendar = current.race.calendar;
    const controlProbe = await control("probe");
    await control("clock", { reply: { v: 2, t: "CLOCK_REPLY", id: controlProbe.id,
      gb: connection.gb, ms: gatewayMs() } });
    const status = { v: 2, t: "RACE_RX_STATUS", gb: connection.gb, last_r: 0, ms: gatewayMs(), lost: 0 };
    await control("health", { status: { ...status, compatible: true } }, 422);
    await control("health", { status });
    const activated = await mutation("prepare", { fixture_id: calendar[0].fixture_id });
    let activationDuel = (await snapshot()).race.private.duels.find((d) => d.id === activated.duel_id);
    const raceOutbox = async () => (await request(url,
      `/api/collections/quest_command_outbox/records?perPage=200&filter=${encodeURIComponent(`session_uuid='${session}' && command_type='RACE_SET'`)}`,
      { token: superuser })).items;
    const activeRows = await raceOutbox();
    assert.equal(activeRows.length, activationDuel.participants.length);
    assert.equal(new Set(activeRows.map((r) => r.operation_id)).size, activeRows.length);
    for (let offer = 0; offer < 3; offer++) {
      if (offer) for (const row of activeRows) await request(url,
        `/api/collections/quest_command_outbox/records/${row.id}`, { token: superuser, method: "PATCH",
          body: { last_offered_at: new Date(Date.now() - 6000).toISOString() } });
      const offered = new Set();
      for (let batch = 0; batch < 4 && offered.size < activeRows.length; batch++) {
        const output = await request(url, "/api/quest/bridge/outbox?limit=32&replay=1", { token: bridge });
        for (const command of output.commands) {
          if (command.frame.t === "RACE_SET") {
            assert.equal(command.v, 2);
            assert.ok(activeRows.some((row) => row.usb_id === command.id &&
              row.operation_id === command.frame.id && JSON.parse(row.frame_json).n === command.frame.n));
            offered.add(command.id);
          }
          await request(url, "/api/quest/bridge/transport", { token: bridge,
            body: { v: 1, t: "RADIO_TX_STATUS", id: command.id, attempt: 3, result: "DRIVER_ACCEPTED" } });
        }
      }
      assert.equal(offered.size, activeRows.length);
      const afterOffer = await raceOutbox();
      assert.ok(afterOffer.every((row) => row.offer_count === offer + 1 && row.business_status === "pending"));
      assert.equal((await snapshot()).race.duel.state, "PREPARING", "driver status never acknowledges a Buddy");
      assert.ok(!(await request(url, "/api/quest/bridge/outbox?replay=1", { token: bridge }))
        .commands.some((command) => command.frame.t === "RACE_SET"), "no immediate reoffer or budget reset on reconnect");
    }
    const raceAcks = [];
    for (const p of activationDuel.participants) {
      const envelope = { v: 2, t: "RADIO_RX", source: "112233445566", duplicate: false,
        gb: connection.gb, frame: { v: 2, t: "RACE_ACK", s: session, h: p.hardware_id,
          b: p.boot_id, q: seq++, n: p.n, id: p.command_id } };
      raceAcks.push(envelope);
      const ack = await ingest(envelope);
      assert.equal(ack.accepted, true);
      assert.deepEqual(await ingest(envelope), ack);
      await request(url, "/api/quest/ingest/event", { token: admin, body: envelope, status: 403 });
    }
    assert.equal((await snapshot()).race.duel.state, "PREPARING", "ordered_rx:false never produces READY");
    assert.ok((await raceOutbox()).every((r) => r.business_status === "acknowledged"));
    await mutation("start", { duel_id: activationDuel.id }, 503);
    await mutation("cancel", { duel_id: activationDuel.id, reason: "Activation-only rehearsal cancelled", confirmed: true });
    assert.ok((await raceOutbox()).filter((r) => JSON.parse(r.frame_json).on)
      .every((r) => r.business_status === "cancelled"));
    await mutation("prepare", { fixture_id: calendar[1].fixture_id }, 503);
    const late = structuredClone(raceAcks[0]); late.frame.q = seq++;
    assert.equal((await ingest(late)).accepted, false, "late old ACTIVE cannot revive a duel");
    await idle(activationDuel);
    assert.equal((await raceOutbox()).length, activeRows.length * 2);
    console.log(JSON.stringify({ activation_only: true, unique_active: activeRows.length,
      unique_idle: activeRows.length, active_acks: raceAcks.length, state_after_all_acks: "PREPARING" }));
    let duel = await prepare(calendar[0].fixture_id, "replay");
    await mutation("prepare", { fixture_id: calendar[1].fixture_id }, 409);
    await call("epoch", { connection: { ...connection, instance_id: randomUUID() } }, 409);
    const privateReason = `Explicit disposable cancellation ${duel.participants[0].hardware_id}`;
    await mutation("cancel", { duel_id: duel.id, reason: privateReason, confirmed: true });
    const cancelledPublic = (await request(url, "/api/quest/public/snapshot")).race;
    assert.equal(cancelledPublic.duel.reason, "ADMIN_CANCELLED");
    assert.ok(!JSON.stringify(cancelledPublic).includes(privateReason));
    assert.ok(!JSON.stringify(cancelledPublic).includes(duel.participants[0].hardware_id));
    await mutation("replay", { fixture_id: calendar[0].fixture_id }, 503);
    assert.deepEqual((await snapshot()).race.standings.map((s) => s.total), [2, 1, 1]);
    await idle(duel);
    duel = await prepare(calendar[0].fixture_id, "replay");
    const eventAckCount = async () => (await request(url,
      `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`session_uuid='${session}' && command_type='EVENT_ACK'`)}`,
      { token: superuser })).totalItems;
    // Transport silence is not a loss: the watchdog invalidates without assigning points.
    const silentIngress = (await request(url,
      `/api/collections/quest_race_ingress/records?filter=${encodeURIComponent(`session_uuid='${session}' && gb='${connection.gb}'`)}`,
      { token: superuser })).items[0];
    const silentHealth = JSON.parse(silentIngress.data_json);
    assert.ok(silentHealth.lease_until - Date.now() > 20000);
    const ticksBeforeSilence = ticks;
    // No Bridge health, client tick, snapshot or admin request in this interval.
    await delay(3300);
    const invalid = JSON.parse((await request(url,
      `/api/collections/quest_duels/records?filter=${encodeURIComponent(`duel_id='${duel.id}'`)}`,
      { token: superuser })).items[0].data_json);
    assert.equal(invalid.state, "FINISHED");
    assert.equal(invalid.valid, false);
    assert.equal(invalid.reason, "TRANSPORT_INCIDENT");
    assert.equal(invalid.finished_at, silentHealth.health_at + 3000);
    assert.ok(invalid.finished_at < silentHealth.lease_until, "health expiry, not the 30 s lease, ends RUNNING");
    assert.ok(ticks > ticksBeforeSilence, "the independent server watchdog kept ticking");
    await idle(duel);
    // Lot 10.1: only the same owner/instance/Gateway boot re-arms an expired lease, and only between duels.
    const leaseIngress = async () => (await request(url,
      `/api/collections/quest_race_ingress/records?filter=${encodeURIComponent(`session_uuid='${session}' && gb='${connection.gb}'`)}`,
      { token: superuser })).items[0];
    const expireLease = async () => {
      const record = await leaseIngress(), data = JSON.parse(record.data_json);
      await request(url, `/api/collections/quest_race_ingress/records/${record.id}`, {
        token: superuser, method: "PATCH", body: { data_json: JSON.stringify({ ...data, lease_until: Date.now() - 1 }) },
      });
      return data;
    };
    const leased = await expireLease();
    assert.equal((await snapshot()).race.private.prepare_transport, "LEASE_EXPIRED");
    await control("health", { status: { ...status, last_r: leased.high_r, ms: gatewayMs() } }, 409);
    await control("epoch", { last_r: leased.last_r, caps }, 409, competing);
    await control("epoch", { instance_id: randomUUID(), last_r: leased.last_r, caps }, 409);
    if (leased.last_r > 0) await control("epoch", { last_r: leased.last_r - 1, caps }, 409);
    const otherGb = "eeeeeeeeeeeeeeee";
    const otherIngress = await request(url, "/api/collections/quest_race_ingress/records", {
      token: superuser, status: 200, body: { session_uuid: session, gb: otherGb,
        data_json: JSON.stringify({ ...leased, gb: otherGb, lease_until: Date.now() + 30000 }) },
    });
    await control("epoch", { last_r: leased.last_r, caps }, 409);
    assert.ok(!JSON.parse((await leaseIngress()).data_json).rearm, "another live gb prevents re-arm");
    await request(url, `/api/collections/quest_race_ingress/records/${otherIngress.id}`, {
      token: superuser, method: "PATCH",
      body: { data_json: JSON.stringify({ ...leased, gb: otherGb, lease_until: 0 }) },
    });
    await Promise.all([0, 1].map(() => control("epoch", { last_r: leased.last_r, caps })));
    let rearmed = JSON.parse((await leaseIngress()).data_json);
    assert.equal(rearmed.rearm.count, 1, "concurrent re-arms are serialized: one re-arm, one resume");
    assert.equal(rearmed.instance_id, connection.instance_id);
    assert.equal(rearmed.last_r, leased.last_r, "cursor and acquired events are preserved");
    assert.ok(rearmed.lease_until - Date.now() > 20000, "30 s ownership lease");
    assert.equal(rearmed.calibration, null, "clock must be re-proven");
    assert.equal(rearmed.health_at, 0, "health must be re-proven");
    assert.equal((await snapshot()).race.private.prepare_transport, "TRANSPORT_UNHEALTHY");
    await mutation("replay", { fixture_id: calendar[0].fixture_id }, 503);
    await health();
    assert.equal((await snapshot()).race.private.prepare_transport, null);
    const rearmedDuelId = (await mutation("replay", { fixture_id: calendar[0].fixture_id })).duel_id;
    const preparing = (await snapshot()).race.private.duels.find((d) => d.id === rearmedDuelId);
    assert.equal(preparing.state, "PREPARING");
    await expireLease();
    await control("epoch", { last_r: leased.last_r, caps }, 409);
    const p0 = preparing.participants[0];
    await request(url, "/api/quest/ingest/event", { token: bridge, status: 409, body: {
      v: 2, t: "RADIO_RX", source: "112233445566", duplicate: false, gb: connection.gb,
      frame: { v: 2, t: "RACE_ACK", s: session, h: p0.hardware_id, b: p0.boot_id, q: seq++, n: p0.n, id: p0.command_id } } });
    assert.equal(JSON.parse((await leaseIngress()).data_json).rearm.count, 1, "no re-arm while PREPARING");
    await mutation("cancel", { duel_id: rearmedDuelId, reason: "Lot 10.1 rearm smoke cancelled", confirmed: true });
    await control("epoch", { last_r: leased.last_r, caps });
    assert.equal(JSON.parse((await leaseIngress()).data_json).rearm.count, 2, "re-arm again once the duel is over");
    await idle(preparing);
    console.log(JSON.stringify({ lease_rearm: true, concurrent_rearms: 1, refused_while_preparing: true }));
    // Historical Gateway losses are absorbed only between duels on a reconciled,
    // qualified transport; the baseline is frozen during a duel and any new loss still fails it.
    await health();
    gatewayLost = 2;
    await control("health", { status: { ...status, last_r: cursor, ms: gatewayMs(), lost: gatewayLost } });
    let baselined = JSON.parse((await leaseIngress()).data_json);
    assert.equal(baselined.lost_baseline, 2);
    assert.equal((await snapshot()).race.private.prepare_transport, null, "historical loss no longer blocks");
    duel = await prepare(calendar[0].fixture_id, "replay");
    gatewayLost = 3;
    await control("health", { status: { ...status, last_r: cursor, ms: gatewayMs(), lost: gatewayLost } });
    let lossState = await snapshot();
    assert.equal(lossState.race.duel.state, "FINISHED");
    assert.equal(lossState.race.duel.reason, "TRANSPORT_INCIDENT", "a new loss during RUNNING invalidates");
    assert.equal(lossState.race.private.prepare_transport_detail.code, "RX_LOSS");
    assert.equal(JSON.parse((await leaseIngress()).data_json).lost_baseline, 2, "baseline frozen during the duel");
    await idle(duel);
    const pendingLine = line(duel);
    await control("health", { status: { ...status, last_r: cursor, ms: gatewayMs(), lost: gatewayLost } });
    lossState = await snapshot();
    assert.equal(lossState.race.private.ingress.lost_baseline, 2, "no baseline while RX is not reconciled");
    assert.equal(lossState.race.private.prepare_transport, "TRANSPORT_UNHEALTHY");
    await call("events", { connection, lines: [pendingLine] });
    await health();
    baselined = JSON.parse((await leaseIngress()).data_json);
    assert.equal(baselined.lost_baseline, 3);
    assert.equal((await snapshot()).race.private.prepare_transport, null);
    console.log(JSON.stringify({ loss_baseline: true, frozen_during_duel: true, unreconciled_refused: true }));
    // A stalled PREPARING/READY attempt or a lost IDLE ACK never condemns the session,
    // without presuming any ACK, reviving an old command or awarding points.
    const standingsNow = async () => (await snapshot()).race.standings.map((s) => [s.team_id, s.total, s.played]);
    const pointsBefore = await standingsNow();
    const ackFrame = (h, b, id, n) => ({ frame: { v: 2, t: "RACE_ACK", s: session, h, b, q: seq++, n, id } });
    const retire = (gb, archive, status = 200) => request(url, "/api/quest/race/bridge/retire", { token: bridge,
      status, body: { session_id: session, gb, instance_id: connection.instance_id, archive } });
    const epochArchive = { rows: 2, first_r: 1, last_r: 2, reason: "Gateway redémarrée pendant la recette" };
    await health();
    const stalledId = (await mutation("replay", { fixture_id: calendar[0].fixture_id })).duel_id;
    const stalled = (await snapshot()).race.private.duels.find((d) => d.id === stalledId);
    const stalledLease = await expireLease();
    assert.equal((await retire(connection.gb, epochArchive, 409)).error, "DUEL_ACTIVE",
      "an epoch bound to a non-finished duel is never archived");
    await mutation("cancel", { duel_id: stalledId, reason: "PREPARING bloqué annulé", confirmed: true });
    await control("epoch", { last_r: stalledLease.last_r, caps });
    await idle(stalled);
    await health();
    let lossDuelId = (await mutation("replay", { fixture_id: calendar[0].fixture_id })).duel_id;
    let lossDuel = (await snapshot()).race.private.duels.find((d) => d.id === lossDuelId);
    gatewayLost++;
    await control("health", { status: { ...status, last_r: cursor, ms: gatewayMs(), lost: gatewayLost } });
    for (const p of lossDuel.participants) await call("ack", ackFrame(p.hardware_id, p.boot_id, p.command_id, p.n));
    assert.equal((await snapshot()).race.duel.state, "PREPARING", "a loss during PREPARING never yields READY");
    assert.equal((await mutation("start", { duel_id: lossDuelId }, 503)).error, "RACE_NOT_READY");
    await mutation("cancel", { duel_id: lossDuelId, reason: "Perte pendant PREPARING", confirmed: true });
    await idle(lossDuel);
    await health();
    assert.equal(JSON.parse((await leaseIngress()).data_json).lost_baseline, gatewayLost);
    lossDuelId = (await mutation("replay", { fixture_id: calendar[0].fixture_id })).duel_id;
    lossDuel = (await snapshot()).race.private.duels.find((d) => d.id === lossDuelId);
    for (const p of lossDuel.participants) await call("ack", ackFrame(p.hardware_id, p.boot_id, p.command_id, p.n));
    assert.equal((await snapshot()).race.duel.state, "READY");
    gatewayLost++;
    await control("health", { status: { ...status, last_r: cursor, ms: gatewayMs(), lost: gatewayLost } });
    assert.equal((await mutation("start", { duel_id: lossDuelId }, 503)).error, "RACE_NOT_READY",
      "a loss during READY refuses the start");
    await mutation("cancel", { duel_id: lossDuelId, reason: "READY bloqué annulé", confirmed: true });
    let recoverySnap = await snapshot();
    assert.equal(recoverySnap.race.duel.state, "FINISHED");
    assert.equal(recoverySnap.race.duel.valid, false);
    assert.equal(recoverySnap.race.duel.reason, "ADMIN_CANCELLED");
    assert.deepEqual(await standingsNow(), pointsBefore, "cancelled attempts award no point");
    const cancelledReady = recoverySnap.race.private.duels.find((d) => d.id === lossDuelId);
    const [missing, ...delivered] = cancelledReady.idle;
    for (const intent of delivered) await call("ack", ackFrame(intent.to, "1111111111111111", intent.id, intent.n));
    const pendingIdle = await mutation("replay", { fixture_id: calendar[0].fixture_id }, 503);
    assert.equal(pendingIdle.error, "IDLE_ACKS_PENDING");
    assert.equal(pendingIdle.detail.pending, 1);
    await mutation("reissue_idle", { reason: "court", confirmed: true }, 400);
    await mutation("reissue_idle", { reason: "ACK IDLE perdu en recette", confirmed: false }, 400);
    recoverySnap = await snapshot();
    const reissueBody = { session_id: session, action: "reissue_idle", expected_phase_rev: recoverySnap.phase_rev,
      expected_championship_rev: recoverySnap.race.snapshot_revision, expected_duel_rev: 0,
      reason: "ACK IDLE perdu en recette", confirmed: true };
    const reissueHeaders = { "Idempotency-Key": randomUUID() };
    const reissued = await request(url, "/api/quest/race/admin/duel", { token: admin, body: reissueBody, headers: reissueHeaders });
    assert.deepEqual(await request(url, "/api/quest/race/admin/duel",
      { token: admin, body: reissueBody, headers: reissueHeaders }), reissued, "idempotent reissue");
    assert.equal(reissued.idle_reissue.reissued, 1);
    const reissuedDuel = (await snapshot()).race.private.duels.find((d) => d.id === lossDuelId);
    const fresh = reissuedDuel.idle.find((p) => p.to === missing.to);
    assert.notEqual(fresh.id, missing.id);
    assert.ok(fresh.n > missing.n && fresh.acknowledged === false);
    assert.deepEqual(reissuedDuel.idle_reissues.at(-1).superseded, [{ to: missing.to, id: missing.id, n: missing.n }]);
    assert.equal((await raceOutbox()).find((r) => r.operation_id === missing.id).business_status, "cancelled");
    assert.equal((await raceOutbox()).find((r) => r.operation_id === fresh.id).business_status, "pending");
    assert.equal((await call("ack", ackFrame(missing.to, "1111111111111111", missing.id, missing.n))).accepted, false,
      "a superseded IDLE ACK is never counted");
    assert.equal((await call("ack", ackFrame(missing.to, "1111111111111111", fresh.id, missing.n))).accepted, false,
      "new id with the old revision is refused");
    assert.equal((await mutation("replay", { fixture_id: calendar[0].fixture_id }, 503)).error, "IDLE_ACKS_PENDING");
    assert.equal((await call("ack", ackFrame(missing.to, "1111111111111111", fresh.id, fresh.n))).accepted, true);
    assert.equal((await mutation("reissue_idle", { reason: "ACK IDLE perdu en recette", confirmed: true }, 409)).error,
      "NO_PENDING_IDLE");
    assert.deepEqual(await standingsNow(), pointsBefore, "no point from cancel, reissue or stale ACK");
    await health();
    console.log(JSON.stringify({ cancel_preparing_ready: true, loss_preparing_ready_refused: true,
      idle_reissue: true, superseded_ack_refused: true, retire_refused_while_duel: true }));
    duel = await prepare(calendar[0].fixture_id, "replay");
    // Controlled failure fixtures modify only this disposable database.
    const ingressFixture = async () => (await request(url,
      `/api/collections/quest_race_ingress/records?filter=${encodeURIComponent(`session_uuid='${session}' && gb='${connection.gb}'`)}`,
      { token: superuser })).items[0];
    let seededIngress = await ingressFixture();
    let seededData = JSON.parse(seededIngress.data_json);
    seededData.calibration.at = Date.now() - 5001;
    await request(url, `/api/collections/quest_race_ingress/records/${seededIngress.id}`, {
      token: superuser, method: "PATCH", body: { data_json: JSON.stringify(seededData) },
    });
    await request(url, "/api/quest/race/clock/tick", { token: clock, body: {} });
    assert.equal((await snapshot()).race.duel.valid, false);
    assert.equal((await snapshot()).race.duel.state, "FINISHED");
    await idle(duel);
    duel = await prepare(calendar[0].fixture_id, "replay");
    await control("gap", { gap: { v: 2, t: "RX_GAP", gb: connection.gb, r: 1, reason: "DROPPED" } });
    assert.equal((await snapshot()).race.duel.state, "FINISHED");
    assert.equal((await snapshot()).race.duel.valid, false);
    assert.deepEqual((await snapshot()).race.duel.lanes.map((l) => l.progress), [0, 0]);
    // The backend incident no longer forges the Gateway counter: monotone health stays accepted.
    await control("health", { status: { ...status, last_r: cursor, ms: gatewayMs(), lost: gatewayLost } });
    assert.equal((await snapshot()).race.private.prepare_transport_detail.code, "TRANSPORT_INCIDENT");
    await idle(duel);
    const incidentRefusal = await mutation("replay", { fixture_id: calendar[0].fixture_id }, 503);
    assert.equal(incidentRefusal.error, "RACE_NOT_READY");
    assert.equal(incidentRefusal.detail.code, "TRANSPORT_INCIDENT");
    gatewayLost = 0;
    const oldEpochProbe = await control("probe");
    seededIngress = await ingressFixture(); seededData = JSON.parse(seededIngress.data_json);
    await request(url, `/api/collections/quest_race_ingress/records/${seededIngress.id}`, {
      token: superuser, method: "PATCH",
      body: { data_json: JSON.stringify({ ...seededData, lease_until: Date.now() - 1 }) },
    });
    await control("cursor", {}, 409);
    const oldGb = connection.gb;
    connection.gb = "3333333333333333"; wireConnection.gb = connection.gb; cursor = 0;
    await call("epoch", { connection: { ...connection, last_r: 0,
      activation_compatible: true, ordered_rx: true } });
    // A probe of the previous boot never calibrates the new epoch.
    assert.equal((await control("clock", clockReply(oldEpochProbe.id, 5, oldGb), 422)).error, "INVALID_CLOCK");
    assert.equal((await control("clock", clockReply(oldEpochProbe.id, 5), 503)).detail.code, "PROBE_MISSING");
    // After the reboot, local SHAKE rows of the old boot are archived with a server audit;
    // the live championship epoch cannot be archived.
    assert.equal((await retire(connection.gb, epochArchive, 409)).error, "BRIDGE_LEASE_CONFLICT");
    await retire(oldGb, { ...epochArchive, reason: "court" }, 422);
    await retire(oldGb, { ...epochArchive, extra: 1 }, 422);
    const retired = await retire(oldGb, epochArchive);
    assert.equal(retired.archived, true);
    assert.equal(retired.audited, true);
    const oldIngress = JSON.parse((await request(url,
      `/api/collections/quest_race_ingress/records?filter=${encodeURIComponent(`session_uuid='${session}' && gb='${oldGb}'`)}`,
      { token: superuser })).items[0].data_json);
    assert.equal(oldIngress.retired.at(-1).reason, epochArchive.reason);
    assert.ok(oldIngress.incident, "archiving never erases the old epoch's incident");
    const sessionRace = (await request(url, `/api/collections/quest_sessions/records/${sessionRecordId}`,
      { token: superuser })).race_json;
    const championshipJson = typeof sessionRace === "string" ? JSON.parse(sessionRace) : sessionRace;
    assert.equal(championshipJson.epoch_archives.at(-1).gb, oldGb);
    assert.equal(championshipJson.gb, connection.gb);
    duel = await prepare(calendar[0].fixture_id, "replay");
    const acksBeforeShake = await eventAckCount();
    await delay(100);
    let first = line(duel);
    let result = await call("events", { connection, lines: [first] });
    assert.equal(result.results[0].disposition, "ADVANCED");
    const persistedReceipt = (await request(url,
      `/api/collections/quest_race_receipts/records?filter=${encodeURIComponent(`session_uuid='${session}' && gb='${connection.gb}' && r=1`)}`,
      { token: superuser })).items[0];
    assert.deepEqual(JSON.parse(persistedReceipt.envelope_json), first);
    // Drop the transport response after a real commit, then recover the same receipt.
    await control("events", { lines: [first] });
    assert.equal((await control("cursor")).cursor, cursor);
    assert.deepEqual(await control("events", { lines: [first] }), result);
    await control("events", { lines: [first, first] }, 409);
    await control("events", { lines: [{ ...first, r: first.r + 1 }, first] }, 409);
    await request(url, "/api/quest/race/bridge/events", { token: bridge,
      body: { ...wireConnection, instance_id: randomUUID(), lines: [first] }, status: 409 });
    assert.deepEqual(await call("events", { connection, lines: [first] }), result);
    const copies = await Promise.all(Array.from({ length: 4 }, () => call("events", { connection, lines: [first] })));
    copies.forEach((value) => assert.deepEqual(value, result));
    assert.equal((await snapshot()).race.duel.lanes[0].progress, 1);
    const duplicate = { ...first, r: ++cursor, ms: gatewayMs(), duplicate: true };
    await call("events", { connection, lines: [duplicate] });
    assert.equal((await snapshot()).race.duel.lanes[0].progress, 1);
    await call("events", { connection, lines: [{ ...duplicate, frame: { ...duplicate.frame, n: 9 } }] }, 409);
    const gap = { ...duplicate, r: cursor + 2 };
    assert.equal((await call("events", { connection, lines: [gap] }, 409)).error, "RX_GAP");
    const gapDiagnostics = (await snapshot()).race.private.ingress;
    assert.equal(gapDiagnostics.last_r, cursor);
    assert.equal(gapDiagnostics.high_r, gap.r);
    assert.ok(Number.isInteger(gapDiagnostics.gap_since));
    await call("events", { connection, lines: [{ ...duplicate, r: cursor + 1,
      ms: duplicate.ms + 1, frame: { ...duplicate.frame, n: duplicate.frame.n + 1 } }] }, 409);
    const recovery = [{
      ...duplicate, r: cursor + 1,
      frame: { ...duplicate.frame, q: seq++, n: duplicate.frame.n + 1 },
    }, gap];
    const recovered = await call("events", { connection, lines: recovery });
    cursor += 2;
    assert.equal(recovered.cursor, cursor);
    assert.equal(recovered.results[0].disposition, "STALE_ACTIVATION");
    assert.deepEqual(recovered.results[1], result.results[0]);
    await delay(1600);
    await health();
    const stale = line(duel);
    stale.ms = duplicate.ms + 3;
    assert.equal((await call("events", { connection, lines: [stale] })).results[0].disposition, "STALE");
    duel = (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
    const wrongSymbol = duel.participants.find((p) => p.team_id === duel.lanes[0].team_id &&
      p.symbol !== duel.lanes[0].sequence[1]).symbol;
    const wrong = line(duel, 0, wrongSymbol);
    assert.equal((await call("events", { connection, lines: [wrong] })).results[0].disposition, "WRONG_FROZEN");
    const publicWrongMarker = async () => (await request(url, "/api/quest/public/snapshot"))
      .race.duel.lanes[0].last_wrong_answer_ms;
    assert.equal(await publicWrongMarker(), wrong.ms);
    const wrongRetry = await call("events", { connection, lines: [wrong] });
    assert.equal(wrongRetry.results[0].disposition, "WRONG_FROZEN");
    assert.equal(await publicWrongMarker(), wrong.ms);
    const wrongDuplicate = { ...wrong, r: ++cursor, ms: wrong.ms + 1, duplicate: true };
    assert.deepEqual((await call("events", { connection, lines: [wrongDuplicate] })).results,
      wrongRetry.results);
    assert.equal(await publicWrongMarker(), wrong.ms);
    const frozenLane = (await snapshot()).race.private.duels.find((d) => d.id === duel.id).lanes[0];
    const frozenEvent = line(duel, 0, duel.lanes[0].sequence[1]);
    const frozenResult = (await call("events", { connection, lines: [frozenEvent] })).results[0].disposition;
    assert.ok(["FROZEN", "DEBOUNCED"].includes(frozenResult));
    assert.equal((await snapshot()).race.private.duels.find((d) => d.id === duel.id).lanes[0].freeze_until_ms,
      frozenLane.freeze_until_ms);
    assert.equal(await publicWrongMarker(), wrong.ms);
    await delay(1050);
    // Both lanes reach nine through the real arbiter before concurrent finishes.
    for (const lane of [0, 1]) {
      while (true) {
        await delay(480);
        await health();
        duel = (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
        if (duel.lanes[lane].progress === 9) break;
        const next = line(duel, lane);
        const accepted = await call("events", { connection, lines: [next] });
        assert.equal(accepted.results[0].disposition, "ADVANCED");
      }
    }
    const finishA = line(duel, 0), finishB = line(duel, 1);
    finishB.ms = finishA.ms;
    const concurrent = await Promise.all([finishA, finishB].map(async (entry) => {
      const response = await fetch(`${url}/test/race`, {
        method: "POST", headers: { Authorization: superuser, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "events", connection, lines: [entry] }),
      });
      return { status: response.status, body: await response.json() };
    }));
    assert.equal(concurrent[0].status, 200);
    assert.ok([200, 409].includes(concurrent[1].status));
    if (concurrent[1].status === 409) {
      assert.equal(concurrent[1].body.error, "RX_GAP");
      await call("events", { connection, lines: [finishB] });
    }
    duel = (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
    assert.deepEqual(duel.lanes.map((l) => l.progress), [10, 9]);
    assert.equal(duel.winner, duel.lanes[0].team_id);
    assert.equal(duel.result_revision, 1);
    const outbox = await request(url,
      `/api/collections/quest_command_outbox/records?filter=${encodeURIComponent(`session_uuid='${session}' && command_type='EVENT_ACK'`)}`,
      { token: superuser });
    assert.equal(outbox.totalItems, acksBeforeShake, "SHAKE generated no EVENT_ACK");
    await idle(duel);
    // Persistent dedup, sequence immutability and epoch reconciliation across process restart.
    const beforeRestart = await snapshot();
    await stop(); await start();
    assert.deepEqual((await snapshot()).race.private.duels, beforeRestart.race.private.duels);
    await call("epoch", { connection: { ...connection, last_r: cursor } });
    const replayAfterRestart = await call("events", { connection, lines: [first] });
    assert.deepEqual(replayAfterRestart.results, result.results);
    assert.equal(replayAfterRestart.cursor, cursor);
    duel = await prepare(calendar[1].fixture_id);
    const startTime = duel.started_at;
    const deadline = duel.deadline_at;
    assert.equal(deadline - startTime, 90000);
    await stop(); await start();
    const resumed = (await snapshot()).race.private.duels.find((d) => d.id === duel.id);
    assert.equal(resumed.state, "RUNNING");
    assert.deepEqual(resumed, duel);
    transportController = new AbortController();
    transportPromise = (async () => {
      while (!transportController.signal.aborted) {
        await health();
        await delay(800, undefined, { signal: transportController.signal })
          .catch((error) => { if (!transportController.signal.aborted) throw error; });
      }
    })();
    // No browser, snapshot, Admin or Control Center request during the real 90-second wait.
    await delay(Math.max(0, deadline - Date.now()));
    let final;
    do {
      const ended = await request(url, `/api/collections/quest_duels/records?filter=${encodeURIComponent(`duel_id='${duel.id}'`)}`,
        { token: superuser });
      final = JSON.parse(ended.items[0].data_json);
      if (final.state === "FINISHED") break;
      assert.ok(Date.now() - deadline < 1000, "autonomous publication is within 1s");
      await delay(30);
    } while (true);
    const expirationLag = Date.now() - deadline;
    assert.equal(final.state, "FINISHED");
    assert.equal(final.reason, "TIMEOUT");
    assert.equal(final.valid, true);
    assert.equal(final.winner, null);
    assert.equal(final.finished_at, deadline);
    assert.ok(expirationLag < 1000, "autonomous publication is within 1s");
    transportController.abort(); await transportPromise; transportPromise = null;
    await idle(duel);
    await health();
    // Deadline is already authoritative when ingestion and tick race.
    const finalResult = await Promise.all([
      call("events", { connection, lines: [line(duel)] }),
      request(url, "/api/quest/race/clock/tick", { token: clock, body: {} }),
    ]);
    assert.equal(finalResult[0].results[0].disposition, "OUTSIDE_DUEL");
    assert.deepEqual((await snapshot()).assignments, frozen.assignments);
    const publicSnapshot = await request(url, "/api/quest/public/snapshot");
    for (const secret of ["participants", "sequence", "hardware_id", "boot_id", "last_gesture", "calibration", "data_json"]) {
      assert.ok(!JSON.stringify(publicSnapshot.race).includes(`"${secret}"`), secret);
    }
    assert.equal(publicSnapshot.race.duel.lanes[0].revealed.filter((s) => s !== null).length, 4);
    const standingsBefore = (await snapshot()).race.standings;
    await stop(); await start();
    assert.deepEqual((await snapshot()).race.standings, standingsBefore);
    // An overdue restart is recovered at bootstrap, without a tick or snapshot trigger.
    const third = await prepare(calendar[2].fixture_id);
    clockController.abort(); await clockPromise; clockPromise = null;
    const record = (await request(url,
      `/api/collections/quest_duels/records?filter=${encodeURIComponent(`duel_id='${third.id}'`)}`,
      { token: superuser })).items[0];
    const overdue = { ...third, started_at: Date.now() - 90010, deadline_at: Date.now() - 10 };
    await request(url, `/api/collections/quest_duels/records/${record.id}`, {
      token: superuser, method: "PATCH", body: { data_json: JSON.stringify(overdue) },
    });
    await stop(); await start();
    final = JSON.parse((await request(url, `/api/collections/quest_duels/records/${record.id}`,
      { token: superuser })).data_json);
    assert.equal(final.reason, "TIMEOUT");
    assert.equal(final.valid, true);
    assert.equal(final.recovery.publication_delayed, true);
    assert.equal((await snapshot()).race.championship_state, "FINISHED");
    // Closing a session preserves homologated results.
    await transition("archive_session", { reason: "Disposable cycle A to B validation" });
    // A real marker is audited; it never creates an event, ACK or retroactive result.
    const acknowledgements = await eventAckCount();
    await control("gap", { gap: { v: 2, t: "RX_GAP", gb: connection.gb, r: cursor + 1, reason: "DROPPED" } });
    assert.equal(await eventAckCount(), acknowledgements);
    await control("events", { lines: [{ ...first, ms: first.ms + 1 }] }, 409);
    const ingressRecord = (await request(url,
      `/api/collections/quest_race_ingress/records?filter=${encodeURIComponent(`session_uuid='${session}' && gb='${connection.gb}'`)}`,
      { token: superuser })).items[0];
    const failedIngress = JSON.parse(ingressRecord.data_json);
    assert.equal(failedIngress.incident.reason, "RX_CONFLICT");
    await request(url, `/api/collections/quest_race_ingress/records/${ingressRecord.id}`, {
      token: superuser, method: "PATCH",
      body: { data_json: JSON.stringify({ ...failedIngress, lease_until: Date.now() - 1 }) },
    });
    await control("cursor", {}, 409);
    final = (await snapshot()).race.private.duels.find((d) => d.id === third.id);
    assert.equal(final.reason, "TIMEOUT");
    assert.equal(final.valid, true);
    console.log(`PASS: real race smoke; concurrent finishes/replays, persisted order, active/overdue restart, privacy, 90s autonomous draw (observed +${expirationLag}ms), immutable results, archive`);
  } catch (error) {
    // A bounded tail, never credentials or complete SQL dumps.
    console.error(logs.replaceAll(password, "[redacted]").split(/\r?\n/).slice(-18).join("\n"));
    throw error;
  } finally {
    if (transportController) transportController.abort();
    if (clockController) clockController.abort();
    if (transportPromise) await transportPromise;
    if (clockPromise) await clockPromise;
    await stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) main(path.resolve(process.argv[2])).catch((error) => {
  console.error(error); process.exitCode = 1;
});
